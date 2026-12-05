import Link from "next/link";
import { Suspense } from "react";
import { LanguageSwitcher } from "@/components/language-switcher";
import { SidebarToggle } from "@/components/sidebar";
import type { Locale } from "@/i18n/config";
import type { Dictionary } from "@/i18n/dictionaries";

// Phải được render là con trực tiếp của <body>: LanguageSwitcher đo chiều cao header qua "body > header".
export function SiteHeader({ lang, dict }: { lang: Locale; dict: Dictionary }) {
  return (
    <header className="sticky top-0 z-50 h-14 border-b border-zinc-200 bg-white/80 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/80">
      <nav className="mx-auto flex h-full max-w-7xl items-center justify-between gap-3 px-4">
        <div className="flex items-center gap-2">
          <SidebarToggle label={dict.sidebar.open} />
          <Link href={`/${lang}`} className="font-semibold">
            <span className="text-emerald-600">⬢</span> Node.js Mastery
          </Link>
        </div>
        {/* usePathname cần dữ liệu lúc request -> bọc Suspense để phần còn lại vẫn prerender được */}
        <Suspense>
          <LanguageSwitcher current={lang} label={dict.language} />
        </Suspense>
      </nav>
    </header>
  );
}
