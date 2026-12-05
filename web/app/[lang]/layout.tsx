import type { Metadata } from "next";
import { Geist_Mono, Inter } from "next/font/google";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { LanguageSwitcher } from "@/components/language-switcher";
import { Sidebar, SidebarProvider, SidebarToggle } from "@/components/sidebar";
import { hasLocale, locales } from "@/lib/i18n";
import { getCourses } from "@/lib/lessons";
import { getDictionary } from "./dictionaries";
import "../globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin", "vietnamese"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export function generateStaticParams() {
  return locales.map((lang) => ({ lang }));
}

export async function generateMetadata({ params }: LayoutProps<"/[lang]">): Promise<Metadata> {
  const { lang } = await params;
  if (!hasLocale(lang)) return {};
  const dict = await getDictionary(lang);
  return { title: "Node.js Mastery", description: dict.meta.description };
}

export default async function RootLayout({ children, params }: LayoutProps<"/[lang]">) {
  const { lang } = await params;
  if (!hasLocale(lang)) notFound();
  const dict = await getDictionary(lang);

  return (
    <html lang={lang} className={`${inter.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">
        <SidebarProvider>
          {/* header phải là con trực tiếp của body: LanguageSwitcher đo chiều cao qua "body > header" */}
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
          <div className="mx-auto flex w-full max-w-7xl flex-1">
            {/* Sidebar nằm ngoài <main>: LanguageSwitcher đánh số các block trong main để giữ vị trí đọc */}
            <Sidebar lang={lang} courses={getCourses(lang)} label={dict.sidebar.title} />
            <main className="min-w-0 flex-1 px-4 py-8 lg:px-12">
              <div className="mx-auto max-w-3xl">{children}</div>
            </main>
          </div>
        </SidebarProvider>
      </body>
    </html>
  );
}
