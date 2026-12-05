// What he picks up while chatting, kept at once so the next message, and the rest of the household, have it.
// Sleeping on the chat tidies it afterwards.
import { addFact, addHabit, changeFact, listFacts, type Who } from "./memory";
import { factFrom, MAX_FACTS } from "./sleep";

/** Facts that may pile up between two sleeps, above what a sleep keeps. */
const SPARE = 20;
const MAX_LINE = 200;
const KEPT = "Kept.";

export async function remember(db: D1Database, who: Who, args: Record<string, unknown>, today: string): Promise<string> {
  const note = typeof args.note === "string" ? args.note.replace(/\s+/g, " ").trim() : "";
  if (!note || note.length > 500) return "Error: note must be one short sentence";
  const facts = await listFacts(db, who, today);
  const old = typeof args.replaces === "number" ? facts.find((f) => f.id === args.replaces) : undefined;
  if (args.replaces !== undefined && args.replaces !== null && !old) return "Error: no such memory: use a # from MEMORIES";
  // A secret never goes into the habits, which everyone shares. With no room left there, it waits as a fact until he sleeps.
  if (args.kind === "habit" && args.private !== true && !old && note.length <= MAX_LINE && (await addHabit(db, who.householdId, note))) return KEPT;
  // A correction keeps what it does not mention.
  const fact = factFrom({
    fact: note,
    on_date: args.on_date === undefined ? old?.on_date : args.on_date,
    expires_on: args.expires_on === undefined ? old?.expires_on : args.expires_on,
    private: args.private === undefined ? old?.is_private === 1 : args.private,
  })!;
  if (!old && facts.length >= MAX_FACTS + SPARE) return "Error: no room until you have slept on it";
  await (old ? changeFact(db, who, old.id, fact) : addFact(db, who, fact)).run();
  return KEPT;
}
