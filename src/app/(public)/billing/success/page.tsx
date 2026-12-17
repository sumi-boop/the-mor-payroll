import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "お手続きを受け付けました | TALMO" };

/** この画面は権限を付与しない。契約の反映は、Stripeからの署名つき通知を受けたあとにだけ行う */
export default function BillingSuccessPage() {
  return (
    <div>
      <h1 className="text-2xl font-bold text-primary">お手続きを受け付けました</h1>
      <p className="mt-4 leading-relaxed">決済の結果の反映には、しばらくかかることがあります。反映されるまで、ご利用状況は変わりません。</p>
      <p className="mt-2 leading-relaxed">反映後も使えない場合は、料金ページで契約の状態をご確認ください。</p>
      <p className="mt-6"><Link href="/pricing" className="text-primary underline">料金ページで契約の状態を確認する</Link></p>
    </div>
  );
}
