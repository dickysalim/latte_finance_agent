import type { Llm, Message } from "./llm";
import { listFacts, loadPart, openPart, saveTurn, type Who } from "./memory";
import { systemPrompt, todayIn } from "./prompt";
import { executeTool, TOOLS } from "./tools";

export type Turn = Who & { userName: string; timezone: string; message: string };

const MAX_ITERATIONS = 6;
const STUCK = "I could not finish that. Please try again.";

/** One message in, one reply out. Nothing is stored unless the whole turn succeeds. */
export async function runTurn(db: D1Database, llm: Llm, turn: Turn, now = Math.floor(Date.now() / 1000)): Promise<string> {
  const part = await openPart(db, llm, turn, now);
  const history = await loadPart(db, part.partId, turn);
  const system = systemPrompt(turn.userName, todayIn(turn.timezone, now), await listFacts(db, turn));
  const added: Message[] = [{ role: "user", content: turn.message }];

  let reply = "";
  for (let i = 0; i < MAX_ITERATIONS && !reply; i++) {
    const answer = await llm([{ role: "system", content: system }, ...history, ...added], TOOLS);
    if (answer.toolCalls.length === 0) {
      reply = answer.content.trim() || STUCK;
      break;
    }
    added.push({ role: "assistant", content: answer.content, tool_calls: answer.toolCalls });
    for (const call of answer.toolCalls) added.push({ role: "tool", content: await executeTool(db, turn, call), tool_call_id: call.id });
  }
  reply ||= STUCK;
  added.push({ role: "assistant", content: reply });
  await saveTurn(db, turn, part, now, added);
  return reply;
}
