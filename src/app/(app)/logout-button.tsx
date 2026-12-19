"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

export function LogoutButton() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  async function handleLogout() {
    setError(null);
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (!res.ok) {
        // 端末保持の解除に失敗したときなど: ログアウトできたように見せない(まだログイン中)
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? "ログアウトできませんでした。もう一度お試しください");
        return;
      }
    } catch {
      setError("通信エラーのため、ログアウトできませんでした。もう一度お試しください");
      return;
    }
    router.push("/login");
    router.refresh();
  }
  return (
    <>
      <Button variant="outline" size="sm" className="min-h-11" onClick={handleLogout}>
        ログアウト
      </Button>
      {error && <span role="alert" className="text-xs text-error-text">{error}</span>}
    </>
  );
}
