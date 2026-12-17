/**
 * 初期登録・パスワード再設定のパスワード方針(純粋関数。サーバー・画面の両方から使う)。
 *
 * - 12文字以上、72バイト以下(bcryptは72バイトを超える部分を無視するため、黙って切り詰めさせない)
 * - ログインID・氏名・TALMO/会社名を含むもの、同じ文字の繰り返し・単純な連番、よく使われる/漏えいしやすいパスワードを拒否
 * - 文字種の強制(大文字・記号を必須にする等)は、かえって弱い規則的なパスワードを生むため行わず、長さと「推測されやすさ」で判定する
 * - 判定の理由は返すが、パスワードそのものはエラー文に含めない
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_BYTES = 72;

/** 漏えい事例・辞書攻撃で上位に出る語(小文字・記号除去後で比較)。完全一致または全体の大半を占める場合に拒否する */
const COMMON = [
  "password", "passw0rd", "p@ssw0rd", "pass1234", "password1", "password12", "password123", "password1234", "password12345",
  "123456789012", "1234567890123", "12345678901", "123456789", "1234567890", "12345678", "11111111", "00000000",
  "qwertyuiop", "qwertyuiop12", "qwerty123456", "qwerty12345", "qwertyuiopasdf", "asdfghjkl", "asdfghjkl123", "zxcvbnm", "1q2w3e4r5t", "1qaz2wsx3edc",
  "iloveyou", "iloveyou123", "letmein", "letmein12345", "welcome", "welcome123", "welcome12345", "admin", "admin123", "admin1234", "administrator",
  "monkey", "dragon", "football", "baseball", "superman", "sunshine", "princess", "shadow", "master", "abc123", "abcd1234", "abcdefgh1234",
  "changeme", "changeme123", "changeit", "default", "test1234", "testtest1234", "guest", "login", "secret", "trustno1",
  "sakura", "sakura1234", "yamada", "yamada1234", "tanaka", "tanaka1234", "suzuki", "suzuki1234", "nihon", "nippon", "japan", "japan1234", "tokyo", "tokyo1234", "osaka",
  "talmo", "talmo1234", "talmo12345", "talmotalmo", "payroll", "payroll1234", "shift", "shift1234", "demo", "demopass", "demo-pass-1234",
];
const COMMON_SET = new Set(COMMON.map(squash));

function squash(s: string): string {
  return s.toLowerCase().normalize("NFKC").replace(/[^a-z0-9ぁ-んァ-ヶ一-龠]/g, "");
}

export type PasswordContext = { loginId?: string; names?: string[] };
export type PasswordCheck = { ok: true } | { ok: false; message: string };

function isRepetitive(s: string): boolean {
  if (/^(.)\1+$/.test(s)) return true; // aaaaaaaaaaaa
  for (let n = 2; n <= 4; n++) {
    const unit = s.slice(0, n);
    if (s.length >= n * 3 && unit.repeat(Math.ceil(s.length / n)).startsWith(s)) return true; // abababababab / 123123123123
  }
  return false;
}

function isSequential(s: string): boolean {
  // 連番(昇順・降順)が全体の大半。12345678901234 / abcdefghijkl / 987654321098
  let run = 1;
  let best = 1;
  for (let i = 1; i < s.length; i++) {
    const d = s.charCodeAt(i) - s.charCodeAt(i - 1);
    if (d === 1 || d === -1) {
      run = i > 1 && s.charCodeAt(i - 1) - s.charCodeAt(i - 2) === d ? run + 1 : 2;
    } else {
      run = 1;
    }
    best = Math.max(best, run);
  }
  return best >= Math.ceil(s.length * 0.75) && best >= 6;
}

export function checkPassword(password: string, ctx: PasswordContext = {}): PasswordCheck {
  if (typeof password !== "string") return { ok: false, message: "パスワードを入力してください" };
  if ([...password].length < PASSWORD_MIN_LENGTH) return { ok: false, message: `パスワードは${PASSWORD_MIN_LENGTH}文字以上で入力してください` };
  if (Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) return { ok: false, message: "パスワードが長すぎます(半角で72文字以内にしてください)" };
  if (/[\u0000-\u001f\u007f]/.test(password)) return { ok: false, message: "パスワードに使用できない文字が含まれています" };
  if (/^\s|\s$/.test(password)) return { ok: false, message: "パスワードの先頭・末尾に空白は使えません" };

  const s = squash(password);
  if (COMMON_SET.has(s)) return { ok: false, message: "よく使われるパスワードのため使用できません。別のパスワードにしてください" };
  for (const c of COMMON_SET) {
    // よく使われる語に数字や記号を少し足しただけのもの(例: Password!2026)
    if (c.length >= 6 && s.includes(c) && s.length - c.length <= 6) return { ok: false, message: "よく使われるパスワードに近いため使用できません。別のパスワードにしてください" };
  }
  if (isRepetitive(s) || isSequential(s)) return { ok: false, message: "同じ文字の繰り返しや連番は使用できません" };
  if (new Set(s).size < 5) return { ok: false, message: "文字の種類が少なすぎます。別のパスワードにしてください" };

  const login = squash(ctx.loginId ?? "");
  if (login.length >= 3 && s.includes(login)) return { ok: false, message: "ログインIDを含むパスワードは使用できません" };
  for (const n of ctx.names ?? []) {
    const nm = squash(n);
    if (nm.length >= 2 && s.includes(nm)) return { ok: false, message: "氏名を含むパスワードは使用できません" };
  }
  return { ok: true };
}

/** ログインID(利用者が自分で決める)の形式: 英小文字・数字・ . _ - @ の3〜64文字 */
export function normalizeLoginId(raw: string): string | null {
  const v = raw.normalize("NFKC").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._@+-]{2,63}$/.test(v) ? v : null;
}
