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

const insert = (db: D1Database, who: Who, part: Part, now: number, role: Row["role"], content: string, toolCalls: ToolCall[] | null, toolCallId: string | null) =>
  db
    .prepare("INSERT INTO agent_short_term_memory (created_at, household_id, user_id, session_id, part_id, role, content, tool_calls, tool_call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(now, who.householdId, who.userId, part.sessionId, part.partId, role, content, toolCalls ? JSON.stringify(toolCalls) : null, toolCallId);

/** A whole turn in one batch, so a tool call is never stored without its result. `also` runs after the messages. */
export async function saveTurn(db: D1Database, who: Who, part: Part, now: number, messages: Message[], also: D1PreparedStatement[] = []): Promise<void> {
  await db.batch([
    ...messages.map((m) =>
      insert(db, who, part, now, m.role as Row["role"], m.content as string, m.role === "assistant" ? (m.tool_calls ?? null) : null, m.role === "tool" ? m.tool_call_id : null),
    ),
    ...also,
  ]);
}

/** The part to continue: the latest one, a summary of it when it grew long, or a fresh one after a quiet spell. */
export async function openPart(db: D1Database, llm: Llm, who: Who, now: number): Promise<Part> {
  const last = await db
    .prepare("SELECT session_id, part_id, created_at FROM agent_short_term_memory WHERE household_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1")
    .bind(who.householdId, who.userId)
    .first<{ session_id: string; part_id: string; created_at: number }>();
  if (!last || now - last.created_at > SESSION_TIMEOUT_SECONDS) return { sessionId: crypto.randomUUID(), partId: crypto.randomUUID() };

  const part = { sessionId: last.session_id, partId: last.part_id };
  const history = await loadPart(db, part.partId, who);
  if (history.length < COMPACTION_THRESHOLD) return part;

  const summary = await llm([
    { role: "system", content: "Summarise this conversation briefly. Keep facts, decisions, preferences and pending actions." },
    { role: "user", content: history.map((m) => `[${m.role}] ${m.content}`).join("\n") },
  ]);
  const next = { sessionId: part.sessionId, partId: crypto.randomUUID() };
  await insert(db, who, next, now, "summary", summary.content, null, null).run();
  return next;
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

export type Member = { id: string; name: string; username: string | null };

/** Who is in the household, so Solms can tell the person talking from the others. */
export async function listMembers(db: D1Database, who: Who): Promise<Member[]> {
  const { results } = await db.prepare("SELECT id, name, username FROM tenant_user WHERE household_id = ? AND is_active = 1 ORDER BY name").bind(who.householdId).all<Member>();
  return results;
}

export type Fact = { id: number; fact: string; category: string; taught_by: string };

export async function listFacts(db: D1Database, who: Who): Promise<Fact[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.fact, m.category, u.name AS taught_by FROM agent_long_term_memory m JOIN tenant_user u ON u.id = m.taught_by
        WHERE m.household_id = ? AND m.is_active = 1 ORDER BY m.category, m.id`,
    )
    .bind(who.householdId)
    .all<Fact>();
  return results;
}

export async function rememberFact(db: D1Database, who: Who, fact: string, category: string): Promise<number> {
  const r = await db
    .prepare("INSERT INTO agent_long_term_memory (household_id, taught_by, fact, category) VALUES (?, ?, ?, ?)")
    .bind(who.householdId, who.userId, fact, category)
    .run();
  return r.meta.last_row_id;
}

export async function updateFact(db: D1Database, who: Who, id: number, fact: string): Promise<boolean> {
  const r = await db
    .prepare("UPDATE agent_long_term_memory SET fact = ?, updated_at = unixepoch() WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(fact, who.householdId, id)
    .run();
  return r.meta.changes > 0;
}

export async function forgetFact(db: D1Database, who: Who, id: number): Promise<boolean> {
  const r = await db
    .prepare("UPDATE agent_long_term_memory SET is_active = 0, updated_at = unixepoch() WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(who.householdId, id)
    .run();
  return r.meta.changes > 0;
}
