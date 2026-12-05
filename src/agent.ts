import type { Api } from "./api";
import { repeatGuard } from "./duplicates";
import type { Llm, Message } from "./llm";
import { photoUrl } from "./photo";
import { describe as describeReminder, isDue, listReminders } from "./reminders";
import { takeMood, type Mood } from "./mood";
import { comingUp, getHabits, listFacts, listMembers, openPart, recentChat, saveTurn, type Who } from "./memory";
import { closing, listProposals, proposalStmts, receiptIds, type Card, type Proposal } from "./proposal";
import { clockIn, systemPrompt, todayIn, type Account, type Category, type Known } from "./prompt";
import { CANCEL, executeTool, onlyReads, SETTLES, TOOLS } from "./tools";

/** `greet`: they only opened the chat, and Solms speaks first. */
export type Turn = Who & { userName: string; timezone: string; message: string; imageId?: string; greet?: boolean };

const MAX_ITERATIONS = 6;
const STUCK = "Aduh, belum selesai. Coba sekali lagi ya.";

/** The reply, the face that goes with it, and the cards under it. */
export type Answer = { reply: string; mood: Mood; closed?: "revised" | "cancelled"; proposals: (Card & { id: string; status: "pending" })[] };

const OPENED = "[They just opened the chat and have not said anything yet. Greet them first, in one short sentence, in the way they talk. Nothing was just recorded: do not report entries or balances. Answer with the greeting only, and a DUE reminder if there is one.]";
const FIRST_MEETING = "[This is your first meeting: say you are King Sol, and that they can just type what they bought, received or moved. Two short sentences at most.]";

/** What he knows of the household today: facts, his habits with them, and the days coming up. */
async function knowing(db: D1Database, who: Who & { timezone: string }, today: string, now: number) {
  const [facts, members, reminders, habits] = await Promise.all([listFacts(db, who, today), listMembers(db, who), listReminders(db, who), getHabits(db, who.householdId)]);
  const known: Known = {
    habits,
    soon: await comingUp(db, who, today, facts),
    reminders: reminders.map((r) => describeReminder(r, who, members, today)),
    now: clockIn(who.timezone, now),
  };
  return { facts, members, known, due: reminders.some((r) => isDue(r, who, today)) };
}

const DUE = "[A reminder is DUE: after the greeting, bring it up in one more short sentence.]";

/** His hello when the chat opens. Nothing can be proposed. Stored only when it brings up a reminder, so their answer has something to answer. */
export async function greet(db: D1Database, llm: Llm, turn: Turn, now = Math.floor(Date.now() / 1000)): Promise<Answer> {
  const recent = await recentChat(db, turn);
  const today = todayIn(turn.timezone, now);
  const { facts, members, known, due } = await knowing(db, turn, today, now);
  const system = systemPrompt(turn.userName, turn.userId, members, today, facts, [], [], [], known);
  const asked = [OPENED, ...(recent.length > 0 ? [] : [FIRST_MEETING]), ...(due ? [DUE] : [])].join("\n");
  const { words, mood } = takeMood((await llm([{ role: "system", content: system }, ...recent, { role: "user", content: asked }])).content, "greeting");
  if (!words) throw new Error("no greeting");
  if (due) await saveTurn(db, turn, await openPart(db, turn, now), now, [{ role: "assistant", content: words }]);
  return { reply: words, mood, proposals: [] };
}

/** One message in, one reply out. Nothing is stored unless the whole turn succeeds. */
export async function runTurn(db: D1Database, llm: Llm, api: Api, turn: Turn, now = Math.floor(Date.now() / 1000), photos?: R2Bucket): Promise<Answer> {
  // The photo goes to the model with this turn only; what is stored is a mark that there was one, and its id for the chat.
  const today = todayIn(turn.timezone, now);
  // All read at once. Accounts and categories are given up front, so a few typed words can be matched straight away.
  const [image, { history, ...part }, accountsRead, categoriesRead, { facts, members, known }, waiting] = await Promise.all([
    turn.imageId ? photoUrl(photos!, turn, turn.imageId) : null,
    openPart(db, turn, now),
    api("accounts"),
    api("categories"),
    knowing(db, turn, today, now),
    listProposals(db, turn),
  ]);
  const accounts = (accountsRead.data as { accounts?: Account[] }).accounts ?? [];
  const categories = (categoriesRead.data as { categories?: Category[] }).categories ?? [];
  const system = systemPrompt(turn.userName, turn.userId, members, today, facts, categories, waiting, accounts, known);
  const text = image ? `[photo] ${turn.message}`.trim() : turn.message;
  const added: Message[] = [{ role: "user", content: text }];
  const asked = (): Message[] => (image ? [{ role: "user", content: [{ type: "image_url", image_url: { url: image } }, { type: "text", text }] }, ...added.slice(1)] : added);

  // What tools answered in earlier messages: only a match asked about there can be called another payment.
  const told = history.map((m) => (m.role === "tool" ? m.content : "")).join("\n");
  const ctx = { today, timezone: turn.timezone, accounts: accounts.length ? accounts : undefined, categories: categories.length ? categories : undefined, receiptIds: receiptIds(db, turn), unrepeated: repeatGuard(db, turn, told) };
  const proposals: Proposal[] = [];
  let dropped = false;
  let reply = "";
  for (let i = 0; i < MAX_ITERATIONS && !reply; i++) {
    const answer = await llm([{ role: "system", content: system }, ...history, ...asked()], TOOLS);
    if (answer.toolCalls.length === 0) {
      reply = answer.content.trim() || STUCK;
      break;
    }
    const step = { role: "assistant" as const, content: answer.content, tool_calls: answer.toolCalls };
    added.push(step);
    // Reads run at once; everything else in order, as each may depend on the one before (a repeat, a story piece, a joke).
    const reads = answer.toolCalls.map((call) => (onlyReads(call.function.name) ? executeTool(db, api, turn, call, proposals, ctx) : null));
    // His words: written beside the calls, or in a card's say.
    const says = answer.toolCalls.map((call) => {
      try {
        const say = (JSON.parse(call.function.arguments || "{}") as { say?: unknown }).say;
        return typeof say === "string" ? say.trim() : "";
      } catch {
        return "";
      }
    });
    // A card's words ask for Confirm, so they come before those beside something remembered.
    const said = answer.content.trim() || says.filter((s, n) => s && answer.toolCalls[n]!.function.name !== "remember").at(-1) || says.filter(Boolean).at(-1) || "";
    let settled = said !== "";
    for (const [n, call] of answer.toolCalls.entries()) {
      dropped ||= call.function.name === CANCEL;
      // What this chat already holds, so a joke is not told twice.
      const heard = [...history, ...added].map((m) => (m.role === "tool" ? m.content : "")).join("\n");
      const result = (await reads[n]) ?? (await executeTool(db, api, turn, call, proposals, ctx, heard));
      added.push({ role: "tool", content: result, tool_call_id: call.id });
      settled &&= SETTLES.has(call.function.name) && !result.startsWith("Error");
    }
    // Only cards, reminders or things to remember, all made, with his words already beside them: the next call would learn nothing, so it is skipped.
    // The words move to the closing message, where the chat and the cards look for them.
    if (settled) {
      step.content = "";
      reply = said;
    }
  }
  const { words, mood } = takeMood(reply, proposals.length > 0 ? "notes" : reply ? "idle" : "ponder");
  reply = words || STUCK;
  added.push({ role: "assistant", content: reply });
  await saveTurn(db, turn, part, now, added, proposalStmts(db, turn, now, proposals, dropped), turn.imageId);
  const closed = closing(proposals, dropped);
  return { reply, mood, ...(closed ? { closed } : {}), proposals: proposals.map((p) => ({ ...p.card, id: p.id, status: "pending" })) };
}
