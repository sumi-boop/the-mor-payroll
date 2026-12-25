/**
 * 旧給与アプリ(法人を区別しない)の画面は、権限の確認より先にDBを読まない。
 * layout のリダイレクトだけに頼ると、ページは並行して描画され、TALMOの利用者への応答本文に旧データが残る。
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/db", () => ({
  prisma: new Proxy({}, { get: (_, model) => new Proxy({}, { get: (__, op) => () => { calls.push(`${String(model)}.${String(op)}`); return Promise.resolve([]); } }) }),
}));
vi.mock("@/lib/auth/dal", () => ({ requireLegacyAdminPage: () => Promise.reject(new Error("redirected")) }));

const root = path.resolve("src/app/(app)");
const pages = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith("page.tsx") && readFileSync(path.join(root, f), "utf8").includes("@/lib/db"));

describe("旧給与アプリの画面の権限確認", () => {
  it("DBを読むページがある(試験の対象が空でない)", () => expect(pages.length).toBeGreaterThanOrEqual(6));
  it.each(pages)("%s は旧管理者でなければDBを読まない", async (file) => {
    calls.length = 0;
    const page = (await import(path.join(root, file))).default as (p: unknown) => Promise<unknown>;
    await expect(page({ searchParams: Promise.resolve({}), params: Promise.resolve({}) })).rejects.toThrow("redirected");
    expect(calls).toEqual([]);
  });
});
