"use client";

import Link from "next/link";
import type { Level } from "@/lib/lessons";
import { useDoneIds } from "@/lib/progress";

interface Props {
  lang: string;
  levels: Level[];
  labels: { title: string; intro: string; completed: string; start: string; continue: string };
}

export function Roadmap({ lang, levels, labels }: Props) {
  const doneIds = useDoneIds();
  const all = levels.flatMap((l) => l.lessons);
  const doneCount = all.filter((l) => doneIds.has(l.id)).length;
  const nextLesson = all.find((l) => !doneIds.has(l.id));
  let n = 0;

  return (
    <div className="space-y-10">
      <section className="space-y-4">
        <h1 className="text-3xl font-bold">{labels.title}</h1>
        <p className="text-zinc-600 dark:text-zinc-400">{labels.intro}</p>
        <div className="space-y-1">
          <div className="h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
            <div className="h-full bg-emerald-600" style={{ width: `${(doneCount / all.length) * 100}%` }} />
          </div>
          <p className="text-sm text-zinc-500">
            {doneCount}/{all.length} {labels.completed}
          </p>
        </div>
        {nextLesson && (
          <Link
            href={`/${lang}/lessons/${nextLesson.id}`}
            className="inline-block rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700"
          >
            {doneCount ? labels.continue : labels.start}: {nextLesson.title} →
          </Link>
        )}
      </section>

      {levels.map((level) => (
        <section key={level.level} className="space-y-3">
          <div className="flex items-baseline justify-between gap-4">
            <h2 className="text-xl font-semibold">
              {level.level} <span className="text-base font-normal text-zinc-500">· {level.description}</span>
            </h2>
            <span className="shrink-0 text-sm text-zinc-500">
              {level.lessons.filter((l) => doneIds.has(l.id)).length}/{level.lessons.length}
            </span>
          </div>
          <ol className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {level.lessons.map((lesson) => {
              const done = doneIds.has(lesson.id);
              return (
                <li key={lesson.id}>
                  <Link
                    href={`/${lang}/lessons/${lesson.id}`}
                    className="flex items-center gap-3 px-4 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-900"
                  >
                    <span className={done ? "text-emerald-600" : "text-zinc-400"}>{done ? "✓" : "○"}</span>
                    <span className="w-6 text-sm text-zinc-500">{++n}.</span>
                    <span className={done ? "text-zinc-500" : ""}>{lesson.title}</span>
                  </Link>
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}
