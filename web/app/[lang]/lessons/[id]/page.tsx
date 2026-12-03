import Link from "next/link";
import { notFound } from "next/navigation";
import { DoneButton } from "@/components/done-button";
import { Markdown } from "@/components/markdown";
import { hasLocale } from "@/lib/i18n";
import { getLesson, lessonIds } from "@/lib/lessons";
import { getDictionary } from "../../dictionaries";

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
        <Link href={`/${lang}`} className="text-sm text-zinc-500 hover:underline">
          {dict.lesson.back}
        </Link>
        <p className="text-sm font-medium text-emerald-600">{lesson.level}</p>
        <h1 className="text-3xl font-bold">{lesson.title}</h1>
      </header>

      <Markdown>{lesson.content}</Markdown>

      <footer className="space-y-6 border-t border-zinc-200 pt-6 dark:border-zinc-800">
        <DoneButton id={lesson.id} labels={dict.lesson} />
        <nav className="flex justify-between gap-4 text-sm">
          {lesson.prev ? (
            <Link href={`/${lang}/lessons/${lesson.prev.id}`} className="hover:underline">
              ← {lesson.prev.title}
            </Link>
          ) : (
            <span />
          )}
          {lesson.next && (
            <Link href={`/${lang}/lessons/${lesson.next.id}`} className="text-right hover:underline">
              {lesson.next.title} →
            </Link>
          )}
        </nav>
      </footer>
    </article>
  );
}
