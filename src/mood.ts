// The face Solms makes while saying a reply. The model tags each reply with one; the app animates it.
export const MOODS = ["idle", "greeting", "happy", "startled", "panic", "notes", "search", "okay", "sleepy", "zone", "ponder", "idea", "sad", "birthday"] as const;
export type Mood = (typeof MOODS)[number];

export const MOOD_RULE = [
  `Start every reply with exactly one mood tag in square brackets, the face you make while saying it: ${MOODS.map((m) => `[${m}]`).join(" ")}.`,
  "greeting for hello, happy for good news or something saved, panic for overspending or overdue, startled for a surprisingly large amount, notes when you propose a record, search when you report what you looked up, okay to agree, idea for advice, ponder when you ask a question, zone when off topic, sleepy for good night, sad for bad news or something dropped, birthday when they mention a birthday.",
].join("\n");

const TAG = new RegExp(`\\[\\s*(${MOODS.join("|")})\\s*\\]\\s*`, "gi");

/** The words without any tags, and the first tag's mood. `otherwise` stands in when there is none. */
export function takeMood(text: string, otherwise: Mood): { words: string; mood: Mood } {
  const found = [...text.matchAll(TAG)][0]?.[1]?.toLowerCase() as Mood | undefined;
  // A mood it made up is not for reading either.
  return { words: text.replace(TAG, "").replace(/^\s*\[\s*[a-z]+\s*\]\s*/i, "").trim(), mood: found ?? otherwise };
}
