/**
 * Shared timing knobs for the document upload session flow.
 *
 * Consumed by BOTH the client uploader (browser) and server-side code
 * (service, Inngest cleanup) — must not import client-only modules.
 */


export const UPLOAD_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * Providers expire TUS upload resources after 24h. A stored `upload_ref`
 * older than this is presumed dead.
 * Slightly smaller than 24h for clock-skew safety.
 */
export const UPLOAD_TUS_RESOURCE_LIFETIME_MS = 23.5 * 60 * 60 * 1000;

export const UPLOAD_HEARTBEAT_INTERVAL_MS = 25_000;
export const UPLOAD_HEARTBEAT_STALE_MS = 120_000;

/** Files transferred concurrently per document (TUS `limit`). */
export const UPLOAD_MAX_CONCURRENCY = 3;

/**
 * Global cap on sessions running at the same time in this tab. Extra sessions
 * wait in the session queue; each running session still uploads up to
 * UPLOAD_MAX_CONCURRENCY files.
 */
export const UPLOAD_MAX_ACTIVE_SESSIONS = 3;

/**
 * Refresh a signed upload token when less than this much of its lifetime
 * remains. The server communicates lifetime as `expiresInSeconds`, so a wrong
 * device clock cannot make a fresh token look stale.
 */
export const UPLOAD_TOKEN_REFRESH_MARGIN_MS = 10 * 60 * 1000;

/**
 * Fallback lifetime used only when an initial credential is seeded without
 * `expiresInSeconds`. The token route is the source of truth and refreshes
 * from this point onward.
 */
export const UPLOAD_INITIAL_TOKEN_TTL_SECONDS = 2 * 60 * 60;
