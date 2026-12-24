"use client";

/**
 * 従業員本人: 個人情報・振込口座。
 * - 保存済みの口座番号は画面にも通信にも載らない(末尾4桁と「登録済み」だけ)。変更するときだけ新しい番号を入力する。
 * - 入力内容は localStorage / sessionStorage / URL に残さない(この画面の状態だけ)。
 * - マイナンバー・扶養家族・控除証明書の入力欄は作らない。
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { type ApiOutcome, Field, Section, StateBadge, StatusLine, api, selectCls, useAction } from "../kit";

type Fields = {
  name: string; nameKana: string; birthDate: string;
  postalCode: string; prefecture: string; city: string; street: string; building: string;
  currentSameAsResident: boolean;
  currentPostalCode: string; currentPrefecture: string; currentCity: string; currentStreet: string; currentBuilding: string;
  lineName: string; stationName: string; email: string; // 電話番号は入力欄を廃止(保存済みの値は触らない。送信もしない)
  bankCode: string; bankName: string; branchCode: string; branchName: string; accountType: "" | "ordinary" | "checking"; accountHolderKana: string;
};
type View = Fields & { bankAccountLast4: string; bankAccountConfigured: boolean };
type GetRes = { exists: boolean; version: number; profile: View | null; updatedAt: string | null; complete: boolean; missing: string[]; emailManaged?: boolean };
type SaveRes = { saved: boolean; version: number; complete: boolean; missing: string[]; bankAccountConfigured: boolean; bankAccountLast4: string };

const EMPTY: Fields = {
  name: "", nameKana: "", birthDate: "", postalCode: "", prefecture: "", city: "", street: "", building: "",
  currentSameAsResident: true, currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "",
  lineName: "", stationName: "", email: "", bankCode: "", bankName: "", branchCode: "", branchName: "", accountType: "", accountHolderKana: "",
};

export function PrivateProfilePanel({ go }: { go?: (tab: string, focusId?: string) => void } = {}) {
  const [f, setF] = useState<Fields>(EMPTY);
  const [emailManaged, setEmailManaged] = useState(false); // 連絡先・認証用の兼用メールに登録済み(ここでは変えない)
  const [account, setAccount] = useState(""); // 新しい口座番号の入力だけ。既存の値は持たない
  const [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState<string[]>([]);
  const [complete, setComplete] = useState(false);
  const [bank, setBank] = useState<{ configured: boolean; last4: string }>({ configured: false, last4: "" });
  const act = useAction();

  const apply = useCallback((r: ApiOutcome<GetRes>) => {
    if (!r.ok) {
      act.setPhase("error");
      act.setMessage(`失敗: ${r.error}`);
      return;
    }
    setVersion(r.data.version);
    setMissing(r.data.missing);
    setComplete(r.data.complete);
    setEmailManaged(r.data.emailManaged === true);
    if (r.data.profile) {
      // 電話番号は画面では扱わない。保存時は送らないので、サーバーの保存済みの値が残る
      const { bankAccountConfigured, bankAccountLast4, phone: _phone, ...rest } = r.data.profile as View & { phone?: string };
      void _phone;
      setF(rest);
      setBank({ configured: bankAccountConfigured, last4: bankAccountLast4 });
    }
    setLoaded(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const load = useCallback(() => api<GetRes>("employee/private-profile").then(apply), [apply]);
  useEffect(() => {
    void api<GetRes>("employee/private-profile").then(apply);
  }, [apply]);

  const set = (patch: Partial<Fields>) => {
    setF((cur) => ({ ...cur, ...patch }));
    act.markUnsaved();
  };
  const text = (key: keyof Fields) => ({
    value: f[key] as string,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => set({ [key]: e.target.value } as Partial<Fields>),
  });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const r = await act.run(() => api<SaveRes>("employee/private-profile", { method: "POST", body: { ...f, accountNumber: account, expectedVersion: version } }));
    if (r.ok) {
      setVersion(r.data.version);
      setMissing(r.data.missing);
      setComplete(r.data.complete);
      setBank({ configured: r.data.bankAccountConfigured, last4: r.data.bankAccountLast4 });
      setAccount(""); // 入力した口座番号を画面に残さない
    } else if (r.status === 409) {
      // 他の端末で更新された。入力中の内容は残したまま、最新の版だけ読み直させる
      act.setMessage(`失敗: ${r.error}`);
    }
  }

  if (!loaded) return act.phase === "error" ? <StatusLine phase={act.phase} message={act.message} /> : <p className="text-sm">読み込み中…</p>;

  return (
    <form onSubmit={save} className="flex flex-col gap-6" autoComplete="off">
      <Section title="入力状況">
        <div className="flex flex-wrap items-center gap-2">
          {complete ? <StateBadge kind="ok">必須項目は入力済み</StateBadge> : <StateBadge kind="warn">未入力の必須項目があります</StateBadge>}
          {version > 0 && <StateBadge kind="done">保存済み</StateBadge>}
        </div>
        {missing.length > 0 && (
          <p className="mt-2 text-sm text-warn-text">未入力(必須): {missing.join("、")}</p>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          入力した内容は暗号化して保存され、本人と給与担当者だけが扱います(店長には表示されません)。マイナンバーはこの画面では入力しません。
        </p>
        <p className="mt-1 text-xs text-muted-foreground" data-testid="pp-required-legend">
          <span className="font-semibold text-foreground">※</span> は、「必須項目は入力済み」になるために必要な項目です。途中まででも保存できます。ついていない項目(住所を含む)は任意です。
        </p>
      </Section>

      <Section title="本人情報">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="氏名(漢字)※" htmlFor="pp-name"><Input id="pp-name" maxLength={60} autoComplete="name" {...text("name")} /></Field>
          <Field label="氏名(カナ・全角)※" htmlFor="pp-kana"><Input id="pp-kana" maxLength={60} {...text("nameKana")} /></Field>
          <Field label="生年月日※" htmlFor="pp-birth"><Input id="pp-birth" type="date" max="9999-12-31" {...text("birthDate")} /></Field>
        </div>
      </Section>

      <Section title="住民票の住所(任意)">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="郵便番号(7桁)" htmlFor="pp-zip"><Input id="pp-zip" inputMode="numeric" maxLength={8} placeholder="1234567" {...text("postalCode")} /></Field>
          <Field label="都道府県" htmlFor="pp-pref"><Input id="pp-pref" maxLength={10} placeholder="東京都" {...text("prefecture")} /></Field>
          <Field label="市区町村" htmlFor="pp-city"><Input id="pp-city" maxLength={60} {...text("city")} /></Field>
          <Field label="町名・番地" htmlFor="pp-street"><Input id="pp-street" maxLength={100} {...text("street")} /></Field>
          <Field label="建物名・部屋番号(任意)" htmlFor="pp-bldg" className="sm:col-span-2"><Input id="pp-bldg" maxLength={100} {...text("building")} /></Field>
        </div>
      </Section>

      <Section title="現住所(任意)">
        <label className="flex min-h-10 items-center gap-2 text-sm">
          <Checkbox checked={f.currentSameAsResident} onCheckedChange={(v) => set({ currentSameAsResident: v === true })} aria-label="現住所は住民票の住所と同じ" />
          現住所は住民票の住所と同じ
        </label>
        {!f.currentSameAsResident && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <Field label="郵便番号(7桁)" htmlFor="pp-czip"><Input id="pp-czip" inputMode="numeric" maxLength={8} {...text("currentPostalCode")} /></Field>
            <Field label="都道府県" htmlFor="pp-cpref"><Input id="pp-cpref" maxLength={10} {...text("currentPrefecture")} /></Field>
            <Field label="市区町村" htmlFor="pp-ccity"><Input id="pp-ccity" maxLength={60} {...text("currentCity")} /></Field>
            <Field label="町名・番地" htmlFor="pp-cstreet"><Input id="pp-cstreet" maxLength={100} {...text("currentStreet")} /></Field>
            <Field label="建物名・部屋番号(任意)" htmlFor="pp-cbldg" className="sm:col-span-2"><Input id="pp-cbldg" maxLength={100} {...text("currentBuilding")} /></Field>
          </div>
        )}
      </Section>

      <Section title="最寄駅・連絡先">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="路線名(任意)" htmlFor="pp-line"><Input id="pp-line" maxLength={60} {...text("lineName")} /></Field>
          <Field label="最寄駅※" htmlFor="pp-station"><Input id="pp-station" maxLength={60} {...text("stationName")} /></Field>
          {/* メールアドレスの入力欄はここには置かない(確認なしで入力できる欄が、認証用の宛先と食い違って紛らわしいため)。登録・変更はホームの確認つきの手順だけ。
              以前に自己申告で保存された連絡先がある場合は、確認が済むまで、そのまま(変更せずに)表示する */}
          <div className="sm:col-span-2" data-testid="pp-mail-block">
            <p className="text-sm font-medium">連絡先・認証用のメールアドレス</p>
            <p className="mt-1 break-all text-sm" data-testid="pp-mail-value">
              {f.email ? f.email : <span className="text-muted-foreground">未登録</span>}
              {f.email && <StateBadge kind={emailManaged ? "ok" : "warn"}>{emailManaged ? "確認済み(パスワード再設定にも使用)" : "自己申告(未確認)"}</StateBadge>}
            </p>
            <p id="pp-mail-note" className="mt-1 text-xs text-muted-foreground" data-testid="pp-mail-note">
              {emailManaged
                ? "連絡先とパスワード再設定の宛先は同じアドレスです。変更するときは、ホームの「連絡先・認証用メールアドレス」から、確認メールの手順で行います。"
                : f.email
                  ? "年末調整などの書類用に、以前に入力された連絡先です(確認前のため、パスワード再設定の宛先とは別です)。確認つきで登録すると、連絡先とパスワード再設定の宛先が同じアドレスになります。"
                  : "確認メールの手順で登録すると、連絡先とパスワード再設定の宛先が同じアドレスになります。"}
            </p>
            {go && (
              <Button type="button" variant="outline" size="sm" className="mt-2 min-h-10" data-testid="pp-mail-go" onClick={() => go("home", "recovery-email-input")}>
                {emailManaged ? "メールアドレスを変更する" : "メールアドレスを登録する"}(ホームへ)
              </Button>
            )}
          </div>
        </div>
      </Section>

      <Section title="振込口座">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="金融機関コード(4桁)※" htmlFor="pp-bcode"><Input id="pp-bcode" inputMode="numeric" maxLength={4} placeholder="0001" {...text("bankCode")} /></Field>
          <Field label="金融機関名※" htmlFor="pp-bname"><Input id="pp-bname" maxLength={60} {...text("bankName")} /></Field>
          <Field label="支店コード(3桁)※" htmlFor="pp-brcode"><Input id="pp-brcode" inputMode="numeric" maxLength={3} placeholder="001" {...text("branchCode")} /></Field>
          <Field label="支店名※" htmlFor="pp-brname"><Input id="pp-brname" maxLength={60} {...text("branchName")} /></Field>
          <Field label="口座種別※" htmlFor="pp-type">
            <select id="pp-type" className={selectCls} value={f.accountType} onChange={(e) => set({ accountType: e.target.value as Fields["accountType"] })}>
              <option value="">選択してください</option>
              <option value="ordinary">普通</option>
              <option value="checking">当座</option>
            </select>
          </Field>
          <Field label={bank.configured ? "口座番号※(変更する場合のみ入力)" : "口座番号(4〜8桁)※"} htmlFor="pp-acct">
            <Input
              id="pp-acct" inputMode="numeric" maxLength={8} autoComplete="off" spellCheck={false}
              placeholder={bank.configured ? `登録済み(末尾 ${bank.last4})` : ""}
              value={account} onChange={(e) => { setAccount(e.target.value); act.markUnsaved(); }}
            />
          </Field>
          <Field label="口座名義(カナ・全角)※" htmlFor="pp-holder" className="sm:col-span-2"><Input id="pp-holder" maxLength={60} {...text("accountHolderKana")} /></Field>
        </div>
        <p className="mt-2 text-sm">
          {bank.configured ? <>口座番号: <span className="font-semibold tabular-nums">登録済み(末尾 {bank.last4})</span></> : <span className="text-warn-text">口座番号: 未登録</span>}
        </p>
      </Section>

      <div>
        <Button type="submit" className="h-12 w-full sm:w-auto" disabled={act.phase === "saving"}>保存する</Button>
        <StatusLine phase={act.phase} message={act.message} />
        {act.phase === "error" && version >= 0 && (
          <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void load()}>最新の状態を読み込み直す(入力中の内容は破棄されます)</Button>
        )}
      </div>
    </form>
  );
}
