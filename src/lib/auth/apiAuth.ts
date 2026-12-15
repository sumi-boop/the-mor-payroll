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

/**
 * 旧給与アプリ(法人・店舗を区別しない単一テナントの管理機能)のAPI用。
 * TALMOの役割(従業員・店長・給与担当)は法人の範囲を超えうるため、旧管理者(admin)だけに限定する。
 */
export async function requireApiAdmin(): Promise<
  { session: SessionPayload } | { error: NextResponse }
> {
  const auth = await requireApiSession();
  if ("error" in auth) return auth;
  if (auth.session.role !== "admin") {
    return { error: NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403 }) };
  }
  return auth;
}
