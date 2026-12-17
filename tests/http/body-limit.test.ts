import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "node:crypto";

const handleWebhook = vi.fn(async (...args: unknown[]) => (void args, { status: 200, body: { received: true } }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/billing/webhook", () => ({ handleWebhook: (...a: unknown[]) => handleWebhook(...a) }));
vi.mock("@/lib/billing/config", () => ({ loadPortalConfig: () => ({ ok: false }) }));
vi.mock("@/lib/auth/apiAuth", () => ({
  requireApiAdmin: async () => ({ session: { userId: "u" } }),
  requireApiSession: async () => ({ session: { userId: "u", role: "admin" } }),
}));
vi.mock("@/lib/notify/scheduler", () => ({ runSchedulerTick: async () => ({ ran: true }) }));

import { BODY_LIMITS, BodyLimitError, readBodyBytes, readFormDataBody, readJsonBody, readJsonOrNull, readTextBody } from "@/lib/http/bodyLimit";
import { readJson } from "@/lib/auth/publicApi";
import { POST as webhookRoute } from "@/app/api/stripe/webhook/route";
import { POST as schedulerRoute } from "@/app/api/internal/scheduler/tick/route";
import { POST as previewRoute } from "@/app/api/import/preview/route";
import { POST as changePasswordRoute } from "@/app/api/auth/change-password/route";
import { POST as employeesRoute } from "@/app/api/employees/route";

const URL_ = "http://localhost/api/x";
const enc = new TextEncoder();

/** Content-Length を付けない chunked 送信。pulled で実際に読まれたチャンク数を数える */
function chunked(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const state = { pulled: 0, cancelled: false };
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i >= chunks.length) return c.close();
      state.pulled++;
      c.enqueue(chunks[i++]);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const req = new Request(URL_, { method: "POST", headers, body, duplex: "half" } as RequestInit);
  expect(req.headers.get("content-length")).toBeNull();
  return { req, state };
}
const post = (body: BodyInit, headers: Record<string, string> = {}) => new Request(URL_, { method: "POST", body, headers });
const kb = (n: number) => new Uint8Array(n * 1024).fill(97);

describe("readBodyBytes / readTextBody / readJsonBody", () => {
  it("上限内の本文はそのまま読める(ちょうど上限も可)", async () => {
    expect(await readTextBody(post("a".repeat(100)), 100)).toBe("a".repeat(100));
    expect(await readJsonBody(post('{"a":1}'), 4096)).toEqual({ a: 1 });
    expect((await readBodyBytes(new Request(URL_, { method: "POST" }), 10)).byteLength).toBe(0);
  });

  it("Content-Length が上限超過なら本文を読まずに413", async () => {
    const req = post("x".repeat(2000), { "content-length": "2000" });
    await expect(readBodyBytes(req, 1000)).rejects.toMatchObject({ status: 413, name: "BodyLimitError" });
  });

  it("Content-Length が不正値(負・小数・文字)なら400", async () => {
    for (const v of ["-1", "1.5", "abc", "1e3"]) {
      const req = { headers: new Headers({ "content-length": v }), body: null } as unknown as Request;
      await expect(readBodyBytes(req, 1000)).rejects.toMatchObject({ status: 400 });
    }
  });

  it("Content-Length なしの chunked 超過は、超過した時点で reader.cancel して413(残りは読まない)", async () => {
    const { req, state } = chunked(Array.from({ length: 1000 }, () => kb(1)));
    await expect(readBodyBytes(req, 4096)).rejects.toBeInstanceOf(BodyLimitError);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(20); // 1000チャンク(1MiB)を全部は読まない
  });

  it("上限判定は文字数でなくUTF-8 bytes(日本語3バイト・絵文字4バイト)", async () => {
    const jp = "あ".repeat(1366); // 4098 bytes, 1366文字
    expect(jp.length).toBeLessThan(4096);
    await expect(readTextBody(post(jp), 4096)).rejects.toMatchObject({ status: 413 });
    const { req } = chunked([enc.encode(jp)]);
    await expect(readTextBody(req, 4096)).rejects.toMatchObject({ status: 413 });
    expect(await readTextBody(post("あ".repeat(1365)), 4096)).toBe("あ".repeat(1365)); // 4095 bytes
    await expect(readTextBody(post("😀".repeat(1025)), 4096)).rejects.toMatchObject({ status: 413 }); // 4100 bytes
  });

  it("マルチバイト文字がチャンク境界で分割されても復元できる", async () => {
    const bytes = enc.encode('{"name":"山田太郎"}');
    const { req } = chunked([bytes.slice(0, 10), bytes.slice(10, 11), bytes.slice(11)]);
    expect(await readJsonBody(req, 4096)).toEqual({ name: "山田太郎" });
  });

  it("不正なJSON・不正なUTF-8は400", async () => {
    await expect(readJsonBody(post("{oops"), 100)).rejects.toMatchObject({ status: 400 });
    await expect(readTextBody(post(new Uint8Array([0xff, 0xfe, 0x41])), 100)).rejects.toMatchObject({ status: 400 });
  });

  it("readJsonOrNull: 不正なJSONはnull、超過は413のResponse", async () => {
    expect(await readJsonOrNull(post("nope"), 100)).toEqual({ ok: true, body: null });
    const r = await readJsonOrNull(chunked([kb(2)]).req, 1024);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(413);
  });
});

describe("公開API(login/招待/再設定): 4KiB", () => {
  it("上限内は通り、Content-Length超過・chunked超過・マルチバイト超過は413", async () => {
    expect(await readJson(post('{"loginId":"a"}'))).toEqual({ loginId: "a" });
    await expect(readJson(post(JSON.stringify({ p: "a".repeat(5000) })))).rejects.toMatchObject({ status: 413 });
    await expect(readJson(chunked([kb(2), kb(2), kb(2)]).req)).rejects.toMatchObject({ status: 413 });
    await expect(readJson(post(JSON.stringify({ p: "あ".repeat(1400) })))).rejects.toMatchObject({ status: 413 });
  });
});

describe("Stripe webhook: 512KiB・raw bytes保持", () => {
  beforeEach(() => handleWebhook.mockClear());

  it("raw bytes をそのまま署名検証側へ渡す(再エンコード・整形しない)", async () => {
    const raw = enc.encode('{ "id" :  "evt_1",\n "name":"山田" }  ');
    const res = await webhookRoute(post(raw, { "stripe-signature": "t=1,v1=x" }) as never);
    expect(res.status).toBe(200);
    const passed = handleWebhook.mock.calls[0][1] as Buffer;
    expect(Buffer.isBuffer(passed)).toBe(true);
    expect(Buffer.compare(passed, Buffer.from(raw))).toBe(0);
    expect(handleWebhook.mock.calls[0][2]).toBe("t=1,v1=x");
  });

  it("512KiBちょうどは通り、超過はContent-Length・chunkedともに413でhandlerを呼ばない", async () => {
    expect((await webhookRoute(post(kb(512), { "stripe-signature": "s" }) as never)).status).toBe(200);
    handleWebhook.mockClear();
    expect((await webhookRoute(post(kb(513), { "stripe-signature": "s" }) as never)).status).toBe(413);
    const { req, state } = chunked(Array.from({ length: 2000 }, () => kb(1)), { "stripe-signature": "s" });
    expect((await webhookRoute(req as never)).status).toBe(413);
    expect(state.cancelled).toBe(true);
    expect(handleWebhook).not.toHaveBeenCalled();
  });
});

describe("scheduler: 1KiB", () => {
  const secret = "s".repeat(40);
  beforeEach(() => {
    process.env.TALMO_SCHEDULER_SECRET = secret;
  });
  const sign = (body: string) => {
    const ts = String(Math.floor(Date.now() / 1000));
    return { "x-talmo-timestamp": ts, "x-talmo-signature": createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex") };
  };

  it("上限超過は413(Content-Length・chunked・マルチバイト)", async () => {
    expect((await schedulerRoute(post("x".repeat(1025)))).status).toBe(413);
    expect((await schedulerRoute(chunked([kb(1), kb(1)]).req)).status).toBe(413);
    expect((await schedulerRoute(post("あ".repeat(400)))).status).toBe(413); // 400文字=1200 bytes
  });

  it("上限内で署名なしは401(従来どおり)", async () => {
    expect((await schedulerRoute(post("{}"))).status).toBe(401);
    expect(sign("{}")["x-talmo-signature"]).toHaveLength(64);
  });
});

describe("import preview(multipart): Content-Length必須・早期上限", () => {
  const form = (bytes: number) => {
    const f = new FormData();
    f.set("file", new File([new Uint8Array(bytes).fill(97)], "a.csv", { type: "text/csv" }));
    f.set("targetMonth", "2026-10");
    f.set("payDate", "2026-10-25");
    return f;
  };
  const asRequest = async (f: FormData, mutate?: (h: Headers) => void) => {
    const probe = new Request(URL_, { method: "POST", body: f });
    const bytes = new Uint8Array(await probe.arrayBuffer());
    const headers = new Headers({ "content-type": probe.headers.get("content-type")! });
    headers.set("content-length", String(bytes.byteLength));
    mutate?.(headers);
    return new Request(URL_, { method: "POST", headers, body: bytes });
  };

  it("Content-Length超過は本文を読まず413", async () => {
    const req = new Request(URL_, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(BODY_LIMITS.importMultipart + 1) }, body: "x" });
    expect((await previewRoute(req as never)).status).toBe(413);
  });

  it("Content-Length欠落(chunked)は安全側で拒否し、本文を読み進めない", async () => {
    const { req, state } = chunked(Array.from({ length: 100 }, () => kb(64)), { "content-type": "multipart/form-data; boundary=x" });
    const res = await previewRoute(req as never);
    expect([411, 413]).toContain(res.status);
    expect(state.pulled).toBeLessThanOrEqual(1);
    expect(state.cancelled).toBe(true);
  });

  it("上限内のmultipartは読める", async () => {
    const f = await readFormDataBody(await asRequest(form(100)), BODY_LIMITS.importMultipart);
    expect(f.get("targetMonth")).toBe("2026-10");
    expect((f.get("file") as File).size).toBe(100);
  });

  it("上限超過のmultipart(Content-Length付き)は413", async () => {
    await expect(readFormDataBody(await asRequest(form(6 * 1024 * 1024)), BODY_LIMITS.importMultipart)).rejects.toMatchObject({ status: 413 });
  });
});

describe("各JSON APIの413", () => {
  it("change-password(8KiB)・旧API employees(256KiB)", async () => {
    expect((await changePasswordRoute(post("x".repeat(9000)))).status).toBe(413);
    expect((await changePasswordRoute(chunked([kb(5), kb(5)]).req)).status).toBe(413);
    expect((await employeesRoute(post(kb(257)) as never)).status).toBe(413);
  });
});
