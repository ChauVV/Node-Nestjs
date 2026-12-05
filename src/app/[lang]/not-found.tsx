"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { defaultLocale, hasLocale } from "@/i18n/config";
import en from "@/i18n/dictionaries/en.json";
import vi from "@/i18n/dictionaries/vi.json";

// not-found không nhận params -> đọc locale từ URL ở client.
export default function NotFound() {
  const { lang } = useParams<{ lang: string }>();
  const locale = hasLocale(lang) ? lang : defaultLocale;
  const dict = { vi, en }[locale].notFound;

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">{dict.title}</h1>
      <Link href={`/${locale}`} className="text-emerald-600 hover:underline">
        {dict.back}
      </Link>
    </div>
  );
}
