import Link from "next/link";
import { ArrowRight, ClipboardList } from "lucide-react";
import { Button } from "@/components/ui/button";

type EmptyStateAction = {
  href: string;
  label: string;
  variant?: "default" | "outline";
};

export function EmptyState({
  title,
  description,
  actions = [],
}: {
  title: string;
  description: string;
  actions?: EmptyStateAction[];
}) {
  return (
    <div className="rounded-lg border border-dashed border-border bg-card px-5 py-10 text-center">
      <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-md border border-border bg-card text-primary">
        <ClipboardList className="h-5 w-5" aria-hidden="true" />
      </div>
      <h2 className="mt-4 text-base font-semibold text-primary">{title}</h2>
      <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-muted-foreground">{description}</p>
      {actions.length > 0 && (
        <div className="mt-5 flex flex-col justify-center gap-2 sm:flex-row">
          {actions.map((action) => (
            <Button key={`${action.href}-${action.label}`} asChild variant={action.variant ?? "default"}>
              <Link href={action.href}>
                {action.label}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
