import type { Metadata } from "next";
import { Geist_Mono, Inter } from "next/font/google";
import { notFound } from "next/navigation";
import { Sidebar, SidebarProvider } from "@/components/sidebar";
import { SiteHeader } from "@/components/site-header";
import { hasLocale, locales } from "@/i18n/config";
import { getDictionary } from "@/i18n/dictionaries";
import { getCourses } from "@/lib/courses";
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
  const courses = getCourses(lang);

  return (
    <html lang={lang} className={`${inter.variable} ${geistMono.variable} antialiased`}>
      <body>
        <SidebarProvider>
          <div className="flex min-h-dvh">
            <Sidebar lang={lang} courses={courses} labels={dict.sidebar} />
            <div className="flex min-w-0 flex-1 flex-col">
              <SiteHeader lang={lang} dict={dict} courses={courses} />
              {/* Sidebar nằm ngoài <main>: LanguageSwitcher đánh số các block trong main để giữ vị trí đọc */}
              <main className="flex-1 px-4 py-10 lg:px-8">
                <div className="mx-auto max-w-[1620px]">{children}</div>
              </main>
            </div>
          </div>
        </SidebarProvider>
      </body>
    </html>
  );
}
