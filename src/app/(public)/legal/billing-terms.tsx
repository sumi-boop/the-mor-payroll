import { BILLING_TERMS } from "@/lib/legal/conditions";
import { LegalLinks } from "./legal-links";

/** 料金・自動更新・解約・返金などの条件と、3法務ページへのリンク。料金ページとCheckout直前に同一の文面を出す */
export function BillingTerms({ heading = "お申込み前にご確認ください" }: { heading?: string }) {
  return (
    <section aria-label={heading} className="mt-6 border border-border p-4 text-sm">
      <h2 className="font-bold">{heading}</h2>
      <ul className="mt-2 list-disc space-y-1 pl-5 leading-relaxed">
        {BILLING_TERMS.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
      <p className="mt-3">お申込みにより、次の内容に同意いただいたものとして取り扱います。</p>
      <LegalLinks className="mt-1" />
    </section>
  );
}
