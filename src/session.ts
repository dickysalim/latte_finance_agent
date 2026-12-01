import { DurableObject } from "cloudflare:workers";
import { runTurn, type Answer, type Turn } from "./agent";
import { apiFor } from "./api";
import { deepseek } from "./llm";

export class ChatSession extends DurableObject<Cloudflare.Env> {
  private queue: Promise<unknown> = Promise.resolve();

  /** Turns run in the order they arrive, so two quick messages never read the same history. */
  chat(turn: Turn): Promise<Answer> {
    const run = this.queue.then(() => runTurn(this.env.DB, deepseek(this.env), apiFor(this.env, turn), turn, undefined, this.env.PHOTOS));
    this.queue = run.catch(() => {});
    return run;
  }
}
