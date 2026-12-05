import Link from "next/link";
import { notFound } from "next/navigation";
import { Markdown } from "@/components/markdown";
import { hasLocale } from "@/i18n/config";
import { getDictionary } from "@/i18n/dictionaries";
import { getLesson, lessonIds } from "@/lib/courses";

export function generateStaticParams() {
  return lessonIds.map((id) => ({ id }));
}

export default async function LessonPage({ params }: PageProps<"/[lang]/lessons/[id]">) {
  const { lang, id } = await params;
  if (!hasLocale(lang)) notFound();
  const lesson = getLesson(id, lang);
  if (!lesson) notFound();
  const dict = await getDictionary(lang);

  return (
    <article className="space-y-8">
      <header className="space-y-2">
        <p className="text-sm text-zinc-500">
          <Link href={`/${lang}/courses/${lesson.course.id}`} className="hover:underline">
            {lesson.course.title}
          </Link>
          <span className="mx-1.5">›</span>
          <span className="font-medium text-emerald-600">{lesson.level}</span>
        </p>
        <h1 className="text-3xl font-bold">{lesson.title}</h1>
      </header>

      <Markdown>{lesson.content}</Markdown>

      <footer className="grid gap-3 border-t border-zinc-200 pt-6 text-sm sm:grid-cols-2 dark:border-zinc-800">
        {lesson.prev ? (
          <Link
            href={`/${lang}/lessons/${lesson.prev.id}`}
            className="rounded-lg border border-zinc-200 px-4 py-3 hover:border-emerald-600/50 dark:border-zinc-800"
          >
            <span className="block text-xs text-zinc-500">← {dict.lesson.prev}</span>
            {lesson.prev.title}
          </Link>
        ) : (
          <span className="hidden sm:block" />
        )}
        {lesson.next && (
          <Link
            href={`/${lang}/lessons/${lesson.next.id}`}
            className="rounded-lg border border-zinc-200 px-4 py-3 text-right hover:border-emerald-600/50 dark:border-zinc-800"
          >
            <span className="block text-xs text-zinc-500">{dict.lesson.next} →</span>
            {lesson.next.title}
          </Link>
        )}
      </footer>
    </article>
  );
}
