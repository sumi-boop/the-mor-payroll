import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "お申込みを中止しました | TALMO" };

export default function BillingCancelPage() {
  return (
    <div>
      <h1 className="text-2xl font-bold text-primary">お申込みを中止しました</h1>
      <p className="mt-4 leading-relaxed">決済は行われていません。あらためてお申込みになる場合は、料金ページからお進みください。</p>
      <p className="mt-6"><Link href="/pricing" className="text-primary underline">料金ページへ戻る</Link></p>
    </div>
  );
}
