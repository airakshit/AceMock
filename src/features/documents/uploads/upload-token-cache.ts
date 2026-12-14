"use client";

/**
 * Per-session signed-upload-token cache.
 *
 * Tokens are short-lived and must never be persisted. Each file has its own
 * cache entry; when several TUS requests for the same file need a token at
 * the same time, they share ONE in-flight refresh promise instead of minting
 * duplicate tokens.
 *
 * Freshness is measured from the server-provided lifetime (`expiresInSeconds`)
 * applied to the local clock at the moment of the response, so a wrong device
 * clock cannot make a freshly minted token look stale (or a stale one fresh).
 */

import {
  UPLOAD_INITIAL_TOKEN_TTL_SECONDS,
  UPLOAD_TOKEN_REFRESH_MARGIN_MS,
} from "./upload-session-constants";

export interface UploadTokenResult {
  token: string;
  /** Lifetime in seconds, as reported by the server. */
  expiresInSeconds: number;
}

/** Mints a fresh token for one server file. */
export type UploadTokenFetcher = (fileId: string) => Promise<UploadTokenResult>;

interface CachedToken {
  token: string;
  /** Local-clock instant (ms) after which the token must be refreshed. */
  expiresAt: number;
}

export class UploadTokenCache {
  private readonly cache = new Map<string, CachedToken>();
  private readonly inFlight = new Map<string, Promise<CachedToken>>();

  constructor(private readonly fetchToken: UploadTokenFetcher) {}

  /** Stores a token that was already minted elsewhere (create/resume response). */
  seed(fileId: string, token: string, expiresInSeconds?: number): void {
    if (!token) return;
    const ttlSeconds =
      typeof expiresInSeconds === "number" && Number.isFinite(expiresInSeconds)
        ? expiresInSeconds
        : UPLOAD_INITIAL_TOKEN_TTL_SECONDS;

    this.cache.set(fileId, {
      token,
      expiresAt: Date.now() + Math.max(0, ttlSeconds) * 1000,
    });
  }

  /** A cached token with more than the refresh margin left, or null. */
  peek(fileId: string): string | null {
    const cached = this.cache.get(fileId);
    if (!cached) return null;
    return this.isFresh(cached) ? cached.token : null;
  }

  /**
   * Returns a usable token for the file, refreshing when the cached token is
   * missing, stale, or `forceRefresh` is set. Concurrent callers share one
   * refresh request per file.
   */
  async getToken(fileId: string, options?: { forceRefresh?: boolean }): Promise<string> {
    const cached = this.cache.get(fileId);
    if (!options?.forceRefresh && cached && this.isFresh(cached)) {
      return cached.token;
    }

    const existing = this.inFlight.get(fileId);
    if (existing) {
      return (await existing).token;
    }

    const request = (async (): Promise<CachedToken> => {
      const result = await this.fetchToken(fileId);
      const ttlSeconds =
        Number.isFinite(result.expiresInSeconds) &&
        result.expiresInSeconds >= 0
          ? result.expiresInSeconds
          : UPLOAD_INITIAL_TOKEN_TTL_SECONDS;

      const next: CachedToken = {
        token: result.token,
        expiresAt: Date.now() + ttlSeconds * 1000,
      };
      this.cache.set(fileId, next);
      return next;
    })();

    this.inFlight.set(fileId, request);
    try {
      return (await request).token;
    } finally {
      this.inFlight.delete(fileId);
    }
  }

  /** Drops a token the server rejected so the next request re-mints it. */
  invalidate(fileId: string): void {
    this.cache.delete(fileId);
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }

  private isFresh(cached: CachedToken): boolean {
    return cached.expiresAt - Date.now() > UPLOAD_TOKEN_REFRESH_MARGIN_MS;
  }
}
