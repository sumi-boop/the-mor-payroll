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
import { signQrToken } from "../src/lib/talmo/punchQr";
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
/** QR署名鍵(この実行だけの乱数。サーバーとこの試験で共有する) */
const E2E_QR_SECRET = crypto.randomBytes(32).toString("hex");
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
let submissionStoreId = "";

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
  btn(root, text) { return [...root.querySelectorAll('button,a,[role=tab]')].find(b => b.getClientRects().length && b.textContent.trim().includes(text) && !b.disabled && b.getAttribute('aria-disabled') !== 'true'); },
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
/** スマホ幅では個人ページは下部ナビ。各幅で同じラベルから開く */
const MOBILE = W < 768;
const SIDEBAR = W >= 1024;
const NAV_ID: Record<string, string> = { ホーム: "home", シフト: "shifts", 打刻: "punch" };
const MORE_ID: Record<string, string> = { 希望提出: "prefs", 修正申請: "fix", 給与明細: "slips", "個人情報・振込口座": "private" };
async function clickTestId(id: string) {
  await waitFor(`document.querySelector('[data-testid=${id}]')`, `[data-testid=${id}]`);
  await ev(`(()=>{const b=document.querySelector('[data-testid=${id}]'); b.scrollIntoView({block:'center'}); b.click(); return true;})()`);
  await sleep(250);
}
async function managementTab(label: string) {
  const list = `document.querySelector('[aria-label="管理メニュー"]')`;
  const toggle = "document.querySelector('[data-testid=management-menu-toggle]')";
  await waitFor(`${list}?.hidden`, "管理メニューが閉じている");
  await clickTestId("management-menu-toggle");
  await waitFor(`${list} && !${list}.hidden`, "管理メニューが開く");
  if (!(await ev<boolean>(`(() => {
    const panel = ${list}.getBoundingClientRect();
    const button = ${toggle}.getBoundingClientRect();
    const main = document.querySelector("main");
    const heading = main.querySelector("h1").getBoundingClientRect();
    const mainLeft = main.getBoundingClientRect().left + parseFloat(getComputedStyle(main).paddingLeft);
    const aligned = ${SIDEBAR}
      ? panel.right < heading.left && Math.abs(button.left - parseFloat(getComputedStyle(main).paddingLeft)) <= 1
      : ${MOBILE}
        ? Math.abs(button.left - mainLeft) <= 1
        : Math.abs(button.left - heading.left) <= 1;
    return aligned && Math.abs(panel.left - button.left) <= 1 && panel.right <= innerWidth;
  })()`))) throw new Error("管理メニューが画面の左端に揃っていない");
  await ev(`[...${list}.querySelectorAll('[role=tab]')].find(tab => tab.textContent.trim() === ${q(label)}).click()`);
  await waitFor(`${list}.hidden && document.querySelector('[data-testid=management-active-menu]').textContent.trim() === ${q(label)}`, "メニューが閉じて機能が切り替わる");
}

async function empTab(label: string) {
  if (!MOBILE) return clickText(label);
  if (NAV_ID[label]) return clickTestId(`bottom-nav-${NAV_ID[label]}`);
  await clickTestId("bottom-nav-more");
  await clickTestId(`more-${MORE_ID[label]}`);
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
async function login(loginId: string, landing: string, rememberDevice = false) {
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
    if (rememberDevice) {
      const initiallyChecked = await ev<boolean>("document.querySelector('[name=remember-device]').checked");
      if (initiallyChecked) throw new Error("端末保持が初期状態で選択されている");
      await ev("document.querySelector('[name=remember-device]').click()");
    }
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
  const serverEnv = <NodeJS.ProcessEnv><unknown>{
    ...serverBase,
    TALMO_SCHEDULER_SECRET: crypto.randomBytes(32).toString("hex"),
    TALMO_PUNCH_QR_SECRET: E2E_QR_SECRET,
    TALMO_PUBLIC_BASE_URL: "https://talmo.example.test",
    TALMO_EMAIL_PROVIDER: "",
    // 契約制限は未設定だと有効(fail closed)。この試験の架空法人は契約を持たないので、試験サーバーだけ制限を明示的に外す(アプリの既定は変えない。制限そのものは tests/billing で検証)
    TALMO_ENFORCE_SUBSCRIPTION: "false",
  };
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
  await check("店長: 期間を作らなくても、今日の日付のシフト表が開く(期間の作成・選択の入力欄は無い)", async () => {
    await waitFor(bodyHas("シフト表"), "シフト作成画面");
    if (await ev<boolean>("!!document.getElementById('mgr-period') || !!document.getElementById('np-start') || document.body.innerText.includes('期間を追加')")) throw new Error("シフト期間の選択・追加の画面が残っている");
    await waitFor("document.getElementById('shift-jump-date')", "日付を指定して開く入力欄");
    submissionStoreId = await ev("document.getElementById('mgr-store').value");
    return `${first}〜${lastDay}`;
  });
  const configureHours = async (mode: "within" | "fixed", opening: string, closing: string) => {
    await managementTab("営業時間と提出ルール");
    await clickText("営業時間と提出ルールを設定");
    await setById("ph-mode", mode);
    await setById("ph-open", opening);
    await setById("ph-close", closing);
    await clickText("店舗のルールを保存");
    await waitFor(`!document.getElementById('ph-mode') && ${bodyHas("店舗の勤務希望ルールを保存しました")}`, "店舗ルールの保存");
  };
  const submitWork = (startTime: string, endTime: string) => fetchJson("/api/talmo/employee/preferences", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ storeId: submissionStoreId, items: [{ date: prefWork, kind: "work", startTime, endTime }] }),
  });
  await check("勤務希望時間を店舗ごとに固定・範囲指定できる", async () => {
    await configureHours("fixed", "08:00", "22:00");
    await login("emp-a1", "/talmo/employee");
    await nav("/talmo/employee?tab=prefs");
    await waitFor("document.querySelector('[data-testid=employee-preference-hours]')?.textContent.includes('08:00〜22:00')", "固定時刻の表示");
    await ev(`document.querySelector('[data-pref-date=${q(prefWork)}]').click()`);
    await setById("pref-kind", "work");
    await waitFor("document.getElementById('pref-start')?.readOnly && document.getElementById('pref-start').value === '08:00' && document.getElementById('pref-end')?.value === '22:00'", "開始・終了の固定");
    const fixed = await submitWork("09:00", "22:00");
    if (fixed.status !== 400 || !String(fixed.body.error).includes("固定されています")) throw new Error("固定時刻から外れた希望を拒否できない");
    const exact = await submitWork("08:00", "22:00");
    if (exact.status !== 200) throw new Error("固定時刻の希望を保存できない");
    await clickText("提出する");
    await waitFor(bodyHas("提出しました"), "固定時刻で画面から提出");
    await shot("employee-fixed-hours");
    await login("mgr-a1", "/talmo/manager");
    await configureHours("within", "10:00", "22:00");
    await login("emp-a1", "/talmo/employee");
    const outside = await submitWork("08:00", "22:00");
    if (outside.status !== 400 || !String(outside.body.error).includes("範囲")) throw new Error("営業時間外の希望を拒否できない");
    return "固定時刻のみ受理 / 営業時間外は拒否";
  });
  // 2. 従業員: 希望提出
  await nav("/talmo/employee");
  await check("従業員: ホームが既定。今日の日付・打刻状況・QR案内・近道・未登録(状態だけ)を表示し、画面幅に合ったナビが出る", async () => {
    await waitFor(`document.querySelector('[data-testid=employee-home]')`, "ホーム");
    await waitFor("document.querySelector('h1')?.textContent === '個人ページ'", "個人ページの見出し");
    await waitFor(`document.querySelector('[data-testid=home-punch-state]')`, "打刻状況");
    if (!(await ev<boolean>(`document.querySelector('[data-testid=home-date]').innerText.includes(${q(`${Number(jstToday.slice(5, 7))}月${Number(jstToday.slice(8, 10))}日`)})`))) throw new Error("今日の日付が出ない");
    for (const t of ["標準カメラ", "シフトを見る", "希望を出す"]) if (!(await ev<boolean>(bodyHas(t)))) throw new Error(`ホームに「${t}」がない`);
    // 未登録の項目: 本人の保存済み完了状況(DB)と一致する項目だけが「未登録」として並ぶ
    await waitFor(`document.querySelector('[data-testid=home-profile]')`, "個人情報の入力状況");
    const c = (await adminDb!.query<{ completeness: number }>(`SELECT p.completeness FROM employee_private_profiles p JOIN users u ON u."employeeId" = p."employeeId" WHERE u."loginId" = 'emp-a1'`)).rows[0]?.completeness ?? 0;
    const want = [["identity", 1], ["station", 4], ["bank", 16]].filter(([, bit]) => !((c as number) & (bit as number))).map(([k]) => k as string);
    const got = await ev<string[]>(`[...document.querySelectorAll('[data-testid^=home-missing-]')].map(e=>e.getAttribute('data-testid').slice('home-missing-'.length))`);
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`未登録の項目が保存状況と違う: 画面=${got} / 期待=${want}`);
    if (want.length === 0 && !(await ev<boolean>(`!!document.querySelector('[data-testid=home-profile-complete]')`))) throw new Error("すべて登録済みの表示がない");
    // 画面に値(口座番号・住所など)が出ない: 状態の語だけ
    if (await ev<boolean>(`!!document.querySelector('[data-testid=home-profile] input')`)) throw new Error("ホームに入力欄がある");
    if (MOBILE) {
      if (!(await ev<boolean>(`!!document.querySelector('nav[aria-label=メインメニュー]') && document.querySelectorAll('nav[aria-label=メインメニュー] button').length === 4`))) throw new Error("下部ナビ(4項目)がない");
      if (await ev<boolean>(`!!document.querySelector('[role=tablist]')`)) throw new Error("スマホ幅に上部タブが出ている");
      const nav = await ev<{ pos: string; bottom: number; vh: number }>(`(()=>{const n=document.querySelector('nav[aria-label=メインメニュー]'); const r=n.getBoundingClientRect(); return {pos:getComputedStyle(n).position, bottom:Math.round(r.bottom), vh:window.innerHeight};})()`);
      if (nav.pos !== "fixed" || nav.bottom !== nav.vh) throw new Error(`下部ナビが画面下に固定されていない: ${JSON.stringify(nav)}`);
      if (await ev<boolean>(`document.querySelector('[data-testid=bottom-nav-home]').getAttribute('aria-current') !== 'page'`)) throw new Error("ホームが現在地になっていない");
      // その他 → 階層: 戻る・各画面への入口・ホーム画面追加の案内
      await clickTestId("bottom-nav-more");
      for (const id of ["more-prefs", "more-fix", "more-slips", "more-private"]) await waitFor(`document.querySelector('[data-testid=${id}]')`, id);
      await waitFor(`document.querySelector('[data-testid=add-to-home-guide]')`, "ホーム画面に追加の案内");
      if (!(await ev<boolean>(bodyHas("共有ボタン")))) throw new Error("iPhoneの手順がない");
      await shot("employee-more-mobile");
      await clickTestId("more-private");
      await waitFor(`location.search.includes('tab=private')`, "URLに ?tab=private");
      await waitFor(`document.getElementById('pp-name')`, "個人情報フォーム");
      await clickText("その他に戻る");
      await waitFor(`document.querySelector('[data-testid=more-prefs]')`, "その他へ戻る");
      await clickTestId("bottom-nav-home");
    } else {
      if (!(await ev<boolean>(`document.querySelector('[role=tablist]')?.querySelector('[role=tab]')?.textContent.trim() === 'ホーム'`))) throw new Error("PC幅の先頭タブがホームでない");
      if (await ev<boolean>(`!!document.querySelector('nav[aria-label=メインメニュー]')`)) throw new Error("PC幅に下部ナビが出ている");
      if (SIDEBAR && !(await ev<boolean>(`(() => {
        const list = document.querySelector('[role=tablist]');
        const heading = document.querySelector('main h1');
        return list.getAttribute('aria-orientation') === 'vertical' &&
          list.getBoundingClientRect().right < heading.getBoundingClientRect().left;
      })()`))) throw new Error("個人ページのタブが左側に並んでいない");
    }
    await shot("employee-home");
    await waitFor("document.querySelector('[data-testid=home-month-hours]') && document.querySelector('[data-testid=home-month-days]') && document.querySelector('[data-testid=home-wage-value]')", "当月の実績と本人の時給");
    await ev("document.querySelector('[data-testid=home-month]').scrollIntoView({ block: 'start', behavior: 'instant' })");
    await shot("employee-month-summary");
    await clickTestId("home-password-send");
    await waitFor("document.querySelector('[data-testid=home-password-result]')?.textContent.includes('認証用のメールアドレスが登録されていない')", "認証用メールが未登録の案内");
    await shot("employee-password-request");
    // 未登録の行をタップすると、該当フォームの入力欄へ移る(口座→金融機関コード)
    if (want.includes("bank")) {
      await clickTestId("home-missing-bank");
      await waitFor(`location.search.includes('tab=private') && document.activeElement && document.activeElement.id === 'pp-bcode'`, "口座の入力欄へ移動");
      if (await ev<boolean>("!!document.getElementById('pp-phone') || ![...document.querySelectorAll('label')].some(e => e.htmlFor === 'pp-bcode' && e.textContent.includes('※'))")) throw new Error("電話欄または必須表示が想定と異なる");
      await shot("employee-home-to-bank-form");
    }
    // ?tab= の直接指定(お知らせ等のリンク)は従来どおり。未知の値はホーム
    await nav("/talmo/employee?tab=prefs");
    await waitFor(`document.querySelector('[data-testid=pref-panel]') || document.body.innerText.includes('所属している店舗がありません')`, "?tab=prefs");
    await nav("/talmo/employee?tab=unknown");
    await waitFor(`document.querySelector('[data-testid=employee-home]')`, "未知のtabはホーム");
    const stored = await ev<number>(`localStorage.length + sessionStorage.length`);
    if (stored !== 0) throw new Error(`ブラウザーの永続・セッション保存に値がある: ${stored}`);
    return `ホーム既定 / ${MOBILE ? "下部ナビ4項目 / その他の階層" : SIDEBAR ? "左側のタブ" : "上部タブ"} / 未登録→フォーム`;
  });
  await check("ホーム画面追加: manifest(standalone)・アイコンは未ログインでも取得でき、サービスワーカーは無い", async () => {
    await cdp.send("Network.clearBrowserCookies"); // 未ログインの状態で確認する
    await nav("/login");
    const m = await fetchJson("/manifest.webmanifest");
    if (m.status !== 200 || m.body.display !== "standalone" || m.body.start_url !== "/talmo/employee") throw new Error(`manifestが想定と違う: ${JSON.stringify(m)}`);
    const icon = await fetchBin("/pwa-icon/192");
    if (icon.status !== 200 || !icon.type.startsWith("image/png") || icon.buf.subarray(1, 4).toString() !== "PNG") throw new Error(`アイコンがPNGでない: ${icon.status} ${icon.type}`);
    const apple = await fetchBin("/pwa-icon/180");
    if (apple.status !== 200) throw new Error("apple-touch-icon が取得できない");
    if ((await fetchBin("/pwa-icon/999")).status !== 404) throw new Error("未対応サイズが404でない");
    const link = await ev<string>(`[...document.querySelectorAll('link[rel=manifest],link[rel=apple-touch-icon]')].map(l=>l.rel).sort().join(',')`);
    if (link !== "apple-touch-icon,manifest") throw new Error(`head のリンクが足りない: ${link}`);
    const sw = await ev<number>(`navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then(r=>r.length) : 0`);
    if (sw !== 0) throw new Error("サービスワーカーが登録されている");
    // 業務のAPI・画面は未ログインのままなので拒否される(公開は manifest とアイコンだけ)
    if ((await fetchJson("/api/talmo/employee/private-profile/status")).status !== 401) throw new Error("状態APIが未ログインで拒否されない");
    return "manifest 200 standalone / icon 192・180 PNG / SWなし / 状態APIは401";
  });
  await login("emp-a1", "/talmo/employee");
  await check("従業員: 希望シフト・休み希望を提出", async () => {
    await empTab("希望提出");
    // 月カレンダーの日付をタップすると、その日の入力欄(勤務先・希望の種類・開始/終了)が開く
    await waitFor(`document.querySelector('[data-pref-date=${q(prefWork)}]')`, "希望カレンダーの日付");
    if (await ev<boolean>("!!document.querySelector('[data-testid=pref-submit-bar]')")) throw new Error("未編集のカレンダーに提出バーが重なっている");
    await ev(`document.querySelector('[data-pref-date=${q(prefWork)}]').click()`);
    await waitFor(`document.querySelector('[aria-label=${q(dayLabel(prefWork) + "の希望")}]')`, "希望入力欄");
    await setByLabel(`${dayLabel(prefWork)}の希望`, "work");
    await sleep(150);
    await setByLabel(`${dayLabel(prefWork)}の開始時刻`, "10:00");
    await setByLabel(`${dayLabel(prefWork)}の終了時刻`, "18:00");
    for (const [mode, maxDays] of [["week", 7], ["half", 16], ["month", 31]] as const) {
      await clickTestId(`pref-view-${mode}`);
      await waitFor(`document.querySelector('[data-testid=pref-view-${mode}]')?.getAttribute('aria-pressed') === 'true'`, `${mode} の表示`);
      const count = await ev<number>("document.querySelectorAll('[data-pref-date]').length");
      if (count === 0 || count > maxDays) throw new Error(`${mode} の日付数が不正`);
      if (!(await ev<boolean>(`document.querySelector('[data-pref-date=${q(prefWork)}]')?.dataset.status === 'editing'`))) throw new Error(`${mode} 切替で編集中の希望が見つからない`);
      if (mode === "week") {
        await ev("document.querySelector('[data-testid=pref-view-switch]').scrollIntoView({ block: 'start', behavior: 'instant' })");
        await shot("employee-pref-week");
      }
    }
    await ev("document.querySelector('[data-testid=pref-editor]').scrollIntoView({ block: 'center', behavior: 'instant' })");
    await shot("employee-pref-work-time");
    await ev(`document.querySelector('[data-pref-date=${q(prefOff)}]').click()`);
    await waitFor(`document.querySelector('[aria-label=${q(dayLabel(prefOff) + "の希望")}]')`, "休み希望の入力欄");
    await setByLabel(`${dayLabel(prefOff)}の希望`, "off");
    await waitFor(`document.querySelector('[data-testid=pref-unsubmitted-total]')?.innerText.includes('2日分')`, "未提出の編集2日分の表示");
    await shot("employee-pref-unsaved");
    await clickText("提出する");
    await waitFor(bodyHas("2日分を提出しました"), "提出完了");
    await waitFor(
      `[${q(prefWork)}, ${q(prefOff)}].every(date => document.querySelector('[data-pref-date="' + date + '"]')?.dataset.status === 'submitted')`,
      "勤務希望と休み希望が提出済みになる"
    );
    if (await ev<boolean>("!!document.querySelector('[data-testid=pref-submit-bar]')")) throw new Error("提出後もカレンダーに提出バーが重なっている");
    await shot("employee-pref-saved");
    await ev(`window.scrollBy({ top: document.querySelector('[role=group][aria-label$="カレンダー"]').getBoundingClientRect().top - 92, behavior: 'instant' })`);
    await shot("employee-pref-calendar");
    return "勤務希望1日+休み希望1日";
  });
  // 3. 店長: シフト作成・公開
  await login("mgr-a1", "/talmo/manager");
  // スマホは月間のマス(data-date)、PCは表の日付見出し(data-grid-date)。表示されているほうを返す。スマホの初期表示は日別なので、探す前に月間へ切り替える
  const dayCell = (date: string) => `[...document.querySelectorAll('[data-date],[data-grid-date]')].find(e => e.getClientRects().length && (e.dataset.date || e.dataset.gridDate) === ${q(date)})`;
  const monthView = () => clickText("月間");
  const openBulk = () => ev(`(() => { const d = [...document.querySelectorAll('summary')].find(s => s.textContent.trim() === '一括操作').parentElement; d.open = true; return true; })()`);
  // スマホの店舗・期間は「変更」で開く。PCは常に出ている
  const openContext = async () => {
    if (!MOBILE) return;
    await ev(`(() => { const t = document.querySelector('[data-testid=manager-context-toggle]'); if (t && t.getAttribute('aria-expanded') !== 'true') t.click(); return true; })()`);
    await sleep(150);
  };
  const shiftEditor = "document.querySelector('[data-testid=shift-editor]')";
  const staffShiftAction = async (kind: "add" | "edit", name: string) => {
    // スマホの日別では、勤務のないスタッフは閉じた一覧の中にある
    await ev(`document.querySelectorAll('[data-testid=shift-idle-staff]').forEach(d => { d.open = true; })`);
    const button = `[...document.querySelectorAll('[data-testid=shift-${kind}]')].find(b => b.getClientRects().length && !b.disabled && b.getAttribute('aria-label')?.startsWith(${q(name + " ")}))`;
    await waitFor(button, `${name}の勤務`);
    await ev(`(${button}).click()`);
    await waitFor(shiftEditor, "勤務の入力画面");
  };
  const dragShift = async (name: string, edge: "start" | "end" | "middle", minutes: number) => {
    const selector = `[...document.querySelectorAll('[data-testid=shift-edit]')].find(b => b.getClientRects().length && b.getAttribute('aria-label')?.startsWith(${q(name + " ")}))`;
    await waitFor(`(${selector}) && !(${selector}).disabled`, `${name}のドラッグ可能なバー`);
    const point = await ev<{ x: number; y: number; dx: number }>(`(() => {
      const bar = ${selector};
      bar.scrollIntoView({ block: 'center', inline: 'nearest' });
      const handle = ${q(edge)} === 'middle' ? bar : bar.querySelector('[data-shift-edge=' + ${q(edge)} + ']');
      const r = handle.getBoundingClientRect();
      const band = bar.parentElement;
      const hour = parseFloat(getComputedStyle(band).backgroundSize) / 100 * band.getBoundingClientRect().width;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), dx: Math.round(hour * ${minutes} / 60) };
    })()`);
    const to = { x: point.x + point.dx, y: point.y };
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...to, button: "left", buttons: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", clickCount: 1 });
  };
  const savedShift = async (message: string) => {
    await waitFor(`!${shiftEditor} && ${bodyHas(message)}`, message);
  };
  await check("店長: 希望を見てシフト作成・固定勤務反映・公開", async () => {
    await monthView();
    await waitFor(dayCell(prefWork), "月間表示の日付");
    await ev(`${dayCell(prefWork)}.click()`);
    await waitFor(bodyHas("希望 10:00"), "従業員の希望");
    await waitFor(bodyHas("希望から自動反映"), "希望提出時にできた下書き");
    const preferenceButton = `[...document.querySelectorAll('[data-testid=shift-apply-preference]')].find(b => b.getClientRects().length && !b.disabled)`;
    await waitFor(preferenceButton, "希望バーから下書きへ反映できる");
    const preferencePoint = await ev<{ x: number; y: number }>(`(() => {
      const b = ${preferenceButton};
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, ...preferencePoint, button: "left", clickCount: 1 });
    await savedShift("希望を下書きに反映しました");
    await waitFor(`[...document.querySelectorAll('[data-testid=shift-edit]')].some(b => b.getClientRects().length && !b.disabled && b.textContent.includes('10:00') && b.textContent.includes('18:00'))`, "詳細画面を開かずに希望が割当済み");
    await staffShiftAction("edit", "試験 一郎");
    await clickText("削除", shiftEditor);
    await waitFor(`${shiftEditor}.querySelector('h2')?.textContent === '勤務を削除'`, "削除の確認");
    await clickText("削除する", shiftEditor);
    await savedShift("勤務を削除しました");
    await monthView();
    await waitFor(dayCell(jstToday), "月間表示の今日");
    await ev(`${dayCell(jstToday)}.click()`);
    if (MOBILE) {
      await staffShiftAction("add", "試験 二郎");
    } else {
      const slot = `[...document.querySelectorAll('[data-testid=shift-timeline-slot]')].find(b => b.getAttribute('aria-label')?.startsWith('試験 二郎 '))`;
      const point = await ev<{ x: number; y: number }>(`(() => {
        const b = ${slot};
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        const hours = getComputedStyle(b.parentElement).backgroundSize;
        const hour = parseFloat(hours) / 100 * b.parentElement.getBoundingClientRect().width;
        const firstHour = parseInt(document.querySelector('[data-testid=shift-timeline] [aria-hidden=true].grid').textContent.slice(0, 2), 10);
        const targetHour = 11 + 7.5 / 60; // 11:00〜11:15の枠の中央
        return { x: Math.round(r.left + (targetHour - firstHour) * hour), y: Math.round(r.top + r.height / 2) };
      })()`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
      await waitFor("document.getElementById('sh-start')?.value === '11:00'", "時間軸で選んだ開始時刻");
    }
    await setById("sh-start", "11:00"); await setById("sh-end", "15:00");
    await setById("sh-break", "0");
    await clickText("下書きを保存", shiftEditor);
    await savedShift("下書きを保存しました");
    await staffShiftAction("add", "試験 一郎");
    await setById("sh-start", "09:00"); await setById("sh-end", "18:00");
    await setById("sh-break", "45");
    await waitFor(bodyHas("休憩が最低15分不足"), "法定休憩不足の表示");
    await setById("sh-break", "60");
    await setById("sh-break-start", "13:00");
    await shot("manager-shift-editor");
    await clickText("下書きを保存", shiftEditor);
    await savedShift("下書きを保存しました");
    if (!MOBILE) {
      const dragSave = async (edge: "start" | "end" | "middle", minutes: number, time: string) => {
        await dragShift("試験 一郎", edge, minutes);
        await waitFor(`!${shiftEditor} && [...document.querySelectorAll('[data-testid=shift-edit]')].some(b => b.getClientRects().length && !b.disabled && b.getAttribute('aria-label').includes(${q(time)}))`, `${time}が詳細画面を開かず保存済み`);
        await waitFor(bodyHas("勤務時間を保存しました"), "ドラッグ後の保存");
      };
      await dragSave("middle", 30, "09:30〜18:30");
      const breakTimes = await adminDb!.query<{ breakStart: string }>(`SELECT a."plannedBreakStartTime" AS "breakStart" FROM shift_assignments a JOIN users u ON a."employeeId" = u."employeeId" WHERE u."loginId" = 'emp-a1' AND a.date = $1`, [jstToday]);
      if (breakTimes.rows[0]?.breakStart !== "13:30") throw new Error("全体の移動に休憩時刻が追従しない");
      await dragSave("start", -30, "09:00〜18:30");
      await dragSave("end", -30, "09:00〜18:00");
      await staffShiftAction("edit", "試験 一郎");
      await setById("sh-break-start", "13:00");
      await clickText("下書きを保存", shiftEditor);
      await savedShift("下書きを保存しました");
    }
    await openBulk();
    await clickText("固定勤務を反映");
    await waitFor(bodyHas("固定勤務を反映しました"), "固定勤務");
    await shot("manager-shift-draft");
    await clickText("公開する");
    await clickText("公開して通知");
    await waitFor(bodyHas("公開済み 第1版"), "公開");
    return "第1版";
  });
  await check("店長: 公開後の変更の理由は任意。入力すれば履歴に残る", async () => {
    if (MOBILE) {
      await staffShiftAction("edit", "試験 一郎");
      await setById("sh-start", "09:30");
      await setById("sh-reason", "試験: 開始時刻の調整");
      await clickText("保存して通知", shiftEditor);
    } else {
      await dragShift("試験 一郎", "start", 30);
      await waitFor(`!${shiftEditor} && document.getElementById('sh-drag-reason')`, "公開後のドラッグは表内で理由を入力");
      const reason = "document.getElementById('sh-drag-reason').form";
      await waitFor(`!${reason}.querySelector('button[type=submit]').disabled`, "理由が空でも保存できる(任意)");
      await setById("sh-drag-reason", "試験: 開始時刻の調整");
      await clickText("保存して通知", reason);
    }
    await savedShift("変更を保存し、従業員に通知しました");
    await ev(`[...document.querySelectorAll('summary')].find(s => s.textContent.trim() === '変更履歴').click()`);
    await waitFor(bodyHas("変更理由　試験: 開始時刻の調整"), "履歴");
    await clickText("期間を再公開");
    await waitFor(bodyHas("シフトを再公開"), "再公開の確認");
    await clickText("戻る", "document.querySelector('[role=dialog]')");
    await waitFor("!document.querySelector('[role=dialog]')", "再公開をキャンセル");
    await shot("manager-shift-change-log");
  });
  // 3b. 店長: 曜日・時間帯別の必要人数(重複の拒否・日またぎ・保存・月間表示の不足)
  await check("店長: 必要人数を曜日・時間帯で設定。重複は理由つきで保存できず、直すと保存でき、月間表示に不足が出る", async () => {
    await managementTab("必要人数");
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
    await managementTab("シフト作成");
    await waitFor(`document.querySelector('[data-testid="shift-view-heading"]')`, "シフト表示");
    await monthView();
    // 表示されている月間(スマホ=マス、PC=表の日付見出し)の不足の日
    const shortDay = `[...document.querySelectorAll('[data-shortage="1"]')].find(e => e.getClientRects().length)`;
    await waitFor(shortDay, "月間表示の不足");
    const label = await ev<string>(`(${shortDay}).getAttribute('aria-label')`);
    if (!/不足\d+人/.test(label)) throw new Error(`不足の表示がない: ${label}`);
    await shot("manager-month-shortage");
    await clickText("週間");
    // 表示されている週間(スマホ=一覧、PC=表)
    const weekView = `[...document.querySelectorAll('[data-testid="shift-week"],[data-testid="shift-grid"]')].find(e => e.getClientRects().length)`;
    await waitFor(`(${weekView})?.innerText.includes('試験 一郎') && (${weekView})?.innerText.includes('09:30')`, "週間表示に出勤者と時間");
    await shot("manager-week");
    return "重複拒否→保存→月間・週間に不足";
  });
  await check("店長: 勤務パターン・日別予算・持ち場を設定し、シフト表で使用できる", async () => {
    await managementTab("勤務パターン・予算");
    await clickText("パターンを追加");
    await setById("pattern-name-0", "昼番");
    await setById("pattern-start-0", "10:00");
    await setById("pattern-end-0", "16:00");
    await setById("pattern-break-0", "45");
    await setById("pattern-break-start-0", "12:00");
    await setById("planning-rate", "1500");
    await setById("planning-budget", "10000");
    await clickText("保存する", "document.querySelector('#planning-rate').form");
    await waitFor(bodyHas("勤務パターンと予算を保存しました"), "勤務パターンと予算");
    await managementTab("持ち場別の必要人数");
    await clickText("時間帯と持ち場を追加");
    await setById("pos-name-0", "キッチン");
    await setById("pos-day-0", String(new Date(`${jstToday}T00:00:00Z`).getUTCDay()));
    await clickText("持ち場別の人数を保存");
    await waitFor(bodyHas("持ち場別の必要人数を保存しました"), "持ち場別の必要人数");
    await managementTab("シフト作成");
    await monthView();
    await waitFor(dayCell(jstToday), "月間表示の日付");
    await ev(`${dayCell(jstToday)}.click()`);
    await waitFor(`${bodyHas("持ち場別の配置")} && ${bodyHas("予算 10,000円")}`, "日別の配置と予算");
    await staffShiftAction("edit", "試験 一郎");
    await setById("sh-pattern", "昼番");
    await waitFor("document.getElementById('sh-break-start')?.value === '12:00' && document.getElementById('sh-start')?.value === '10:00'", "パターンの時刻と休憩の反映");
    await selectOptionText("sh-position", "キッチン");
    await shot("manager-pattern-and-position");
    await clickText("キャンセル", shiftEditor);
    await waitFor(`!${shiftEditor}`, "編集をキャンセル");
  });
  // 4. 従業員: シフト確認・打刻・修正申請
  await login("emp-a1", "/talmo/employee");
  await check("従業員: 公開された自分のシフトを確認", async () => {
    await empTab("シフト");
    await waitFor(`(() => { const detail = document.querySelector('[data-testid=day-detail]'); return detail?.innerText.includes('自分') && detail.innerText.includes('09:30 〜 18:00'); })()`, "公開シフトの当日詳細");
    const shifts = await fetchJson(`/api/talmo/employee/team-shifts?from=${jstToday}&to=${jstToday}`);
    const mine = shifts.body.mine as { version: number }[];
    if (mine[0]?.version !== 2) throw new Error("公開後の変更が最新版でない");
    if (await ev<boolean>(bodyHas("試験 二郎"))) throw new Error("他人のシフトが見える");
    await shot("employee-shifts");
    await empTab("ホーム");
    await waitFor(`(() => { const detail = document.querySelector('[data-testid=home-today-shifts]')?.textContent; return detail?.includes('09:30') && detail.includes('18:00'); })()`, "ホームの今日の公開シフト");
    await waitFor(`document.querySelector('[data-testid=home-month-planned]')?.textContent.includes('7時間30分')`, "予定休憩を引いた当月の実働予定");
    await shot("employee-today-shift");
  });
  await check("シフト画面: 公開範囲を許可した店舗の出勤者と時間のみ表示。ホームは本人のみ", async () => {
    await login("mgr-a1", "/talmo/manager");
    const storeId = await ev<string>(`document.querySelector('#mgr-store')?.value`);
    const configured = await fetchJson("/api/talmo/shift-visibility/stores", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ storeId, visibility: "team_names" }) });
    if (configured.status !== 200) throw new Error("試験店舗の公開範囲を設定できない");
    await login("emp-a1", "/talmo/employee");
    await empTab("シフト");
    await waitFor(`(() => { const detail = document.querySelector('[data-testid=day-detail]')?.innerText; return detail?.includes('試験 二郎') && detail?.includes('11:00 〜 15:00'); })()`, "チームの氏名と出勤時間");
    await ev(`document.querySelector('[data-testid=day-detail]').scrollIntoView({ block: 'nearest', behavior: 'instant' })`);
    await shot("employee-team-shifts");
    await empTab("ホーム");
    await waitFor(`document.querySelector('[data-testid=home-today-shifts]')?.textContent.includes('09:30')`, "本人の出勤時間");
    if (await ev<boolean>(`document.querySelector('[data-testid=home-today-shifts]')?.innerText.includes('11:00')`)) throw new Error("ホームに他の従業員のシフトが見える");
  });
  await check("従業員: 直接打刻は停止(画面は案内のみ・APIは403)", async () => {
    await empTab("打刻");
    await waitFor(`document.querySelector('[data-testid=punch-qr-guide]')`, "QR打刻の案内");
    if (await ev<boolean>(`[...document.querySelectorAll('button')].some(b=>['出勤','休憩開始','休憩終了','退勤'].includes(b.textContent.trim()))`)) throw new Error("直接打刻のボタンが残っている");
    const r = await fetchJson("/api/talmo/employee/punch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "clock_in", requestKey: crypto.randomUUID().replace(/-/g, "") }) });
    if (r.status !== 403) throw new Error(`直接打刻APIが拒否されない: ${r.status}`);
    return "画面にボタンなし / API 403";
  });
  await check("従業員: QRを読み取って 出勤・休憩・(同一再送)・休憩終了を打刻", async () => {
    // 架空の表示セッションで実際の共用端末画面を検証する。実機のカメラ読取は対象外。
    const sid = `e2e${crypto.randomBytes(8).toString("hex")}`;
    const displayToken = crypto.randomBytes(32).toString("base64url");
    await adminDb!.query(
      `INSERT INTO punch_display_sessions (id, "companyId", "storeId", "issuedById", "tokenHash", "createdAt", "expiresAt")
       SELECT $1, s."companyId", s.id, (SELECT id FROM users WHERE "loginId" = 'mgr-a1'), $2, now() - interval '1 minute', now() + interval '2 hours' FROM stores s WHERE s.name = '架空・本店'`,
      [sid, crypto.createHash("sha256").update(displayToken).digest("hex")]
    );
    await nav(`/punch-display#t=${displayToken}`);
    await waitFor(`document.querySelector('[data-testid=display-qr] svg')`, "店舗端末のQRが描画される");
    const alignment = await ev<{ pageDelta: number; storeDelta: number; sizeDelta: number }>(`(() => {
      const qr = document.querySelector('[data-testid=display-qr] svg').getBoundingClientRect();
      const label = document.querySelector('[data-testid=display-store]').getBoundingClientRect();
      const center = qr.left + qr.width / 2;
      return {
        pageDelta: Math.abs(center - document.documentElement.clientWidth / 2),
        storeDelta: Math.abs(center - label.left - label.width / 2),
        sizeDelta: Math.abs(qr.width - qr.height),
      };
    })()`);
    if (Math.max(alignment.pageDelta, alignment.storeDelta, alignment.sizeDelta) >= 1) {
      throw new Error(`店舗QRの中央位置または縦横比がずれている: ${JSON.stringify(alignment)}`);
    }
    await shot("punch-display-centered");
    const store = (await adminDb!.query<{ id: string; companyId: string }>(`SELECT id, "companyId" FROM stores WHERE name = '架空・本店'`)).rows[0];
    const qr = () => signQrToken({ companyId: store.companyId, storeId: store.id, sessionId: sid }, new Date(), E2E_QR_SECRET).token;
    await nav(`/talmo/punch#t=${qr()}`);
    await waitFor(`document.querySelector('[data-testid=punch-store]')?.innerText.includes('架空・本店')`, "店舗名の確認表示");
    if ((await ev<string>(`location.hash`)) !== "") throw new Error("トークンがURLに残っている");
    await clickText("出勤");
    await waitFor(bodyHas("出勤を記録しました"), "出勤の記録");
    // 同じ requestKey の再送を2回 → サーバー側で1件のまま
    const k = crypto.randomUUID().replace(/-/g, "");
    const send = () => fetchJson("/api/talmo/employee/punch/confirm", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: qr(), type: "break_start", requestKey: k }) });
    const a = await send(); const b = await send();
    if (a.body.duplicate !== false || b.body.duplicate !== true) throw new Error(`再送が重複登録: ${JSON.stringify([a.status, a.body, b.body.duplicate])}`);
    await nav(`/talmo/punch#t=${qr()}`);
    await waitFor(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='休憩終了' && !b.disabled)`, "休憩中(休憩終了が押せる)");
    await clickText("休憩終了");
    await waitFor(bodyHas("休憩終了を記録しました"), "休憩終了の記録");
    await nav("/talmo/employee");
    await waitFor(`document.querySelector('[data-testid=home-punch-state]')?.innerText.includes('勤務中')`, "ホームに勤務中(休憩後)");
    await nav("/talmo/employee?tab=punch"); // お知らせ等のリンクと同じ ?tab= で打刻画面が開く
    await waitFor(`document.querySelector('[data-testid=punch-state]')?.innerText.includes('勤務中')`, "打刻画面にも勤務中(休憩後)");
    await shot("employee-punch");
    return "QR確認→確定 / 再送は重複せず(duplicate=true) / URLからトークンを除去";
  });
  await check("従業員: 退勤の打刻漏れを理由付きで修正申請", async () => {
    await empTab("修正申請");
    await selectOptionText("fix-store", "架空・本店");
    await setById("fix-date", jstToday); await setById("fix-in", `${jstToday}T09:00`); await setById("fix-out", `${jstToday}T18:00`); await setById("fix-break", "60");
    await clickText("申請する");
    // 理由なしはブラウザの必須入力で止まる(送信されない)
    if (await ev<boolean>(bodyHas("申請しました"))) throw new Error("理由なしで申請できた");
    await setById("fix-reason", "退勤の押し忘れ(試験データ)");
    await clickText("申請する");
    await waitFor(bodyHas("申請しました(確認待ち)"), "申請完了");
    await waitFor(`${bodyHas("確認待ち")} && ${bodyHas("退勤の押し忘れ(試験データ)")}`, "履歴");
    await shot("employee-correction");
  });
  // 5. 店長: 差分確認・承認・締め
  await login("mgr-a1", "/talmo/manager");
  await check("店長: 打刻漏れ・修正申請を確認待ちとして確認", async () => {
    await managementTab("勤怠確認");
    await waitFor(`${bodyHas("退勤の打刻漏れ")} && ${bodyHas("修正申請の確認待ち")}`, "確認待ちバッジ");
    await shot("manager-attendance-review");
    await managementTab("勤怠締め");
    await waitFor(bodyHas("要確認 1件"), "締め不可");
    const disabled = await ev<boolean>(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('この期間の勤怠を締める')).disabled`);
    if (!disabled) throw new Error("確認待ちがあるのに締められる");
    return "確認待ちの間は締め不可";
  });
  await check("店長: 修正申請を承認", async () => {
    await managementTab("修正申請");
    await waitFor(bodyHas("退勤の押し忘れ(試験データ)"), "申請カード");
    await shot("manager-corrections");
    await clickText("承認");
    await waitFor(bodyHas("承認しました"), "承認");
  });
  await check("店長: シフトから離れた打刻があれば確認(確認するまで締められない)", async () => {
    await managementTab("修正申請");
    await waitFor(bodyHas("打刻の確認"), "打刻の確認欄");
    const has = await ev<boolean>(`!!document.querySelector('[data-testid=punch-review]')`);
    if (has) {
      await clickText("この打刻でよい");
      await waitFor(bodyHas("打刻を確認しました"), "確認済み");
    }
    return has ? "確認待ちの打刻を確認済みにした" : "確認待ちの打刻なし(シフトの範囲内)";
  });
  await check("店長: 対象期間の勤怠を締める", async () => {
    await managementTab("勤怠締め");
    await waitFor(bodyHas("締められます"), "締め可能");
    if (KEYBOARD) {
      // キーボードだけで操作: ボタンへフォーカス→Enter
      await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('この期間の勤怠を締める')).focus()`);
      for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined });
    } else {
      await clickText("この期間の勤怠を締める");
    }
    await waitFor(`${bodyHas("勤怠を締めました")} || ${bodyHas("締め済み")}`, "締め完了");
    await shot("manager-closed");
  });
  if (KEYBOARD) {
    await check("店長: Tabキーだけで主要操作へ到達できる", async () => {
      await nav("/talmo/manager");
      await waitFor(bodyHas("架空・本店"), "店長画面");
      await openContext(); // スマホでは店舗・期間の入力欄は閉じているので、先に開く
      const seen = new Set<string>();
      for (let i = 0; i < 40; i++) {
        for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        const d = await ev<string>(`(()=>{const e=document.activeElement; return (e.getAttribute('aria-label')||e.id||e.textContent||e.tagName).trim().slice(0,30)})()`);
        seen.add(d);
      }
      // WAI-ARIAのタブは「選択中のタブだけがTab順に入り、他のタブは矢印キーで移動」する
      const need = ["mgr-store", "shift-jump-date", "メニュー", "shift-add-button"];
      const miss = need.filter((n) => ![...seen].some((s) => s.includes(n)));
      if (miss.length) throw new Error(`Tab順で到達できない: ${miss.join(",")} / 到達:${[...seen].join("|")}`);
      const add = `document.getElementById("shift-add-button")`;
      await ev(`(${add}).focus()`);
      for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined });
      await waitFor(`${shiftEditor}?.contains(document.activeElement)`, "勤務入力にフォーカス");
      for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await waitFor(`!${shiftEditor} && document.activeElement === (${add})`, "元のボタンにフォーカスが戻る");
      const menuToggle = "document.querySelector('[data-testid=management-menu-toggle]')";
      const menuShown = `${menuToggle}.getAttribute('aria-expanded') === 'true'`;
      const key = async (key: string, windowsVirtualKeyCode: number) => {
        for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", {
          type, key, code: key, windowsVirtualKeyCode, text: type === "keyDown" && key === "Enter" ? "\r" : undefined,
        });
      };
      if (await ev<boolean>(menuShown)) throw new Error("メニューが初期状態から表示されている");
      await ev(`${menuToggle}.focus()`);
      await key("Enter", 13);
      await waitFor(`${menuShown} && document.activeElement.textContent.trim() === 'シフト作成'`, "メニューを開くと現在の機能にフォーカス");
      await key("ArrowDown", 40);
      await waitFor("document.activeElement.textContent.trim() === '勤怠確認'", "矢印キーで別機能へ");
      await key("Enter", 13);
      await waitFor(`!(${menuShown}) && document.querySelector('[data-testid=management-active-menu]').textContent.trim() === '勤怠確認'`, "Enterで選ぶとメニューが閉じる");
      await key("Enter", 13);
      await waitFor(menuShown, "メニューを再度開く");
      await key("Escape", 27);
      await waitFor(`!(${menuShown}) && document.activeElement === ${menuToggle}`, "Escapeで閉じてボタンに戻る");
      return `Tab到達${seen.size}要素 / メニューの開閉とキーボード操作`;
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
    await managementTab("条件・控除");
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
  await check("給与担当: 実績に基づく手取り見込みを画面で確認", async () => {
    await clickText("支給見込みを表示", `__h.section(${q("試験 一郎")})`);
    await waitFor(`__h.section(${q("試験 一郎")}).querySelector('[data-testid=pay-preview]')?.innerText.includes(${q(ICHIRO_TOTAL)})`, "給与見込み");
    await shot("payroll-estimate");
  });
  let screen = { count: "", total: "", net: "", transfer: "" };
  await check("給与担当: 承認済み勤怠で計算→要確認なし→確定", async () => {
    await managementTab("給与計算");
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
    await managementTab("出力");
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
    await empTab("給与明細");
    await waitFor(`${bodyHas("確定")} && ${bodyHas(ICHIRO_TOTAL)}`, "明細");
    if (await ev<boolean>(bodyHas("試験 二郎"))) throw new Error("他人の明細が見える");
    await clickText("PDFをダウンロード");
    const pdfResource = "performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname === '/api/talmo/employee/payslip-pdf').at(-1)?.name";
    await waitFor(pdfResource, "PDFダウンロード要求");
    const link = await ev<string>(`new URL(${pdfResource}).pathname + new URL(${pdfResource}).search`);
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
    await clickTestId("account-home-link");
    await waitFor("location.pathname === '/talmo/employee' && document.querySelector('[data-testid=employee-home]')", "セキュリティ設定のTALMOロゴから個人ページへ戻る");
    return "QRは画面内で生成・外部リソースなし / 回復コード10個 / 横スクロールなし";
  });
  await login("emp-a1", "/talmo/employee"); // 有効化後は、パスワードの後に確認画面を経由してログインできる
  await check("従業員: 2FA有効後のログインは確認画面を経由する", async () => "TOTP確認後に従業員画面へ");

  await check("従業員: 自分の端末でログイン保持・復旧・解除", async () => {
    await login("emp-a1", "/talmo/employee", true);
    const { cookies } = await cdp.send<{ cookies: { name: string; secure: boolean; httpOnly: boolean }[] }>("Network.getCookies", { urls: [BASE] });
    if (!cookies.some(c => c.name === "__Host-mor_device" && c.secure && c.httpOnly)) throw new Error("保持用Cookieがない");
    await cdp.send("Network.deleteCookies", { name: "mor_session", url: BASE });
    await nav("/talmo/employee?tab=prefs");
    await waitFor("location.pathname === '/talmo/employee' && location.search === '?tab=prefs'", "ログインの自動復旧");
    await waitFor("document.querySelector('[data-testid=pref-panel]')", "希望提出画面に戻る");
    const profile = await fetchJson("/api/talmo/employee/private-profile");
    const slips = await fetchJson("/api/talmo/employee/payslips");
    if (profile.body.code !== "step_up_required" || slips.body.code !== "step_up_required") throw new Error("個人情報・給与明細の追加確認がない");
    const logout = await fetchJson("/api/auth/logout", { method: "POST" });
    if (logout.status !== 200) throw new Error("ログアウトできない");
    await nav("/talmo/employee");
    await waitFor("location.pathname === '/login' && document.getElementById('loginId')", "保持解除後のログイン画面");
    return "自動復旧で希望提出へ / 給与明細と振込先に追加認証 / ログアウト後は再ログイン";
  });

  await check("不足枠への自動割当・同日の2枠・代打の承認を画面で通す", async () => {
    const date = addDays(lastDay, 1);
    const storeWeekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    await login("mgr-a1", "/talmo/manager");
    await waitFor("document.getElementById('mgr-store')?.value", "担当店舗");
    const storeId = await ev<string>("document.getElementById('mgr-store').value");
    const requirements = await fetchJson("/api/talmo/staffing/requirements", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ storeId, slots: [{ weekday: storeWeekday, startTime: "12:00", endTime: "14:00", headcount: 1 }] }),
    });
    if (requirements.status !== 200) throw new Error("試験日の必要人数を保存できない");
    // 期間は作らない: 従業員が日付を選んで提出すれば、その月のシフト表が内部に作られる

    await login("emp-a1", "/talmo/employee");
    await nav("/talmo/employee?tab=prefs");
    await setById("pref-month", date.slice(0, 7));
    await waitFor(`document.querySelector('[data-pref-date=${q(date)}]')`, "応援可能を提出する日");
    await ev(`document.querySelector('[data-pref-date=${q(date)}]').click()`);
    await setById("pref-kind", "standby");
    await setById("pref-start", "11:00");
    await setById("pref-end", "16:00");
    await clickText("提出する");
    await waitFor(bodyHas("1日分を提出しました"), "応援可能の提出完了");

    await login("mgr-a1", "/talmo/manager");
    await setById("shift-jump-date", date);
    await monthView();
    await waitFor(dayCell(date), "シフト表の日付");
    await ev(`${dayCell(date)}.click()`);
    await openBulk();
    await clickText("選択日の不足枠を埋める");
    await waitFor(bodyHas("1件を下書きに追加"), "不足枠の下書きが入る");
    await clickText("勤務枠を追加");
    await waitFor(shiftEditor, "2枠目の勤務編集");
    await setById("sh-start", "17:00");
    await setById("sh-end", "20:00");
    await setById("sh-break", "0");
    await clickText("下書きを保存", shiftEditor);
    await savedShift("下書きを保存しました");
    await clickText("公開する");
    await clickText("公開して通知");
    await waitFor(bodyHas("公開済み 第1版"), "2枠を公開");

    await login("emp-a1", "/talmo/employee");
    await empTab("シフト");
    await clickText("代打を探す・引き受ける");
    await selectOptionText("cover-shift", "17:00〜20:00");
    await clickText("募集する");
    await waitFor(bodyHas("代打の募集を始めました"), "代打を募集");
    await login("emp-a2", "/talmo/employee");
    await empTab("シフト");
    await clickText("代打を探す・引き受ける");
    await clickText("引き受ける", "document.querySelector('#employee-cover ul')");
    await waitFor(bodyHas("店長の承認をお待ちください"), "引き受け成立");
    await login("mgr-a1", "/talmo/manager");
    await managementTab("代打の承認");
    await clickText("承認して勤務を変更");
    await waitFor(bodyHas("代打を承認し、勤務を更新しました"), "店長が承認");
    await login("emp-a2", "/talmo/employee");
    const list = await ev<{ startAt: string }[]>(`fetch('/api/talmo/employee/shifts?from=${date}&to=${date}').then(r=>r.json())`);
    if (!Array.isArray(list) || list.length !== 1 || !list[0].startAt.includes("T08:00:00")) throw new Error("引き受けた勤務が反映されていない");
    await empTab("シフト");
    await clickText("代打を探す・引き受ける");
    await waitFor(`document.querySelector('#employee-cover').innerText.includes('承認済み')`, "従業員に承認済みを表示");
    await shot("employee-shift-cover-approved");
  });

  await check("2枠ある日の打刻漏れを従業員が申請し、店長が枠を確認して勤怠を締める", async () => {
    const date = addDays(first, -1);
    const from = addDays(date, -6);
    const post = async (path: string, body: object) => {
      const r = await fetchJson(`/api/talmo/${path}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (r.status !== 200) throw new Error(`${path} が ${r.status} でした`);
      return r.body;
    };
    await login("mgr-a1", "/talmo/manager");
    await waitFor("document.getElementById('mgr-store')?.value", "担当店舗");
    const storeId = await ev<string>("document.getElementById('mgr-store').value");
    const { companyId, employeeId } = (await adminDb!.query<{ companyId: string; employeeId: string }>(
      'SELECT "companyId", "employeeId" FROM users WHERE "loginId" = $1', ["emp-a1"],
    )).rows[0];
    const { id: periodId } = await post("manager/periods", { storeId, startDate: from, endDate: date });
    const assignment = { periodId, employeeId, date, plannedBreakMinutes: 0 };
    await post("manager/assignments", { ...assignment, startTime: "09:00", endTime: "12:00" });
    await post("manager/assignments", { ...assignment, addSlot: true, startTime: "17:00", endTime: "20:00" });
    await post("manager/publish", { periodId });
    const stageRecordedPunch = (type: string, time: string) => adminDb!.query(
      `INSERT INTO time_events (id, "companyId", "employeeId", "storeId", type, "workDate", "occurredAt", "requestKey")
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz AT TIME ZONE 'UTC',$1)`,
      [crypto.randomUUID(), companyId, employeeId, storeId, type, date, `${date}T${time}:00+09:00`],
    );
    await stageRecordedPunch("clock_in", "09:00");

    await login("emp-a1", "/talmo/employee");
    await empTab("修正申請");
    await waitFor("document.getElementById('fix-store')?.value", "修正対象の店舗");
    await setById("fix-store", storeId);
    await setById("fix-date", date);
    await selectOptionText("fix-slot", "09:00〜12:00");
    await setById("slot-punch-time-0", `${date}T12:00`);
    await setById("fix-reason", "1枠目の退勤を押し忘れた");
    await clickText("申請する");
    await waitFor(bodyHas("申請しました(確認待ち)"), "枠単位の申請完了");
    await shot("employee-slot-correction");

    await login("mgr-a1", "/talmo/manager");
    await managementTab("修正申請");
    await openContext();
    await setById("mgr-range-start", from);
    await setById("mgr-range-end", date);
    await waitFor(`${bodyHas("1枠目の退勤を押し忘れた")} && ${bodyHas("退勤 追加")}`, "対象勤務枠と追加打刻を確認");
    await clickText("承認", "__h.section('打刻の確認・修正申請')");
    await waitFor(bodyHas("承認しました"), "勤務枠の修正を承認");
    await stageRecordedPunch("clock_in", "17:00");
    await stageRecordedPunch("clock_out", "20:00");
    await managementTab("勤怠締め");
    await waitFor(bodyHas("締められます"), "打刻確認後は締められる");
    await clickText("この期間の勤怠を締める");
    await waitFor(bodyHas("勤怠を締めました"), "試験店舗の期間を締める");
    const closed = await adminDb!.query<{ minutes: number; offDutyJson: string }>(
      'SELECT EXTRACT(EPOCH FROM ("endAt" - "startAt"))::int / 60 AS minutes, "offDutyJson" FROM attendance_records WHERE "employeeId" = $1 AND "storeId" = $2 AND "workDate" = $3',
      [employeeId, storeId, date],
    );
    if (closed.rows.length !== 1 || closed.rows[0].minutes !== 660 || !closed.rows[0].offDutyJson.includes("T03:00:00")) {
      throw new Error("締め後の勤務記録に、勤務枠の間が正しく反映されていません");
    }
    await shot("manager-slot-correction-closed");
  });

  // 画面幅の最終確認(主要ページを開いて横スクロール判定)
  for (const [who, id, landing] of [["employee", "emp-a1", "/talmo/employee"], ["manager", "mgr-a1", "/talmo/manager"], ["payroll", "pay-a", "/talmo/payroll"]] as const) {
    await login(id, landing);
    await check(`画面幅確認: ${who}`, async () => {
      if (who !== "employee") await waitFor("document.querySelector('[aria-label=管理メニュー] [role=tab]')", "管理メニューの項目");
      const labels = who === "employee" && MOBILE
        ? ["ホーム", "シフト", "打刻", "希望提出", "修正申請", "給与明細", "個人情報・振込口座"] // スマホ幅は下部ナビ(その他の下を含む)
        : await ev<string[]>(`[...document.querySelectorAll('[role=tab]')].map(t=>t.textContent.trim())`);
      for (const t of labels) {
        if (who === "employee") await empTab(t); else await managementTab(t);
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
