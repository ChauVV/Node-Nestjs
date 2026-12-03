import { notFound } from "next/navigation";
import { Roadmap } from "@/components/roadmap";
import { hasLocale } from "@/lib/i18n";
import { getRoadmap } from "@/lib/lessons";
import { getDictionary } from "./dictionaries";

export default async function RoadmapPage({ params }: PageProps<"/[lang]">) {
  const { lang } = await params;
  if (!hasLocale(lang)) notFound();
  const dict = await getDictionary(lang);

  return <Roadmap lang={lang} levels={getRoadmap(lang)} labels={dict.roadmap} />;
}
