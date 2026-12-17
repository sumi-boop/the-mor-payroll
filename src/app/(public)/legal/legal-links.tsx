import Link from "next/link";
import { LEGAL_LINKS } from "@/lib/legal/conditions";

/** 3つの法務ページへのリンク(layout・料金・Checkout直前で共通) */
export function LegalLinks({ className = "" }: { className?: string }) {
  return (
    <ul className={`flex flex-wrap gap-x-4 gap-y-1 ${className}`}>
      {LEGAL_LINKS.map((l) => (
        <li key={l.href}>
          <Link href={l.href} className="text-primary underline">{l.label}</Link>
        </li>
      ))}
    </ul>
  );
}
