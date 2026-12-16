/**
 * ローカル使い捨てPostgreSQL専用の安全装置と、DB・ロールの準備。
 * Phase B は外部DB・クラウドDB・本番データに接続しない。接続先がループバック(127.0.0.1 / localhost / ::1)以外なら止める。
 */
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function assertLocalDisposableUrl(raw: string | undefined, label = "DATABASE_URL"): URL {
  if (!raw) throw new Error(`${label} が未設定です`);
  const url = new URL(raw);
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error(`${label} はPostgreSQLのURLではありません`);
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`${label} の接続先がローカルではありません(${url.hostname})。Phase Bはローカル使い捨てDB以外に接続しません`);
  }
  return url;
}

export function urlWith(raw: string, opts: { database?: string; user?: string; password?: string }): string {
  const u = new URL(raw);
  if (opts.database !== undefined) u.pathname = `/${opts.database}`;
  if (opts.user !== undefined) u.username = opts.user;
  if (opts.password !== undefined) u.password = opts.password;
  return u.toString();
}

export const DEFAULT_LOCAL_APP_PASSWORD = "talmo_app_local_only_20261216";
export const DEFAULT_LOCAL_BATCH_PASSWORD = "talmo_batch_local_only_20261216";

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** ロール(talmo_app / talmo_batch)を作り、ローカル試験用のログインとパスワードを設定する。冪等 */
export async function bootstrapRoles(adminUrl: string, passwords: { app: string; batch: string }) {
  assertLocalDisposableUrl(adminUrl, "管理接続");
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(fs.readFileSync(path.join(process.cwd(), "prisma", "ops", "roles.sql"), "utf8"));
    await client.query(`ALTER ROLE talmo_app LOGIN PASSWORD ${q(passwords.app)}`);
    await client.query(`ALTER ROLE talmo_batch LOGIN PASSWORD ${q(passwords.batch)}`);
  } finally {
    await client.end();
  }
}

/** 使い捨てDBを作り直す(既存なら強制削除)。名前は talmo_ で始まるものだけ許可する */
export async function recreateDatabase(adminUrl: string, dbName: string) {
  assertLocalDisposableUrl(adminUrl, "管理接続");
  if (!/^talmo_[a-z0-9_]+$/.test(dbName)) throw new Error(`許可されないDB名です: ${dbName}`);
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${ident(dbName)} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${ident(dbName)}`);
  } finally {
    await client.end();
  }
}

/** 使い捨てDBを削除する(名前は talmo_ で始まるものだけ許可) */
export async function dropDatabase(adminUrl: string, dbName: string) {
  assertLocalDisposableUrl(adminUrl, "管理接続");
  if (!/^talmo_[a-z0-9_]+$/.test(dbName)) throw new Error(`許可されないDB名です: ${dbName}`);
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${ident(dbName)} WITH (FORCE)`);
  } finally {
    await client.end();
  }
}
