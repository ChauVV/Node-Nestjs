import { setLessonDone } from "@/lib/actions";

interface Props {
  id: string;
  done: boolean;
  labels: { markDone: string; done: string };
}

export function DoneButton({ id, done, labels }: Props) {
  return (
    <form action={setLessonDone.bind(null, id, !done)}>
      <button
        type="submit"
        className={
          done
            ? "rounded-lg border border-emerald-600 px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950"
            : "rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700"
        }
      >
        {done ? labels.done : labels.markDone}
      </button>
    </form>
  );
}
