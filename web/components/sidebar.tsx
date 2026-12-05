"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, Suspense, use, useEffect, useRef, useState, type ReactNode } from "react";
import type { Course } from "@/lib/lessons";

// Menu các khóa học: luôn hiện ở cột trái trên màn hình rộng (lg+), là drawer trượt ra trên mobile.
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
      className="-ml-1 rounded-md p-1.5 text-zinc-600 hover:bg-zinc-100 lg:hidden dark:text-zinc-400 dark:hover:bg-zinc-800"
    >
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <path d="M3 5h14M3 10h14M3 15h14" strokeLinecap="round" />
      </svg>
    </button>
  );
}

interface NavProps {
  lang: string;
  courses: Course[];
  label: string;
}

export function Sidebar(props: NavProps) {
  const { open, setOpen } = use(SidebarContext);

  return (
    <>
      {/* Nền mờ phía sau drawer (chỉ mobile) */}
      <div
        aria-hidden="true"
        onClick={() => setOpen(false)}
        className={`fixed inset-0 top-14 z-30 bg-black/30 transition-opacity lg:hidden ${open ? "opacity-100" : "pointer-events-none opacity-0"}`}
      />
      <aside
        id="course-sidebar"
        aria-label={props.label}
        className={`fixed top-14 bottom-0 left-0 z-40 w-72 shrink-0 border-r border-zinc-200 bg-white transition-transform lg:sticky lg:z-0 lg:h-[calc(100dvh-3.5rem)] lg:translate-x-0 lg:bg-transparent dark:border-zinc-800 dark:bg-zinc-950 lg:dark:bg-transparent ${open ? "translate-x-0" : "-translate-x-full"}`}
      >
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

function CourseNav({ lang, courses, pathname }: NavProps & { pathname: string }) {
  const { setOpen } = use(SidebarContext);
  const scrollRef = useRef<HTMLElement>(null);

  // Khóa đang xem: từ URL bài học (/vi/lessons/<id>) hoặc trang khóa học (/vi/courses/<id>).
  const activeLesson = pathname.match(/\/lessons\/([^/]+)/)?.[1] ?? null;
  const activeCourse =
    pathname.match(/\/courses\/([^/]+)/)?.[1] ??
    courses.find((c) => c.levels.some((l) => l.lessons.some((lesson) => lesson.id === activeLesson)))?.id ??
    null;

  // Khóa nào đang mở. Khi chuyển sang khóa khác (qua link), tự mở khóa đó
  // (cập nhật state ngay trong render thay vì useEffect, theo hướng dẫn của React).
  const [expanded, setExpanded] = useState(() => new Set([activeCourse ?? courses[0]?.id]));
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

  return (
    <nav ref={scrollRef} className="h-full overflow-y-auto overscroll-contain px-2 py-3">
      {courses.map((course) => {
        const isOpen = expanded.has(course.id);
        const isActive = course.id === activeCourse;
        let n = 0;
        return (
          <section key={course.id} className="mb-1">
            <button
              type="button"
              onClick={() => toggle(course.id)}
              aria-expanded={isOpen}
              aria-controls={`course-${course.id}`}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-900 ${
                isActive ? "text-emerald-700 dark:text-emerald-400" : ""
              }`}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                aria-hidden="true"
                className={`shrink-0 text-zinc-400 transition-transform ${isOpen ? "rotate-90" : ""}`}
              >
                <path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              <span className="flex-1">{course.title}</span>
              <span className="text-xs font-normal text-zinc-400 tabular-nums">{course.lessonCount}</span>
            </button>

            {isOpen && (
              <div id={`course-${course.id}`} className="mt-1 mb-3 ml-3 border-l border-zinc-200 pl-2 dark:border-zinc-800">
                <Link
                  href={`/${lang}/courses/${course.id}`}
                  onClick={() => setOpen(false)}
                  aria-current={pathname.endsWith(`/courses/${course.id}`) ? "page" : undefined}
                  className="mb-2 block rounded-md px-2 py-1 text-xs text-zinc-500 hover:text-zinc-900 aria-[current=page]:font-medium aria-[current=page]:text-emerald-700 dark:hover:text-zinc-100 dark:aria-[current=page]:text-emerald-400"
                >
                  {course.description}
                </Link>
                {course.levels.map((level) => (
                  <div key={level.title} className="mb-3">
                    <h3 className="px-2 pb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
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
                              className={`flex gap-2 rounded-md px-2 py-1.5 text-sm leading-snug ${
                                active
                                  ? "bg-emerald-50 font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                                  : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900"
                              }`}
                            >
                              <span className="w-5 shrink-0 text-right text-zinc-400 tabular-nums">{++n}.</span>
                              <span>{lesson.title}</span>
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
  );
}
