"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { locales, type Locale } from "@/lib/i18n";

export function LanguageSwitcher({ current, label }: { current: Locale; label: string }) {
  // "/vi/lessons/x" -> "/lessons/x": giữ nguyên trang, chỉ đổi locale.
  const rest = usePathname().replace(/^\/[^/]+/, "");

  return (
    <div role="group" aria-label={label} className="flex rounded-lg border border-zinc-300 p-0.5 text-sm dark:border-zinc-700">
      {locales.map((l) => (
        <Link
          key={l}
          href={`/${l}${rest}`}
          aria-current={l === current ? "true" : undefined}
          className={
            l === current
              ? "rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white"
              : "rounded-md px-2.5 py-1 text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          }
        >
          {l.toUpperCase()}
        </Link>
      ))}
    </div>
  );
}
