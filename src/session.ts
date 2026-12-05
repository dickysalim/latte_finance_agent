import { DurableObject } from "cloudflare:workers";
import { greet, runTurn, type Answer, type Turn } from "./agent";
import { apiFor } from "./api";
import { deepseek } from "./llm";
import { compact, SESSION_TIMEOUT_SECONDS } from "./memory";
import { sleep } from "./sleep";

/** Who this object talks with, kept for when it sleeps. */
type Sleeper = Pick<Turn, "householdId" | "userId" | "userName" | "timezone">;

export class ChatSession extends DurableObject<Cloudflare.Env> {
  private queue: Promise<unknown> = Promise.resolve();

  /** Turns run in the order they arrive, so two quick messages never read the same history. */
  chat(turn: Turn): Promise<Answer> {
    // A greeting stores at most its own words, so it neither waits nor holds up a message.
    if (turn.greet) return greet(this.env.DB, deepseek(this.env), turn);
    const run = this.queue.then(async () => {
      const answer = await runTurn(this.env.DB, deepseek(this.env), apiFor(this.env, turn), turn, undefined, this.env.PHOTOS);
      // Every message pushes the sleep back: it comes once the chat has been quiet as long as a session lasts.
      const who: Sleeper = { householdId: turn.householdId, userId: turn.userId, userName: turn.userName, timezone: turn.timezone };
      await this.ctx.storage.put("who", who);
      await this.ctx.storage.setAlarm(Date.now() + (Number(this.env.SLEEP_AFTER_SECONDS) || SESSION_TIMEOUT_SECONDS) * 1000);
      return answer;
    });
    // Summarising a long chat comes after the reply, so nobody waits for it; the next message does, so it reads the new part.
    this.queue = run.then(
      () => compact(this.env.DB, deepseek(this.env), turn).catch((err) => console.error("compact failed:", err instanceof Error ? err.message : err)),
      () => {},
    );
    this.ctx.waitUntil(this.queue);
    return run;
  }

  /** Sleeps on the chat. A failure throws, so the alarm is tried again later. */
  async alarm(): Promise<void> {
    const who = await this.ctx.storage.get<Sleeper>("who");
    if (!who) return;
    const after = (await this.ctx.storage.get<number>("slept")) ?? 0;
    await this.ctx.storage.put("slept", await sleep(this.env.DB, deepseek(this.env), who, after));
  }
}
