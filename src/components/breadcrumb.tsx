"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment } from "react";
import type { Course } from "@/lib/courses";

// "Trang chủ / Node.js / Tự viết HTTP server..." theo URL hiện tại.
export function Breadcrumb({ lang, courses, home }: { lang: string; courses: Course[]; home: string }) {
  const pathname = usePathname();
  const lessonId = pathname.match(/\/lessons\/([^/]+)/)?.[1];
  const courseId = pathname.match(/\/courses\/([^/]+)/)?.[1];

  const crumbs: { label: string; href?: string }[] = [{ label: home, href: `/${lang}` }];
  for (const course of courses) {
    const lesson = course.levels.flatMap((l) => l.lessons).find((l) => l.id === lessonId);
    if (course.id === courseId || lesson) {
      crumbs.push({ label: course.title, href: lesson ? `/${lang}/courses/${course.id}` : undefined });
      if (lesson) crumbs.push({ label: lesson.title });
    }
  }
  if (crumbs.length === 1) delete crumbs[0].href; // đang ở trang chủ

  // Mobile chỉ hiện mục cuối (trang hiện tại) để header không tràn ngang.
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        return (
          <Fragment key={i}>
            {i > 0 && <span className="hidden text-zinc-300 sm:inline dark:text-zinc-700">/</span>}
            {c.href ? (
              <Link
                href={c.href}
                className={`shrink-0 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 ${last ? "" : "hidden sm:inline"}`}
              >
                {c.label}
              </Link>
            ) : (
              <span className="min-w-0 truncate font-medium" aria-current="page">
                {c.label}
              </span>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}
