// Money records Solms proposes. It cannot save them: the app shows each as a card, and only the person's Confirm
// button saves it, through the API worker. A new message from them closes what was not confirmed.
import type { Api } from "./api";
import type { Who } from "./memory";
import type { Category } from "./prompt";
import { proposeEdit, type Edit } from "./edit";
import { amount, date, name, refuse, text, type Account, type Args } from "./values";

export { Refused } from "./values";

export type Kind = "transaction" | "transfer" | "receipt" | "recurring" | "loan" | "cc_bill" | "edit";
/** The emoji and circle colour of a category. */
type Mark = { icon?: string; color?: string };
/** What the card in the app shows: names and how to draw them, never ids. */
export type Card = {
  kind: Kind;
  type: "expense" | "income" | "transfer";
  title: string;
  date: string;
  amount: number;
  account: string;
  to_account?: string;
  account_icon?: string;
  to_account_icon?: string;
  category?: string;
  /** The group the category is in. */
  group?: string;
  description?: string;
  installment_term?: number;
  items?: ({ name: string; amount: number; category: string; group?: string; description?: string } & Mark)[];
  /** On a receipt: the id it is expected to get. Saving gives the final one. */
  receipt_id?: string;
  /** Where the thing being paid stood when it was proposed. */
  plan?: Plan;
  /** A change to a saved record: as it is, and as it would become. */
  edit?: Edit;
} & Mark;

export type Plan =
  | { month: string; due: string; next: string; usual: number; varies: boolean }
  | { term: number; terms: number; monthly: number; missed: number; due: string }
  | { statement: string; due: string; bill: number; minimum: number; paid: number };
export type Proposal = { id: string; kind: Kind; payload: object; card: Card };

/** Today in the household's time zone, and the household's receipt ids that start a given way. */
export type Context = { today: string; timezone: string; accounts?: Account[]; categories?: Category[]; unrepeated: (type: string, date: string, amount: number, separate: unknown) => Promise<void>; receiptIds: (start: string) => Promise<string[]> };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const cents = (n: number) => Math.round(n * 100) / 100;
/** A date `months` on, on the same day or the last of a shorter month. */
const monthsOn = (value: string, months: number, day: number) => {
  const [y, m] = value.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(day, last))).toISOString().slice(0, 10);
};
const daysOn = (value: string, days: number) => new Date(Date.parse(`${value}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** A card bill is due this many days after its statement. */
const DAYS_TO_PAY = 14;

/** The same rule the API worker saves by: the vendor, the date as ddmmyy and a count. */
export async function nextReceiptId(vendor: string, on: string, used: Context["receiptIds"]): Promise<string> {
  const slug = (vendor.toLowerCase().replace(/\s+/g, "_") || "receipt").slice(0, 80);
  const start = `${slug}_${on.slice(8, 10)}${on.slice(5, 7)}${on.slice(2, 4)}_`;
  const numbers = (await used(start)).map((id) => Number(id.slice(start.length))).filter(Number.isInteger);
  return `${start}${Math.max(0, ...numbers) + 1}`;
}

/** Checks a proposal against the household's own accounts and categories. The API checks it all again on Confirm. */
export async function propose(api: Api, kind: Kind, args: Args, ctx: Context): Promise<Proposal> {
  // Read once at the start of the turn; read here only when they were not.
  const accounts = ctx.accounts ?? ((await api("accounts")).data as { accounts?: Account[] }).accounts ?? [];
  const categories = ctx.categories ?? ((await api("categories")).data as { categories?: Category[] }).categories ?? [];
  const account = (id: unknown) => accounts.find((a) => a.id === id) ?? refuse("no such account: use an id from list_accounts");
  const category = (id: unknown, type: string) =>
    categories.find((k) => k.id === id && k.type === type) ?? refuse(`no such ${type} category: use an id from CATEGORIES`);
  // Kept with the payload, not on the card: it is only said once the money is saved.
  const done_message = text(args.done_message, 200);
  const made = (payload: object, card: Omit<Card, "kind">): Proposal => ({ id: crypto.randomUUID(), kind, payload: { ...payload, done_message }, card: { kind, ...card } });
  const description = text(args.description, 500);
  const on = date(args.date ?? ctx.today);
  // An amount is only taken when one was given; otherwise the thing being paid says it.
  const given = (otherwise: number) => (args.amount === undefined || args.amount === null || args.amount === 0 ? otherwise : amount(args.amount));
  const list = async <T>(path: string, field: string) => ((await api(path)).data as Record<string, T[]>)[field] ?? [];
  const mark = (k: Category) => ({ category: k.name, group: k.group, icon: k.icon, color: k.color });

  if (kind === "edit") {
    const { payload, edit } = await proposeEdit(api, args);
    const { type, title, date: day, amount: value, account: from, account_icon } = edit.now;
    return made(payload, { type, title, date: day, amount: value, account: from, account_icon, edit });
  }

  if (kind === "recurring") {
    type Item = { id: string; name: string; description: string; amount: number; average_amount: number | null; account_id: string; category_id: string; kind: "expense" | "income"; due_date: string; recurring_day: number; paid: boolean; state: string };
    const item = (await list<Item>("recurring", "recurring")).find((r) => r.id === args.recurring_id) ?? refuse("no such recurring item: use an id from list_recurring");
    if (item.paid) refuse("it is already settled this cycle");
    if (item.state !== "active") refuse(`it has ${item.state === "ended" ? "ended" : "not started"}`);
    const from = account(args.account_id ?? item.account_id);
    const value = given(item.amount) || refuse("the amount varies: ask how much it was");
    const of = categories.find((k) => k.id === item.category_id);
    return made(
      { id: item.id, amount: value, date: on, account_id: from.id },
      {
        type: item.kind, title: item.name, date: on, amount: value, account: from.name, account_icon: from.icon, description: item.description, ...(of ? mark(of) : {}),
        plan: { month: MONTHS[Number(item.due_date.slice(5, 7)) - 1]!, due: item.due_date, next: monthsOn(item.due_date, 1, item.recurring_day), usual: item.amount || (item.average_amount ?? 0), varies: item.amount === 0 },
      },
    );
  }

  if (kind === "loan") {
    type Loan = { id: string; name: string; account_id: string; category_id: string; monthly_payment_amount: number; total_terms: number; terms_paid: number; terms_missed: number; due_date: string };
    const loan = (await list<Loan>("loans", "loans")).find((l) => l.id === args.loan_id) ?? refuse("no such loan: use an id from list_loans");
    if (loan.terms_paid >= loan.total_terms) refuse("the loan is fully paid");
    const from = account(args.account_id ?? loan.account_id);
    const value = given(loan.monthly_payment_amount);
    const of = categories.find((k) => k.id === loan.category_id);
    return made(
      { loan_id: loan.id, amount: value, date: on, account_id: from.id },
      {
        type: "expense", title: loan.name, date: on, amount: value, account: from.name, account_icon: from.icon, ...(of ? mark(of) : {}),
        plan: { term: loan.terms_paid + 1, terms: loan.total_terms, monthly: loan.monthly_payment_amount, missed: loan.terms_missed, due: loan.due_date },
      },
    );
  }

  if (kind === "cc_bill") {
    type Bill = { id: string; account_id: string; account_name: string; date: string; amount: number; minimum_payment: number; paid: number; remaining: number };
    const bill = (await list<Bill>("cc-bills", "bills")).find((b) => b.id === args.bill_id) ?? refuse("no such bill: use an id from list_credit_card_bills");
    if (bill.remaining <= 0) refuse("the bill is already paid in full");
    const from = account(args.from_account_id);
    const card = account(bill.account_id);
    if (from.id === card.id) refuse("choose another account to pay from");
    const value = given(bill.remaining);
    if (value > bill.remaining) refuse(`only ${bill.remaining} is left on this bill`);
    return made(
      { bill_id: bill.id, amount: value, date: on, from_account_id: from.id },
      {
        type: "transfer", title: card.name, date: on, amount: value, account: from.name, account_icon: from.icon, to_account: card.name, to_account_icon: card.icon,
        plan: { statement: bill.date, due: daysOn(bill.date, DAYS_TO_PAY), bill: bill.amount, minimum: bill.minimum_payment, paid: cents(bill.paid) },
      },
    );
  }

  if (kind === "transfer") {
    const from = account(args.from_account_id);
    const to = account(args.to_account_id);
    if (from.id === to.id) refuse("choose two different accounts");
    const payload = { date: on, name: name(args.name), description, amount: amount(args.amount), from_account_id: from.id, to_account_id: to.id };
    await ctx.unrepeated("transfer_out", on, payload.amount, args.separate);
    return made(payload, { type: "transfer", title: payload.name, description, date: on, amount: payload.amount, account: from.name, account_icon: from.icon, to_account: to.name, to_account_icon: to.icon });
  }

  const from = account(args.account_id);
  if (kind === "receipt") {
    const list = Array.isArray(args.items) && args.items.length >= 1 && args.items.length <= 50 ? (args.items as Args[]) : refuse("1 to 50 items are needed");
    const items = list.map((i) => ({ name: name(i?.name), amount: amount(i?.amount), description: text(i?.description, 500), category: category(i?.category_id, "expense") }));
    const vendor = text(args.vendor_name, 100);
    const total = cents(items.reduce((sum, i) => sum + i.amount, 0));
    await ctx.unrepeated("expense", on, total, args.separate);
    return made(
      { account_id: from.id, date: on, vendor_name: vendor, items: items.map(({ category: k, ...i }) => ({ ...i, category_id: k.id })) },
      {
        type: "expense",
        title: vendor || "Receipt",
        date: on,
        amount: total,
        account: from.name,
        account_icon: from.icon,
        items: items.map((i) => ({ name: i.name, amount: i.amount, description: i.description, ...mark(i.category) })),
        receipt_id: await nextReceiptId(vendor, on, ctx.receiptIds),
      },
    );
  }

  const type = args.type === "expense" || args.type === "income" ? args.type : refuse("type must be expense or income");
  const chosen = category(args.category_id, type);
  const term = Number(args.installment_term ?? 0);
  if (!Number.isInteger(term) || term < 0 || (term > 0 && (type !== "expense" || from.type !== "credit_card"))) refuse("installments are only for a credit card expense");
  const payload = { type, date: on, name: name(args.name), description, amount: amount(args.amount), category_id: chosen.id, account_id: from.id, installment_term: term };
  await ctx.unrepeated(type, on, payload.amount, args.separate);
  return made(payload, {
    type,
    title: payload.name,
    date: on,
    amount: payload.amount,
    account: from.name,
    account_icon: from.icon,
    description,
    ...mark(chosen),
    ...(term > 0 ? { installment_term: term } : {}),
  });
}

/** The ids of the household's receipts that start with `start`. */
export const receiptIds = (db: D1Database, who: Who) => async (start: string) =>
  (await db.prepare("SELECT DISTINCT receipt_id AS id FROM app_transaction WHERE household_id = ? AND substr(receipt_id, 1, ?) = ?").bind(who.householdId, [...start].length, start).all<{ id: string }>()).results.map((r) => r.id);

/** The latest ones with what became of them, so Solms knows what was really saved. */
export async function listProposals(db: D1Database, who: Who): Promise<{ status: string; card: Card }[]> {
  const { results } = await db
    .prepare("SELECT status, card FROM agent_proposal WHERE household_id = ? AND user_id = ? ORDER BY rowid DESC LIMIT 5")
    .bind(who.householdId, who.userId)
    .all<{ status: string; card: string }>();
  return results.reverse().map((r) => ({ status: r.status, card: JSON.parse(r.card) as Card }));
}

/** What becomes of the cards still waiting: new ones replace them, or the person dropped them. Otherwise they wait. */
export const closing = (proposals: Proposal[], dropped: boolean) => (proposals.length > 0 ? ("revised" as const) : dropped ? ("cancelled" as const) : null);

/** What a turn does to proposals, saved with its messages. New ones hang under the reply, their latest message by then. */
export function proposalStmts(db: D1Database, who: Who, now: number, proposals: Proposal[], dropped = false): D1PreparedStatement[] {
  const closed = closing(proposals, dropped);
  return [
    ...(closed
      ? [db.prepare("UPDATE agent_proposal SET status = ?, decided_at = ? WHERE household_id = ? AND user_id = ? AND status = 'pending'").bind(closed, now, who.householdId, who.userId)]
      : []),
    ...proposals.map((p) =>
      db
        .prepare(
          `INSERT INTO agent_proposal (id, created_at, household_id, user_id, message_id, kind, payload, card)
           VALUES (?, ?, ?, ?, (SELECT max(id) FROM agent_short_term_memory WHERE household_id = ? AND user_id = ?), ?, ?, ?)`,
        )
        .bind(p.id, now, who.householdId, who.userId, who.householdId, who.userId, p.kind, JSON.stringify(p.payload), JSON.stringify(p.card)),
    ),
  ];
}
