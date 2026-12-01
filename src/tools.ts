// What Solms can do: its own memory, reading through the API worker's agent/ routes (kept apart from the routes
// the app uses), and proposing money records.
import type { Api } from "./api";
import type { ToolCall, ToolSpec } from "./llm";
import { forgetFact, rememberFact, updateFact, type Who } from "./memory";
import { propose, Refused, type Kind, type Proposal } from "./proposal";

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

/** What Solms says the moment Confirm is pressed: written now, so it is in their language and costs no extra call. */
const DONE = { type: "string", maxLength: 200, description: "One short cheerful line to show after they press Confirm and it is saved, in their language" };

/** Tools that propose a money record. */
const PROPOSALS: Record<string, Kind> = { propose_transaction: "transaction", propose_transfer: "transfer", propose_receipt: "receipt" };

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
const forModel = (data: unknown) => JSON.stringify(data, (key, value) => (DRAWING.includes(key) ? undefined : value));

export const TOOLS: ToolSpec[] = [
  spec("list_accounts", "The household's accounts with their ids and types.", {}, []),
  spec("list_categories", "The household's categories with their ids, groups and types (expense or income).", {}, []),
  ...Object.entries(READS).map(([name, read]) => spec(name, read.about, {}, [])),
  spec(
    "propose_transaction",
    "Show one expense or income as a card the person can Confirm.",
    {
      type: { type: "string", enum: ["expense", "income"] },
      ...ENTRY,
      category_id: ID_OF("list_categories, of the same type"),
      account_id: ID_OF("list_accounts"),
      installment_term: { type: "integer", description: "Months, only for a credit card installment expense" },
      done_message: DONE,
    },
    ["type", "date", "amount", "name", "category_id", "account_id", "done_message"],
  ),
  spec(
    "propose_receipt",
    "Show several expenses from one receipt, paid from one account, as one card the person can Confirm.",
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
      done_message: DONE,
    },
    ["account_id", "date", "items", "done_message"],
  ),
  spec(
    "propose_transfer",
    "Show a move of money between two of the household's accounts as a card the person can Confirm.",
    { ...ENTRY, from_account_id: ID_OF("list_accounts"), to_account_id: ID_OF("list_accounts"), done_message: DONE },
    ["date", "amount", "name", "from_account_id", "to_account_id", "done_message"],
  ),
  spec("remember_fact", "Save a lasting fact, preference or rule about this household.", { fact: FACT, category: { type: "string", enum: CATEGORIES } }, ["fact"]),
  spec("update_fact", "Correct a saved fact.", { id: ID, fact: FACT }, ["id", "fact"]),
  spec("forget_fact", "Forget a saved fact.", { id: ID }, ["id"]),
];

/** Always answers with text for the model, also when the call is wrong. */
export async function executeTool(db: D1Database, api: Api, who: Who, call: ToolCall, proposals: Proposal[]): Promise<string> {
  try {
    const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
    const fact = typeof args.fact === "string" ? args.fact.trim().slice(0, 500) : "";
    const id = Number(args.id);
    const kind = Object.hasOwn(PROPOSALS, call.function.name) ? PROPOSALS[call.function.name] : undefined;
    if (kind) {
      proposals.push(await propose(api, kind, args));
      return "Shown to them as a card with a Confirm button. NOT saved yet.";
    }
    const read = Object.hasOwn(READS, call.function.name) ? READS[call.function.name] : undefined;
    if (read) {
      const { ok, data } = await api(read.path);
      if (!ok) return `Error: ${JSON.stringify(data)}`;
      let done = 0;
      const rows = ((data as Record<string, any[]>)[read.list] ?? []).filter((row) => !read.done?.(row) || done++ < DONE_SHOWN);
      return forModel({ ...(data as object), [read.list]: rows });
    }
    switch (call.function.name) {
      case "list_accounts":
        return forModel((await api("accounts")).data);
      case "list_categories":
        return forModel((await api("categories")).data);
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
    // A refusal says what is wrong, so the model can ask or correct it.
    if (err instanceof Refused) return `Error: ${err.message}`;
    console.error("tool failed:", call.function.name, err instanceof Error ? err.message : err);
    return "Error: the tool failed";
  }
}
