"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, Suspense, use, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronIcon, CourseIcon, HomeIcon, MenuIcon, SearchIcon } from "@/components/icons";
import type { Course } from "@/lib/courses";

// Sidebar kiểu dashboard: luôn hiện ở cột trái (lg+), là drawer trên mobile.
// Trạng thái mở/đóng drawer dùng chung giữa nút trên header và sidebar -> context.

const SidebarContext = createContext<{ open: boolean; setOpen: (open: boolean) => void }>({
  open: false,
  setOpen: () => {},
});

export function SidebarProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden"; // không cuộn trang phía sau khi drawer mở
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [open]);

  return <SidebarContext value={{ open, setOpen }}>{children}</SidebarContext>;
}

export function SidebarToggle({ label }: { label: string }) {
  const { open, setOpen } = use(SidebarContext);
  return (
    <button
      type="button"
      onClick={() => setOpen(!open)}
      aria-label={label}
      aria-expanded={open}
      aria-controls="course-sidebar"
      className="-ml-1.5 rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 lg:hidden dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
    >
      <MenuIcon width={18} height={18} />
    </button>
  );
}

interface Labels {
  title: string;
  home: string;
  search: string;
  noResults: string;
}

interface NavProps {
  lang: string;
  courses: Course[];
  labels: Labels;
}

export function Sidebar(props: NavProps) {
  const { open, setOpen } = use(SidebarContext);

  return (
    <>
      {/* Nền mờ phía sau drawer (chỉ mobile) */}
      <div
        aria-hidden="true"
        onClick={() => setOpen(false)}
        className={`fixed inset-0 z-40 bg-black/40 transition-opacity lg:hidden ${open ? "opacity-100" : "pointer-events-none opacity-0"}`}
      />
      <aside
        id="course-sidebar"
        aria-label={props.labels.title}
        className={`fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] shrink-0 flex-col border-r border-zinc-200 bg-zinc-50 transition-transform lg:sticky lg:top-0 lg:h-dvh lg:translate-x-0 dark:border-zinc-800 dark:bg-zinc-950 ${open ? "translate-x-0" : "-translate-x-full"}`}
      >
        <Link
          href={`/${props.lang}`}
          onClick={() => setOpen(false)}
          className="flex h-14 shrink-0 items-center gap-2 px-4 text-sm font-semibold"
        >
          <span className="flex size-6 items-center justify-center rounded-md bg-emerald-600 text-xs text-white">⬢</span>
          Node.js Mastery
        </Link>
        {/* usePathname có thể suspend khi prerender URL lạ -> fallback là menu chưa chọn bài nào */}
        <Suspense fallback={<CourseNav {...props} pathname="" />}>
          <ActiveCourseNav {...props} />
        </Suspense>
      </aside>
    </>
  );
}

function ActiveCourseNav(props: NavProps) {
  return <CourseNav {...props} pathname={usePathname()} />;
}

/** Bỏ dấu tiếng Việt để tìm "dong bo" vẫn ra "đồng bộ". */
const normalize = (s: string) =>
  s.normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/đ/gi, "d").toLowerCase();

const itemClass = (active: boolean) =>
  `flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors ${
    active
      ? "bg-zinc-200/70 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-50"
      : "text-zinc-600 hover:bg-zinc-200/50 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-900 dark:hover:text-zinc-100"
  }`;

function CourseNav({ lang, courses, labels, pathname }: NavProps & { pathname: string }) {
  const { setOpen } = use(SidebarContext);
  const scrollRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");

  // Khóa đang xem: từ URL bài học (/vi/lessons/<id>) hoặc trang khóa học (/vi/courses/<id>).
  const activeLesson = pathname.match(/\/lessons\/([^/]+)/)?.[1] ?? null;
  const activeCourse =
    pathname.match(/\/courses\/([^/]+)/)?.[1] ??
    courses.find((c) => c.levels.some((l) => l.lessons.some((lesson) => lesson.id === activeLesson)))?.id ??
    null;
  const isHome = /^\/[^/]+\/?$/.test(pathname);

  // Khóa nào đang mở. Khi chuyển sang khóa khác (qua link), tự mở khóa đó
  // (cập nhật state ngay trong render thay vì useEffect, theo hướng dẫn của React).
  const [expanded, setExpanded] = useState(() => new Set(activeCourse ? [activeCourse] : []));
  const [seenCourse, setSeenCourse] = useState(activeCourse);
  if (activeCourse !== seenCourse) {
    setSeenCourse(activeCourse);
    if (activeCourse && !expanded.has(activeCourse)) setExpanded(new Set(expanded).add(activeCourse));
  }

  const toggle = (id: string) => {
    const next = new Set(expanded);
    if (!next.delete(id)) next.add(id);
    setExpanded(next);
  };

  // Phím "/" để nhảy vào ô tìm kiếm (trừ khi đang gõ ở ô nhập khác).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.key !== "/" || target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      e.preventDefault();
      setOpen(true); // mobile: mở drawer để thấy ô tìm kiếm
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [setOpen]);

  // Đưa bài đang mở vào vùng nhìn thấy của menu (chỉ cuộn menu, không cuộn trang).
  useEffect(() => {
    const box = scrollRef.current;
    const item = box?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!box || !item) return;
    const top = item.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    if (top < box.scrollTop || top + item.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = top - box.clientHeight / 2 + item.offsetHeight / 2;
    }
  }, [activeLesson]);

  // Đang tìm: chỉ giữ bài khớp, và mở mọi khóa có kết quả.
  const q = normalize(query.trim());
  const visible = courses
    .map((course) => {
      let n = 0;
      const levels = course.levels
        .map((level) => ({
          title: level.title,
          lessons: level.lessons
            .map((lesson) => ({ ...lesson, n: ++n }))
            .filter((lesson) => !q || normalize(lesson.title).includes(q)),
        }))
        .filter((level) => level.lessons.length > 0);
      return { ...course, levels };
    })
    .filter((course) => !q || course.levels.length > 0);

  return (
    <>
      <div className="px-3 pb-2">
        <label className="flex h-9 items-center gap-2 rounded-md border border-zinc-200 bg-white px-2.5 text-sm text-zinc-500 focus-within:border-zinc-400 dark:border-zinc-800 dark:bg-zinc-900 dark:focus-within:border-zinc-600">
          <SearchIcon className="shrink-0" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && (setQuery(""), e.currentTarget.blur())}
            placeholder={labels.search}
            aria-label={labels.search}
            className="min-w-0 flex-1 bg-transparent text-zinc-900 outline-none placeholder:text-zinc-500 dark:text-zinc-100 [&::-webkit-search-cancel-button]:hidden"
          />
          <kbd className="rounded border border-zinc-200 px-1.5 font-sans text-[11px] leading-5 dark:border-zinc-700">/</kbd>
        </label>
      </div>

      <nav ref={scrollRef} className="scrollbar-thin flex-1 overflow-y-auto overscroll-contain px-3 pb-6">
        {!q && (
          <Link
            href={`/${lang}`}
            onClick={() => setOpen(false)}
            aria-current={isHome ? "page" : undefined}
            className={itemClass(isHome)}
          >
            <HomeIcon className="shrink-0" />
            {labels.home}
          </Link>
        )}

        {!q && <div className="my-3 border-t border-zinc-200 dark:border-zinc-800" />}

        {visible.length === 0 && <p className="px-2 py-1.5 text-sm text-zinc-500">{labels.noResults}</p>}

        {visible.map((course) => {
          const isOpen = !!q || expanded.has(course.id);
          return (
            <section key={course.id} className="mb-0.5">
              <button
                type="button"
                onClick={() => toggle(course.id)}
                aria-expanded={isOpen}
                aria-controls={`course-${course.id}`}
                className={`${itemClass(false)} w-full ${course.id === activeCourse ? "!text-zinc-900 dark:!text-zinc-50" : ""}`}
              >
                <CourseIcon id={course.id} className="shrink-0" />
                <span className="flex-1 text-left leading-snug">{course.title}</span>
                <span className="text-xs text-zinc-400 tabular-nums dark:text-zinc-500">{course.lessonCount}</span>
                <ChevronIcon
                  width={14}
                  height={14}
                  className={`shrink-0 text-zinc-400 transition-transform ${isOpen ? "rotate-90" : ""}`}
                />
              </button>

              {isOpen && (
                <div id={`course-${course.id}`} className="mt-0.5 mb-2 ml-[17px] border-l border-zinc-200 pl-2 dark:border-zinc-800">
                  {course.levels.map((level) => (
                    <div key={level.title}>
                      <h3 className="px-2 pt-2.5 pb-1 text-[11px] font-medium tracking-wider text-zinc-400 uppercase dark:text-zinc-500">
                        {level.title}
                      </h3>
                      <ol>
                        {level.lessons.map((lesson) => {
                          const active = lesson.id === activeLesson;
                          return (
                            <li key={lesson.id}>
                              <Link
                                href={`/${lang}/lessons/${lesson.id}`}
                                onClick={() => setOpen(false)}
                                aria-current={active ? "page" : undefined}
                                title={lesson.title}
                                className={`${itemClass(active)} !gap-2 !py-1 text-[13px]`}
                              >
                                <span className="w-4 shrink-0 text-right text-xs text-zinc-400 tabular-nums dark:text-zinc-500">
                                  {lesson.n}
                                </span>
                                <span className="truncate">{lesson.title}</span>
                              </Link>
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  ))}
                </div>
              )}
            </section>
          );
        })}
      </nav>
    </>
  );
}
