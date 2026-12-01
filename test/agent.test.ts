import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runTurn, type Turn } from "../src/agent";
import type { Api } from "../src/api";
import worker from "../src/index";
import type { Llm, Message, Reply } from "../src/llm";
import { COMPACTION_THRESHOLD, listFacts, SESSION_TIMEOUT_SECONDS } from "../src/memory";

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

const call = (name: string, args: object) => ({ id: "c1", type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
const count = async (t: Turn) =>
  (await db.prepare("SELECT count(*) c FROM agent_short_term_memory WHERE user_id = ?").bind(t.userId).first<{ c: number }>())!.c;

describe("runTurn", () => {
  it("replies and keeps the conversation for the next turn", async () => {
    const t = await turnFor("hello");
    expect(await runTurn(db, fakeLlm({ content: "Hi" }).llm, noApi, t, NOW)).toEqual({ reply: "Hi", proposals: [] });
    const second = fakeLlm();
    await runTurn(db, second.llm, noApi, { ...t, message: "again" }, NOW + 60);
    expect(second.seen[0]!.slice(1).map((m) => m.content)).toEqual(["hello", "Hi", "again"]);
  });

  it("starts fresh after a quiet spell", async () => {
    const t = await turnFor("hello");
    await runTurn(db, fakeLlm().llm, noApi, t, NOW);
    const later = fakeLlm();
    await runTurn(db, later.llm, noApi, t, NOW + SESSION_TIMEOUT_SECONDS + 1);
    expect(later.seen[0]).toHaveLength(2);
  });

  it("runs a memory tool and offers the fact next time", async () => {
    const t = await turnFor("I pay food with cash");
    await runTurn(db, fakeLlm({ content: "", toolCalls: [call("remember_fact", { fact: "Food is paid with cash" })] }, { content: "Noted" }).llm, noApi, t, NOW);
    expect(await listFacts(db, t)).toHaveLength(1);
    expect(await count(t)).toBe(4);
    const next = fakeLlm();
    await runTurn(db, next.llm, noApi, t, NOW + 10);
    expect(next.seen[0]![0]!.content).toContain("Food is paid with cash");
  });

  it("cannot touch another household's memory", async () => {
    const a = await turnFor("a");
    const b = await turnFor("b");
    await runTurn(db, fakeLlm({ toolCalls: [call("remember_fact", { fact: "Secret of A" })] }, {}).llm, noApi, a, NOW);
    const [fact] = await listFacts(db, a);
    await runTurn(db, fakeLlm({ toolCalls: [call("forget_fact", { id: fact!.id })] }, {}).llm, noApi, b, NOW);
    expect(await listFacts(db, a)).toHaveLength(1);
    expect(await listFacts(db, b)).toHaveLength(0);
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
    const after = fakeLlm({ content: "the summary" });
    await runTurn(db, after.llm, noApi, t, NOW + 100);
    expect(after.seen[1]!.map((m) => m.role)).toEqual(["system", "system", "user"]);
    expect(after.seen[1]![1]!.content).toContain("the summary");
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
    await env.PHOTOS.put(`${t.householdId}/${t.userId}/p1`, new Uint8Array([0xff, 0xd8, 0xff]));
    const first = fakeLlm();
    await runTurn(db, first.llm, noApi, { ...t, imageId: "p1" }, NOW, env.PHOTOS);
    expect(first.seen[0]!.at(-1)!.content).toEqual([{ type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/" } }, { type: "text", text: "[photo]" }]);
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

  it("closes a card the person replied to: revised when there is a new one, else cancelled", async () => {
    const t = await turnFor("latte 25k");
    await runTurn(db, proposing(expense), household, t, NOW);
    await runTurn(db, proposing({ ...expense, amount: 30000 }), household, { ...t, message: "30k" }, NOW + 10);
    const model = fakeLlm();
    await runTurn(db, model.llm, household, { ...t, message: "never mind" }, NOW + 20);
    expect(await statuses(t)).toEqual(["revised", "cancelled"]);
    expect(model.seen[0]![0]!.content).toContain("- Latte, 30000, 2027-01-15: not saved");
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
    expect((await runTurn(db, looping, noApi, t, NOW)).reply).toContain("could not finish");
  });
});

describe("fetch", () => {
  it("refuses other paths and incomplete turns", async () => {
    expect((await worker.fetch(new Request("https://agent/"), env)).status).toBe(404);
    expect((await worker.fetch(new Request("https://agent/chat", { method: "POST", body: "{}" }), env)).status).toBe(400);
  });
});
