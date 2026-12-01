import { DurableObject } from "cloudflare:workers";
import { runTurn, type Turn } from "./agent";
import { deepseek } from "./llm";

export class ChatSession extends DurableObject<Cloudflare.Env> {
  private queue: Promise<unknown> = Promise.resolve();

  /** Turns run in the order they arrive, so two quick messages never read the same history. */
  chat(turn: Turn): Promise<string> {
    const run = this.queue.then(() => runTurn(this.env.DB, deepseek(this.env), turn));
    this.queue = run.catch(() => {});
    return run;
  }
}
