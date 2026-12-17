/**
 * 公開準備の静的な固定: 秘密値の混入・設定ファイル・規約ページ・配色・Stripe SDKの使い方。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const walk = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    if (e.name === "node_modules" || e.name === ".next" || e.name === ".git") return [];
    return e.isDirectory() ? walk(rel) : [rel];
  });
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const srcFiles = walk("src").filter((f) => /\.(ts|tsx)$/.test(f));

describe("秘密値", () => {
  it("リポジトリの追跡対象ファイル(コード・設定・文書・試験)に Stripe の鍵・Webhookシークレットの実値がない", () => {
    const targets = [
      ...walk("src"), ...walk("tests"), ...walk("scripts"), ...walk("prisma").filter((f) => /\.(ts|sql)$/.test(f)), ...walk("docs"),
      "render.yaml", ".env.example", "README.md", "DEPLOY.md", "package.json",
    ].filter((f) => fs.existsSync(path.join(root, f)) && !/\.(png|jpg|ttf|ico|pdf|zip)$/i.test(f));
    const re = /\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]{12,}|\bwhsec_[A-Za-z0-9+/=_-]{12,}/;
    for (const f of targets) expect(read(f), f).not.toMatch(re);
  });

  it(".env.example は名前と説明だけ(値の代入行がない)で、必須の環境変数をすべて載せる", () => {
    const text = read(".env.example");
    expect(text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"))).toEqual([]);
    for (const n of ["STRIPE_RESTRICTED_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_STANDARD_PRICE_ID", "STRIPE_PRO_PRICE_ID", "TALMO_PUBLIC_BASE_URL", "TALMO_LEGAL_APPROVED", "TALMO_ENFORCE_SUBSCRIPTION"]) expect(text).toContain(n);
  });

  it(".env.example は Git の追跡対象になれる(.gitignore の例外がある)", () => {
    expect(read(".gitignore")).toMatch(/^!\.env\.example$/m);
  });
});

describe("render.yaml", () => {
  const text = read("render.yaml");
  it("Stripe・公開基盤の環境変数は sync:false(値を書かない)。法務承認は値を持たない", () => {
    for (const n of ["STRIPE_RESTRICTED_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_STANDARD_PRICE_ID", "STRIPE_PRO_PRICE_ID", "TALMO_PUBLIC_BASE_URL", "TALMO_LEGAL_APPROVED"]) {
      expect(text, n).toMatch(new RegExp(`- key: ${n}\\n\\s+sync: false`));
    }
    expect(text).toMatch(/- key: TALMO_ENFORCE_SUBSCRIPTION\n\s+value: "false"/);
  });
  it("既存の切替の安全装置を保つ(サービス名・ディスク・起動ラッパー・管理URLを置かない)・ヘルスチェックを持つ", () => {
    expect(text).toContain("name: the-mor-payroll");
    expect(text).toContain("mountPath: /data");
    expect(text).toContain("startCommand: npx tsx scripts/talmo-start.ts");
    expect(text).toContain("healthCheckPath: /api/health");
    for (const n of ["APP_DATABASE_URL", "TALMO_BATCH_DATABASE_URL", "TALMO_CUTOVER_MARKER_PATH", "TALMO_SOURCE_SHA256"]) expect(text).toMatch(new RegExp(`- key: ${n}\\n\\s+sync: false`));
    expect(text).not.toMatch(/- key: DATABASE_URL\b/);
  });
});

describe("Stripe SDKの使い方", () => {
  it("Stripe Node SDK は 23.2.0 に固定", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies.stripe).toBe("23.2.0");
    expect(JSON.parse(read("node_modules/stripe/package.json")).version).toBe("23.2.0");
  });

  it("payment_method_types・Stripe Tax(automatic_tax)・無料トライアルをコードで渡さない。stripe を読むのは課金の下の2ファイルだけ", () => {
    for (const f of srcFiles.filter((x) => !x.includes(".test."))) {
      const c = code(f);
      expect(c, f).not.toMatch(/payment_method_types/);
      expect(c, f).not.toMatch(/automatic_tax/);
      expect(c, f).not.toMatch(/trial_period_days|trial_end|trial_settings/);
    }
    const importers = srcFiles.filter((f) => /from "stripe"/.test(code(f)) && !f.includes(".test.") && !/import type/.test(code(f).split("\n").find((l) => /from "stripe"/.test(l)) ?? ""));
    expect(importers).toEqual(["src/lib/billing/stripeClient.ts"]);
  });

  it("環境変数名は固定(STRIPE_RESTRICTED_KEY を使い、鍵をソースに書かない)・秘密値をログに出さない", () => {
    const cfg = code("src/lib/billing/config.ts");
    expect(cfg).toContain("STRIPE_RESTRICTED_KEY");
    for (const f of walk("src/lib/billing").concat(walk("src/app/api/stripe"), walk("src/app/api/billing"))) {
      if (f.includes(".test.")) continue;
      const logs = [...code(f).matchAll(/console\.(log|error|warn|info|debug)\(([^;]*)\)/g)].map((m) => m[2]);
      for (const l of logs) expect(l, `${f}: ログは例外の種別名だけ`).toMatch(/^"[^"]*",\s*e instanceof Error \? e\.name : "unknown"$/);
    }
  });

  it("Webhookは raw bytes(512KiBのストリーム上限つき)で署名を検証し、先にJSONとして読まない", () => {
    const c = code("src/app/api/stripe/webhook/route.ts");
    expect(c).toContain("readBodyBytes(request, BODY_LIMITS.stripeWebhook)");
    expect(c).not.toMatch(/request\.(json|text|formData)\(\)/);
    expect(code("src/lib/billing/stripeClient.ts")).toContain("webhooks.constructEvent");
  });
});

describe("公開ページ・proxy", () => {
  it("料金・成功・キャンセル・規約・プライバシー・ヘルス・Webhook は未ログインで到達できる。業務画面は含めない", () => {
    const proxy = read("src/proxy.ts");
    for (const p of ["/pricing", "/billing/success", "/billing/cancel", "/legal/terms", "/legal/privacy", "/api/health", "/api/stripe/webhook", "/login"]) expect(proxy).toContain(`"${p}"`);
    expect(proxy).not.toMatch(/PUBLIC_PATHS = \[[^\]]*"\/(talmo|api\/talmo|api\/billing)/);
  });

  it("規約・プライバシーの草案は『05確認用草案・契約には使用しません』を表示し、契約主体・住所・代表者を断定せず、電話は 070-7379-0517 だけ", () => {
    expect(read("src/app/(public)/legal/draft-banner.tsx")).toContain("05確認用草案・契約には使用しません");
    for (const f of ["src/app/(public)/legal/terms/page.tsx", "src/app/(public)/legal/privacy/page.tsx"]) {
      const t = read(f);
      expect(t, f).toContain("DraftBanner");
      expect(t, f).toMatch(/確定していません/);
      expect(t, f).not.toMatch(/株式会社|合同会社|代表取締役|東京都|大阪府|〒/);
    }
    expect(read("src/lib/contact.ts")).toContain("070-7379-0517");
    const phones = new Set<string>();
    for (const f of walk("src/app/(public)").concat(["src/lib/contact.ts"])) for (const m of read(f).matchAll(/0\d0-\d{4}-\d{4}|0\d{1,3}-\d{2,4}-\d{4}/g)) phones.add(m[0]);
    expect([...phones]).toEqual(["070-7379-0517"]);
  });

  it("公開ページの配色: 白地・深緑・黒・橙のみ。ネイビー・青紫・グラデーション・淡灰の大面積背景を使わない。THE MOR を製品名にしない", () => {
    for (const f of walk("src/app/(public)").filter((x) => /\.tsx$/.test(x))) {
      const t = read(f);
      expect(t, f).not.toMatch(/navy|indigo|violet|purple|blue-|sky-|gradient|shadow|bg-(gray|slate|zinc|neutral|stone|muted|secondary)\b|bg-\[#/i);
      expect(t, f).not.toMatch(/THE MOR/);
    }
    const css = read("src/app/globals.css");
    expect(css).not.toMatch(/navy|gradient|#1[0-9a-f]{5}\b.*navy/i);
  });

  it("料金ページに税込月額と人数・店舗数の上限を明示し、Price IDや秘密値は出さない", () => {
    const t = read("src/app/(public)/pricing/page.tsx");
    for (const w of ["7,700円", "25人・3店舗まで", "16,500円", "60人・10店舗まで", "(税込)", "現在は草案です"]) expect(t).toContain(w);
    expect(t).not.toMatch(/price_[A-Za-z0-9]|sk_(live|test)|whsec_|STRIPE_/);
  });

  it("成功画面は権限を付与しない(DB・課金APIに書かない)", () => {
    const t = code("src/app/(public)/billing/success/page.tsx");
    expect(t).not.toMatch(/fetch\(|prisma|billing\/|apply|db/i);
  });
});
