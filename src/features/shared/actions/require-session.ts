"use server";

import { headers } from "next/headers";
import { auth } from "@/lib/auth/auth";
import { ServerActionError } from "./error";
import { ERROR_CODES } from "./error-codes";

export async function requireSession() {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    throw new ServerActionError(
      ERROR_CODES.UNAUTHENTICATED,
      "Session not found. Please re-login.",
    );
  }

  return session;
}
