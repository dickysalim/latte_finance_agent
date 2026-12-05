// Tables agent_short_term_memory and agent_long_term_memory in latte-finance-db.
// Every query is limited to the household of the person talking.
import type { Llm, Message, ToolCall } from "./llm";
import { todayIn } from "./prompt";

/** A quiet spell this long starts a new session. */
export const SESSION_TIMEOUT_SECONDS = 15 * 60;
/** A part with this many rows is summarised and a new part begins. */
export const COMPACTION_THRESHOLD = 50;

export type Who = { householdId: string; userId: string };
export type Part = { sessionId: string; partId: string };

type Row = { role: "user" | "assistant" | "tool" | "summary"; content: string; tool_calls: string | null; tool_call_id: string | null };

const toMessage = (r: Row): Message => {
  if (r.role === "tool") return { role: "tool", content: r.content, tool_call_id: r.tool_call_id! };
  if (r.role === "assistant") return { role: "assistant", content: r.content, ...(r.tool_calls ? { tool_calls: JSON.parse(r.tool_calls) as ToolCall[] } : {}) };
  if (r.role === "summary") return { role: "system", content: `Earlier in this conversation: ${r.content}` };
  return { role: "user", content: r.content };
};

export async function loadPart(db: D1Database, partId: string, who: Who): Promise<Message[]> {
  const { results } = await db
    .prepare("SELECT role, content, tool_calls, tool_call_id FROM agent_short_term_memory WHERE household_id = ? AND user_id = ? AND part_id = ? ORDER BY id")
    .bind(who.householdId, who.userId, partId)
    .all<Row>();
  return results.map(toMessage);
}

const insert = (db: D1Database, who: Who, part: Part, now: number, role: Row["role"], content: string, toolCalls: ToolCall[] | null, toolCallId: string | null, imageId: string | null = null) =>
  db
    .prepare("INSERT INTO agent_short_term_memory (created_at, household_id, user_id, session_id, part_id, role, content, tool_calls, tool_call_id, image_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(now, who.householdId, who.userId, part.sessionId, part.partId, role, content, toolCalls ? JSON.stringify(toolCalls) : null, toolCallId, imageId);

/** A whole turn in one batch, so a tool call is never stored without its result. `also` runs after the messages. `imageId` is the photo sent with the first of them. */
export async function saveTurn(db: D1Database, who: Who, part: Part, now: number, messages: Message[], also: D1PreparedStatement[] = [], imageId?: string): Promise<void> {
  await db.batch([
    ...messages.map((m, i) =>
      insert(db, who, part, now, m.role as Row["role"], m.content as string, m.role === "assistant" ? (m.tool_calls ?? null) : null, m.role === "tool" ? m.tool_call_id : null, i === 0 ? (imageId ?? null) : null),
    ),
    ...also,
  ]);
}

/** The part to continue, with what it holds: the latest one, or a fresh one after a quiet spell. */
export async function openPart(db: D1Database, who: Who, now: number): Promise<Part & { history: Message[] }> {
  const last = await latest(db, who);
  if (!last || now - last.created_at > SESSION_TIMEOUT_SECONDS) return { sessionId: crypto.randomUUID(), partId: crypto.randomUUID(), history: [] };
  return { sessionId: last.session_id, partId: last.part_id, history: await loadPart(db, last.part_id, who) };
}

const latest = (db: D1Database, who: Who) =>
  db
    .prepare("SELECT session_id, part_id, created_at FROM agent_short_term_memory WHERE household_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1")
    .bind(who.householdId, who.userId)
    .first<{ session_id: string; part_id: string; created_at: number }>();

/**
 * Once the reply has gone out: a part grown long is summarised, and the summary begins a new part.
 * Nobody waits for it; the next message of this person waits until it is done, so it reads the new part.
 */
export async function compact(db: D1Database, llm: Llm, who: Who, now = Math.floor(Date.now() / 1000)): Promise<void> {
  const last = await latest(db, who);
  if (!last || now - last.created_at > SESSION_TIMEOUT_SECONDS) return;
  const history = await loadPart(db, last.part_id, who);
  if (history.length < COMPACTION_THRESHOLD) return;
  const summary = await llm([
    { role: "system", content: "Summarise this conversation briefly. Keep facts, decisions, preferences and pending actions." },
    { role: "user", content: history.map((m) => `[${m.role}] ${m.content}`).join("\n") },
  ]);
  await insert(db, who, { sessionId: last.session_id, partId: crypto.randomUUID() }, now, "summary", summary.content, null, null).run();
}

const FOUND = 30;
const FOUND_CHARS = 300;

/** What this person and Solms said before, newest first, as lines with their day. Never another person's chat. */
export async function searchChat(db: D1Database, who: Who, words: unknown, before: unknown, timezone: string): Promise<string> {
  // Any of the words will do.
  const wanted = typeof words === "string" ? words.slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 6) : [];
  const until = typeof before === "string" && /^\d{4}-\d{2}-\d{2}$/.test(before) ? before : null;
  const { results } = await db
    .prepare(
      `SELECT created_at, role, content FROM agent_short_term_memory
        WHERE household_id = ? AND user_id = ? AND (role = 'user' OR (role = 'assistant' AND tool_calls IS NULL)) AND content <> ''
          ${wanted.length > 0 ? `AND (${wanted.map(() => "instr(lower(content), lower(?)) > 0").join(" OR ")})` : ""}
        ORDER BY id DESC LIMIT 500`,
    )
    .bind(who.householdId, who.userId, ...wanted)
    .all<{ created_at: number; role: string; content: string }>();
  const lines = results
    .map((m) => ({ day: todayIn(timezone, m.created_at), who: m.role === "user" ? "them" : "you", said: m.content.slice(0, FOUND_CHARS) }))
    .filter((m) => !until || m.day < until)
    .slice(0, FOUND);
  return lines.length > 0 ? lines.map((m) => `${m.day} ${m.who}: ${m.said}`).join("\n") : "Nothing found.";
}

const RECENT = 20;

/** The latest things said between them, whatever the session: how this person talks. */
export async function recentChat(db: D1Database, who: Who): Promise<Message[]> {
  const { results } = await db
    .prepare(
      `SELECT role, content FROM agent_short_term_memory
        WHERE household_id = ? AND user_id = ? AND (role = 'user' OR (role = 'assistant' AND tool_calls IS NULL)) AND content <> ''
        ORDER BY id DESC LIMIT ?`,
    )
    .bind(who.householdId, who.userId, RECENT)
    .all<{ role: "user" | "assistant"; content: string }>();
  return results.reverse().map((m) => ({ role: m.role, content: m.content }));
}

export type Member = { id: string; name: string; username: string | null };

/** Who is in the household, so Solms can tell the person talking from the others. */
export async function listMembers(db: D1Database, who: Who): Promise<Member[]> {
  const { results } = await db.prepare("SELECT id, name, username FROM tenant_user WHERE household_id = ? AND is_active = 1 ORDER BY name").bind(who.householdId).all<Member>();
  return results;
}

export type Fact = { id: number; fact: string; taught_by: string; on_date: string | null; expires_on: string | null; is_private: number };

/** What Solms knows of the household today: not ended, and private ones only for whoever taught them. */
export async function listFacts(db: D1Database, who: Who, today: string): Promise<Fact[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.fact, u.name AS taught_by, m.on_date, m.expires_on, m.is_private FROM agent_long_term_memory m JOIN tenant_user u ON u.id = m.taught_by
        WHERE m.household_id = ? AND m.is_active = 1 AND (m.is_private = 0 OR m.taught_by = ?) AND (m.expires_on IS NULL OR m.expires_on >= ?)
        ORDER BY m.id`,
    )
    .bind(who.householdId, who.userId, today)
    .all<Fact>();
  return results;
}

export type FactInput = { fact: string; on_date: string | null; expires_on: string | null; is_private: boolean };

export const addFact = (db: D1Database, who: Who, f: FactInput) =>
  db
    .prepare("INSERT INTO agent_long_term_memory (household_id, taught_by, fact, on_date, expires_on, is_private) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(who.householdId, who.userId, f.fact, f.on_date, f.expires_on, f.is_private ? 1 : 0);

/** Only a fact this person can see. */
const VISIBLE = "household_id = ? AND id = ? AND is_active = 1 AND (is_private = 0 OR taught_by = ?)";

export const changeFact = (db: D1Database, who: Who, id: number, f: FactInput) =>
  db
    .prepare(`UPDATE agent_long_term_memory SET fact = ?, on_date = ?, expires_on = ?, is_private = ?, updated_at = unixepoch() WHERE ${VISIBLE}`)
    .bind(f.fact, f.on_date, f.expires_on, f.is_private ? 1 : 0, who.householdId, id, who.userId);

export const forgetFact = (db: D1Database, who: Who, id: number) =>
  db.prepare(`UPDATE agent_long_term_memory SET is_active = 0, updated_at = unixepoch() WHERE ${VISIBLE}`).bind(who.householdId, id, who.userId);

/** Solms' habits with this household: the words and jokes they share. */
export async function getHabits(db: D1Database, householdId: string): Promise<string> {
  return (await db.prepare("SELECT habits FROM agent_household_habit WHERE household_id = ?").bind(householdId).first<{ habits: string }>())?.habits ?? "";
}

/** The whole text rewritten, unless a line was added since `was` was read: that line must not be lost. */
export const setHabits = (db: D1Database, householdId: string, habits: string, was: string) =>
  db
    .prepare("INSERT INTO agent_household_habit (household_id, habits) VALUES (?, ?) ON CONFLICT (household_id) DO UPDATE SET habits = excluded.habits, updated_at = unixepoch() WHERE agent_household_habit.habits = ?")
    .bind(householdId, habits, was);

export const MAX_HABITS = 1000;

/** One more line at the end, in a single statement so two people chatting never overwrite each other. False when full. */
export async function addHabit(db: D1Database, householdId: string, line: string): Promise<boolean> {
  const { meta } = await db
    .prepare(
      `INSERT INTO agent_household_habit (household_id, habits) VALUES (?1, ?2)
       ON CONFLICT (household_id) DO UPDATE SET habits = CASE habits WHEN '' THEN ?2 ELSE habits || char(10) || ?2 END, updated_at = unixepoch()
       WHERE length(habits) + 1 + length(?2) <= ?3`,
    )
    .bind(householdId, line, MAX_HABITS)
    .run();
  return meta.changes > 0;
}

const SOON_DAYS = 14;

/** Birthdays and yearly days of the next two weeks, soonest first, as lines like "2026-12-08 (in 3 days): Alice's birthday". */
export async function comingUp(db: D1Database, who: Who, today: string, facts: Fact[]): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT name, date_of_birth FROM tenant_user WHERE household_id = ? AND is_active = 1 AND date_of_birth IS NOT NULL")
    .bind(who.householdId)
    .all<{ name: string; date_of_birth: string }>();
  const days = [
    ...results.map((u) => ({ md: u.date_of_birth.slice(5), what: `${u.name.trim().split(/\s+/)[0]}'s birthday` })),
    ...facts.filter((f) => f.on_date).map((f) => ({ md: f.on_date!, what: f.fact })),
  ];
  const start = Date.parse(`${today}T00:00:00Z`);
  const soon: { day: string; inDays: number; what: string }[] = [];
  for (let i = 0; i <= SOON_DAYS; i++) {
    const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    for (const d of days) if (d.md === day.slice(5)) soon.push({ day, inDays: i, what: d.what });
  }
  return soon.map((s) => `${s.day} (${s.inDays === 0 ? "today" : s.inDays === 1 ? "tomorrow" : `in ${s.inDays} days`}): ${s.what}`);
}
