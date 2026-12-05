// A change to a saved record, proposed like any other money record: Confirm saves it. What the record is now is read
// from the database, never taken from the model; only what it asked to change differs.
import type { Api } from "./api";
import type { Category } from "./prompt";
import { amount, date, name, refuse, text, type Account, type Args } from "./values";

type Row = {
  id: string; date: string; name: string; description: string; amount: number; type: string; installment_term: number;
  receipt_id: string; vendor_name: string; ref_type: string; category_id: string | null; category_name: string | null;
  category_icon?: string; group_name: string | null; group_color?: string; account_id: string; account_name: string;
  other_account_id: string | null; other_account_name: string | null;
};

/** One side of the card: the record as it is, or as it would become. */
export type Version = {
  type: "expense" | "income" | "transfer";
  title: string;
  date: string;
  amount: number;
  account: string;
  account_icon?: string;
  to_account?: string;
  to_account_icon?: string;
  category?: string;
  icon?: string;
  color?: string;
  description?: string;
  installment_term?: number;
  item_count?: number;
};
/** A receipt item that changes, or comes (`before` left out) or goes (`after` left out). */
export type Line = { before?: { name: string; amount: number; category: string }; after?: { name: string; amount: number; category: string } };
export type Edit = { was: Version; now: Version; changed: string[]; lines?: Line[]; ref?: "recurring" | "loan" | "cc_bill"; receipt_id?: string };

const FIELDS = ["title", "amount", "date", "account", "to_account", "category", "description", "installment_term", "item_count"] as const;
const REFS = ["recurring", "loan", "cc_bill"] as const;
const sum = (list: { amount: number }[]) => Math.round(list.reduce((total, i) => total + i.amount, 0) * 100) / 100;
const given = (v: unknown) => v !== undefined && v !== null && v !== "";

export async function proposeEdit(api: Api, args: Args): Promise<{ payload: object; edit: Edit }> {
  const rows = async (body: object) => ((await api("transactions", body)).data as { transactions?: Row[] }).transactions ?? [];
  const accounts = ((await api("accounts")).data as { accounts?: Account[] }).accounts ?? [];
  const categories = ((await api("categories")).data as { categories?: Category[] }).categories ?? [];
  const found = (typeof args.id === "string" && args.id ? (await rows({ id: args.id }))[0] : undefined) ?? refuse("no such transaction: use an id from list_transactions");
  const onReceipt = found.receipt_id !== "-" && found.type === "expense";
  const type: Version["type"] =
    found.type === "expense" || found.type === "income" ? found.type : found.type.startsWith("transfer") ? "transfer" : refuse("a balance adjustment cannot be changed here");
  const account = (id: unknown) => accounts.find((a) => a.id === id) ?? refuse("no such account: use an id from list_accounts");
  const category = (id: unknown) => categories.find((k) => k.id === id && k.type === type) ?? refuse(`no such ${type} category: use an id from CATEGORIES`);
  const iconOf = (id: string) => accounts.find((a) => a.id === id)?.icon;

  const ref = REFS.find((r) => r === found.ref_type);
  const was: Version = {
    type,
    title: onReceipt ? found.vendor_name || "Receipt" : found.name,
    date: found.date,
    amount: found.amount,
    account: found.account_name,
    account_icon: iconOf(found.account_id),
    ...(type === "transfer" ? { to_account: found.other_account_name ?? "", to_account_icon: iconOf(found.other_account_id ?? "") } : {}),
    ...(type !== "transfer" && !onReceipt ? { category: found.category_name ?? "", icon: found.category_icon, color: found.group_color, description: found.description } : {}),
    ...(found.installment_term > 0 ? { installment_term: found.installment_term } : {}),
  };
  const now: Version = { ...was };
  const set: Record<string, unknown> = {};

  if (given(args.date)) set.date = now.date = date(args.date);
  let accountId = found.account_id;
  if (given(args.account_id) && args.account_id !== found.account_id) {
    const to = account(args.account_id);
    set.account_id = accountId = to.id;
    now.account = to.name;
    now.account_icon = to.icon;
  }
  let otherId = found.other_account_id;
  if (given(args.to_account_id) && args.to_account_id !== found.other_account_id) {
    if (type !== "transfer" || ref) refuse("only a plain transfer can change where the money goes");
    const to = account(args.to_account_id);
    set.other_account_id = otherId = to.id;
    now.to_account = to.name;
    now.to_account_icon = to.icon;
  }
  if (type === "transfer" && accountId === otherId) refuse("choose two different accounts");

  if (onReceipt) {
    if (given(args.amount) || given(args.category_id) || given(args.description)) refuse("this is a receipt: change its items");
    const all = await rows({ receipt_id: found.receipt_id, limit: 100 });
    const vendor = given(args.name) ? text(args.name, 100) : found.vendor_name;
    now.title = vendor || "Receipt";
    const side = (i: { name: string; amount: number; category: string }) => ({ name: i.name, amount: i.amount, category: i.category });
    const items = new Map(all.map((r) => [r.id, { name: r.name, amount: r.amount, category: r.category_name ?? "" }]));
    const changes = new Map<string, Record<string, unknown>>();
    const removes: string[] = [];
    const adds: Record<string, unknown>[] = [];
    const lines: Line[] = [];
    const asked = Array.isArray(args.items) ? (args.items as Args[]).slice(0, 50) : [];
    for (const item of asked) {
      if (item?.action === "add") {
        const of = category(item.category_id);
        const added = { name: name(item.name), amount: amount(item.amount) };
        adds.push({ ...added, category_id: of.id, description: text(item.description, 500) });
        lines.push({ after: side({ ...added, category: of.name }) });
        continue;
      }
      const id = String(item?.id ?? "");
      const before = items.get(id) ?? refuse("no such item on this receipt: use the item ids from list_transactions");
      if (removes.includes(id) || changes.has(id)) refuse("name each item once");
      if (item.action === "remove") {
        removes.push(id);
        lines.push({ before: side(before) });
        continue;
      }
      const to: Record<string, unknown> = {};
      const after = { ...before };
      if (given(item.name)) to.name = after.name = name(item.name);
      if (given(item.amount)) to.amount = after.amount = amount(item.amount);
      if (given(item.category_id)) {
        const of = category(item.category_id);
        to.category_id = of.id;
        after.category = of.name;
      }
      if (after.name === before.name && after.amount === before.amount && after.category === before.category) continue;
      changes.set(id, to);
      lines.push({ before: side(before), after: side(after) });
    }
    const left = [...items].filter(([id]) => !removes.includes(id));
    if (left.length === 0) refuse("a receipt keeps at least one item");
    was.amount = sum(all);
    was.item_count = all.length;
    now.item_count = left.length + adds.length;
    now.amount = sum([...left.map(([id, i]) => ({ amount: (changes.get(id)?.amount as number | undefined) ?? i.amount })), ...(adds as { amount: number }[])]);
    // The shop, the day and the account belong to every item.
    const shared = { ...set, ...(vendor !== found.vendor_name ? { vendor_name: vendor } : {}) };
    const updates = left.map(([id]) => ({ id, ...shared, ...changes.get(id) })).filter((u) => Object.keys(u).length > 1);
    const changed = FIELDS.filter((f) => was[f] !== now[f]);
    if (changed.length === 0 && lines.length === 0) refuse("nothing would change");
    return {
      payload: { account_id: accountId, updates, removes, adds: adds.map((a) => ({ ...a, date: now.date, account_id: accountId, vendor_name: vendor, receipt_id: found.receipt_id })) },
      edit: { was, now, changed, lines, receipt_id: found.receipt_id },
    };
  }

  if (Array.isArray(args.items) && args.items.length > 0) refuse("it is not a receipt: it has no items");
  if (given(args.name) && ref !== "cc_bill") set.name = now.title = name(args.name);
  if (given(args.amount)) set.amount = now.amount = amount(args.amount);
  // An empty description is a change: it takes the words off.
  if (typeof args.description === "string" && type !== "transfer") set.description = now.description = text(args.description, 500);
  else if (typeof args.description === "string" && args.description) set.description = text(args.description, 500);
  if (given(args.category_id) && args.category_id !== found.category_id) {
    if (type === "transfer") refuse("a transfer has no category");
    const of = category(args.category_id);
    set.category_id = of.id;
    Object.assign(now, { category: of.name, icon: of.icon, color: of.color });
  }
  if (given(args.installment_term)) {
    const term = Number(args.installment_term);
    if (!Number.isInteger(term) || term < 0 || (term > 0 && (type !== "expense" || accounts.find((a) => a.id === accountId)?.type !== "credit_card")))
      refuse("installments are only for a credit card expense");
    set.installment_term = term;
    now.installment_term = term || undefined;
  }
  const changed: string[] = FIELDS.filter((f) => (was[f] || "") !== (now[f] || ""));
  // A transfer's card shows no description, but it can change.
  if (type === "transfer" && set.description !== undefined && set.description !== found.description) {
    was.description = found.description;
    now.description = set.description as string;
    changed.push("description");
  }
  if (changed.length === 0) refuse("nothing would change");
  return { payload: { account_id: accountId, updates: [{ id: found.id, ...set }] }, edit: { was, now, changed, ...(ref ? { ref } : {}) } };
}
