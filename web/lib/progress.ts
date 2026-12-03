import { useMemo, useSyncExternalStore } from "react";

// Tiến độ lưu trong localStorage của trình duyệt: không cần server, nhưng mỗi trình duyệt có tiến độ riêng.
const KEY = "node-mastery:done";
const listeners = new Set<() => void>();

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  window.addEventListener("storage", onChange); // đồng bộ khi đổi ở tab khác
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

const read = () => localStorage.getItem(KEY) ?? "[]";

/** Id các bài đã học. Lúc prerender (server) coi như chưa học bài nào. */
export function useDoneIds(): Set<string> {
  const raw = useSyncExternalStore(subscribe, read, () => "[]");
  return useMemo(() => new Set(JSON.parse(raw) as string[]), [raw]);
}

export function setDone(id: string, done: boolean) {
  const ids = new Set(JSON.parse(read()) as string[]);
  if (done) ids.add(id);
  else ids.delete(id);
  localStorage.setItem(KEY, JSON.stringify([...ids]));
  listeners.forEach((l) => l());
}
