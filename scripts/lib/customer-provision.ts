/**
 * 契約前の顧客(法人・最初の店舗・最初の給与担当)の発行。事業者(CLAIRE LAB)がDB管理ロールで実行する。
 * 手順書: docs/TALMO_CUSTOMER_PROVISIONING.md
 *
 * - 作るのは companies / stores / users(payroll) / user_contacts(未確認) / audit_logs の各1行だけ。従業員・勤務・給与の設定は作らない。
 * - 初期パスワードは誰も知らない乱数。本人が /forgot-password から、登録した業務メール宛てのリンクで設定する(ここではメールを送らない)。
 * - 既定は読み取り専用の事前確認。適用は1トランザクションで、同じ入力の再実行・同時実行では増えない。
 * - 入力値・接続情報・鍵は、戻り値・例外の文に含めない。
 */
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { Client } from "pg";
import { z } from "zod";
import { normalizeLoginId } from "../../src/lib/auth/passwordPolicy";
import { batchClientConfig } from "../../src/lib/config/dbConfig";
import { normalizeEmail, openContactEmail, sealContactEmail } from "../../src/lib/notify/secretMail";
import { isPiiEncryptionConfigured } from "../../src/lib/talmo/pii";
import { APP_ROLE, BATCH_ROLE, describeTarget, parseTarget, type Target } from "./managed-db";

export const PROVISION_ACK_ENV = "TALMO_CUSTOMER_PROVISION_ACK";
export const provisionAck = (t: Target) => `APPLY-TALMO-CUSTOMER-PROVISION:${describeTarget(t)}`;
const AUDIT_ACTION = "customer_provisioned";

/** 画面へそのまま出してよい(入力値・接続情報を含まない固定文の)エラー */
export class ProvisionError extends Error {
  override name = "ProvisionError";
}

const displayName = z
  .string()
  .transform((v) => v.normalize("NFC").trim())
  .pipe(z.string().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}\u2028\u2029]+$/u));

const InputSchema = z.strictObject({
  companyName: displayName,
  storeName: displayName,
  payrollUserName: displayName,
  loginId: z.string().transform((v) => normalizeLoginId(v) ?? "").pipe(z.string().min(1)),
  email: z.string().transform((v) => normalizeEmail(v) ?? "").pipe(z.string().min(1)),
});
export type ProvisionInput = z.infer<typeof InputSchema>;

/** 不正な項目名だけを返す(値・未知のキー名は出さない) */
export function parseProvisionInput(raw: string): ProvisionInput {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ProvisionError("入力ファイルがJSONとして読めません");
  }
  const r = InputSchema.safeParse(json);
  if (r.success) return r.data;
  const known = Object.keys(InputSchema.shape);
  const bad = [...new Set(r.error.issues.map((i) => (known.includes(String(i.path[0])) ? String(i.path[0]) : "(項目の過不足)")))];
  throw new ProvisionError(`入力が正しくありません: ${bad.join(", ")}`);
}

/** 接続先の検査。TLS・期待するホスト/DB名は managed bootstrap と同じ。接続先を差し替えられるURLパラメータは受け付けない */
export function provisionTarget(url: string | undefined, expect: { host?: string; database?: string }): Target {
  let target: Target;
  try {
    target = parseTarget(url, "管理接続URL", expect);
  } catch (e) {
    throw new ProvisionError(e instanceof Error ? e.message : "管理接続URLが正しくありません");
  }
  if ([...target.url.searchParams.keys()].some((k) => k !== "sslmode" && k !== "sslrootcert")) {
    throw new ProvisionError("管理接続URLのパラメータは sslmode / sslrootcert だけにしてください");
  }
  const user = decodeURIComponent(target.url.username);
  if (!user || user === APP_ROLE || user === BATCH_ROLE) throw new ProvisionError("DB管理ロールで接続してください(talmo_app / talmo_batch は不可)");
  return target;
}

export type ProvisionResult = { result: "dry_run_ready" } | { result: "provisioned" | "already_provisioned"; companyId: string };

const nameKey = (s: string) => s.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();

/** 同じ入力で発行済みなら法人ID、未発行なら null。どちらでもない(衝突)は例外 */
async function findExisting(c: Client, input: ProvisionInput, env: NodeJS.ProcessEnv): Promise<string | null> {
  const conflict = () => new ProvisionError("ログインIDまたは法人名が既存の登録と重なります。何も変更していません(手順書の「重複と再実行」を確認してください)");
  const users = (
    await c.query(
      `SELECT u.id, u.name, u.role, u."isActive", u."employeeId", u."companyId", co.name AS "companyName",
              k."encryptedEmail", k."keyVersion", k."employeeId" AS "contactEmployeeId",
              EXISTS (SELECT 1 FROM public.stores s WHERE s."companyId" = u."companyId" AND s.name = $2) AS "hasStore",
              EXISTS (SELECT 1 FROM public.audit_logs a WHERE a."companyId" = u."companyId" AND a.action = $3 AND a."targetId" = u."companyId"
                        AND a.detail LIKE '%userId=' || u.id) AS "provisioned"
       FROM public.users u
       JOIN public.companies co ON co.id = u."companyId"
       LEFT JOIN public.user_contacts k ON k."userId" = u.id AND k."companyId" = u."companyId"
       WHERE lower(u."loginId") = $1`,
      [input.loginId, input.storeName, AUDIT_ACTION],
    )
  ).rows;
  if ((await c.query(`SELECT 1 FROM legacy.users WHERE lower("loginId") = $1`, [input.loginId])).rows.length) throw conflict();

  if (users.length) {
    const u = users[0];
    const same =
      users.length === 1 && u.provisioned && u.hasStore && u.isActive && u.role === "payroll" && u.employeeId === null &&
      u.companyName === input.companyName && u.name === input.payrollUserName && u.encryptedEmail && u.contactEmployeeId === null;
    if (!same) throw conflict();
    let email: string;
    try {
      email = openContactEmail(u.encryptedEmail, u.keyVersion, u.companyId, u.id);
    } catch {
      throw new ProvisionError("登録済みの連絡先を復号できません。暗号鍵の設定を確認してください。何も変更していません");
    }
    if (email !== input.email) throw conflict();
    return u.companyId as string;
  }

  const names = (await c.query(`SELECT name FROM public.companies`)).rows as { name: string }[];
  if (names.some((n) => nameKey(n.name) === nameKey(input.companyName))) throw conflict();
  return null;
}

export async function provisionCustomer(o: {
  url: string | undefined;
  expectHost?: string;
  expectDatabase?: string;
  apply: boolean;
  ack?: string;
  input: ProvisionInput;
  env?: NodeJS.ProcessEnv;
}): Promise<ProvisionResult> {
  const env = o.env ?? process.env;
  const target = provisionTarget(o.url, { host: o.expectHost, database: o.expectDatabase });
  if (o.apply && o.ack !== provisionAck(target)) {
    throw new ProvisionError(`適用には ${PROVISION_ACK_ENV} が必要です。値は「APPLY-TALMO-CUSTOMER-PROVISION:<expect-host>/<expect-database>」です`);
  }
  if (!isPiiEncryptionConfigured(env)) throw new ProvisionError("個人情報の暗号鍵の設定が正しくありません(アプリと同じ鍵を環境変数に設定してください)");

  const client = new Client(batchClientConfig(o.url!, env, "batch"));
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query(o.apply ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN READ ONLY");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const db = (
      await client.query(
        `SELECT current_database() AS database,
                (SELECT pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid = to_regclass('public.companies')) AS owner,
                (SELECT is_nullable = 'YES' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_contacts' AND column_name = 'employeeId') AS migrated`,
      )
    ).rows[0];
    if (db.database !== target.database) throw new ProvisionError("接続したDB名が --expect-database と一致しません");
    if (!db.owner) throw new ProvisionError("DB管理ロール(表の所有者)で接続してください");
    if (!db.migrated) throw new ProvisionError("migration 20261225000100_company_user_contact が未適用です");

    // 発行どうしを直列化してから重複を調べる(同時実行で2法人を作らない)
    if (o.apply) await client.query(`SELECT pg_advisory_xact_lock(hashtext('talmo_customer_provision'))`);

    const existing = await findExisting(client, o.input, env);
    if (existing !== null || !o.apply) {
      await client.query("ROLLBACK");
      return existing !== null ? { result: "already_provisioned", companyId: existing } : { result: "dry_run_ready" };
    }

    const companyId = randomUUID();
    const storeId = randomUUID();
    const userId = randomUUID();
    const passwordHash = await bcrypt.hash(randomBytes(48).toString("base64url"), 12); // 平文はどこにも保持・出力しない
    const sealed = sealContactEmail(o.input.email, companyId, userId);
    await client.query(`INSERT INTO public.companies (id, name) VALUES ($1, $2)`, [companyId, o.input.companyName]);
    await client.query(`INSERT INTO public.stores (id, "companyId", name) VALUES ($1, $2, $3)`, [storeId, companyId, o.input.storeName]);
    await client.query(
      `INSERT INTO public.users (id, "loginId", name, "passwordHash", role, "companyId", "updatedAt") VALUES ($1, $2, $3, $4, 'payroll', $5, CURRENT_TIMESTAMP)`,
      [userId, o.input.loginId, o.input.payrollUserName, passwordHash, companyId],
    );
    await client.query(
      `INSERT INTO public.user_contacts (id, "companyId", "userId", "employeeId", "encryptedEmail", "keyVersion", "emailVerifiedAt") VALUES ($1, $2, $3, NULL, $4, $5, NULL)`,
      [randomUUID(), companyId, userId, sealed.encrypted, sealed.keyVersion],
    );
    // 操作者はTALMOの利用者ではないため userId は空。内容はIDだけ(氏名・メール・法人名を書かない)
    await client.query(
      `INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail) VALUES ($1, $2, NULL, $3, 'Company', $2, $4)`,
      [randomUUID(), companyId, AUDIT_ACTION, `source=operator_cli storeId=${storeId} userId=${userId}`],
    );
    await client.query("COMMIT");
    return { result: "provisioned", companyId };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
