// Money records Solms proposes. It cannot save them: the app shows each as a card, and only the person's Confirm
// button saves it, through the API worker. A new message from them closes what was not confirmed.
import type { Api } from "./api";
import type { Who } from "./memory";
import type { Category } from "./prompt";

export type Kind = "transaction" | "transfer" | "receipt";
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
  installment_term?: number;
  items?: ({ name: string; amount: number; category: string } & Mark)[];
} & Mark;
export type Proposal = { id: string; kind: Kind; payload: object; card: Card };

type Account = { id: string; name: string; type: string; icon?: string };
type Args = Record<string, unknown>;

const refuse = (why: string): never => {
  throw new Refused(why);
};
/** What is wrong, in words for the model. */
export class Refused extends Error {}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const name = (v: unknown) => text(v, 100) || refuse("name is needed");
const amount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : refuse("amount must be a number more than 0"));
const date = (v: unknown) =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.startsWith(v) ? v : refuse("date must be YYYY-MM-DD");

/** Checks a proposal against the household's own accounts and categories. The API checks it all again on Confirm. */
export async function propose(api: Api, kind: Kind, args: Args): Promise<Proposal> {
  const accounts = ((await api("accounts")).data as { accounts?: Account[] }).accounts ?? [];
  const categories = ((await api("categories")).data as { categories?: Category[] }).categories ?? [];
  const account = (id: unknown) => accounts.find((a) => a.id === id) ?? refuse("no such account: use an id from list_accounts");
  const category = (id: unknown, type: string) =>
    categories.find((k) => k.id === id && k.type === type) ?? refuse(`no such ${type} category: use an id from CATEGORIES`);
  // Kept with the payload, not on the card: it is only said once the money is saved.
  const done_message = text(args.done_message, 200);
  const made = (payload: object, card: Omit<Card, "kind">): Proposal => ({ id: crypto.randomUUID(), kind, payload: { ...payload, done_message }, card: { kind, ...card } });
  const description = text(args.description, 500);
  const on = date(args.date);

  if (kind === "transfer") {
    const from = account(args.from_account_id);
    const to = account(args.to_account_id);
    if (from.id === to.id) refuse("choose two different accounts");
    const payload = { date: on, name: name(args.name), description, amount: amount(args.amount), from_account_id: from.id, to_account_id: to.id };
    return made(payload, { type: "transfer", title: payload.name, date: on, amount: payload.amount, account: from.name, account_icon: from.icon, to_account: to.name, to_account_icon: to.icon });
  }

  const from = account(args.account_id);
  if (kind === "receipt") {
    const list = Array.isArray(args.items) && args.items.length >= 1 && args.items.length <= 50 ? (args.items as Args[]) : refuse("1 to 50 items are needed");
    const items = list.map((i) => ({ name: name(i?.name), amount: amount(i?.amount), description: text(i?.description, 500), category: category(i?.category_id, "expense") }));
    const vendor = text(args.vendor_name, 100);
    return made(
      { account_id: from.id, date: on, vendor_name: vendor, items: items.map(({ category: k, ...i }) => ({ ...i, category_id: k.id })) },
      {
        type: "expense",
        title: vendor || "Receipt",
        date: on,
        amount: Math.round(items.reduce((sum, i) => sum + i.amount, 0) * 100) / 100,
        account: from.name,
        account_icon: from.icon,
        items: items.map((i) => ({ name: i.name, amount: i.amount, category: i.category.name, icon: i.category.icon, color: i.category.color })),
      },
    );
  }

  const type = args.type === "expense" || args.type === "income" ? args.type : refuse("type must be expense or income");
  const chosen = category(args.category_id, type);
  const term = Number(args.installment_term ?? 0);
  if (!Number.isInteger(term) || term < 0 || (term > 0 && (type !== "expense" || from.type !== "credit_card"))) refuse("installments are only for a credit card expense");
  const payload = { type, date: on, name: name(args.name), description, amount: amount(args.amount), category_id: chosen.id, account_id: from.id, installment_term: term };
  return made(payload, {
    type,
    title: payload.name,
    date: on,
    amount: payload.amount,
    account: from.name,
    account_icon: from.icon,
    category: chosen.name,
    icon: chosen.icon,
    color: chosen.color,
    ...(term > 0 ? { installment_term: term } : {}),
  });
}

/** The latest ones with what became of them, so Solms knows what was really saved. */
export async function listProposals(db: D1Database, who: Who): Promise<{ status: string; card: Card }[]> {
  const { results } = await db
    .prepare("SELECT status, card FROM agent_proposal WHERE household_id = ? AND user_id = ? ORDER BY rowid DESC LIMIT 5")
    .bind(who.householdId, who.userId)
    .all<{ status: string; card: string }>();
  return results.reverse().map((r) => ({ status: r.status, card: JSON.parse(r.card) as Card }));
}

/**
 * What a turn does to proposals, saved with its messages: the ones still waiting are closed (the person replied
 * instead of confirming), and the new ones hang under the reply, which is their latest message by then.
 */
export function proposalStmts(db: D1Database, who: Who, now: number, proposals: Proposal[]): D1PreparedStatement[] {
  return [
    db
      .prepare("UPDATE agent_proposal SET status = ?, decided_at = ? WHERE household_id = ? AND user_id = ? AND status = 'pending'")
      .bind(proposals.length > 0 ? "revised" : "cancelled", now, who.householdId, who.userId),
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
