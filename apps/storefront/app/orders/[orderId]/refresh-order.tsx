"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";

export function RefreshOrder({ label }: { label: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    const interval = setInterval(() => router.refresh(), 2500);
    const timeout = setTimeout(() => clearInterval(interval), 30_000);
    return () => {
      clearInterval(interval);
      clearTimeout(timeout);
    };
  }, [router]);
  return (
    <button
      className="button outline"
      type="button"
      disabled={pending}
      onClick={() => startTransition(() => router.refresh())}
    >
      {label}
    </button>
  );
}
