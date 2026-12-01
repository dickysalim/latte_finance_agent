import type { Api } from "./api";
import type { Llm, Message } from "./llm";
import { photoUrl } from "./photo";
import { listFacts, listMembers, loadPart, openPart, saveTurn, type Who } from "./memory";
import { listProposals, proposalStmts, type Card, type Proposal } from "./proposal";
import { systemPrompt, todayIn, type Category } from "./prompt";
import { executeTool, TOOLS } from "./tools";

export type Turn = Who & { userName: string; timezone: string; message: string; imageId?: string };

const MAX_ITERATIONS = 6;
const STUCK = "I could not finish that. Please try again.";

/** The reply, and the cards under it. */
export type Answer = { reply: string; proposals: (Card & { id: string; status: "pending" })[] };

/** One message in, one reply out. Nothing is stored unless the whole turn succeeds. */
export async function runTurn(db: D1Database, llm: Llm, api: Api, turn: Turn, now = Math.floor(Date.now() / 1000), photos?: R2Bucket): Promise<Answer> {
  // The photo goes to the model with this turn only; what is stored is a mark that there was one.
  const image = turn.imageId ? await photoUrl(photos!, turn, turn.imageId) : null;
  const part = await openPart(db, llm, turn, now);
  const history = await loadPart(db, part.partId, turn);
  // Given up front, so a summary never names a category the household does not have.
  const { data } = await api("categories");
  const categories = (data as { categories?: Category[] }).categories ?? [];
  const system = systemPrompt(turn.userName, turn.userId, await listMembers(db, turn), todayIn(turn.timezone, now), await listFacts(db, turn), categories, await listProposals(db, turn));
  const text = image ? `[photo] ${turn.message}`.trim() : turn.message;
  const added: Message[] = [{ role: "user", content: text }];
  const asked = (): Message[] => (image ? [{ role: "user", content: [{ type: "image_url", image_url: { url: image } }, { type: "text", text }] }, ...added.slice(1)] : added);

  const proposals: Proposal[] = [];
  let reply = "";
  for (let i = 0; i < MAX_ITERATIONS && !reply; i++) {
    const answer = await llm([{ role: "system", content: system }, ...history, ...asked()], TOOLS);
    if (answer.toolCalls.length === 0) {
      reply = answer.content.trim() || STUCK;
      break;
    }
    added.push({ role: "assistant", content: answer.content, tool_calls: answer.toolCalls });
    for (const call of answer.toolCalls) added.push({ role: "tool", content: await executeTool(db, api, turn, call, proposals), tool_call_id: call.id });
  }
  reply ||= STUCK;
  added.push({ role: "assistant", content: reply });
  await saveTurn(db, turn, part, now, added, proposalStmts(db, turn, now, proposals));
  return { reply, proposals: proposals.map((p) => ({ ...p.card, id: p.id, status: "pending" })) };
}
