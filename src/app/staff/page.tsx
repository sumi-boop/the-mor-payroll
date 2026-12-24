import type { Metadata, ResolvingMetadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";

// LINEなどで共有する公開の入口。文言の出所はルートレイアウトの openGraph だけ(title / description をそこから引き継ぐ)。
// openGraph はここで指定しない(指定するとレイアウトの画像などが置き換わって消える)。
export async function generateMetadata(_props: PageProps<"/staff">, parent: ResolvingMetadata): Promise<Metadata> {
  const { openGraph } = await parent;
  return { title: openGraph?.title?.absolute, description: openGraph?.description };
}

/** 未ログインでも見える固定の案内だけ(業務データは読まない)。ログインの要否は遷移先の /talmo/employee が判定する */
export default function StaffEntryPage() {
  return (
    <main className="flex flex-1 items-center justify-center px-5 py-8">
      <div className="w-full max-w-sm text-center">
        <h1 className="text-3xl font-bold tracking-wide text-primary">TALMO</h1>
        <p className="mt-1 text-sm text-muted-foreground">シフト・勤怠・給与</p>
        <Button asChild size="lg" className="mt-8 h-12 w-full text-base">
          <Link href="/talmo/employee" prefetch={false}>従業員ページを開く</Link>
        </Button>
      </div>
    </main>
  );
}
