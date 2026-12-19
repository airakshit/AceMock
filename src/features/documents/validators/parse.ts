import { ServerActionError } from "@/features/shared/actions/error";
import { ERROR_CODES } from "@/features/shared/actions/error-codes";

interface SafeParser<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | {
        success: false;
        error: {
          issues: ReadonlyArray<{ message: string }>;
        };
      };
}

/**
 * Parses `input` with a Zod schema and converts the first validation issue
 * into the upload/action error taxonomy's `VALIDATION` error.
 */
export function parseOrThrow<T>(schema: SafeParser<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;

  throw new ServerActionError(
    ERROR_CODES.VALIDATION,
    parsed.error.issues[0]?.message ?? "Invalid request payload.",
  );
}
