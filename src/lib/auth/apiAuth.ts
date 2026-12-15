import "server-only";
import { NextResponse } from "next/server";
import { type SessionPayload } from "./session";
import { getOptionalSession } from "./dal";

export async function requireApiSession(): Promise<
  { session: SessionPayload } | { error: NextResponse }
> {
  const session = await getOptionalSession();
  if (!session) {
    return { error: NextResponse.json({ error: "認証が必要です" }, { status: 401 }) };
  }
  return { session };
}
