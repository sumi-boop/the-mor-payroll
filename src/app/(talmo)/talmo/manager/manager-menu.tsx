"use client";

import { useEffect, useId, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { Check, Menu } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";

export function ManagerMenu({ tabs }: { tabs: { value: string; label: string; content: React.ReactNode }[] }) {
  const [value, setValue] = useState(tabs[0].value);
  const [open, setOpen] = useState(false);
  const menuId = useId();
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
      onValueChange={setValue} className="flex min-w-0 flex-col gap-4">
      <div ref={menu} className="relative flex items-center justify-between gap-3 rounded-lg border border-talmo-divider bg-card px-3 py-1.5"
        onKeyDown={(e) => { if (open && e.key === "Escape") { e.stopPropagation(); close(); } }}
        onBlur={(e) => { if (open && e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
        <p className="text-sm font-semibold" data-testid="manager-active-menu">{tabs.find((t) => t.value === value)?.label}</p>
        <button ref={toggle} type="button" className={buttonVariants({ variant: "ghost", className: "min-h-11 text-primary" })} aria-expanded={open}
          aria-controls={menuId} data-testid="manager-menu-toggle" onClick={() => setOpen((cur) => !cur)}>
          <Menu aria-hidden="true" />メニュー
        </button>
        <Tabs.List id={menuId} aria-label="管理メニュー" hidden={!open}
          className="absolute top-full right-0 z-30 mt-1 w-56 max-w-[calc(100vw-2rem)] rounded-lg border border-talmo-divider bg-card p-1 shadow-md">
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
      {tabs.map((tab) => (
        <Tabs.Content key={tab.value} value={tab.value} className="flex min-w-0 flex-col gap-3 focus-visible:outline-none">
          {tab.content}
        </Tabs.Content>
      ))}
    </Tabs.Root>
  );
}
