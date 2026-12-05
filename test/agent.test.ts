import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { greet, runTurn, type Turn } from "../src/agent";
import type { Api } from "../src/api";
import worker from "../src/index";
import { JOKES, pickJoke } from "../src/jokes";
import { aboutMe, LORE_TOPICS } from "../src/lore";
import type { Llm, Message, Reply } from "../src/llm";
import { COMPACTION_THRESHOLD, compact, getHabits, listFacts, SESSION_TIMEOUT_SECONDS } from "../src/memory";
import { todayIn } from "../src/prompt";
import { sleep } from "../src/sleep";

const db = env.DB;
/** Records what Solms asks the API to do. */
function fakeApi(ok = true) {
  const calls: [string, unknown][] = [];
  const api: Api = async (path, body) => {
    calls.push([path, body]);
    return { ok, data: ok ? { id: "t1" } : { error: { code: "not_found" } } };
  };
  return { api, calls };
}
const noApi = fakeApi().api;
const NOW = 1_800_000_000;
let n = 0;

async function turnFor(message: string): Promise<Turn> {
  const householdId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const i = ++n;
  const run = (sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds).run();
  await run("INSERT INTO tenant_household (id) VALUES (?)", householdId);
  await run("INSERT INTO tenant_user (id, email, email_verified_at, username, name) VALUES (?, ?, unixepoch(), ?, 'alice')", userId, `alice${i}@example.com`, `alice${i}`);
  await run("INSERT INTO tenant_household_member (household_id, user_id) VALUES (?, ?)", householdId, userId);
  await run("UPDATE tenant_user SET household_id = ?, home_household_id = ? WHERE id = ?", householdId, householdId, userId);
  return { householdId, userId, userName: "alice", timezone: "Asia/Jakarta", message };
}

/** Answers from a script and records what it was sent. */
function fakeLlm(...script: Partial<Reply>[]) {
  const seen: Message[][] = [];
  const llm: Llm = async (messages) => {
    seen.push(messages);
    return { content: "ok", toolCalls: [], ...script.shift() };
  };
  return { llm, seen };
}

/** Another person in the same household. */
async function partnerOf(t: Turn): Promise<Turn> {
  const userId = crypto.randomUUID();
  await db.prepare("INSERT INTO tenant_user (id, email, email_verified_at, username, name) VALUES (?, ?, unixepoch(), ?, 'bob')").bind(userId, `bob-${userId}@example.com`, `bob${++n}`).run();
  await db.prepare("INSERT INTO tenant_household_member (household_id, user_id) VALUES (?, ?)").bind(t.householdId, userId).run();
  await db.prepare("UPDATE tenant_user SET household_id = ?, home_household_id = ? WHERE id = ?").bind(t.householdId, t.householdId, userId).run();
  return { ...t, userId, userName: "bob" };
}

const call = (name: string, args: object) => ({ id: "c1", type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
const count = async (t: Turn) =>
  (await db.prepare("SELECT count(*) c FROM agent_short_term_memory WHERE user_id = ?").bind(t.userId).first<{ c: number }>())!.c;

describe("greeting", () => {
  it("speaks first from the earlier chat, without tools or anything stored", async () => {
    const t = await turnFor("yo, coffee 25k");
    await runTurn(db, fakeLlm().llm, noApi, t, NOW);
    const before = await count(t);
    const model = fakeLlm({ content: "[greeting] Yo, what's up?" });
    const answer = await greet(db, model.llm, { ...t, message: "", greet: true }, NOW + 3600);
    expect(answer).toEqual({ reply: "Yo, what's up?", mood: "greeting", proposals: [] });
    expect(model.seen[0]!.map((m) => m.content)).toContain("yo, coffee 25k");
    expect(await count(t)).toBe(before);
  });
});

describe("past records", () => {
  const record = { id: "t1", date: "2026-01-05", name: "Coffee", description: "", amount: 25000, type: "expense", installment_term: 0, receipt_id: "-", vendor_name: "", ref_type: "no_ref", category_id: "k1", category_name: "Food", account_id: "a1", account_name: "Bank", other_account_id: null, other_account_name: null };
  const data = (rows: object[]) => async (path: string) => ({
    ok: true,
    data: path === "accounts" ? { accounts: [{ id: "a1", name: "Bank", type: "bank_account" }, { id: "a2", name: "Cash", type: "bank_account" }] } : path === "categories" ? { categories: [{ id: "k1", name: "Food", group: "Daily", type: "expense" }] } : { transactions: rows },
  });

  it("proposes a change as before and after, from its own record", async () => {
    const t = await turnFor("make the coffee 30k from cash");
    const model = fakeLlm({ content: "", toolCalls: [call("propose_edit", { id: "t1", amount: 30000, account_id: "a2", done_message: "{balance}" })] }, { content: "Check it" });
    const answer = await runTurn(db, model.llm, data([record]), t, NOW);
    expect(answer.proposals[0]).toMatchObject({ kind: "edit", amount: 30000, edit: { was: { amount: 25000, account: "Bank" }, now: { amount: 30000, account: "Cash" }, changed: ["amount", "account"] } });
    const saved = await db.prepare("SELECT payload FROM agent_proposal WHERE user_id = ?").bind(t.userId).first<{ payload: string }>();
    expect(JSON.parse(saved!.payload)).toMatchObject({ account_id: "a2", updates: [{ id: "t1", amount: 30000, account_id: "a2" }] });
  });

  it("changes, adds and removes receipt items", async () => {
    const t = await turnFor("fix the receipt");
    const item = (id: string, name: string, amount: number) => ({ ...record, id, name, amount, receipt_id: "mart_050126_1", vendor_name: "Mart" });
    const items = [{ action: "change", id: "t1", amount: 1500 }, { action: "remove", id: "t2" }, { action: "add", name: "Rice", amount: 3000, category_id: "k1" }];
    const model = fakeLlm({ content: "", toolCalls: [call("propose_edit", { id: "t1", items, done_message: "{balance}" })] }, { content: "Check it" });
    const answer = await runTurn(db, model.llm, data([item("t1", "Milk", 1000), item("t2", "Eggs", 2000)]), t, NOW);
    expect(answer.proposals[0]).toMatchObject({ amount: 4500, edit: { was: { amount: 3000, item_count: 2 }, now: { item_count: 2 } } });
  });

  it("shows no card when nothing would differ", async () => {
    const t = await turnFor("keep it");
    const model = fakeLlm({ content: "", toolCalls: [call("propose_edit", { id: "t1", amount: 25000, done_message: "{balance}" })] }, { content: "Same already" });
    expect((await runTurn(db, model.llm, data([record]), t, NOW)).proposals).toEqual([]);
  });

  it("finds their own earlier chat only", async () => {
    const a = await turnFor("my cat is called Mochi");
    await runTurn(db, fakeLlm().llm, noApi, a, NOW);
    const b = await turnFor("what cat?");
    const look = (t: Turn) => {
      const model = fakeLlm({ content: "", toolCalls: [call("search_chat", { words: "mochi" })] }, {});
      return runTurn(db, model.llm, noApi, t, NOW + 60).then(() => model.seen[1]!.at(-1)!.content as string);
    };
    expect(await look(a)).toContain("them: my cat is called Mochi");
    expect(await look(b)).toBe("Nothing found.");
  });
});

describe("the same payment twice", () => {
  it("asks first, and only then proposes it when they insist", async () => {
    const t = await turnFor("moved 50k to cash");
    const bank = crypto.randomUUID();
    const cash = crypto.randomUUID();
    const account = (id: string, name: string) =>
      db.prepare("INSERT INTO app_financial_account (id, household_id, created_by, updated_by, name, type) VALUES (?, ?, ?, ?, ?, 'bank_account')").bind(id, t.householdId, t.userId, t.userId, name).run();
    await account(bank, "Bank");
    await account(cash, "Cash");
    await db
      .prepare(`INSERT INTO app_transaction (household_id, created_by, updated_by, "date", name, amount, account_id, transaction_type, transfer_id) VALUES (?, ?, ?, '2027-01-15', 'Top up', 50000, ?, 'transfer_out', 'x')`)
      .bind(t.householdId, t.userId, t.userId, bank)
      .run();
    const api: Api = async (path) => ({ ok: true, data: path === "accounts" ? { accounts: [{ id: bank, name: "Bank", type: "bank_account" }, { id: cash, name: "Cash", type: "bank_account" }] } : {} });
    const move = call("propose_transfer", { date: "2027-01-15", name: "Cash", amount: 50000, from_account_id: bank, to_account_id: cash, separate: true, done_message: "{balance}" });
    // Claiming it is another one does not skip the question.
    const first = fakeLlm({ content: "", toolCalls: [move] }, { content: "Already there?" });
    expect((await runTurn(db, first.llm, api, t, NOW)).proposals).toEqual([]);
    expect(first.seen[1]!.at(-1)!.content).toContain("possibly already recorded");
    const insisted = fakeLlm({ content: "", toolCalls: [move] }, { content: "Check it" });
    expect((await runTurn(db, insisted.llm, api, { ...t, message: "no, a second one" }, NOW + 60)).proposals).toHaveLength(1);
  });
});

describe("jokes", () => {
  it("does not repeat one this chat already holds", () => {
    const last = JOKES.id.at(-1)!;
    expect(pickJoke("id", JOKES.id.slice(0, -1).join("\n"))).toBe(last);
    expect(JOKES.en).toContain(pickJoke("en", JOKES.en.join("\n")));
  });

  it("hands the model a joke from the list", async () => {
    const t = await turnFor("a joke please");
    const model = fakeLlm({ content: "", toolCalls: [call("get_joke", { language: "en" })] }, { content: "[ happy ] Here" });
    expect(await runTurn(db, model.llm, noApi, t, NOW)).toMatchObject({ reply: "Here", mood: "happy" });
    expect(JOKES.en).toContain(model.seen[1]!.at(-1)!.content);
  });
});

describe("his story", () => {
  const who = { householdId: "h1", userId: "u1" } as any;
  const noneTold: any = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }) };
  it("tells the next piece someone has not heard, then lets them go gracefully", async () => {
    for (const t of LORE_TOPICS) expect(await aboutMe(noneTold, who, t)).toContain(`[story ${t}.0]`);
    const second = await aboutMe(noneTold, who, "parents", "[story parents.0] King Aurelio and Queen Penny.");
    expect(second).toContain("[story parents.1]");
    expect(second).toContain("Already told them: King Aurelio");
    expect(await aboutMe(noneTold, who, "love", "[story love.0]")).toContain("fuzzy on the details");
    expect(await aboutMe(noneTold, who, "other")).toContain("fuzzy on the details");
    expect(await aboutMe(noneTold, who, "__proto__")).toContain("fuzzy on the details");
  });
});

describe("runTurn", () => {
  it("replies and keeps the conversation for the next turn", async () => {
    const t = await turnFor("hello");
    expect(await runTurn(db, fakeLlm({ content: "Hi" }).llm, noApi, t, NOW)).toEqual({ reply: "Hi", mood: "idle", proposals: [] });
    const second = fakeLlm();
    await runTurn(db, second.llm, noApi, { ...t, message: "again" }, NOW + 60);
    expect(second.seen[0]!.slice(1).map((m) => m.content)).toEqual(["hello", "Hi", "again"]);
    // The mood tag is taken off what is said and kept.
    expect(await runTurn(db, fakeLlm({ content: "[Happy] Good news!" }).llm, noApi, t, NOW + 120)).toMatchObject({ reply: "Good news!", mood: "happy" });
    expect(await runTurn(db, fakeLlm({ content: "[pander] So" }).llm, noApi, t, NOW + 180)).toMatchObject({ reply: "So", mood: "idle" });
  });

  it("starts fresh after a quiet spell", async () => {
    const t = await turnFor("hello");
    await runTurn(db, fakeLlm().llm, noApi, t, NOW);
    const later = fakeLlm();
    await runTurn(db, later.llm, noApi, t, NOW + SESSION_TIMEOUT_SECONDS + 1);
    expect(later.seen[0]).toHaveLength(2);
  });

  it("stores nothing when the model fails", async () => {
    const t = await turnFor("hello");
    const failing: Llm = async () => {
      throw new Error("down");
    };
    await expect(runTurn(db, failing, noApi, t, NOW)).rejects.toThrow("down");
    expect(await count(t)).toBe(0);
  });

  it("summarises a long part", async () => {
    const t = await turnFor("hi");
    for (let i = 0; i * 2 < COMPACTION_THRESHOLD; i++) await runTurn(db, fakeLlm().llm, noApi, t, NOW + i);
    // The summary is made after the reply, never while someone waits.
    const during = fakeLlm();
    await runTurn(db, during.llm, noApi, t, NOW + 100);
    expect(during.seen).toHaveLength(1);
    await compact(db, fakeLlm({ content: "the summary" }).llm, t, NOW + 101);
    const after = fakeLlm();
    await runTurn(db, after.llm, noApi, t, NOW + 102);
    expect(after.seen[0]!.map((m) => m.role)).toEqual(["system", "system", "user"]);
    expect(after.seen[0]![1]!.content).toContain("the summary");
  });

  it("tells the model who is talking", async () => {
    const t = await turnFor("hello");
    const model = fakeLlm();
    await runTurn(db, model.llm, noApi, t, NOW);
    expect(model.seen[0]![0]!.content).toContain("You are talking with Alice.");
  });

  it("calls people by their first name and keeps the full name for when asked", async () => {
    const t = await turnFor("hello");
    await db.prepare("UPDATE tenant_user SET name = 'bob tan' WHERE id = ?").bind(t.userId).run();
    const model = fakeLlm();
    await runTurn(db, model.llm, noApi, { ...t, userName: "bob tan" }, NOW);
    expect(model.seen[0]![0]!.content).toContain("You are talking with Bob.");
    expect(model.seen[0]![0]!.content).toContain("- Bob: full name Bob Tan");
  });

  it("shows the model the photo once and stores only a mark", async () => {
    const t = await turnFor("");
    const photo = crypto.randomUUID();
    await env.PHOTOS.put(`${t.householdId}/${t.userId}/${photo}`, new Uint8Array([0xff, 0xd8, 0xff]));
    const first = fakeLlm();
    await runTurn(db, first.llm, noApi, { ...t, imageId: photo }, NOW, env.PHOTOS);
    expect(first.seen[0]!.at(-1)!.content).toEqual([{ type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/" } }, { type: "text", text: "[photo]" }]);
    const kept = await db.prepare("SELECT role, image_id FROM agent_short_term_memory WHERE user_id = ? AND image_id IS NOT NULL").bind(t.userId).all();
    expect(kept.results).toEqual([{ role: "user", image_id: photo }]);
    const second = fakeLlm();
    await runTurn(db, second.llm, noApi, { ...t, message: "yes" }, NOW + 10);
    expect(second.seen[0]![1]!.content).toBe("[photo]");
  });

  it("cannot read someone else's photo", async () => {
    const a = await turnFor("");
    const b = await turnFor("");
    await env.PHOTOS.put(`${a.householdId}/${a.userId}/p2`, new Uint8Array([1]));
    await expect(runTurn(db, fakeLlm().llm, noApi, { ...b, imageId: "p2" }, NOW, env.PHOTOS)).rejects.toThrow("photo not found");
  });

  it("gives the model the household's categories", async () => {
    const t = await turnFor("hello");
    const api: Api = async () => ({ ok: true, data: { categories: [{ id: "k1", name: "Groceries", group: "Food", type: "expense" }] } });
    const model = fakeLlm();
    await runTurn(db, model.llm, api, t, NOW);
    expect(model.seen[0]![0]!.content).toContain("- expense, Food > Groceries, k1");
  });

  it("reads records without drawing fields or a long settled history", async () => {
    const t = await turnFor("bills?");
    const bills = Array.from({ length: 15 }, (_, i) => ({ id: `b${i}`, color: "#000", settled: i > 0 }));
    const api: Api = async (path) => ({ ok: true, data: path === "cc-bills" ? { bills } : {} });
    const model = fakeLlm({ content: "", toolCalls: [call("list_credit_card_bills", {})] }, {});
    await runTurn(db, model.llm, api, t, NOW);
    const answer = JSON.parse(model.seen[1]!.at(-1)!.content as string);
    expect(answer.bills).toHaveLength(11);
    expect(answer.bills[0]).toEqual({ id: "b0", settled: false });
  });

  const household: Api = async (path) => ({
    ok: true,
    data: path === "accounts" ? { accounts: [{ id: "a", name: "Bank", type: "bank_account", icon: "bank" }] } : { categories: [{ id: "k", name: "Coffee", group: "Food", type: "expense", icon: "C", color: "#FFE3E3" }] },
  });
  const expense = { type: "expense", date: "2027-01-15", name: "Latte", amount: 25000, category_id: "k", account_id: "a" };
  const proposing = (args: object) => fakeLlm({ content: "", toolCalls: [call("propose_transaction", args)] }, { content: "Check it" }).llm;
  const statuses = async (t: Turn) => (await db.prepare("SELECT status FROM agent_proposal WHERE user_id = ? ORDER BY rowid").bind(t.userId).all()).results.map((r) => r.status);

  it("proposes without saving, under its reply", async () => {
    const t = await turnFor("latte 25k");
    const asked: string[] = [];
    const answer = await runTurn(db, proposing({ ...expense, done_message: "Saved!" }), (path, body) => (asked.push(path), household(path, body)), t, NOW);
    expect(answer.proposals).toMatchObject([{ kind: "transaction", title: "Latte", amount: 25000, account: "Bank", account_icon: "bank", category: "Coffee", icon: "C", color: "#FFE3E3", status: "pending" }]);
    expect(asked.every((path) => path === "accounts" || path === "categories")).toBe(true);
    const row = await db.prepare("SELECT p.status, m.content FROM agent_proposal p JOIN agent_short_term_memory m ON m.id = p.message_id WHERE p.user_id = ?").bind(t.userId).first();
    expect(row).toEqual({ status: "pending", content: "Check it" });
    const kept = await db.prepare("SELECT payload FROM agent_proposal WHERE user_id = ?").bind(t.userId).first<{ payload: string }>();
    expect(JSON.parse(kept!.payload).done_message).toBe("Saved!");
  });

  it("ends the turn at a card made with its words beside it, and asks again when it failed", async () => {
    const t = await turnFor("latte 25k");
    const quick = fakeLlm({ content: "", toolCalls: [call("propose_transaction", { ...expense, say: "Cek dulu ya" })] });
    const answer = await runTurn(db, quick.llm, household, t, NOW);
    expect(quick.seen).toHaveLength(1);
    expect(answer.reply).toBe("Cek dulu ya");
    const row = await db.prepare("SELECT m.content FROM agent_proposal p JOIN agent_short_term_memory m ON m.id = p.message_id WHERE p.user_id = ?").bind(t.userId).first();
    expect(row).toEqual({ content: "Cek dulu ya" });
    const failed = fakeLlm({ content: "Cek dulu ya", toolCalls: [call("propose_transaction", { ...expense, account_id: "x" })] }, { content: "Akunnya yang mana?" });
    expect((await runTurn(db, failed.llm, household, { ...t, message: "kopi 20k" }, NOW + 5)).reply).toBe("Akunnya yang mana?");
    expect(failed.seen).toHaveLength(2);
  });

  it("keeps a card waiting through a question, replaces it with a new one and drops it when asked", async () => {
    const t = await turnFor("latte 25k");
    await runTurn(db, proposing(expense), household, t, NOW);
    expect((await runTurn(db, fakeLlm().llm, household, { ...t, message: "which account?" }, NOW + 5)).closed).toBeUndefined();
    expect(await statuses(t)).toEqual(["pending"]);
    expect((await runTurn(db, proposing({ ...expense, amount: 30000 }), household, { ...t, message: "30k" }, NOW + 10)).closed).toBe("revised");
    const model = fakeLlm({ content: "", toolCalls: [call("cancel_proposal", {})] }, { content: "Gone" });
    expect((await runTurn(db, model.llm, household, { ...t, message: "never mind" }, NOW + 20)).closed).toBe("cancelled");
    expect(await statuses(t)).toEqual(["revised", "cancelled"]);
    expect(model.seen[0]![0]!.content).toContain("- Latte, 30000, 2027-01-15: waiting for Confirm, not saved");
  });

  it("proposes payments from what is owed, and describes a receipt", async () => {
    const t = await turnFor("pay");
    const owed: Api = async (path) => ({
      ok: true,
      data:
        path === "accounts" ? { accounts: [{ id: "a", name: "Bank", type: "bank_account" }, { id: "v", name: "Visa", type: "credit_card" }] }
        : path === "categories" ? { categories: [{ id: "k", name: "Bills", group: "Home", type: "expense" }] }
        : path === "recurring" ? { recurring: [{ id: "r", name: "Water", description: "", amount: 0, average_amount: 90, account_id: "a", category_id: "k", kind: "expense", due_date: "2027-01-31", recurring_day: 31, paid: false, state: "active" }] }
        : path === "loans" ? { loans: [{ id: "l", name: "Car", account_id: "a", category_id: "k", monthly_payment_amount: 500, total_terms: 12, terms_paid: 3, terms_missed: 1, due_date: "2026-12-07" }] }
        : { bills: [{ id: "b", account_id: "v", account_name: "Visa", date: "2027-01-02", amount: 1000, minimum_payment: 100, paid: 400, remaining: 600 }] },
    });
    const ask = (name: string, args: object) => runTurn(db, fakeLlm({ content: "", toolCalls: [call(name, args)] }, { content: "Check it" }).llm, owed, t, NOW);
    expect((await ask("propose_recurring_payment", { recurring_id: "r" })).proposals).toEqual([]);
    expect((await ask("propose_recurring_payment", { recurring_id: "r", amount: 95 })).proposals[0]).toMatchObject({ kind: "recurring", amount: 95, group: "Home", plan: { month: "January", usual: 90, varies: true, next: "2027-02-28" } });
    expect((await ask("propose_loan_payment", { loan_id: "l" })).proposals[0]).toMatchObject({ kind: "loan", amount: 500, plan: { term: 4, terms: 12, missed: 1 } });
    expect((await ask("propose_card_bill_payment", { bill_id: "b", from_account_id: "a" })).proposals[0]).toMatchObject({ kind: "cc_bill", amount: 600, to_account: "Visa", plan: { due: "2027-01-16", paid: 400 } });
    expect((await ask("propose_card_bill_payment", { bill_id: "b", from_account_id: "a", amount: 700 })).proposals).toEqual([]);
    const receipt = { account_id: "a", date: "2027-01-15", vendor_name: "Fresh Mart", items: [{ name: "Rice", amount: 10, category_id: "k", description: "5 kg" }] };
    expect((await ask("propose_receipt", receipt)).proposals[0]).toMatchObject({ receipt_id: "fresh_mart_150127_1", items: [{ group: "Home", description: "5 kg" }] });
  });

  it("refuses a proposal with an unknown account, category or date", async () => {
    const t = await turnFor("latte");
    for (const wrong of [{ account_id: "x" }, { category_id: "x" }, { date: "2027-02-31" }, { amount: 0 }]) {
      const model = fakeLlm({ content: "", toolCalls: [call("propose_transaction", { ...expense, ...wrong })] }, {});
      expect((await runTurn(db, model.llm, household, t, NOW)).proposals).toEqual([]);
      expect(model.seen[1]!.at(-1)!.content).toMatch(/^Error: /);
    }
    expect(await statuses(t)).toEqual([]);
  });

  it("stops a model that only calls tools", async () => {
    const t = await turnFor("loop");
    const looping: Llm = async () => ({ content: "", toolCalls: [call("nope", {})] });
    expect((await runTurn(db, looping, noApi, t, NOW)).reply).toContain("belum selesai");
  });
});

describe("fetch", () => {
  it("refuses other paths and incomplete turns", async () => {
    expect((await worker.fetch(new Request("https://agent/"), env)).status).toBe(404);
    expect((await worker.fetch(new Request("https://agent/chat", { method: "POST", body: "{}" }), env)).status).toBe(400);
  });
});

describe("sleeping on a chat", () => {
  const DAY = 86_400;
  const today = todayIn("Asia/Jakarta", NOW);
  const json = (v: object) => fakeLlm({ content: JSON.stringify(v) });
  const nothing = { remember: [], change: [], forget: [], habits: null };
  it("learns a yearly day and a habit, and brings both into the next chat", async () => {
    const t = await turnFor("dinner anniv 500k");
    await runTurn(db, fakeLlm({ content: "Anniversary ya? Selamat!" }).llm, noApi, t, NOW);
    const soon = todayIn("Asia/Jakarta", NOW + 2 * DAY).slice(5);
    const model = json({ remember: [{ fact: "Alice and Bob's wedding anniversary", on_date: soon, expires_on: null, private: false }], change: [], forget: [], habits: "You say nengtutu for thank you." });
    const last = await sleep(db, model.llm, t, 0, NOW + 900);
    expect(model.seen[0]![1]!.content).toContain(`${today} alice: dinner anniv 500k`);
    const next = fakeLlm();
    await runTurn(db, next.llm, noApi, t, NOW + 2000);
    const system = next.seen[0]![0]!.content as string;
    expect(system).toContain("You say nengtutu for thank you.");
    expect(system).toContain(`Alice and Bob's wedding anniversary (from Alice, every year on ${soon})`);
    expect(system).toContain(`(in 2 days): Alice and Bob's wedding anniversary`);
    // Nothing new said: no call.
    const idle = json(nothing);
    const later = await sleep(db, idle.llm, t, await sleep(db, json(nothing).llm, t, last, NOW + 3000), NOW + 4000);
    expect(idle.seen).toHaveLength(0);
    expect(later).toBeGreaterThan(last);
  });

  it("keeps a private fact for its teller, and lets go of ended ones and bad answers", async () => {
    const t = await turnFor("jangan bilang Bob, aku beliin jam buat ultahnya");
    await runTurn(db, fakeLlm().llm, noApi, t, NOW);
    const bob = await partnerOf(t);
    await sleep(db, json({
      remember: [
        { fact: "Alice is buying Bob a watch as a surprise", on_date: null, expires_on: todayIn("Asia/Jakarta", NOW + 30 * DAY), private: true },
        { fact: "Trip to Bali", expires_on: todayIn("Asia/Jakarta", NOW + DAY), on_date: "02-30" },
        { fact: "  " },
      ],
    }).llm, t, 0, NOW);
    expect((await listFacts(db, t, today)).map((f) => [f.fact, f.is_private, f.on_date])).toEqual([["Alice is buying Bob a watch as a surprise", 1, null], ["Trip to Bali", 0, null]]);
    expect((await listFacts(db, bob, today)).map((f) => f.fact)).toEqual(["Trip to Bali"]);
    // Bob's sleep cannot see, change or forget Alice's secret.
    const secret = (await listFacts(db, t, today))[0]!.id;
    await runTurn(db, fakeLlm().llm, noApi, { ...bob, message: "hi" }, NOW);
    await sleep(db, json({ ...nothing, forget: [secret], change: [{ id: secret, fact: "told" }] }).llm, bob, 0, NOW);
    expect((await listFacts(db, t, today))[0]!.fact).toBe("Alice is buying Bob a watch as a surprise");
    // Two days on, the trip is over.
    const later = todayIn("Asia/Jakarta", NOW + 2 * DAY);
    await runTurn(db, fakeLlm().llm, noApi, t, NOW + 2 * DAY);
    await sleep(db, json(nothing).llm, t, 0, NOW + 2 * DAY);
    expect((await listFacts(db, t, later)).map((f) => f.fact)).toEqual(["Alice is buying Bob a watch as a surprise"]);
  });

  it("never reaches another household", async () => {
    const a = await turnFor("a");
    const b = await turnFor("b");
    await runTurn(db, fakeLlm().llm, noApi, a, NOW);
    await runTurn(db, fakeLlm().llm, noApi, b, NOW);
    await sleep(db, json({ ...nothing, remember: [{ fact: "Secret of A" }] }).llm, a, 0, NOW);
    const [fact] = await listFacts(db, a, today);
    await sleep(db, json({ ...nothing, forget: [fact!.id] }).llm, b, 0, NOW);
    expect(await listFacts(db, a, today)).toHaveLength(1);
    expect(await listFacts(db, b, today)).toHaveLength(0);
  });
});

describe("reminders", () => {
  const today = todayIn("Asia/Jakarta", NOW);
  const tomorrow = todayIn("Asia/Jakarta", NOW + 86_400);
  const set = (args: object) => fakeLlm({ content: "", toolCalls: [call("set_reminder", args)] }, { content: "Siap" });
  const said = (m: ReturnType<typeof fakeLlm>) => m.seen[1]!.at(-1)!.content;

  it("for oneself, for a member and for everyone: due ones come up at the greeting, saying who asked", async () => {
    const alice = await turnFor("remind me");
    const bob = await partnerOf(alice);
    const mine = set({ on: tomorrow, note: "Record the bag for Bob" });
    await runTurn(db, mine.llm, noApi, alice, NOW);
    expect(said(mine)).toBe(`Reminder set for ${tomorrow}`);
    await runTurn(db, set({ on: tomorrow, note: "Pay the electricity", for: "Bob" }).llm, noApi, alice, NOW + 1);
    await runTurn(db, set({ on: tomorrow, note: "Family dinner budget", for: "everyone" }).llm, noApi, alice, NOW + 2);
    const nobody = set({ on: tomorrow, note: "x", for: "Carol" });
    await runTurn(db, nobody.llm, noApi, alice, NOW + 3);
    expect(said(nobody)).toBe("Error: no one called Carol. Members: Alice, Bob");

    // Not yet due: Bob is not told.
    const early = fakeLlm({ content: "Hi" });
    await greet(db, early.llm, { ...bob, message: "", greet: true }, NOW);
    expect(early.seen[0]!.at(-1)!.content).not.toContain("A reminder is DUE");
    expect(early.seen[0]![0]!.content).not.toContain(", DUE,");

    const next = fakeLlm({ content: "Hi Bob" });
    await greet(db, next.llm, { ...bob, message: "", greet: true }, NOW + 86_400);
    const system = next.seen[0]![0]!.content as string;
    expect(system).toContain(`, DUE, for you, from Alice: Pay the electricity`);
    expect(system).toContain(`, DUE, for you, from Alice: Family dinner budget`);
    expect(system).not.toContain("Record the bag");
    expect(next.seen[0]!.at(-1)!.content).toContain("A reminder is DUE");
    // Kept in the chat, so "done" or "later" has something to answer.
    const reply = fakeLlm({ content: "Ok" });
    await runTurn(db, reply.llm, noApi, { ...bob, message: "udah" }, NOW + 86_400 + 60);
    expect(reply.seen[0]!.slice(1).map((m) => m.content)).toEqual(["Hi Bob", "udah"]);
  });

  it("stays until someone it is for closes it, and moves when asked", async () => {
    const alice = await turnFor("remind me");
    const bob = await partnerOf(alice);
    const other = await turnFor("x");
    await runTurn(db, set({ on: today, note: "Pay the electricity", for: "Bob" }).llm, noApi, alice, NOW);
    const id = (await db.prepare("SELECT id FROM agent_reminder WHERE household_id = ?").bind(alice.householdId).first<{ id: number }>())!.id;
    const close = (who: Turn, at: number) => {
      const m = fakeLlm({ content: "", toolCalls: [call("close_reminder", { id })] }, { content: "Done" });
      return runTurn(db, m.llm, noApi, { ...who, message: "paid" }, at).then(() => said(m));
    };
    expect(await close(other, NOW + 1)).toBe("Error: no such open reminder");
    const moved = set({ id, on: tomorrow, note: "Pay the electricity" });
    await runTurn(db, moved.llm, noApi, bob, NOW + 2);
    expect(said(moved)).toBe(`Reminder #${id} moved to ${tomorrow}`);
    expect(await close(bob, NOW + 3)).toBe("Closed");
    expect(await close(alice, NOW + 4)).toBe("Error: no such open reminder");
    // Everyone: each closes their own.
    await runTurn(db, set({ on: today, note: "Payday, save first", for: "everyone" }).llm, noApi, alice, NOW + 5);
    const open = async (t: Turn) => (await db.prepare("SELECT count(*) c FROM agent_reminder WHERE for_user = ? AND closed_at IS NULL").bind(t.userId).first<{ c: number }>())!.c;
    expect([await open(alice), await open(bob)]).toEqual([1, 1]);
    const later = fakeLlm({ content: "Hi" });
    await greet(db, later.llm, { ...alice, message: "", greet: true }, NOW + 2 * 86_400);
    expect(later.seen[0]![0]!.content).toContain("for you, from you: Payday, save first");
    expect(later.seen[0]![0]!.content).not.toContain("Pay the electricity");
  });
});

describe("the clock", () => {
  it("tells the weekday and 24-hour time where they are", async () => {
    const { clockIn } = await import("../src/prompt");
    expect(clockIn("Asia/Jakarta", 1765030000)).toBe("Saturday 21:06");
    expect(clockIn("Not/AZone", 1765030000)).toBe("Saturday 21:06");
  });
});

describe("picking things up while chatting", () => {
  const today = todayIn("Asia/Jakarta", NOW);
  const learn = (args: object) => fakeLlm({ content: "", toolCalls: [call("remember", args)] });

  it("keeps a word at once in one call, and the rest of the household has it", async () => {
    const t = await turnFor("nengtutu itu thank you");
    const model = learn({ kind: "habit", note: "In this household you say nengtutu for thank you.", say: "Nengtutu!" });
    expect((await runTurn(db, model.llm, noApi, t, NOW)).reply).toBe("Nengtutu!");
    expect(model.seen).toHaveLength(1);
    await runTurn(db, learn({ kind: "habit", note: "In this household nengwow is hello.", say: "Nengwow" }).llm, noApi, t, NOW + 10);
    const next = fakeLlm();
    await runTurn(db, next.llm, noApi, await partnerOf(t), NOW + 20);
    expect(next.seen[0]![0]!.content).toContain("In this household you say nengtutu for thank you.\nIn this household nengwow is hello.");
  });

  it("keeps a secret word from the others, and corrects a memory by its number", async () => {
    const t = await turnFor("rahasia: nenong itu ngantuk");
    await runTurn(db, learn({ kind: "habit", private: true, note: "Alice says nenong for sleepy.", say: "Siap" }).llm, noApi, t, NOW);
    const bob = await partnerOf(t);
    expect(await listFacts(db, bob, today)).toHaveLength(0);
    const [fact] = await listFacts(db, t, today);
    await runTurn(db, learn({ kind: "memory", replaces: fact!.id, note: "Alice says nenong for hungry.", say: "Oh" }).llm, noApi, t, NOW + 10);
    expect((await listFacts(db, t, today)).map((f) => [f.id, f.fact, f.is_private])).toEqual([[fact!.id, "Alice says nenong for hungry.", 1]]);
    const other = learn({ kind: "memory", replaces: fact!.id, note: "told", say: "ok" });
    await runTurn(db, other.llm, noApi, bob, NOW + 20);
    expect(other.seen).toHaveLength(2);
  });

  it("does not let a sleep overwrite a line added while it was thinking", async () => {
    const t = await turnFor("hi");
    await runTurn(db, fakeLlm().llm, noApi, t, NOW);
    const slow: Llm = async () => {
      await runTurn(db, learn({ kind: "habit", note: "Late line.", say: "ok" }).llm, noApi, t, NOW + 5);
      return { content: JSON.stringify({ habits: "Rewritten." }), toolCalls: [] };
    };
    await sleep(db, slow, t, 0, NOW + 900);
    expect(await getHabits(db, t.householdId)).toBe("Late line.");
  });
});
