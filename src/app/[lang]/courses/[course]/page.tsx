import Link from "next/link";
import { notFound } from "next/navigation";
import { hasLocale } from "@/i18n/config";
import { getDictionary } from "@/i18n/dictionaries";
import { courseIds, getCourse } from "@/lib/courses";

export function generateStaticParams() {
  return courseIds.map((course) => ({ course }));
}

export default async function CoursePage({ params }: PageProps<"/[lang]/courses/[course]">) {
  const { lang, course: courseId } = await params;
  if (!hasLocale(lang)) notFound();
  const course = getCourse(courseId, lang);
  if (!course) notFound();
  const dict = await getDictionary(lang);
  let n = 0;

  return (
    <div className="space-y-10">
      <section className="space-y-3">
        <p className="text-sm font-medium text-emerald-600">
          {dict.course.label} · {course.lessonCount} {dict.course.lessons}
        </p>
        <h1 className="text-3xl font-bold">{course.title}</h1>
        <p className="text-zinc-600 dark:text-zinc-400">{course.description}</p>
        <Link
          href={`/${lang}/lessons/${course.levels[0].lessons[0].id}`}
          className="inline-block rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700"
        >
          {dict.course.start}: {course.levels[0].lessons[0].title} →
        </Link>
      </section>

      {course.levels.map((level) => (
        <section key={level.title} className="space-y-3">
          <h2 className="text-xl font-semibold">
            {level.title} <span className="text-base font-normal text-zinc-500">· {level.description}</span>
          </h2>
          <ol className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {level.lessons.map((lesson) => (
              <li key={lesson.id}>
                <Link
                  href={`/${lang}/lessons/${lesson.id}`}
                  className="flex items-center gap-3 px-4 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-900"
                >
                  <span className="w-6 text-sm text-zinc-500 tabular-nums">{++n}.</span>
                  <span>{lesson.title}</span>
                </Link>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
