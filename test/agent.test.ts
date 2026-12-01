import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runTurn, type Turn } from "../src/agent";
import worker from "../src/index";
import type { Llm, Message, Reply } from "../src/llm";
import { COMPACTION_THRESHOLD, listFacts, SESSION_TIMEOUT_SECONDS } from "../src/memory";

const db = env.DB;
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
    expect(await runTurn(db, fakeLlm({ content: "Hi" }).llm, t, NOW)).toBe("Hi");
    const second = fakeLlm();
    await runTurn(db, second.llm, { ...t, message: "again" }, NOW + 60);
    expect(second.seen[0]!.slice(1).map((m) => m.content)).toEqual(["hello", "Hi", "again"]);
  });

  it("starts fresh after a quiet spell", async () => {
    const t = await turnFor("hello");
    await runTurn(db, fakeLlm().llm, t, NOW);
    const later = fakeLlm();
    await runTurn(db, later.llm, t, NOW + SESSION_TIMEOUT_SECONDS + 1);
    expect(later.seen[0]).toHaveLength(2);
  });

  it("runs a memory tool and offers the fact next time", async () => {
    const t = await turnFor("I pay food with cash");
    await runTurn(db, fakeLlm({ content: "", toolCalls: [call("remember_fact", { fact: "Food is paid with cash" })] }, { content: "Noted" }).llm, t, NOW);
    expect(await listFacts(db, t)).toHaveLength(1);
    expect(await count(t)).toBe(4);
    const next = fakeLlm();
    await runTurn(db, next.llm, t, NOW + 10);
    expect(next.seen[0]![0]!.content).toContain("Food is paid with cash");
  });

  it("cannot touch another household's memory", async () => {
    const a = await turnFor("a");
    const b = await turnFor("b");
    await runTurn(db, fakeLlm({ toolCalls: [call("remember_fact", { fact: "Secret of A" })] }, {}).llm, a, NOW);
    const [fact] = await listFacts(db, a);
    await runTurn(db, fakeLlm({ toolCalls: [call("forget_fact", { id: fact!.id })] }, {}).llm, b, NOW);
    expect(await listFacts(db, a)).toHaveLength(1);
    expect(await listFacts(db, b)).toHaveLength(0);
  });

  it("stores nothing when the model fails", async () => {
    const t = await turnFor("hello");
    const failing: Llm = async () => {
      throw new Error("down");
    };
    await expect(runTurn(db, failing, t, NOW)).rejects.toThrow("down");
    expect(await count(t)).toBe(0);
  });

  it("summarises a long part", async () => {
    const t = await turnFor("hi");
    for (let i = 0; i * 2 < COMPACTION_THRESHOLD; i++) await runTurn(db, fakeLlm().llm, t, NOW + i);
    const after = fakeLlm({ content: "the summary" });
    await runTurn(db, after.llm, t, NOW + 100);
    expect(after.seen[1]!.map((m) => m.role)).toEqual(["system", "system", "user"]);
    expect(after.seen[1]![1]!.content).toContain("the summary");
  });

  it("stops a model that only calls tools", async () => {
    const t = await turnFor("loop");
    const looping: Llm = async () => ({ content: "", toolCalls: [call("nope", {})] });
    expect(await runTurn(db, looping, t, NOW)).toContain("could not finish");
  });
});

describe("fetch", () => {
  it("refuses other paths and incomplete turns", async () => {
    expect((await worker.fetch(new Request("https://agent/"), env)).status).toBe(404);
    expect((await worker.fetch(new Request("https://agent/chat", { method: "POST", body: "{}" }), env)).status).toBe(400);
  });
});
