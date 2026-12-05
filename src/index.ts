// Latte Finance agent (Solms). Internal only: the API worker authenticates the user and forwards the turn here.
import type { Turn } from "./agent";

export { ChatSession } from "./session";

const isTurn = (v: any): v is Turn =>
  ["householdId", "userId", "userName", "timezone"].every((k) => typeof v?.[k] === "string" && v[k] !== "") &&
  typeof v.message === "string" &&
  (v.imageId === undefined || typeof v.imageId === "string") &&
  (v.greet === true || v.message !== "" || !!v.imageId);

export default {
  async fetch(request: Request, env: Cloudflare.Env): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/chat") return Response.json({ error: "not_found" }, { status: 404 });
    const turn: unknown = await request.json().catch(() => null);
    if (!isTurn(turn)) return Response.json({ error: "bad_request" }, { status: 400 });
    // One object per person per household, so their messages are handled one at a time.
    const session = env.CHAT_SESSION.get(env.CHAT_SESSION.idFromName(`${turn.householdId}:${turn.userId}`));
    try {
      return Response.json(await session.chat(turn));
    } catch (err) {
      console.error("turn failed:", err instanceof Error ? err.message : err);
      return Response.json({ error: "agent_failed" }, { status: 502 });
    }
  },
} satisfies ExportedHandler<Cloudflare.Env>;
