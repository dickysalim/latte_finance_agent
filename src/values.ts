// Checks on what the model asks for. A refusal says what is wrong, so it can ask or correct it.
export type Account = { id: string; name: string; type: string; icon?: string };
export type Args = Record<string, unknown>;

/** What is wrong, in words for the model. */
export class Refused extends Error {}
export const refuse = (why: string): never => {
  throw new Refused(why);
};

export const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
export const name = (v: unknown) => text(v, 100) || refuse("name is needed");
export const amount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : refuse("amount must be a number more than 0"));
export const date = (v: unknown) =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.startsWith(v) ? v : refuse("date must be YYYY-MM-DD");
