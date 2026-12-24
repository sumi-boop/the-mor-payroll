import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getPartialSession, getPersonalAwareSession } from "@/lib/auth/dal";
import { HttpError, loadActor } from "@/lib/talmo/authz";
import { isPersonalRoute, loadPersonalActor } from "@/lib/talmo/personalScope";
import { dispatch, requiresStepUp, requiresStepUpPrivileged, requiresStepUpWhen2fa } from "@/lib/talmo/api";
import { isRestoredSession, isStepUpFresh } from "@/lib/auth/session";
import { isSameOriginRequest } from "@/lib/talmo/csrf";
import { enforceSubscription } from "@/lib/billing/enforce";
import { kickDispatch } from "@/lib/notify/kick";
import { BODY_LIMITS, readJsonBody } from "@/lib/http/bodyLimit";

// 個人情報・給与を含む応答は、ブラウザ・CDN・プロキシに保存させない
const PRIVATE_HEADERS = { "Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff" } as const;

async function handle(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  try {
    // 状態を変える要求は同一オリジンだけ(SameSite=Laxに加えた多層防御)
    if (request.method !== "GET" && !isSameOriginRequest(request.headers)) {
      return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403, headers: PRIVATE_HEADERS });
    }
    // 認証 → 本人の権限範囲をDBから引く(リクエストの会社ID・店舗IDは使わない)
    // 個人セッション(「従業員としてログイン」)もここだけは受け付ける。許可リスト以外の操作は、実効Actorを作る前に拒否する
    const auth = await getPersonalAwareSession();
    const session = auth?.session;
    if (!auth || !session) return NextResponse.json({ error: "認証が必要です" }, { status: 401, headers: PRIVATE_HEADERS });
    const { path } = await context.params;
    if (auth.personal && !isPersonalRoute(request.method, path.join("/"))) {
      return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403, headers: PRIVATE_HEADERS });
    }
    const actor = auth.personal ? await loadPersonalActor(prisma, session.userId, { sessionVersion: session.sessionVersion, twoFactorVersion: session.twoFactorVersion }) : await loadActor(prisma, session.userId, session.sessionVersion);
    // 高感度操作(給与確定・口座CSV・他人のパスワード再設定リンクの発行など)は、直近の第二要素の確認(step-up)が有効時間内であること
    // 端末保持から復旧したセッション(trustedDeviceId つき)では、給与明細・本人情報・振込口座の読取と更新にも同じ確認を求める
    if (requiresStepUp(request.method, path.join("/"), isRestoredSession(session)) && !isStepUpFresh(session)) {
      return NextResponse.json({ error: "この操作には追加の本人確認が必要です。パスキーまたは認証アプリのコードで確認してください", code: "step_up_required" }, { status: 403, headers: PRIVATE_HEADERS });
    }
    // 本人宛てのパスワード再設定の申請: 2FAが有効な利用者だけ step-up を求める(2FA未設定の従業員は従来どおり。認証済みセッションと本人の連絡先だけが宛先になる)
    if (requiresStepUpWhen2fa(request.method, path.join("/")) && !isStepUpFresh(session) && (await getPartialSession())?.twoFactorEnabled) {
      return NextResponse.json({ error: "この操作には追加の本人確認が必要です。パスキーまたは認証アプリのコードで確認してください", code: "step_up_required" }, { status: 403, headers: PRIVATE_HEADERS });
    }
    // 連絡先・認証用メールの登録: 店長・給与担当は常に、従業員は2FAが有効なときだけ step-up(パスキー/認証アプリ)を求める
    if (requiresStepUpPrivileged(request.method, path.join("/")) && !isStepUpFresh(session) && (actor.role !== "employee" || (await getPartialSession())?.twoFactorEnabled)) {
      return NextResponse.json({ error: "この操作には追加の本人確認が必要です。パスキーまたは認証アプリのコードで確認してください", code: "step_up_required" }, { status: 403, headers: PRIVATE_HEADERS });
    }
    // TALMO_ENFORCE_SUBSCRIPTION が false 以外のとき、契約が有効でない法人の業務APIは403(DBの契約状態から判定)
    await enforceSubscription(prisma, actor, `${request.method} ${path.join("/")}`);
    let body: unknown = undefined;
    if (request.method !== "GET") {
      body = await readJsonBody(request, BODY_LIMITS.talmoApi); // 超過は413、不正なJSONは400
    }
    const result = await dispatch(prisma, actor, request.method, path.join("/"), request.nextUrl.searchParams, body);
    // 業務の変更でoutboxに積まれたメールを、応答の後で早めに送る(外部cronを待たない)。失敗しても業務の応答には影響しない
    if (request.method === "POST") kickDispatch();
    if (result.kind === "binary") {
      return new NextResponse(new Uint8Array(result.body), {
        status: 200,
        headers: {
          "Content-Type": result.contentType,
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(result.fileName)}`,
          ...PRIVATE_HEADERS,
        },
      });
    }
    return NextResponse.json(result.data, { headers: PRIVATE_HEADERS });
  } catch (e) {
    if (e instanceof HttpError) return NextResponse.json({ error: e.message }, { status: e.status, headers: PRIVATE_HEADERS });
    // 例外の中身(給与額・個人情報を含みうる)はログに出さず、種別だけ残す
    console.error("talmo api error:", e instanceof Error ? e.name : "unknown");
    return NextResponse.json({ error: "処理に失敗しました。時間をおいて再度お試しください" }, { status: 500, headers: PRIVATE_HEADERS });
  }
}

export const GET = handle;
export const POST = handle;
