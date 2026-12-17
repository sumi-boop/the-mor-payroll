/** 規約・プライバシーは草案。契約には使用しないことを、各ページの冒頭に常に表示する */
export function DraftBanner() {
  return (
    <div role="note" className="mb-6 border-2 border-accent p-4">
      <p className="font-bold text-warn-text">05確認用草案・契約には使用しません</p>
      <p className="mt-1 text-sm">この文書は確認のための草案です。法人の設立・内容の確認(05承認)が終わるまで、お申込みや契約の根拠にはなりません。</p>
    </div>
  );
}
