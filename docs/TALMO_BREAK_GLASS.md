# TALMO break-glass(2FA回復・管理者ロックアウトの緊急解除)

> **現状: 無効(実運用では使えません)。** 独立した承認者2名を用意し、DB管理ロールで登録するまで、DBが全ての実行を拒否します(fail closed)。本番で必要になる前に、§6 の準備を済ませてください。

**画面・APIには存在しない**。運用CLI(`scripts/talmo-break-glass.ts`)と、`talmo_batch` だけが実行できるDB関数 `app_auth.break_glass_execute` のみ。固定のパスワード・環境変数による迂回・「管理者が画面で他人の2FAを解除する」機能は作らない(`tests/ops/break-glass-static.test.ts` が `src/` に参照がないことを検査)。

## 1. 使ってよい場合

- 利用者が認証アプリと回復コードの両方を失い、**本人確認が済んでいる**(§3)。
- 給与担当・店長の全員が2FAを通れず、業務が止まる(ロックアウト)。
- 侵害の疑いで、特定利用者の全セッションを即時に失効させたい(`revoke_sessions`)。

通常のパスワード忘れは、招待・パスワード再設定の仕組みを使う(break-glassではない)。パスワード再設定では **2FAは解除されない**(パスワードを奪われても第二要素が残る)。

## 2. 仕組み(承認はDBが検証する)

信頼の起点(trust anchor)は、**承認者2名以上のHMAC-SHA256秘密を保持する非公開表 `app_private.break_glass_approver`** です。

- 表は `app_private` スキーマにあり、`PUBLIC`・`talmo_app`・`talmo_batch` の権限を全て剥奪済み。**登録・無効化はDB管理/移行ロールだけ**(`register-approver` / `deactivate-approver`)。`talmo_batch` は読み取りも更新もできない(`tests/ops/break-glass.test.ts` が実DBで確認)。
- `app_auth.break_glass_execute`(SECURITY DEFINER、`talmo_batch` のみ実行可)が、次を**全てDB内で**検証する。1つでも欠ければ例外で全体が巻き戻る。
  1. 有効な承認者が2名以上登録されている(**未登録・1名のみなら fail closed**)。
  2. 提示された承認者が**別々の登録済み・有効な承認者**で、秘密(指紋)も別。
  3. 各承認者のHMACが、canonical request(法人ID・対象利用者ID・操作・理由・チケット・実行者・nonce・期限)に対して一致する。1項目の改変でも署名は無効。
  4. 期限が未来で、最長24時間(+1分)。時刻はDBの `clock_timestamp()` で判定し、呼び出し側から受け取らない。
  5. nonce が未使用(`break_glass_events.requestNonce` の一意制約により、同じ依頼の再実行=リプレイは拒否)。
  6. 理由は10〜500文字(制御文字なし)、チケット・実行者の形式。
- 実際の変更は内部関数 `app_private.break_glass_mutate` が行う。**誰にも EXECUTE を与えない**ため、`talmo_batch` が直接呼んで検証を迂回することはできない。HMAC関数 `app_private.hmac_sha256`(pgcrypto不要。RFC 4231のベクタで検証済み)も同様。
- 追記専用の証跡 `break_glass_events`(更新・削除はトリガーが拒否)と、法人の監査ログ `break_glass_<action>` を同一トランザクションで残す。

操作:
- `reset_two_factor`: 対象の2FA(秘密・回復コード)を削除し、`twoFactorVersion` と `sessionVersion` を上げる(全端末のセッション失効)。本人は次のログインで2FA設定へ誘導される(店長・給与担当は設定するまで業務へ進めない)。
- `revoke_sessions`: `sessionVersion` を上げ、全端末のセッションを失効させる。

**残るリスクと統制**:
- 承認者の秘密はDB管理ロールの保持者も知り得る(登録時に渡すため)。したがって **DB管理/移行ロールの資格情報と `talmo_batch` の資格情報は、別の担当が別々に保管**する。`talmo_batch` だけを持つ人は、承認者の秘密を読めず、2名分の署名を偽造できず、変更関数も呼べない。
- 管理ロール保持者が自分で承認者を登録して2名を偽装することは技術的に可能。対策は運用: 登録はチケット必須・2名以上の立会い、`list-approvers` と登録操作のDB監査ログを月次で確認、承認者は実行者・管理ロール保持者と別人にする。
- CLIは秘密をコマンドライン引数に取らない(0600のファイルのみ)。出力・ログ・監査には秘密・署名を出さない。

## 3. 本人確認(承認者が行う。記録をチケットに残す)

- 事前に登録された別経路(例: 社内の固定電話への折り返し、対面、ビデオ通話での顔と社員証の確認)。メール・チャットだけでの本人確認は不可。
- 依頼者(店長・経営者など)が対象者の在籍・役割を確認する。
- 確認方法・確認者・時刻をチケットに記録(理由欄にも要点を書く)。

## 4. 手順

CLIは `npm run ops:break-glass -- <サブコマンド>`。

### 4.1 承認者の準備(一度だけ。有効化の前提)

承認者は**独立した2名以上**(実行者・DB管理担当とは別人。不在に備え3名を推奨)。
```bash
# 各承認者が自分の端末で。秘密(0600)は承認者本人の端末だけ。指紋は公開してよい
npm run ops:break-glass -- keygen --out-dir ~/secure --approver-id approver-yamada
# DB管理担当へ、秘密を安全な経路(対面・暗号化)で渡す。チャット・メールで平文送信しない
# DB管理担当(DATABASE_URL=管理/移行ロール。dry-run既定)
npm run ops:break-glass -- register-approver --approver-id approver-yamada --secret-file <file>            # 確認
npm run ops:break-glass -- register-approver --approver-id approver-yamada --secret-file <file> --execute --allow-production
npm run ops:break-glass -- list-approvers      # ID・指紋・有効のみ表示(秘密は出さない)
```
有効な承認者が2名になるまで、break-glass は使えません。承認者の退職・紛失時は `deactivate-approver --approver-id <id> --execute` で無効化し、新しい承認者を登録します(有効が2名を下回れば自動的に fail closed)。

### 4.2 依頼 → 署名 → 実行
```bash
# 実行者
npm run ops:break-glass -- request --company-id <法人ID> --target-user <利用者ID> \
  --action reset_two_factor --reason "認証アプリの端末紛失。電話折り返しで本人確認済み" --ticket INC-1234 \
  --operator <実行者名> --out ./req.json
# 承認者A・承認者B(それぞれ、内容を確認してから別々に署名)
npm run ops:break-glass -- sign --request ./req.json --approver-id approver-yamada --secret-file ~/secure/approver-yamada.break-glass.secret
# 実行者(dry-run: 形式確認のみ。--verify-db を付けるとDBに承認を検証させ、必ず巻き戻す)
TALMO_BATCH_DATABASE_URL=<talmo_batch の接続先(sslmode=require)> \
npm run ops:break-glass -- execute --request ./req.json --operator <実行者名> \
  --target-user <利用者ID> --reason "<依頼と同じ理由>" --ticket INC-1234 [--verify-db]
# 本番で実行(明示フラグ・対象ID・理由・確認文字列がすべて必要)
npm run ops:break-glass -- execute ... --execute --confirm "BREAK-GLASS <利用者ID>" --allow-production
```

CLIが拒否する条件: 署名が別々の承認者2名分ない、内容と不一致、期限切れ・長すぎる期限、`--target-user`・`--reason`・`--ticket`・`--operator` が依頼と不一致、`--execute` で確認文字列が違う、本番(`NODE_ENV=production` または接続先がループバック以外)で `--allow-production` なし、接続ユーザーが `talmo_batch` でない、DBがTLSでない(ループバック以外)。既定は dry-run。署名の正否・承認者の登録・nonce・期限の**最終判定はDB**が行い、CLIの検査を迂回してもDBが拒否します。

実行後: ① チケットに証跡ID(`break_glass_events.id`)を記録 ② 本人へ、再ログイン後に2FAを再設定し**新しい回復コードを保管**するよう案内 ③ 翌営業日以内に事後レビュー(§5)。

## 5. 事後レビュー

月次で `break_glass_events` と監査ログ(`break_glass_*`)を、チケットと突き合わせる。理由・承認者・実行者・時刻が揃っているか、想定外の対象がないか。承認者の登録状況(`list-approvers`)に想定外の人・無効化漏れがないかも確認する。DBサーバーのログで `break_glass_execute` の呼び出しを検知し、**チケットのない実行**は即時にインシデントとして扱う。

```sql
SELECT "createdAt", "companyId", "targetUserId", action, ticket, operator, "approverAFingerprint", "approverBFingerprint"
FROM break_glass_events ORDER BY "createdAt" DESC LIMIT 50;
```

## 6. 本番で有効にするまでの準備(未実施)

1. 独立した承認者2名(推奨3名)を決め、各自が `keygen` で秘密を作る。
2. DB管理担当(承認者とは別人)が、立会いのもと `register-approver --execute` で登録し、`list-approvers` で「有効な承認者: 2名以上」を確認する。
3. `talmo_batch` と管理ロールの資格情報の保管担当を分ける。
4. 非本番DBで `--verify-db` による疎通リハーサルを行う(本番では未実施のまま)。
5. `npm run ops:db-audit`(承認者表・変更関数が app/batch から不可視であることの検査)が通ることを確認する。

## 7. 鍵の紛失・退職

- 承認者の秘密紛失・退職: `deactivate-approver` で無効化し、新しい承認者を `keygen` → `register-approver`。それまでに署名された未実行の依頼は期限(最長24時間)で失効。
- 有効な承認者は常に**3名以上**にし、1名不在でも二者が揃うようにする(2名を下回ると全体が使えなくなる)。
