// What Solms can do: its own memory, and recording money through the API worker's agent/ routes,
// kept apart from the routes the app uses.
import type { Api } from "./api";
import type { ToolCall, ToolSpec } from "./llm";
import { forgetFact, rememberFact, updateFact, type Who } from "./memory";

const CATEGORIES = ["preference", "rule", "context"];

const spec = (name: string, description: string, properties: object, required: string[]): ToolSpec => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const FACT = { type: "string", maxLength: 500 };
const ID = { type: "integer", description: "The number shown in MEMORIES" };

const ID_OF = (list: string) => ({ type: "string", description: `An id from ${list}` });
const ENTRY = {
  date: { type: "string", description: "YYYY-MM-DD" },
  amount: { type: "number", description: "Rupiah, more than 0" },
  name: { type: "string", maxLength: 100, description: "What or where, for example the merchant" },
  description: { type: "string", maxLength: 500 },
};

/** Tools that save money records. */
const WRITES: Record<string, string> = { create_transaction: "transaction-create", create_transfer: "transfer-create", create_receipt: "receipt-create" };

/** Tools that read the household's records. Settled history is cut short: it grows for ever. */
const READS: Record<string, { path: string; list: string; about: string; done?: (row: any) => boolean }> = {
  list_budgets: { path: "budgets", list: "budgets", about: "Budgets with the amount, spent and remaining of the current cycle." },
  list_recurring: { path: "recurring", list: "recurring", about: "Recurring payments and income, with the due date and whether paid this cycle." },
  list_loans: { path: "loans", list: "loans", about: "Loans with the monthly payment, terms paid and left, and the due date." },
  list_lend_borrow: { path: "lend-borrow", list: "records", about: "Money lent to or borrowed from people, with what remains.", done: (r) => r.state !== "open" },
  list_credit_card_bills: { path: "cc-bills", list: "bills", about: "Credit card bills with the amount, paid and remaining.", done: (r) => r.settled },
};
const DONE_SHOWN = 10;
/** Only for drawing the app: they would cost tokens and tell the model nothing. */
const DRAWING = ["icon", "category_icon", "target_icon", "color"];

export const TOOLS: ToolSpec[] = [
  spec("list_accounts", "The household's accounts with their ids and types.", {}, []),
  spec("list_categories", "The household's categories with their ids, groups and types (expense or income).", {}, []),
  ...Object.entries(READS).map(([name, read]) => spec(name, read.about, {}, [])),
  spec(
    "create_transaction",
    "Save one expense or income. Only after the person confirmed the summary.",
    {
      type: { type: "string", enum: ["expense", "income"] },
      ...ENTRY,
      category_id: ID_OF("list_categories, of the same type"),
      account_id: ID_OF("list_accounts"),
      installment_term: { type: "integer", description: "Months, only for a credit card installment expense" },
    },
    ["type", "date", "amount", "name", "category_id", "account_id"],
  ),
  spec(
    "create_receipt",
    "Save several expenses from one receipt together, paid from one account. Only after the person confirmed the summary.",
    {
      account_id: ID_OF("list_accounts"),
      date: ENTRY.date,
      vendor_name: { type: "string", maxLength: 100, description: "The shop or merchant" },
      items: {
        type: "array",
        maxItems: 50,
        items: {
          type: "object",
          properties: { name: ENTRY.name, amount: ENTRY.amount, category_id: ID_OF("list_categories, an expense one"), description: ENTRY.description },
          required: ["name", "amount", "category_id"],
        },
      },
    },
    ["account_id", "date", "items"],
  ),
  spec(
    "create_transfer",
    "Move money between two of the household's accounts. Only after the person confirmed the summary.",
    { ...ENTRY, from_account_id: ID_OF("list_accounts"), to_account_id: ID_OF("list_accounts") },
    ["date", "amount", "name", "from_account_id", "to_account_id"],
  ),
  spec("remember_fact", "Save a lasting fact, preference or rule about this household.", { fact: FACT, category: { type: "string", enum: CATEGORIES } }, ["fact"]),
  spec("update_fact", "Correct a saved fact.", { id: ID, fact: FACT }, ["id", "fact"]),
  spec("forget_fact", "Forget a saved fact.", { id: ID }, ["id"]),
];

/** Always answers with text for the model, also when the call is wrong. */
export async function executeTool(db: D1Database, api: Api, who: Who, call: ToolCall, saved: string[]): Promise<string> {
  try {
    const args = JSON.parse(call.function.arguments || "{}") as { id?: unknown; fact?: unknown; category?: unknown; name?: unknown; amount?: unknown; vendor_name?: unknown; items?: unknown[] };
    const fact = typeof args.fact === "string" ? args.fact.trim().slice(0, 500) : "";
    const id = Number(args.id);
    const write = WRITES[call.function.name];
    if (write) {
      const { ok, data } = await api(write, args);
      if (ok) saved.push(args.items ? `receipt ${args.vendor_name ?? ""} (${args.items.length} items)` : `${args.name} ${args.amount}`);
      // A refusal says which field is wrong, so the model can ask or correct it.
      return `${ok ? "Saved" : "Error"}: ${JSON.stringify(data)}`;
    }
    const read = Object.hasOwn(READS, call.function.name) ? READS[call.function.name] : undefined;
    if (read) {
      const { ok, data } = await api(read.path);
      if (!ok) return `Error: ${JSON.stringify(data)}`;
      let done = 0;
      const rows = ((data as Record<string, any[]>)[read.list] ?? []).filter((row) => !read.done?.(row) || done++ < DONE_SHOWN);
      return JSON.stringify({ ...(data as object), [read.list]: rows }, (key, value) => (DRAWING.includes(key) ? undefined : value));
    }
    switch (call.function.name) {
      case "list_accounts":
        return JSON.stringify((await api("accounts")).data);
      case "list_categories":
        return JSON.stringify((await api("categories")).data);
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
