"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { locales, type Locale } from "@/i18n/config";

// Đổi ngôn ngữ = đổi URL (/vi/... -> /en/...), tức là một lần điều hướng.
// Để người đọc không bị mất chỗ, trước khi chuyển ta ghi lại đoạn văn đang ở đầu
// màn hình (thứ tự block + đã đọc bao nhiêu % của block đó), sau khi chuyển thì
// cuộn tới đúng block tương ứng ở bản dịch. Hai bản dịch có cùng cấu trúc markdown
// nên thứ tự block khớp nhau, dù độ dài chữ khác nhau.
const KEY = "lang-switch-anchor";
const BLOCKS = "main :is(h1,h2,h3,h4,p,li,pre,blockquote,table)";

type Anchor = { path: string; index: number; ratio: number; docRatio: number };

function headerOffset() {
  return document.querySelector("[data-site-header]")?.getBoundingClientRect().bottom ?? 0;
}

function saveAnchor(path: string) {
  const top = headerOffset();
  const blocks = Array.from(document.querySelectorAll<HTMLElement>(BLOCKS));
  const index = blocks.findIndex((el) => el.getBoundingClientRect().bottom > top);
  const rect = blocks[index]?.getBoundingClientRect();
  const ratio = rect ? Math.min(1, Math.max(0, (top - rect.top) / rect.height)) : 0;
  const max = document.documentElement.scrollHeight - innerHeight;
  const anchor: Anchor = { path, index, ratio, docRatio: max > 0 ? scrollY / max : 0 };
  sessionStorage.setItem(KEY, JSON.stringify(anchor));
}

function restoreAnchor(path: string) {
  const raw = sessionStorage.getItem(KEY);
  if (!raw) return;
  const anchor: Anchor = JSON.parse(raw);
  if (anchor.path !== path) return;
  sessionStorage.removeItem(KEY);

  // Nội dung có thể chưa render xong (vd. loading.tsx ở dev) -> thử lại vài frame.
  let frames = 0;
  const tryScroll = () => {
    const blocks = document.querySelectorAll<HTMLElement>(BLOCKS);
    const el = blocks[anchor.index];
    if (el) {
      const rect = el.getBoundingClientRect();
      window.scrollTo({ top: scrollY + rect.top + anchor.ratio * rect.height - headerOffset(), behavior: "instant" });
    } else if (++frames < 120) {
      requestAnimationFrame(tryScroll);
    } else {
      // Cấu trúc không khớp: cuộn theo tỉ lệ chiều dài trang.
      const max = document.documentElement.scrollHeight - innerHeight;
      window.scrollTo({ top: anchor.docRatio * max, behavior: "instant" });
    }
  };
  tryScroll();
}

export function LanguageSwitcher({ current, label }: { current: Locale; label: string }) {
  const pathname = usePathname();
  // "/vi/lessons/x" -> "/lessons/x": giữ nguyên trang, chỉ đổi locale.
  const rest = pathname.replace(/^\/[^/]+/, "");

  useEffect(() => {
    restoreAnchor(pathname);
  }, [pathname]);

  // Cả nút là một toggle: bấm chỗ nào cũng chuyển sang ngôn ngữ còn lại.
  const next = locales[(locales.indexOf(current) + 1) % locales.length];
  const href = `/${next}${rest}`;

  return (
    <Link
      href={href}
      scroll={false}
      onClick={() => saveAnchor(href)}
      aria-label={`${label}: ${next.toUpperCase()}`}
      className="group flex rounded-lg border border-zinc-300 p-0.5 text-sm hover:border-zinc-400 dark:border-zinc-700 dark:hover:border-zinc-500"
    >
      {locales.map((l) => (
        <span
          key={l}
          aria-hidden="true"
          className={
            l === current
              ? "rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white"
              : "rounded-md px-2.5 py-1 text-zinc-600 group-hover:bg-zinc-100 dark:text-zinc-400 dark:group-hover:bg-zinc-800"
          }
        >
          {l.toUpperCase()}
        </span>
      ))}
    </Link>
  );
}
