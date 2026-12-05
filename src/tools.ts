// What Solms can do while chatting: reading through the API worker's agent/ routes (kept apart from the routes
// the app uses), and proposing money records.
import type { Api } from "./api";
import type { ToolCall, ToolSpec } from "./llm";
import { pickJoke } from "./jokes";
import { aboutMe, LORE_TOPICS } from "./lore";
import { listMembers, searchChat, type Who } from "./memory";
import { remember } from "./remember";
import { closeReminder, setReminder } from "./reminders";
import { propose, Refused, type Context, type Kind, type Proposal } from "./proposal";
import { clockIn, todayIn } from "./prompt";

const spec = (name: string, description: string, properties: object, required: string[]): ToolSpec => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const ID_OF = (list: string) => ({ type: "string", description: `An id from ${list}` });
const ENTRY = {
  date: { type: "string", description: "YYYY-MM-DD" },
  amount: { type: "number", description: "Rupiah, more than 0" },
  name: { type: "string", maxLength: 100, description: "What or where, for example the merchant" },
  description: { type: "string", maxLength: 500 },
};

/** His words shown with the card, written in the same call so no second call is needed for them. */
const SAY = {
  type: "string",
  maxLength: 300,
  description: "Your message shown with the card, in the way you two talk: ask them to check it and press Confirm, without repeating the card's details, plus a question if you have one (who, which occasion, when).",
};

/** His own words once Confirm is pressed. The app itself says which account and what is left. */
const DONE = {
  type: "string",
  maxLength: 100,
  description:
    "Shown after they press Confirm: a tiny thank you of a word or two, said in the words you two use (your own way of saying it, from YOUR HABITS WITH THIS FAMILY). When what is being recorded points to an occasion (a birthday cake, medicine, an anniversary dinner, a trip, a salary), a short wish instead, for example Selamat ulang tahun! or Semoga cepat sembuh! Never mention saving, amounts or balances: the app says those.",
};

const SEPARATE = { type: "boolean", description: "Only after you told them of a matching saved record and they said this is a different payment" };

/** Tools that propose a money record. */
const PROPOSALS: Record<string, Kind> = {
  propose_transaction: "transaction", propose_transfer: "transfer", propose_receipt: "receipt",
  propose_recurring_payment: "recurring", propose_loan_payment: "loan", propose_card_bill_payment: "cc_bill", propose_edit: "edit",
};
/** The tool for when they drop what is waiting. */
export const CANCEL = "cancel_proposal";
/** Calls whose success tells the model nothing new: with words already written beside them, the turn can end there. */
export const SETTLES = new Set([...Object.keys(PROPOSALS), CANCEL, "set_reminder", "close_reminder", "remember"]);
/** Calls that only read, so several in one message can run at the same time. */
export const onlyReads = (name: string) => Object.hasOwn(READS, name) || ["list_transactions", "list_accounts", "list_categories", "search_chat", "summarize_spending"].includes(name);
/** Optional on a payment: only what they said. */
const PAYMENT = {
  amount: { type: "number", description: "Only when they said an amount; leave out otherwise" },
  date: { type: "string", description: "YYYY-MM-DD, today when left out" },
};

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
const DRAWING = ["icon", "category_icon", "target_icon", "color", "group_icon", "group_color", "group_id", "created_by"];
const DAY = { type: "string", description: "YYYY-MM-DD" };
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
      separate: SEPARATE, done_message: DONE, say: SAY,
    },
    ["type", "date", "amount", "name", "category_id", "account_id", "done_message", "say"],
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
      separate: SEPARATE, done_message: DONE, say: SAY,
    },
    ["account_id", "date", "items", "done_message", "say"],
  ),
  spec(
    "propose_transfer",
    "Show a move of money between two of the household's accounts as a card the person can Confirm.",
    { ...ENTRY, from_account_id: ID_OF("list_accounts"), to_account_id: ID_OF("list_accounts"), separate: SEPARATE, done_message: DONE, say: SAY },
    ["date", "amount", "name", "from_account_id", "to_account_id", "done_message", "say"],
  ),
  spec(
    "propose_recurring_payment",
    "Show paying (or receiving) a recurring item as a card the person can Confirm.",
    { recurring_id: ID_OF("list_recurring"), ...PAYMENT, account_id: ID_OF("list_accounts, only if they named one"), done_message: DONE, say: SAY },
    ["recurring_id", "done_message", "say"],
  ),
  spec(
    "propose_loan_payment",
    "Show paying the next term of a loan as a card the person can Confirm.",
    { loan_id: ID_OF("list_loans"), ...PAYMENT, account_id: ID_OF("list_accounts, only if they named one"), done_message: DONE, say: SAY },
    ["loan_id", "done_message", "say"],
  ),
  spec(
    "propose_card_bill_payment",
    "Show paying a credit card bill from an account as a card the person can Confirm. Without an amount, all that is left.",
    { bill_id: ID_OF("list_credit_card_bills"), from_account_id: ID_OF("list_accounts"), ...PAYMENT, done_message: DONE, say: SAY },
    ["bill_id", "from_account_id", "done_message", "say"],
  ),
  spec(
    "list_transactions",
    "Saved transactions, newest first, with their ids. A transfer is listed once, from the account the money left. Items of one receipt share a receipt_id.",
    {
      search: { type: "string", maxLength: 100, description: "Words in the name, shop or description" },
      from: DAY,
      to: DAY,
      account_id: ID_OF("list_accounts"),
      category_id: ID_OF("CATEGORIES"),
      receipt_id: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    [],
  ),
  spec(
    "propose_edit",
    "Show a change to one saved transaction as a before and after card the person can Confirm. Send only what changes.",
    {
      id: ID_OF("list_transactions; for a receipt the id of any of its items"),
      name: { type: "string", maxLength: 100, description: "For a receipt, the shop" },
      amount: ENTRY.amount,
      date: ENTRY.date,
      account_id: ID_OF("list_accounts: the account used; for a transfer or card bill the one the money leaves"),
      to_account_id: ID_OF("list_accounts: where a transfer goes"),
      category_id: ID_OF("CATEGORIES, of the same type"),
      description: ENTRY.description,
      installment_term: { type: "integer", description: "Months of a credit card installment, 0 for paid in full" },
      items: {
        type: "array",
        maxItems: 50,
        description: "Changes to the items of a receipt",
        items: {
          type: "object",
          properties: { action: { type: "string", enum: ["change", "add", "remove"] }, id: { type: "string", description: "The item's id, to change or remove" }, name: ENTRY.name, amount: ENTRY.amount, category_id: ID_OF("CATEGORIES, an expense one"), description: ENTRY.description },
          required: ["action"],
        },
      },
      done_message: DONE, say: SAY,
    },
    ["id", "say"],
  ),
  spec("search_chat", "Look up earlier chat between you and this person. Newest first.", { words: { type: "string", maxLength: 100, description: "Words to look for; leave out for the latest messages" }, before: { ...DAY, description: "Only messages before this day, YYYY-MM-DD" } }, []),
  spec("get_joke", "A good joke or riddle to tell. Call it every time they ask for a joke, a riddle or a tebak-tebakan.", { language: { type: "string", enum: ["id", "en"], description: "The conversation's language" } }, ["language"]),
  spec("about_me", "Your own story, one topic at a time. Call it before you tell them anything about yourself beyond what YOUR STORY says; other for anything not listed.", { topic: { type: "string", enum: [...LORE_TOPICS, "other"] } }, ["topic"]),
  spec(
    "remember",
    "Keep something lasting they just told or taught you, at once.",
    {
      note: { type: "string", maxLength: 500, description: "One short sentence, keeping the meaning in their own word: never translate or guess it. A habit is written to yourself for the whole household, at most 200 characters, like: In this household you say \"makacih\" for thank you." },
      kind: { type: "string", enum: ["memory", "habit"], description: "habit: words, slang, jokes, ways of talking. memory: facts about their life and how to record money." },
      on_date: { type: "string", description: "MM-DD, for a day that comes back every year" },
      expires_on: { type: "string", description: "YYYY-MM-DD, for something that stops mattering" },
      private: { type: "boolean", description: "Only when they asked to keep it from the others" },
      replaces: { type: "integer", description: "The # of the memory this corrects" },
      say: { type: "string", maxLength: 300, description: "Your reply to what they said, in the way you two talk, without mentioning that you keep it. Empty if you first need another tool's answer." },
    },
    ["note", "kind", "say"],
  ),
  spec(CANCEL, "Close the cards still waiting, when they say they do not want them saved.", {}, []),
  spec(
    "set_reminder",
    "Remind someone of something from a day on: you bring it up when they open the chat. With id, moves or changes that open reminder.",
    {
      on: { ...DAY, description: "The day, YYYY-MM-DD" },
      note: { type: "string", maxLength: 300, description: "What to remind of, short" },
      for: { type: "string", description: "me (the default), everyone, or a member's first name" },
      id: { type: "integer", description: "Only to move or change an open reminder from REMINDERS" },
    },
    ["on", "note"],
  ),
  spec("close_reminder", "Close a reminder once it is dealt with: done, recorded, or no longer needed.", { id: { type: "integer", description: "From REMINDERS" } }, ["id"]),
  spec(
    "summarize_spending",
    "Income and expense totals between two days, by category or by month. For questions like how much they spent on food this month.",
    { from: DAY, to: DAY, by: { type: "string", enum: ["category", "month"] } },
    ["from", "to"],
  ),
];

/** Always answers with text for the model, also when the call is wrong. */
export async function executeTool(db: D1Database, api: Api, who: Who, call: ToolCall, proposals: Proposal[], ctx: Context, heard = ""): Promise<string> {
  try {
    const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
    const kind = Object.hasOwn(PROPOSALS, call.function.name) ? PROPOSALS[call.function.name] : undefined;
    if (kind) {
      proposals.push(await propose(api, kind, args, ctx));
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
      case "get_joke":
        return pickJoke(args.language, heard);
      case "about_me":
        return aboutMe(db, who, args.topic, heard);
      case "list_transactions": {
        const { search, from, to, account_id, category_id, receipt_id } = args;
        const { ok, data } = await api("transactions", { search, from, to, account_id, category_id, receipt_id, limit: args.limit ?? 20 });
        if (!ok) return `Error: ${JSON.stringify(data)}`;
        // When it was written down, in their own time zone, so the hour can be read without sums.
        const rows = ((data as { transactions?: Record<string, unknown>[] }).transactions ?? []).map(({ created_at, ...t }) =>
          typeof created_at === "number" ? { ...t, recorded_at: `${todayIn(ctx.timezone, created_at)} ${clockIn(ctx.timezone, created_at).split(" ")[1]}` } : t,
        );
        return forModel({ ...(data as object), transactions: rows });
      }
      case "search_chat":
        return searchChat(db, who, args.words, args.before, ctx.timezone);
      case CANCEL:
        return "The waiting cards are closed. Nothing was saved.";
      case "list_accounts":
        return forModel((await api("accounts")).data);
      case "list_categories":
        return forModel((await api("categories")).data);
      case "set_reminder":
        return setReminder(db, who, await listMembers(db, who), args, ctx.today);
      case "remember":
        return remember(db, who, args, ctx.today);
      case "close_reminder":
        return closeReminder(db, who, args.id);
      case "summarize_spending": {
        const { ok, data } = await api("spending", { from: args.from, to: args.to, by: args.by });
        return ok ? forModel(data) : `Error: ${JSON.stringify(data)}`;
      }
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
