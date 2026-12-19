import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { env } from "@/config/env/server";

// `prepare: false` is required when DATABASE_URL points at Supabase's
// transaction pooler (port 6543). The pooler switches backends between
// statements, so connection-scoped prepared statements are unsafe under
// concurrent requests.
const client = postgres(env.DATABASE_URL, { prepare: false });

export const db = drizzle(client);
