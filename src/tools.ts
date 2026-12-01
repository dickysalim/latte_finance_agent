// What Solms can do. Only its own memory for now. Finance tools come later and will call
// the API worker's agent/ routes, kept apart from the routes the app uses.
import type { ToolCall, ToolSpec } from "./llm";
import { forgetFact, rememberFact, updateFact, type Who } from "./memory";

const CATEGORIES = ["preference", "rule", "context"];

const spec = (name: string, description: string, properties: object, required: string[]): ToolSpec => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const FACT = { type: "string", maxLength: 500 };
const ID = { type: "integer", description: "The number shown in MEMORIES" };

export const TOOLS: ToolSpec[] = [
  spec("remember_fact", "Save a lasting fact, preference or rule about this household.", { fact: FACT, category: { type: "string", enum: CATEGORIES } }, ["fact"]),
  spec("update_fact", "Correct a saved fact.", { id: ID, fact: FACT }, ["id", "fact"]),
  spec("forget_fact", "Forget a saved fact.", { id: ID }, ["id"]),
];

/** Always answers with text for the model, also when the call is wrong. */
export async function executeTool(db: D1Database, who: Who, call: ToolCall): Promise<string> {
  try {
    const args = JSON.parse(call.function.arguments || "{}") as { id?: unknown; fact?: unknown; category?: unknown };
    const fact = typeof args.fact === "string" ? args.fact.trim().slice(0, 500) : "";
    const id = Number(args.id);
    switch (call.function.name) {
      case "remember_fact":
        if (!fact) return "Error: fact is empty";
        return `Saved as #${await rememberFact(db, who, fact, CATEGORIES.includes(args.category as string) ? (args.category as string) : "context")}`;
      case "update_fact":
        if (!fact || !Number.isInteger(id)) return "Error: id and fact are needed";
        return (await updateFact(db, who, id, fact)) ? "Updated" : "Error: no such fact";
      case "forget_fact":
        return Number.isInteger(id) && (await forgetFact(db, who, id)) ? "Forgotten" : "Error: no such fact";
      default:
        return "Error: unknown tool";
    }
  } catch (err) {
    console.error("tool failed:", call.function.name, err instanceof Error ? err.message : err);
    return "Error: the tool failed";
  }
}
