import { LEGAL_UPDATED_AT } from "@/lib/legal/conditions";

export type LegalSection = { title: string; body: string[] };

/** 法務ページ共通の本文表示 */
export function LegalDocument({ title, sections, intro }: { title: string; sections: LegalSection[]; intro?: string }) {
  return (
    <article>
      <h1 className="text-2xl font-bold text-primary">{title}</h1>
      <p className="mt-1 text-sm text-muted-foreground">最終更新: {LEGAL_UPDATED_AT}</p>
      {intro && <p className="mt-4 leading-relaxed">{intro}</p>}
      {sections.map((s) => (
        <section key={s.title} className="mt-6">
          <h2 className="text-lg font-bold">{s.title}</h2>
          {s.body.map((t) => (
            <p key={t} className="mt-2 leading-relaxed">{t}</p>
          ))}
        </section>
      ))}
    </article>
  );
}
