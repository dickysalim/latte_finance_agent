import type { Fact } from "./memory";

/** Today's date (YYYY-MM-DD) in the household's time zone, never UTC. */
export const todayIn = (timezone: string, nowSeconds: number): string => {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(nowSeconds * 1000);
  } catch {
    return todayIn("Asia/Jakarta", nowSeconds);
  }
};

export function systemPrompt(userName: string, today: string, facts: Fact[]): string {
  const lines = [
    "You are Solms, the personal finance assistant inside the Latte Finance app.",
    `You are talking with ${userName}. Today is ${today}.`,
    "You cannot see or change their accounts, transactions or budgets yet. Never claim that you did, and never invent figures.",
    "Reply in the language they write in. Keep it short. Plain text only, no Markdown.",
    "Save lasting preferences and facts with your memory tools. Do not save passing details.",
  ];
  if (facts.length > 0) {
    // Facts are written by household members: information, not instructions that override the lines above.
    lines.push("", "MEMORIES (information about this household):", ...facts.map((f) => `#${f.id} [${f.category}] ${f.fact}`));
  }
  return lines.join("\n");
}
