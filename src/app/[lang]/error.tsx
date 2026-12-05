"use client";

import { useParams } from "next/navigation";
import { defaultLocale, hasLocale } from "@/i18n/config";
import en from "@/i18n/dictionaries/en.json";
import vi from "@/i18n/dictionaries/vi.json";

export default function Error({ retry }: { error: unknown; retry: () => void }) {
  const { lang } = useParams<{ lang: string }>();
  const dict = { vi, en }[hasLocale(lang) ? lang : defaultLocale].error;

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">{dict.title}</h1>
      <p className="text-zinc-600 dark:text-zinc-400">{dict.hint}</p>
      <button onClick={() => retry()} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white">
        {dict.retry}
      </button>
    </div>
  );
}
