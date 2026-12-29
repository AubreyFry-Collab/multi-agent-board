// What a post does to a task. Pure rules, without storage.
//
// A task is a post to any, a question to the operator, or a post of these kinds to one agent. The board
// stores what a post has to do with a task in the column task: NULL for nothing, 0 if the post is a task
// itself, and otherwise the ID of the task that it belongs to.
const work = new Set(["task", "review", "run_sheet"]);

export type Card = {
  id: number; author: string; to: string; kind: string; status: string;
  claimed_by?: string | null; completed_by?: string | null;
};
type Draft = { author: string; to: string; kind: string; body: string; reply_to?: number; wake?: boolean; done?: boolean };
type Change = "open" | "answered" | "done";
export type Place = { task: number | null; change?: Change; refused?: undefined } | { refused: string };

// They pass on work and answers for everyone, so they can also close what somebody else has finished.
const closers = new Set(["claude1", "cos"]);

// The fixed first line of a review's result. It asks for nothing, whatever kind the post has.
export function verdictOf(body = "") {
  const [, words] = /^\s*(APPROVED|CHANGE FIRST):/.exec(body) ?? [];
  return words === "APPROVED" ? "approved" : words ? "change_first" : null;
}

export function isTask({ to, kind, body }: Draft) {
  return to === "any" || to === "operator" || (to !== "all" && work.has(kind) && !verdictOf(body));
}

const fromGiver = (post: Draft, card: Card) => post.author === card.author && post.to === card.to && isTask(post);

// card is the task that the reply leads to, over any number of steps. If that's a question, about is the
// task that the question is about.
export function place(post: Draft, card?: Card, about?: Card): Place {
  const task = isTask(post) ? 0 : card?.id ?? null;
  if (!card) return { task };
  const { author, done } = post;

  // A task for any has claims, and only the agent with the claim can complete it.
  if (card.to === "any") {
    if (done !== undefined) return { refused: "use_board_complete" };
    const result = post.kind === "review" && post.to === card.author && [card.claimed_by, card.completed_by].includes(author);
    return { task: result ? card.id : task };
  }

  const giver = author === card.author;
  if (card.to === "operator") {
    // The board can't tell an answer from a comment. So only an explicit word closes a question.
    const closes = post.reply_to === card.id ? done : undefined;
    if (closes !== undefined && !giver && !closers.has(author)) return { refused: "not_your_task" };
    // Once the question is closed, the talk goes on in the task that it was about.
    const back = about && (closes ?? card.status === "done") && (task !== 0 || (about.status !== "done" && fromGiver(post, about)));
    return { task: back ? about.id : task, ...(closes !== undefined && { change: closes ? "done" : "open" }) };
  }

  const holder = author === card.to;
  if (done !== undefined && !giver && !holder && !closers.has(author)) return { refused: "not_your_task" };
  const over = done ?? card.status === "done";
  // The verdict of a review, and what the giver adds to an open task, aren't new tasks. Without the fixed
  // first line, a review to a third agent only passes a part of it on.
  const verdict = holder && (card.kind === "review" || card.kind === "run_sheet")
    && (verdictOf(post.body) !== null || (post.kind === "review" && post.to === card.author));
  // After an answer, what the giver sends is nearly always the next task.
  const addition = (done === undefined ? card.status === "open" : !done) && fromGiver(post, card);
  const own = { task: verdict || addition ? card.id : task };
  if (done !== undefined) return { ...own, change: done ? "done" : "open" };
  if (over) return own;
  if (verdict) return { ...own, change: "done" };
  if (addition) return { ...own, change: "open" };
  // A waking reply to the giver is an answer. Only a word with it says that the task is finished.
  if (holder && post.to === card.author) return { ...own, change: post.wake === false ? "open" : "answered" };
  return own;
}
