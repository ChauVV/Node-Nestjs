"use server";

import { refresh } from "next/cache";
import { API_URL } from "./api";

export async function setLessonDone(id: string, done: boolean) {
  const res = await fetch(`${API_URL}/lessons/${encodeURIComponent(id)}/done`, {
    method: done ? "PUT" : "DELETE",
  });
  if (!res.ok) throw new Error(`Cập nhật tiến độ thất bại: ${res.status}`);
  refresh();
}
