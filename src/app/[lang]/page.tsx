import Link from "next/link";
import { notFound } from "next/navigation";
import { hasLocale } from "@/i18n/config";
import { getDictionary } from "@/i18n/dictionaries";
import { getCourses } from "@/lib/courses";

export default async function HomePage({ params }: PageProps<"/[lang]">) {
  const { lang } = await params;
  if (!hasLocale(lang)) notFound();
  const dict = await getDictionary(lang);
  const courses = getCourses(lang);

  return (
    <div className="space-y-10">
      <section className="space-y-3">
        <h1 className="text-3xl font-bold">{dict.home.title}</h1>
        <p className="text-zinc-600 dark:text-zinc-400">{dict.home.intro}</p>
      </section>

      <ol className="space-y-4">
        {courses.map((course, i) => (
          <li
            key={course.id}
            className="rounded-xl border border-zinc-200 p-5 transition-colors hover:border-emerald-600/50 dark:border-zinc-800"
          >
            <p className="text-xs font-medium tracking-wide text-emerald-600 uppercase">
              {dict.course.label} {i + 1} · {course.lessonCount} {dict.course.lessons}
            </p>
            <h2 className="mt-1 text-xl font-semibold">
              <Link href={`/${lang}/courses/${course.id}`} className="hover:underline">
                {course.title}
              </Link>
            </h2>
            <p className="mt-1 text-zinc-600 dark:text-zinc-400">{course.description}</p>
            <p className="mt-3 text-sm text-zinc-500">{course.levels.map((l) => l.title).join(" → ")}</p>
            <div className="mt-4 flex flex-wrap gap-3 text-sm">
              <Link
                href={`/${lang}/lessons/${course.levels[0].lessons[0].id}`}
                className="rounded-lg bg-emerald-600 px-4 py-2 font-medium text-white hover:bg-emerald-700"
              >
                {dict.course.start} →
              </Link>
              <Link
                href={`/${lang}/courses/${course.id}`}
                className="rounded-lg border border-zinc-300 px-4 py-2 font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
              >
                {dict.course.view}
              </Link>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
