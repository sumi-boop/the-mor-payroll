"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { Check, Menu } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";

export function ManagementMenu({
  filters,
  tabs,
}: {
  /** 全機能で共通の絞り込み。関数にすると、開いている機能に応じて出し分けられる(null なら何も出さない) */
  filters?: ReactNode | ((activeTab: string) => ReactNode);
  tabs: { value: string; label: string; content: ReactNode }[];
}) {
  const [value, setValue] = useState(tabs[0].value);
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const filterNode = typeof filters === "function" ? filters(value) : filters;
  const menu = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => menu.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus());
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !menu.current?.contains(e.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);

  function close() {
    setOpen(false);
    toggle.current?.focus();
  }

  function selectFeature(next: string) {
    setValue(next);
    close();
  }

  return (
    <Tabs.Root value={value} orientation="vertical" activationMode="manual"
      className="flex min-w-0 flex-col gap-5 lg:contents">
      <div ref={menu} className="relative flex min-w-0 items-center gap-3 border-b border-talmo-divider pb-2 lg:sticky lg:top-6 lg:col-start-1 lg:row-span-3 lg:row-start-1 lg:z-30 lg:flex-col lg:items-start lg:self-start lg:border-b-0 lg:pb-0"
        onKeyDown={(e) => { if (open && e.key === "Escape") { e.stopPropagation(); close(); } }}
        onBlur={(e) => { if (open && e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
        <button ref={toggle} type="button" className={buttonVariants({ variant: "outline", className: "min-h-11 shrink-0 text-primary aria-expanded:bg-talmo-leaf" })} aria-expanded={open}
          aria-controls={menuId} data-testid="management-menu-toggle" onClick={() => setOpen((cur) => !cur)}>
          <Menu aria-hidden="true" />メニュー
        </button>
        <p className="min-w-0 text-sm font-semibold" data-testid="management-active-menu">{tabs.find((t) => t.value === value)?.label}</p>
        <Tabs.List id={menuId} aria-label="管理メニュー" hidden={!open}
          className="absolute top-full left-0 z-30 max-h-[55dvh] w-64 max-w-full overflow-y-auto overscroll-contain rounded-lg border border-talmo-divider bg-card p-1 shadow-md lg:mt-2 lg:max-h-[calc(100dvh-8rem)] lg:w-full">
          {tabs.map((tab) => (
            <Tabs.Trigger key={tab.value} value={tab.value} onClick={() => selectFeature(tab.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  selectFeature(tab.value);
                }
              }}
              className="flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-talmo-paper focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary focus-visible:outline-none data-[state=active]:bg-talmo-leaf data-[state=active]:font-semibold data-[state=active]:text-primary">
              {tab.label}
              {value === tab.value && <Check className="size-4" aria-hidden="true" />}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
      </div>
      {filterNode ? <div className="min-w-0 lg:col-start-2 lg:row-start-2">{filterNode}</div> : null}
      {tabs.map((tab) => (
        <Tabs.Content key={tab.value} value={tab.value} className={`flex min-w-0 flex-col gap-3 focus-visible:outline-none lg:col-start-2 ${filterNode ? "lg:row-start-3" : "lg:row-start-2"}`}>
          {tab.content}
        </Tabs.Content>
      ))}
    </Tabs.Root>
  );
}
