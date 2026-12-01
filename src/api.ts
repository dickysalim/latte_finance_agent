// The API worker's agent/ routes, through the API service binding. The person comes from the turn,
// never from the model, so Solms can only act as whoever is talking.
import type { Who } from "./memory";

export type Api = (path: string, body?: object) => Promise<{ ok: boolean; data: unknown }>;

/** The host name is only a label: a service binding goes straight to the API worker. */
export const apiFor =
  (env: Cloudflare.Env, who: Who): Api =>
  async (path, body = {}) => {
    const res = await env.API.fetch(`https://api/agent/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": who.userId, "x-household-id": who.householdId },
      body: JSON.stringify(body),
    });
    return { ok: res.ok, data: await res.json() };
  };
