import { Suspense } from "react";
import { Breadcrumb } from "@/components/breadcrumb";
import { LanguageSwitcher } from "@/components/language-switcher";
import { SidebarToggle } from "@/components/sidebar";
import type { Locale } from "@/i18n/config";
import type { Dictionary } from "@/i18n/dictionaries";
import type { Course } from "@/lib/courses";

// data-site-header: LanguageSwitcher đo chiều cao header qua thuộc tính này để giữ vị trí đọc.
export function SiteHeader({ lang, dict, courses }: { lang: Locale; dict: Dictionary; courses: Course[] }) {
  return (
    <header
      data-site-header
      className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-3 border-b border-zinc-200 bg-white/80 px-4 backdrop-blur lg:px-8 dark:border-zinc-800 dark:bg-black/80"
    >
      <SidebarToggle label={dict.sidebar.open} />
      {/* usePathname cần dữ liệu lúc request -> bọc Suspense để phần còn lại vẫn prerender được */}
      <Suspense>
        <Breadcrumb lang={lang} courses={courses} home={dict.sidebar.home} />
      </Suspense>
      <div className="ml-auto shrink-0">
        <Suspense>
          <LanguageSwitcher current={lang} label={dict.language} />
        </Suspense>
      </div>
    </header>
  );
}
