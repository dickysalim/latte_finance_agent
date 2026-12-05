// Two people of a household can record the same payment. A new record that matches a saved one is held back until
// the person has been told and says it is another one. The code holds it, so the model cannot skip the question.
import type { Who } from "./memory";
import { refuse } from "./values";

type Match = { id: string; name: string; account: string; by_id: string; by: string };

/** Saved records of a type with this amount on this day. A receipt counts by its total. */
async function matching(db: D1Database, who: Who, type: string, date: string, amount: number): Promise<Match[]> {
  const { results } = await db
    .prepare(
      `SELECT min(t.id) AS id, CASE WHEN t.receipt_id = '-' OR t.vendor_name = '' THEN min(t.name) ELSE t.vendor_name END AS name,
              min(a.name) AS account, min(u.id) AS by_id, min(u.name) AS "by"
         FROM app_transaction t
         JOIN app_financial_account a ON a.household_id = t.household_id AND a.id = t.account_id
         JOIN tenant_user u ON u.id = t.created_by
        WHERE t.household_id = ? AND t.is_active = 1 AND t.transaction_type = ? AND t."date" = ?
        GROUP BY CASE WHEN t.receipt_id = '-' THEN t.id ELSE t.receipt_id END
       HAVING abs(sum(t.amount) - ?) < 0.005
        LIMIT 3`,
    )
    .bind(who.householdId, type, date, amount)
    .all<Match>();
  return results;
}

/** Marks in a refusal which record they were asked about. */
const mark = (id: string) => `[same:${id}]`;

/**
 * Refuses a record that matches a saved one. `separate` is only believed for a record they were asked about in an
 * earlier message (`told` holds what the tools answered then), never in the message that found it.
 */
export const repeatGuard = (db: D1Database, who: Who, told: string) => async (type: string, date: string, amount: number, separate: unknown) => {
  const found = await matching(db, who, type, date, amount);
  if (found.length === 0 || (separate === true && found.every((m) => told.includes(mark(m.id))))) return;
  const lines = found.map((m) => `${mark(m.id)} "${m.name}", ${amount} on ${date}, ${m.account}, recorded by ${m.by_id === who.userId ? "them" : m.by.split(" ")[0]}`);
  refuse(
    `possibly already recorded: ${lines.join("; ")}. No card was made. Tell them who recorded it and what it says, and ask whether this is really a different payment. ` +
      "Only if they then say it is different, propose it again with separate set to true. If it is the same one, leave it.",
  );
};
