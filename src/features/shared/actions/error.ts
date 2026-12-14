import { ServerActionResult } from "./types";
import { httpStatusForErrorCode } from "./error-codes";

export class ServerActionError extends Error {
  /** HTTP status derived from `code` (override only when truly needed). */
  public readonly status: number;

  constructor(
    public readonly code: string,
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "ServerActionError";
    this.status = status ?? httpStatusForErrorCode(code);
  }
}

export function handleActionError(err: any): ServerActionResult<never> {
  if (err instanceof ServerActionError) {
    console.log(`The error is : ${err}, SERVER_ACTION_ERROR`);
    return {
      success: false,
      error: {
        code: err.code,
        message: err.message,
      },
    };
  }

  console.log(`The error is : ${err}`);

  return {
    success: false,
    error: {
      code: "INTERNAL_ERROR",
      message: err.message,
    },
  };
}
