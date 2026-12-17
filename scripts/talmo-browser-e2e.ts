/**
 * TALMO ブラウザ通し試験(ローカル専用・架空データのみ)
 *
 * 使い方: npx tsx scripts/talmo-browser-e2e.ts <width> <height> <outDir>
 *  - ローカル使い捨てPostgreSQLに専用DB(talmo_e2e_<幅>)を作り、ロール・migrationを適用して架空データを投入
 *    (DATABASE_URL = ローカルの管理ロール。ループバック以外なら停止。アプリは通常ロール talmo_app で起動する)
 *  - `next start`(ビルド済み)をローカルポートで起動
 *  - ローカルにインストール済みの Google Chrome を headless + DevTools Protocol で操作
 *  - 店長(期間作成)→従業員(希望提出)→店長(シフト公開)→従業員(打刻・修正申請)→店長(承認・締め)
 *    →給与担当(条件・控除・計算・確定・出力)→従業員(明細)を、画面操作で完走する
 * 外部ネットワークへは接続しない(localhostのみ)。
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import JSZip from "jszip";
import { Client } from "pg";
import { base32Decode, base32Encode, totp } from "../src/lib/auth/totp";
import { encryptTotpSecret } from "../src/lib/auth/totpCrypto";
import { assertLocalDisposableUrl, bootstrapRoles, DEFAULT_LOCAL_APP_PASSWORD, DEFAULT_LOCAL_BATCH_PASSWORD, dropDatabase, recreateDatabase, urlWith } from "./lib/local-db";

const [W, H, OUT] = [Number(process.argv[2] ?? 390), Number(process.argv[3] ?? 844), process.argv[4] ?? "evidence/browser"];
const KEYBOARD = process.argv[5] === "keyboard";
const PORT = 3100 + Math.floor(W / 10) % 60; // 幅ごとに別ポート
const DEBUG_PORT = 9300 + Math.floor(W / 10) % 60;
const E2E_DB = `talmo_e2e_${W}`;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PASSWORD = "Demo-Pass-1234!";
const BASE = `http://127.0.0.1:${PORT}`;

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const log: { step: string; ok: boolean; detail?: string; scrollWidth?: number; innerWidth?: number }[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- 日付 ----------
const jstToday = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
const month = jstToday.slice(0, 7);
const ichiroOnLegalHoliday = new Date(`${jstToday}T00:00:00Z`).getUTCDay() === 0; // 試験用の法定休日=日曜
const ICHIRO_TOTAL = ichiroOnLegalHoliday ? "15,960円" : "12,600円";
const [yy, mm] = month.split("-").map(Number);
const lastDay = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
const first = `${month}-01`;
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const dayLabel = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}(${WD[new Date(`${d}T00:00:00Z`).getUTCDay()]})`;
const addDays = (d: string, n: number) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
const prefWork = addDays(jstToday, jstToday === lastDay ? -1 : 1);
const prefOff = addDays(prefWork, jstToday === lastDay ? -1 : 1);

// ---------- Chrome DevTools Protocol(最小実装) ----------
class Cdp {
  private id = 0;
  private pending = new Map<number, (v: { result?: unknown; error?: { message: string } }) => void>();
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)!(m);
        this.pending.delete(m.id);
      }
    });
  }
  static async connect(): Promise<Cdp> {
    let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
    for (let i = 0; i < 60; i++) {
      try {
        targets = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()) as typeof targets;
        if (targets.some((t) => t.type === "page")) break;
      } catch {}
      await sleep(250);
    }
    const t = targets.find((x) => x.type === "page");
    if (!t) throw new Error("Chromeに接続できません");
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
    return new Cdp(ws);
  }
  send<T = unknown>(method: string, params: object = {}): Promise<T> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result as T)));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { this.ws.close(); }
}

let cdp: Cdp;
async function ev<T = unknown>(expr: string): Promise<T> {
  const r = await cdp.send<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } }>("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}
const HELPERS = `
window.__h = {
  setVal(el, v) {
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  },
  section(title) { return [...document.querySelectorAll('section')].find(s => (s.querySelector('h2')?.textContent || '').startsWith(title)); },
  btn(root, text) { return [...root.querySelectorAll('button,a,[role=tab]')].find(b => b.textContent.trim().includes(text) && !b.disabled && b.getAttribute('aria-disabled') !== 'true'); },
};`;
async function nav(p: string) {
  await cdp.send("Page.navigate", { url: BASE + p });
  for (let i = 0; i < 80; i++) { await sleep(150); if (await ev<string>("document.readyState") === "complete") break; }
  await ev(HELPERS);
  await sleep(300);
}
async function waitFor(expr: string, what: string, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await ev<boolean>(`!!(${expr})`)) return; } catch {}
    await sleep(150);
  }
  throw new Error(`待機タイムアウト: ${what}`);
}
const q = JSON.stringify;
async function clickText(text: string, scope = "document") {
  await waitFor(`(${scope}.querySelectorAll ? ${scope} : document) && __h.btn(${scope}, ${q(text)})`, `ボタン「${text}」`);
  await ev(`(()=>{const b=__h.btn(${scope}, ${q(text)}); b.scrollIntoView({block:'center'}); if (b.getAttribute('role')==='tab') b.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0})); b.click(); return true;})()`);
  await sleep(250);
}
async function setById(id: string, v: string) {
  await waitFor(`document.getElementById(${q(id)})`, `#${id}`);
  await ev(`__h.setVal(document.getElementById(${q(id)}), ${q(v)})`);
}
async function setByLabel(label: string, v: string, scope = "document") {
  await waitFor(`${scope}.querySelector('[aria-label=${q(label)}]')`, `ラベル「${label}」`);
  await ev(`__h.setVal(${scope}.querySelector('[aria-label=${q(label)}]'), ${q(v)})`);
}
async function selectOptionText(selectId: string, optionText: string) {
  await waitFor(`document.getElementById(${q(selectId)}) && [...document.getElementById(${q(selectId)}).options].some(o=>o.textContent.includes(${q(optionText)}))`, `#${selectId} の選択肢「${optionText}」`);
  await ev(`(()=>{const s=document.getElementById(${q(selectId)}); const o=[...s.options].find(o=>o.textContent.includes(${q(optionText)})); __h.setVal(s,o.value); return true;})()`);
}
const bodyHas = (t: string) => `document.body.innerText.includes(${q(t)})`;

async function check(step: string, fn: () => Promise<string | void>) {
  try {
    const detail = (await fn()) ?? undefined;
    const m = await ev<{ s: number; i: number }>("({s: document.documentElement.scrollWidth, i: window.innerWidth})");
    const overflow = m.s > m.i;
    log.push({ step, ok: !overflow, detail: overflow ? `横スクロールあり(${m.s}>${m.i}) ${detail ?? ""}` : detail, scrollWidth: m.s, innerWidth: m.i });
    if (overflow) console.log(`  ✕ ${step}: 横スクロール ${m.s}>${m.i}`); else console.log(`  ✓ ${step}${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    log.push({ step, ok: false, detail: e instanceof Error ? e.message.slice(0, 300) : "error" });
    console.log(`  ✕ ${step}: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
    await shot(`FAIL-${step.replace(/[^\w぀-ヿ一-鿿]+/g, "_")}`);
    throw e;
  }
}
let shotNo = 0;
async function shot(name: string) {
  const r = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  fs.writeFileSync(path.join(OUT, `${String(++shotNo).padStart(2, "0")}-${name}.png`), Buffer.from(r.data, "base64"));
}
// 店長・給与担当は2段階認証が必須(本番と同じ挙動)。この試験では、使い捨てDBに架空の認証アプリの秘密を登録しておき、TOTPを計算して入力する
const TOTP_KEYS: Record<string, string> = {}; // loginId -> base32の秘密(架空・この実行だけ)
let adminDb: Client | undefined;
async function enrollTotp(adminUrl: string, loginIds: string[]) {
  adminDb = new Client({ connectionString: adminUrl });
  await adminDb.connect();
  for (const id of loginIds) {
    const u = (await adminDb.query<{ id: string; companyId: string }>(`SELECT id, "companyId" FROM users WHERE "loginId" = $1`, [id])).rows[0];
    const secret = base32Encode(crypto.randomBytes(20));
    const { encrypted, keyVersion } = encryptTotpSecret(secret, { companyId: u.companyId, userId: u.id }, process.env);
    await adminDb.query(`INSERT INTO user_two_factor ("userId","companyId","encryptedSecret","secretKeyVersion","enabledAt","recoveryGeneration") VALUES ($1,$2,$3,$4,now(),1)`, [u.id, u.companyId, encrypted, keyVersion]);
    TOTP_KEYS[id] = secret;
  }
}
async function login(loginId: string, landing: string) {
  await cdp.send("Network.clearBrowserCookies");
  await nav("/login");
  await setById("loginId", loginId);
  await setById("password", PASSWORD);
  await clickText("ログイン");
  if (TOTP_KEYS[loginId]) {
    await waitFor(`location.pathname === "/login/two-factor"`, "2段階認証の確認画面");
    // 同じ時間枠のコードは再利用できない(リプレイ防止)ので、この試験では使用済みの枠を戻してから入力する
    await adminDb!.query(`UPDATE user_two_factor SET "lastUsedStep" = NULL, "failedAttempts" = 0, "lockedUntil" = NULL WHERE "userId" = (SELECT id FROM users WHERE "loginId" = $1)`, [loginId]);
    await sleep(300);
    await setById("tf-code", totp(base32Decode(TOTP_KEYS[loginId]), Date.now()));
    await clickText("確認してログイン");
  }
  try {
    await waitFor(`location.pathname === ${q(landing)}`, `${landing} へ遷移`);
  } catch (e) {
    await shot(`FAIL-login-${loginId}`);
    throw e;
  }
  await sleep(500);
  await ev(HELPERS);
}
async function fetchBin(p: string): Promise<{ status: number; type: string; buf: Buffer }> {
  const r = await ev<{ status: number; type: string; b64: string }>(`(async()=>{const r=await fetch(${q(p)}); const b=new Uint8Array(await r.arrayBuffer()); let s=''; for(let i=0;i<b.length;i+=8192) s+=String.fromCharCode(...b.subarray(i,i+8192)); return {status:r.status,type:r.headers.get('content-type')||'',b64:btoa(s)};})()`);
  return { status: r.status, type: r.type, buf: Buffer.from(r.b64, "base64") };
}
const fetchJson = (p: string, init?: object) => ev<{ status: number; body: Record<string, unknown> }>(`(async()=>{const r=await fetch(${q(p)}, ${JSON.stringify(init ?? {})}); return {status:r.status, body: await r.json().catch(()=>({}))};})()`);

// ---------- サーバーとChromeの起動 ----------
let server: ChildProcess | undefined;
let chrome: ChildProcess | undefined;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-chrome-"));

async function setup() {
  const base = assertLocalDisposableUrl(process.env.DATABASE_URL).toString();
  await recreateDatabase(base, E2E_DB);
  await bootstrapRoles(base, { app: DEFAULT_LOCAL_APP_PASSWORD, batch: DEFAULT_LOCAL_BATCH_PASSWORD });
  const adminUrl = urlWith(base, { database: E2E_DB });
  const appUrl = urlWith(adminUrl, { user: "talmo_app", password: DEFAULT_LOCAL_APP_PASSWORD });
  // アプリ(next start = production)は起動時検査があるため、本番と同じ形(強い秘密・PII鍵・TOTP鍵・定時実行の署名・管理URLなし)で起動する。値はこの実行だけの乱数
  const keys = { TALMO_PII_ENCRYPTION_KEY_V1: crypto.randomBytes(32).toString("base64"), TALMO_TOTP_ENCRYPTION_KEY_V1: crypto.randomBytes(32).toString("base64") };
  Object.assign(process.env, keys); // enrollTotp(このプロセス)でも同じ鍵を使う
  const env = { ...process.env, DATABASE_URL: adminUrl, APP_DATABASE_URL: appUrl, SESSION_SECRET: crypto.randomBytes(24).toString("hex"), PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" };
  execFileSync("npx", ["prisma", "migrate", "deploy"], { env, stdio: "ignore" });
  execFileSync("npx", ["tsx", "prisma/seed-talmo.ts"], { env, stdio: "ignore" });
  await enrollTotp(adminUrl, ["mgr-a1", "mgr-a2", "pay-a"]);
  const { DATABASE_URL: _admin, ...serverBase } = env as Record<string, string | undefined>; // アプリ本体には管理・バッチのURLを渡さない
  void _admin;
  delete serverBase.TALMO_BATCH_DATABASE_URL;
  const serverEnv = <NodeJS.ProcessEnv><unknown>{ ...serverBase, TALMO_SCHEDULER_SECRET: crypto.randomBytes(32).toString("hex"), TALMO_EMAIL_PROVIDER: "" };
  try { await fetch(`${BASE}/login`); throw new Error(`ポート${PORT}が使用中です`); } catch (e) { if (e instanceof Error && e.message.startsWith("ポート")) throw e; }
  server = spawn("npx", ["next", "start", "-p", String(PORT), "-H", "127.0.0.1"], { env: { ...serverEnv, NEXT_TELEMETRY_DISABLED: "1" }, stdio: process.env.E2E_SERVER_LOG ? ["ignore", fs.openSync(process.env.E2E_SERVER_LOG, "a"), fs.openSync(process.env.E2E_SERVER_LOG, "a")] : "ignore", detached: true });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${BASE}/login`)).ok) break; } catch {} await sleep(500); }
  chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", "about:blank"], { stdio: "ignore" });
  cdp = await Cdp.connect();
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable"); await cdp.send("Network.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: W < 500 });
}
async function teardown() {
  try { cdp?.close(); } catch {}
  chrome?.kill("SIGKILL");
  // npx経由で起動した子プロセスごと止める(プロセスグループへ送信)
  if (server?.pid) { try { process.kill(-server.pid, "SIGKILL"); } catch {} }
  await sleep(500);
  try { await adminDb?.end(); } catch {}
  try { await dropDatabase(assertLocalDisposableUrl(process.env.DATABASE_URL).toString(), E2E_DB); } catch {}
  fs.rmSync(profile, { recursive: true, force: true });
}

// ---------- 給与担当: 1人分の条件・控除 ----------
async function setupEmployee(name: string, term: { type: "hourly" | "monthly"; amount: string; commute: string; fixedOvertime?: string; overtimeTarget?: string }, deds: Record<string, { state: string; amount?: string }>) {
  const S = `__h.section(${q(name)})`;
  await waitFor(S, `${name} のカード`);
  await ev(`${S}.scrollIntoView({block:'start'})`);
  await ev(`__h.setVal(${S}.querySelector('select[id^=t-type]'), ${q(term.type)})`);
  await sleep(150);
  await ev(`__h.setVal(${S}.querySelector(${q(term.type === "hourly" ? "input[id^=t-w-]" : "input[id^=t-m-]")}), ${q(term.amount)})`);
  await ev(`__h.setVal(${S}.querySelector('input[id^=t-c-]'), ${q(term.commute)})`);
  if (term.fixedOvertime) await ev(`__h.setVal(${S}.querySelector('input[id^=t-f-]'), ${q(term.fixedOvertime)})`);
  await clickText("条件を保存", S);
  await waitFor(`${S}.innerText.includes('給与条件を保存しました')`, `${name} 条件保存`);
  if (term.overtimeTarget) {
    // 固定残業代がある月給者は、月次の承認済み時間外対象額(法定時間外のみ)が未承認だと確定できない
    await waitFor(`__h.section(${q(name)}).querySelector('[data-testid=ot-input]')`, `${name} の時間外実績額の入力欄`);
    if (!(await ev<boolean>(`__h.section(${q(name)}).querySelector('[data-testid=ot-input]').innerText.includes('未承認')`))) throw new Error("時間外実績額が未承認と表示されない");
    await ev(`__h.setVal(__h.section(${q(name)}).querySelector('[aria-label=${q(`${name}の法定時間外の実績額`)}]'), ${q(term.overtimeTarget)})`);
    await clickText("承認して保存", `__h.section(${q(name)}).querySelector('[data-testid=ot-input]')`);
    await waitFor(`__h.section(${q(name)}).innerText.includes('時間外の実績額を承認しました')`, `${name} 時間外実績額`);
  }
  for (const [label, d] of Object.entries(deds)) {
    await ev(`__h.setVal(${S}.querySelector('[aria-label=${q(`${name} ${label}の承認`)}]'), ${q(d.state)})`);
    await sleep(120);
    if (d.state === "amount") await ev(`__h.setVal(${S}.querySelector('[aria-label=${q(`${label}の金額`)}]'), ${q(d.amount!)})`);
    await ev(`(()=>{const li=[...${S}.querySelectorAll('li')].find(l=>l.querySelector('[aria-label=${q(`${name} ${label}の承認`)}]')); const b=[...li.querySelectorAll('button')].find(b=>b.textContent.includes('承認して保存')); b.click(); return true;})()`);
    await waitFor(`${S}.innerText.includes(${q(`${label}を承認しました`)})`, `${name} ${label}`);
    await sleep(200);
  }
}

async function main() {
  console.log(`== TALMO ブラウザ通し試験 ${W}x${H} (${jstToday}) ==`);
  await setup();
  await check("未認証のAPIは401", async () => {
    await nav("/login");
    const res = await Promise.all(["/api/talmo/me", "/api/talmo/payroll/runs?month=" + month, "/api/payroll", "/api/employees"].map((p) => fetchJson(p)));
    if (!res.every((r) => r.status === 401)) throw new Error(`401でない: ${res.map((r) => r.status)}`);
    return `401 x${res.length}`;
  });

  // 1. 店長: 期間作成
  await login("mgr-a1", "/talmo/manager");
  await check("店長: 画面表示(担当店舗のみ)", async () => {
    await waitFor(bodyHas("架空・本店"), "店舗");
    if (await ev<boolean>(bodyHas("架空・駅前店"))) throw new Error("担当外店舗が見える");
    await shot("manager-top");
  });
  await check("店長: シフト期間を作成", async () => {
    await setById("np-start", first); await setById("np-end", lastDay);
    await clickText("期間を作成");
    await waitFor(bodyHas("期間を作成しました"), "作成完了");
    await waitFor(bodyHas("作成中(未公開)"), "シフト作成画面");
    return `${first}〜${lastDay}`;
  });
  // 2. 従業員: 希望提出
  await login("emp-a1", "/talmo/employee");
  await check("従業員: 希望シフト・休み希望を提出", async () => {
    await clickText("希望提出");
    await waitFor(`document.querySelector('[aria-label=${q(dayLabel(prefWork) + "の希望")}]')`, "希望入力欄");
    await setByLabel(`${dayLabel(prefWork)}の希望`, "work");
    await sleep(150);
    await setByLabel(`${dayLabel(prefWork)}の開始時刻`, "10:00");
    await setByLabel(`${dayLabel(prefWork)}の終了時刻`, "18:00");
    await setByLabel(`${dayLabel(prefOff)}の希望`, "off");
    if (!(await ev<boolean>(bodyHas("未保存の変更があります")))) throw new Error("未保存表示が出ない");
    await shot("employee-pref-unsaved");
    await clickText("提出する");
    await waitFor(bodyHas("2日分を提出しました"), "提出完了");
    await shot("employee-pref-saved");
    return "勤務希望1日+休み希望1日";
  });
  // 3. 店長: シフト作成・公開
  await login("mgr-a1", "/talmo/manager");
  await check("店長: 希望を見てシフト作成・固定勤務反映・公開", async () => {
    // 月間表示(既定)の日付セルを開くと、日別表示にその日の希望が出る
    await waitFor(`document.querySelector('[data-date=${q(prefWork)}]')`, "月間表示の日付");
    await ev(`document.querySelector('[data-date=${q(prefWork)}]').click()`);
    await waitFor(bodyHas("希望: 試験 一郎"), "従業員の希望");
    await selectOptionText("sh-emp", "試験 一郎");
    await setById("sh-date", jstToday); await setById("sh-start", "09:00"); await setById("sh-end", "18:00");
    await clickText("シフトを保存");
    await waitFor(bodyHas("シフトを保存しました"), "保存");
    await clickText("固定勤務を反映");
    await waitFor(bodyHas("固定勤務を反映しました"), "固定勤務");
    await shot("manager-shift-draft");
    await clickText("公開する");
    await waitFor(bodyHas("公開済み 第1版"), "公開");
    return "第1版";
  });
  await check("店長: 公開後の変更は理由必須で履歴に残る", async () => {
    await selectOptionText("sh-emp", "試験 一郎"); await setById("sh-date", jstToday); await setById("sh-start", "09:30"); await setById("sh-end", "18:00");
    await clickText("シフトを保存");
    await waitFor(bodyHas("失敗: 公開後の変更には理由が必要です"), "理由必須エラー");
    await setById("sh-reason", "試験: 開始時刻の調整");
    await clickText("シフトを保存");
    await waitFor(bodyHas("新しい版を公開・履歴に保存"), "変更");
    await waitFor(bodyHas("理由: 試験: 開始時刻の調整"), "履歴");
    await shot("manager-shift-change-log");
  });
  // 3b. 店長: 曜日・時間帯別の必要人数(重複の拒否・日またぎ・保存・月間表示の不足)
  await check("店長: 必要人数を曜日・時間帯で設定。重複は理由つきで保存できず、直すと保存でき、月間表示に不足が出る", async () => {
    await clickText("必要人数");
    await waitFor(`document.querySelector('[data-testid="stf-day-1"]')`, "必要人数の設定画面");
    // 月曜に時間帯を追加(既定の22:00〜翌18:00は火曜の設定と重なる → 保存前に理由が出て保存できない)
    await clickText("時間帯を追加");
    await waitFor(`document.querySelector('[data-testid="stf-problem"]')`, "重複の理由表示");
    const reason = await ev<string>(`document.querySelector('[data-testid="stf-problem"]').textContent`);
    if (!/重なっています/.test(reason) || !/月曜|火曜/.test(reason)) throw new Error(`理由の文面が想定と違う: ${reason}`);
    if (!(await ev<boolean>(`!!([...document.querySelectorAll('button')].find(b => b.textContent.includes('必要人数を保存')).disabled)`))) throw new Error("重複のまま保存できてしまう");
    await shot("manager-staffing-overlap");
    // 月曜の新しい行(最後の行)の終了を23:00にして日またぎを解消 → 理由が消えて保存できる
    await ev(`(()=>{const li=[...document.querySelectorAll('[data-testid="stf-day-1"] li')].pop(); const ins=li.querySelectorAll('input'); __h.setVal(ins[1],'23:00'); __h.setVal(ins[2],'3'); return true})()`);
    await waitFor(`!document.querySelector('[data-testid="stf-problem"]')`, "重複の解消");
    await clickText("必要人数を保存");
    await waitFor(bodyHas("必要人数を保存しました"), "必要人数の保存");
    await shot("manager-staffing-saved");
    // シフト作成タブへ戻り、月間表示で不足の日が示される(必要人数 > 配置人数)
    await clickText("シフト作成");
    await waitFor(`document.querySelector('[data-testid="shift-view-heading"]')`, "シフト表示");
    await clickText("月間");
    await waitFor(`document.querySelector('[data-testid="shift-month"] [data-shortage="1"]')`, "月間表示の不足");
    const label = await ev<string>(`document.querySelector('[data-testid="shift-month"] [data-shortage="1"]').getAttribute('aria-label')`);
    if (!/不足\d+人/.test(label)) throw new Error(`不足の表示がない: ${label}`);
    await shot("manager-month-shortage");
    await clickText("週間");
    await waitFor(`document.querySelector('[data-testid="shift-week"]')`, "週間表示");
    await shot("manager-week");
    return "重複拒否→保存→月間・週間に不足";
  });
  // 4. 従業員: シフト確認・打刻・修正申請
  await login("emp-a1", "/talmo/employee");
  await check("従業員: 公開された自分のシフトを確認", async () => {
    await clickText("シフト");
    await waitFor(bodyHas("第2版") && bodyHas(dayLabel(jstToday)), "シフト一覧");
    if (await ev<boolean>(bodyHas("試験 二郎"))) throw new Error("他人のシフトが見える");
    await shot("employee-shifts");
  });
  await check("従業員: 出勤・休憩・(同一再送)・休憩終了を打刻", async () => {
    await clickText("打刻");
    await selectOptionText("punch-store", "架空・本店");
    await clickText("出勤");
    await waitFor(`document.querySelector('[data-testid=punch-state]')?.innerText.includes('勤務中')`, "勤務中");
    // 同じ requestKey の再送を2回 → サーバー側で1件のまま
    const k = crypto.randomUUID().replace(/-/g, "");
    const send = () => fetchJson("/api/talmo/employee/punch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "break_start", requestKey: k }) });
    const a = await send(); const b = await send();
    if (a.body.duplicate !== false || b.body.duplicate !== true) throw new Error(`再送が重複登録: ${JSON.stringify([a.body.duplicate, b.body.duplicate])}`);
    await nav("/talmo/employee");
    await waitFor(`document.querySelector('[data-testid=punch-state]')?.innerText.includes('休憩中')`, "休憩中");
    await clickText("休憩終了");
    await waitFor(`document.querySelector('[data-testid=punch-state]')?.innerText.includes('勤務中')`, "勤務中(休憩後)");
    const n = await ev<number>(`document.querySelectorAll('ul li').length`);
    await shot("employee-punch");
    return `再送は重複せず(duplicate=true) / 画面の行数${n}`;
  });
  await check("従業員: 退勤の打刻漏れを理由付きで修正申請", async () => {
    await clickText("修正申請");
    await selectOptionText("fix-store", "架空・本店");
    await setById("fix-date", jstToday); await setById("fix-in", `${jstToday}T09:00`); await setById("fix-out", `${jstToday}T18:00`); await setById("fix-break", "60");
    await clickText("申請する");
    // 理由なしはブラウザの必須入力で止まる(送信されない)
    if (await ev<boolean>(bodyHas("申請しました"))) throw new Error("理由なしで申請できた");
    await setById("fix-reason", "退勤の押し忘れ(試験データ)");
    await clickText("申請する");
    await waitFor(bodyHas("申請しました(確認待ち)"), "申請完了");
    await waitFor(bodyHas("確認待ち") && bodyHas("退勤の押し忘れ(試験データ)"), "履歴");
    await shot("employee-correction");
  });
  // 5. 店長: 差分確認・承認・締め
  await login("mgr-a1", "/talmo/manager");
  await check("店長: 打刻漏れ・修正申請を確認待ちとして確認", async () => {
    await clickText("勤怠確認");
    await waitFor(bodyHas("退勤の打刻漏れ") && bodyHas("修正申請の確認待ち"), "確認待ちバッジ");
    await shot("manager-attendance-review");
    await clickText("勤怠締め");
    await waitFor(bodyHas("要確認 1件"), "締め不可");
    const disabled = await ev<boolean>(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('この期間の勤怠を締める')).disabled`);
    if (!disabled) throw new Error("確認待ちがあるのに締められる");
    return "確認待ちの間は締め不可";
  });
  await check("店長: 修正申請を承認", async () => {
    await clickText("修正申請");
    await waitFor(bodyHas("退勤の押し忘れ(試験データ)"), "申請カード");
    await shot("manager-corrections");
    await clickText("承認");
    await waitFor(bodyHas("承認しました"), "承認");
  });
  await check("店長: 対象期間の勤怠を締める", async () => {
    await clickText("勤怠締め");
    await waitFor(bodyHas("締められます"), "締め可能");
    if (KEYBOARD) {
      // キーボードだけで操作: ボタンへフォーカス→Enter
      await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('この期間の勤怠を締める')).focus()`);
      for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined });
    } else {
      await clickText("この期間の勤怠を締める");
    }
    await waitFor(bodyHas("勤怠を締めました") || bodyHas("締め済み"), "締め完了");
    await shot("manager-closed");
  });
  if (KEYBOARD) {
    await check("店長: Tabキーだけで主要操作へ到達できる", async () => {
      await nav("/talmo/manager");
      await waitFor(bodyHas("架空・本店"), "店長画面");
      const seen = new Set<string>();
      for (let i = 0; i < 40; i++) {
        for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        const d = await ev<string>(`(()=>{const e=document.activeElement; return (e.getAttribute('aria-label')||e.id||e.textContent||e.tagName).trim().slice(0,30)})()`);
        seen.add(d);
      }
      // WAI-ARIAのタブは「選択中のタブだけがTab順に入り、他のタブは矢印キーで移動」する
      const need = ["mgr-store", "mgr-period", "np-start", "np-end", "期間を作成", "trigger-shift", "sh-emp", "シフトを保存"];
      const miss = need.filter((n) => ![...seen].some((s) => s.includes(n)));
      if (miss.length) throw new Error(`Tab順で到達できない: ${miss.join(",")} / 到達:${[...seen].join("|")}`);
      await ev(`[...document.querySelectorAll('[role=tab]')].find(t=>t.textContent.includes('シフト作成')).focus()`);
      for (const [key, label] of [["ArrowRight", "勤怠確認"], ["ArrowRight", "修正申請"], ["ArrowRight", "勤怠締め"], ["ArrowLeft", "修正申請"]] as const) {
        for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: key === "ArrowRight" ? 39 : 37 });
        await sleep(200);
        const active = await ev<string>(`document.activeElement.textContent.trim()`);
        const selected = await ev<string>(`document.activeElement.getAttribute('aria-selected')`);
        if (!active.includes(label) || selected !== "true") throw new Error(`矢印キーでタブが移動しない: ${key} → ${active}`);
      }
      return `Tab到達${seen.size}要素 / 矢印キーで4タブ間を移動・切替`;
    });
  }
  // 6. 給与担当
  await login("pay-a", "/talmo/payroll");
  await check("給与担当: 計算ルール(週起算日・法定休日・丸め)と休日の指定を確認・設定できる", async () => {
    await setById("pay-month", month);
    await waitFor(`document.querySelector('[data-testid=rule-status]')`, "計算ルールの状態");
    await waitFor(bodyHas("設定済み"), "設定済み表示");
    const sum = await ev<string>(`document.querySelector('[data-testid=rule-summary]').innerText`);
    for (const t of ["基本賃金=時給×全実働時間", "週40時間超", "50%", "35%", "四捨五入"]) if (!sum.includes(t)) throw new Error(`計算ルールの説明に「${t}」が無い`);
    const sel = (id: string) => ev<string>(`document.getElementById(${q(id)}).value`);
    if ((await sel("rule-week")) !== "1" || (await sel("rule-holiday")) !== "weekday" || (await sel("rule-holiday-wd")) !== "0") throw new Error("保存済みの週起算日・法定休日が画面に出ない");
    await shot("payroll-rules");
    // 休日の個別指定(所定休日)を保存→一覧→取り消し。給与対象日と重ならない月末付近の日付を使う
    const holDate = `${month}-28`;
    await setById("hol-date", holDate);
    await selectOptionText("hol-kind", "所定休日");
    await clickText("この日を指定する");
    await waitFor(`document.querySelector('[data-testid=holiday-list]').innerText.includes(${q(holDate)}) && document.querySelector('[data-testid=holiday-list]').innerText.includes('所定休日')`, "休日の一覧");
    await clickText("取り消す");
    await waitFor(`document.querySelector('[data-testid=holiday-list]').innerText.includes('個別の指定はありません')`, "休日の取り消し");
    // 丸め・週起算日を画面から保存できる(同じ値で再保存)
    await clickText("計算ルールを保存");
    await waitFor(bodyHas("計算ルールを保存しました"), "計算ルール保存");
    return "週=月曜 / 法定休日=日曜 / 四捨五入・月内合算 / 所定休日の指定と取消";
  });
  await check("給与担当: 未設定の控除が要確認として数えられる", async () => {
    await clickText("条件・控除");
    await waitFor(`document.querySelector('[data-testid=unset-count]')`, "未設定件数");
    const n = await ev<string>(`document.querySelector('[data-testid=unset-count]').innerText`);
    if (Number(n) < 1) throw new Error("未設定が0件");
    await shot("payroll-setup-unset");
    return `未設定${n}件`;
  });
  await check("給与担当: 4名の給与条件と控除を承認(未設定→確認済み0円/適用なし/金額)", async () => {
    await setupEmployee("試験 一郎", { type: "hourly", amount: "1200", commute: "3000" }, { 所得税: { state: "amount", amount: "1200" }, 住民税: { state: "confirmed_zero" } });
    await setupEmployee("試験 二郎", { type: "hourly", amount: "1100", commute: "0" }, { 健康保険料: { state: "confirmed_zero" }, 厚生年金保険料: { state: "confirmed_zero" }, 雇用保険料: { state: "not_applicable" }, 所得税: { state: "confirmed_zero" }, 住民税: { state: "not_applicable" } });
    await setupEmployee("試験 三郎", { type: "monthly", amount: "250000", commute: "10000", fixedOvertime: "30000", overtimeTarget: "35000" }, { 所得税: { state: "amount", amount: "5000" }, 住民税: { state: "confirmed_zero" } });
    await setupEmployee("試験 四郎", { type: "hourly", amount: "1000", commute: "0" }, { 所得税: { state: "confirmed_zero" }, 住民税: { state: "confirmed_zero" } });
    const n = await ev<string>(`document.querySelector('[data-testid=unset-count]').innerText`);
    if (n !== "0") throw new Error(`未設定が残る: ${n}`);
    await shot("payroll-setup-done");
    return "未設定0件";
  });
  let screen = { count: "", total: "", net: "", transfer: "" };
  await check("給与担当: 承認済み勤怠で計算→要確認なし→確定", async () => {
    await clickText("給与計算");
    await clickText("計算する(下書き)");
    await waitFor(bodyHas("計算しました(下書き・未確定)"), "計算");
    await waitFor(bodyHas("要確認なし"), "要確認なし");
    const rd = () => ev<typeof screen>(`(()=>{const t=id=>document.querySelector('[data-testid='+id+']').innerText.trim(); return {count:t('sum-count'),total:t('sum-total'),net:t('sum-net'),transfer:t('sum-transfer')}})()`);
    screen = await rd();
    await shot("payroll-draft");
    // 試験一郎: 1日8h(9:00-18:00,休憩60分)=基本賃金9,600円+通勤3,000円。試験日が法定休日(日曜)なら休日割増35%(3,360円)が加わる
    if (!(await ev<boolean>(`[...document.querySelectorAll('[data-testid=run-line]')].some(l=>l.innerText.includes('試験 一郎') && l.innerText.includes(${q(ICHIRO_TOTAL)}))`))) throw new Error(`試験一郎の総支給が${ICHIRO_TOTAL}でない`);
    // 試験三郎(月給250,000円・固定残業代30,000円・承認済み時間外実績額35,000円・通勤10,000円): 総支給295,000円、内訳に超過5,000円
    const saburo = await ev<string>(`(()=>{const l=[...document.querySelectorAll('[data-testid=run-line]')].find(l=>l.innerText.includes('試験 三郎')); l.querySelector('details').open=true; return l.innerText;})()`);
    for (const t of ["295,000円", "固定残業代(固定分)", "30,000円", "固定残業代 超過分", "5,000円", "35,000円"]) if (!saburo.includes(t)) throw new Error(`試験三郎の支給内訳に「${t}」が無い: ${saburo}`);
    await shot("payroll-breakdown");
    await clickText("この内容で確定する");
    await waitFor(bodyHas("確定しました"), "確定");
    const after = await rd();
    if (JSON.stringify(after) !== JSON.stringify(screen)) throw new Error(`確定前後で画面の数値が違う ${JSON.stringify([screen, after])}`);
    await shot("payroll-finalized");
    return `件数${screen.count} 総支給${screen.total} 差引${screen.net}`;
  });
  await check("給与担当: 同一確定版から明細ZIP・振込一覧・CSVを出力し件数・金額が画面と一致", async () => {
    await clickText("出力");
    await waitFor(`document.querySelector('[data-testid=transfer-total]')`, "振込一覧");
    await shot("payroll-output");
    const runId = await ev<string>(`document.getElementById('out-run').value`);
    const zipRes = await fetchBin(`/api/talmo/payroll/payslip-zip?id=${runId}`);
    const csvRes = await fetchBin(`/api/talmo/payroll/transfer-csv?id=${runId}`);
    if (zipRes.status !== 200 || csvRes.status !== 200) throw new Error(`出力失敗 ${zipRes.status}/${csvRes.status}`);
    const zip = await JSZip.loadAsync(zipRes.buf);
    const files = Object.keys(zip.files);
    const yenNum = (s: string) => Number(s.replace(/[^\d-]/g, ""));
    if (files.length !== Number(screen.count)) throw new Error(`ZIPの件数${files.length}≠画面${screen.count}`);
    const csvLines = csvRes.buf.toString("utf8").replace(/^﻿/, "").trim().split("\r\n");
    const csvRows = csvLines.slice(1);
    // 列の位置は出力形式(口座スナップショットの有無)で変わるため、見出しの「振込額」から探す
    const amountCol = csvLines[0].replace(/^"|"$/g, "").split('","').indexOf("振込額");
    if (amountCol < 0) throw new Error("CSVに振込額の列がありません");
    const csvTotal = csvRows.reduce((s, r) => s + Number(r.replace(/^"|"$/g, "").split('","')[amountCol]), 0);
    const tlText = await ev<string>(`document.querySelector('[data-testid=transfer-total]').innerText`);
    const tlTotal = yenNum(tlText.split("合計")[1]);
    const screenTransfer = yenNum(screen.transfer.split("/")[1]);
    if (csvTotal !== tlTotal || tlTotal !== screenTransfer) throw new Error(`振込合計が不一致 csv=${csvTotal} 一覧=${tlTotal} 画面=${screenTransfer}`);
    if (csvRows.length !== Number(screen.transfer.split("件")[0])) throw new Error("振込件数が不一致");
    // 明細PDF(試験三郎): 固定残業代の内訳と総支給・差引が画面と同じ
    const saburoFile = files.find((f) => f.includes("試験 三郎"))!;
    const pdfPath = path.join(OUT, "output-payslip-saburo.pdf");
    fs.writeFileSync(pdfPath, await zip.files[saburoFile].async("nodebuffer"));
    const pdfTxt = execFileSync("pdftotext", ["-layout", pdfPath, "-"], { encoding: "utf8" });
    for (const t of ["固定残業代(固定分)", "固定残業代 超過分", "295,000円", "290,000円"]) if (!pdfTxt.includes(t)) throw new Error(`試験三郎の明細PDFに「${t}」が無い`);
    fs.writeFileSync(path.join(OUT, "output-payslips.zip"), zipRes.buf);
    fs.writeFileSync(path.join(OUT, "output-transfer.csv"), csvRes.buf);
    return `ZIP${files.length}件 / 振込${csvRows.length}件 ${csvTotal.toLocaleString()}円(画面・一覧・CSV一致)`;
  });
  // 7. 従業員: 確定済み明細
  await login("emp-a1", "/talmo/employee");
  await check("従業員: 本人の確定済み明細だけを参照", async () => {
    await clickText("給与明細");
    await waitFor(bodyHas("確定") && bodyHas(ICHIRO_TOTAL), "明細");
    if (await ev<boolean>(bodyHas("試験 二郎"))) throw new Error("他人の明細が見える");
    const link = await ev<string>(`document.querySelector('a[href*=payslip-pdf]').getAttribute('href')`);
    const pdf = await fetchBin(link);
    if (pdf.status !== 200 || pdf.buf.subarray(0, 5).toString() !== "%PDF-") throw new Error("PDFが取得できない");
    fs.writeFileSync(path.join(OUT, "output-employee-payslip.pdf"), pdf.buf);
    await shot("employee-payslip");
    const other = await fetchBin(link.replace(/id=.*/, "id=not-my-line"));
    if (other.status !== 404) throw new Error(`他人/不明の明細が404でない: ${other.status}`);
    return "PDF取得OK / 他人の明細は404";
  });
  await check("従業員: 権限外のAPI・旧管理画面は拒否/遷移", async () => {
    const a = await fetchJson(`/api/talmo/payroll/runs?month=${month}`);
    const b = await fetchJson("/api/talmo/manager/stores");
    const c = await fetchJson("/api/payroll");
    if (a.status !== 403 || b.status !== 403 || c.status !== 403) throw new Error(`403でない: ${[a.status, b.status, c.status]}`);
    await nav("/dashboard");
    await waitFor(`location.pathname === '/talmo/employee'`, "旧画面から従業員画面へ戻る");
    return "403 x3 / /dashboard→/talmo/employee";
  });

  // 2段階認証(従業員は任意): 画面から設定 → QR(画面内で生成)→ TOTP確認 → 回復コード(一度だけ表示)→ 次のログインでは確認が必要
  await login("emp-a1", "/talmo/employee");
  await check("従業員: 2段階認証を画面から有効化(パスワード再確認→QR→TOTP確認→回復コード)し、次回ログインで確認を求められる", async () => {
    await nav("/account/two-factor");
    await waitFor(bodyHas("2段階認証を設定する"), "設定ページ");
    await shot("two-factor-intro");
    await clickText("2段階認証を設定する");
    await setById("tf-password", PASSWORD);
    await clickText("次へ(QRコードを表示)");
    await waitFor(`document.querySelector('svg[role=img], [data-testid=totp-qr] svg')`, "QRコード(画面内で生成)");
    await shot("two-factor-qr");
    await ev(`document.querySelectorAll("details").forEach((d) => { d.open = true; })`); // 手入力用の秘密は折りたたみの中
    await sleep(300);
    const secret = await ev<string>(`(document.body.innerText.replace(/\\s+/g,'').match(/[A-Z2-7]{32}/)||[''])[0]`);
    if (!secret) throw new Error("手入力用の秘密が画面にない");
    const external = await ev<number>(`[...document.querySelectorAll('img,script,link,iframe')].filter(e=>{const u=e.src||e.href||'';return u && !u.startsWith(location.origin) && !u.startsWith('data:') && !u.startsWith('blob:')}).length`);
    if (external) throw new Error("外部リソースを読み込んでいる");
    await setById("tf-confirm", totp(base32Decode(secret), Date.now()));
    await clickText("確認して有効にする");
    await waitFor(bodyHas("回復コードを保管してください"), "回復コードの表示");
    const codes = await ev<string[]>(`document.body.innerText.match(/[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}/g) || []`);
    if (new Set(codes).size !== 10) throw new Error(`回復コードが10個でない: ${codes.length}`);
    await shot("two-factor-recovery");
    const m = await ev<{ s: number; i: number }>("({s: document.documentElement.scrollWidth, i: window.innerWidth})");
    if (m.s > m.i) throw new Error(`横スクロール ${m.s}>${m.i}`);
    TOTP_KEYS["emp-a1"] = secret;
    return "QRは画面内で生成・外部リソースなし / 回復コード10個 / 横スクロールなし";
  });
  await login("emp-a1", "/talmo/employee"); // 有効化後は、パスワードの後に確認画面を経由してログインできる
  await check("従業員: 2FA有効後のログインは確認画面を経由する", async () => "TOTP確認後に従業員画面へ");

  // 画面幅の最終確認(主要ページを開いて横スクロール判定)
  for (const [who, id, landing] of [["employee", "emp-a1", "/talmo/employee"], ["manager", "mgr-a1", "/talmo/manager"], ["payroll", "pay-a", "/talmo/payroll"]] as const) {
    await login(id, landing);
    await check(`画面幅確認: ${who}`, async () => {
      for (const t of await ev<string[]>(`[...document.querySelectorAll('[role=tab]')].map(t=>t.textContent.trim())`)) {
        await clickText(t);
        await sleep(400);
        const m = await ev<{ s: number; i: number }>("({s: document.documentElement.scrollWidth, i: window.innerWidth})");
        if (m.s > m.i) throw new Error(`${t}タブで横スクロール ${m.s}>${m.i}`);
      }
      await shot(`final-${who}`);
    });
  }
}

main()
  .then(() => 0, (e) => { console.error("失敗:", e instanceof Error ? e.message : e); return 1; })
  .then(async (code) => {
    fs.writeFileSync(path.join(OUT, "result.json"), JSON.stringify({ viewport: `${W}x${H}`, date: jstToday, code, steps: log }, null, 2));
    const failed = log.filter((l) => !l.ok).length;
    console.log(`== ${W}x${H}: ${log.length - failed}/${log.length} 合格 ==`);
    await teardown();
    process.exit(code || failed ? 1 : 0);
  });
