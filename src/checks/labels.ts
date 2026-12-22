import { z } from "zod";
import { defineChecker, type LabelEvent } from "./checker.ts";

export function stillRequested(label: string, events: LabelEvent[], author: string): boolean {
  const byAuthor = (actor: string | null) => actor?.toLowerCase() === author.toLowerCase();
  let requested = false;
  for (const event of events) {
    if (event.label !== label) continue;
    if (event.action === "labeled") requested = requested || !byAuthor(event.actor);
    else if (event.actor !== null && !byAuthor(event.actor) && event.actorType !== "Bot") requested = false;
  }
  return requested;
}

export const labels = defineChecker({
  name: "labels",
  params: z.object({
    names: z.array(z.string().min(1)).min(1),
    sticky: z.boolean().default(false),
    message: z.string().optional(),
  }),
  run({ names, sticky, message }, context) {
    return names.flatMap((name) => {
      if (context.labels.includes(name)) {
        return [{ path: "", line: null, message: message ?? `ラベル ${name} が付いている` }];
      }
      if (sticky && stillRequested(name, context.labelEvents, context.author)) {
        const reason = `ラベル ${name} は外されているが、付けたのが作者以外で、外したのが作者か Bot なので、人のレビューの依頼は残っている。取り消すには、作者以外の人がラベルを付けてから外す`;
        return [{ path: "", line: null, message: reason }];
      }
      return [];
    });
  },
});
