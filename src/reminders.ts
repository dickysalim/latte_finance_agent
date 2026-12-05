// Reminders: set by one person for themselves, for one member, or for everyone in the household.
// "Everyone" is one reminder per member, so each person closes their own. Solms brings one up from
// its day on, at every greeting, until the person it is for closes it.
import type { Member, Who } from "./memory";

export type Reminder = { id: number; remind_on: string; note: string; created_by: string; for_user: string | null };

/** Open reminders this person may see: theirs, everyone's, and those they set for someone else. */
export async function listReminders(db: D1Database, who: Who): Promise<Reminder[]> {
  const { results } = await db
    .prepare(
      `SELECT id, remind_on, note, created_by, for_user FROM agent_reminder
        WHERE household_id = ? AND closed_at IS NULL AND (for_user IS NULL OR for_user = ? OR created_by = ?)
        ORDER BY remind_on, id LIMIT 30`,
    )
    .bind(who.householdId, who.userId, who.userId)
    .all<Reminder>();
  return results;
}

/** For this person and due: what Solms should bring up. */
export const isDue = (r: Reminder, who: Who, today: string) => r.remind_on <= today && (r.for_user === null || r.for_user === who.userId);

const first = (name: string) => name.trim().split(/\s+/)[0] ?? name;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** One line for the prompt, for example "#3 2027-01-12, due, for you, from Alice: record the bag". */
export function describe(r: Reminder, who: Who, members: Member[], today: string): string {
  const name = (id: string) => cap(first(members.find((m) => m.id === id)?.name ?? "someone"));
  const forWhom = r.for_user === null ? "everyone" : r.for_user === who.userId ? "you" : name(r.for_user);
  const from = r.created_by === who.userId ? "you" : name(r.created_by);
  return `#${r.id} ${r.remind_on}${isDue(r, who, today) ? ", DUE" : ""}, for ${forWhom}, from ${from}: ${r.note}`;
}

/** `for`: "me", "everyone", or a member's first name. Answers what the model should hear. */
export async function setReminder(db: D1Database, who: Who, members: Member[], args: Record<string, unknown>, today: string): Promise<string> {
  const note = typeof args.note === "string" ? args.note.trim().slice(0, 300) : "";
  const on = typeof args.on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.on) ? args.on : "";
  if (!note || !on) return "Error: a note and a day (YYYY-MM-DD) are needed";
  if (on < today) return "Error: that day has passed";
  const target = typeof args.for === "string" ? args.for.trim().toLowerCase() : "me";
  const id = Number(args.id);
  if (Number.isInteger(id) && args.id !== undefined) {
    const r = await db
      .prepare("UPDATE agent_reminder SET remind_on = ?, note = ?, updated_at = unixepoch() WHERE household_id = ? AND id = ? AND closed_at IS NULL AND (for_user IS NULL OR for_user = ? OR created_by = ?)")
      .bind(on, note, who.householdId, id, who.userId, who.userId)
      .run();
    return r.meta.changes > 0 ? `Reminder #${id} moved to ${on}` : "Error: no such open reminder";
  }
  let forUsers = [who.userId];
  if (target === "everyone") forUsers = members.map((m) => m.id);
  else if (target !== "me" && target !== "") {
    const found = members.filter((m) => first(m.name).toLowerCase() === target || m.username?.toLowerCase() === target);
    if (found.length !== 1) return `Error: no one called ${args.for}. Members: ${members.map((m) => cap(first(m.name))).join(", ")}`;
    forUsers = [found[0]!.id];
  }
  await db.batch(
    forUsers.map((u) => db.prepare("INSERT INTO agent_reminder (household_id, created_by, for_user, remind_on, note) VALUES (?, ?, ?, ?, ?)").bind(who.householdId, who.userId, u, on, note)),
  );
  return `Reminder set for ${on}`;
}

export async function closeReminder(db: D1Database, who: Who, id: unknown): Promise<string> {
  if (!Number.isInteger(id)) return "Error: id is needed";
  const r = await db
    .prepare("UPDATE agent_reminder SET closed_by = ?, closed_at = unixepoch(), updated_at = unixepoch() WHERE household_id = ? AND id = ? AND closed_at IS NULL AND (for_user IS NULL OR for_user = ? OR created_by = ?)")
    .bind(who.userId, who.householdId, id, who.userId, who.userId)
    .run();
  return r.meta.changes > 0 ? "Closed" : "Error: no such open reminder";
}
