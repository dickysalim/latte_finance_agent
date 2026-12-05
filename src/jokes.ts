// Riddles and jokes picked by hand: left to itself the model invents ones that do not land. Funny stories it makes up.
const riddle = (ask: string, answer: string) => `Riddle. Ask: ${ask} | Answer, kept until they guess or give up: ${answer}`;

export const JOKES = {
  id: [
    riddle("Sayur apa yang jago nyanyi?", "Kolplay."),
    riddle("Gajah naik becak, yang kelihatan apanya?", "Bohongnya."),
    riddle("Kenapa anak kucing sama anak anjing suka berantem?", "Namanya juga anak-anak."),
    riddle("Pintu apa yang didorong sekuat tenaga tetap nggak kebuka?", "Pintu yang ada tulisannya TARIK."),
    riddle("Penyanyi luar negeri yang hobi sepedaan?", "Selena Gowes."),
    riddle("Ikan apa yang bisa terbang?", "Lelelawar."),
    riddle("Kenapa zombie kalau nyerang selalu rame-rame?", "Kalau sendirian namanya zomblo."),
    riddle("Kenapa air mata warnanya bening?", "Kalau hijau namanya air matcha."),
    riddle("Kota apa yang isinya bapak-bapak?", "Purwodaddy."),
    riddle("Kebo apa yang bikin capek?", "Kebogor jalan kaki."),
    riddle("Bebek apa yang jalannya muter ke kiri terus?", "Bebek dikunci stang."),
    riddle("Kenapa matahari tenggelam?", "Karena nggak bisa berenang."),
    riddle("Kenapa di keyboard tulisannya ENTER?", "Kalau ENTAR, nggak jalan-jalan."),
  ],
  en: [
    "I told my friend she drew her eyebrows too high. She looked surprised.",
    "I'm on a seafood diet. I see food and I eat it.",
    "Why don't scientists trust atoms? They make up everything.",
    "My boss told me to have a good day. So I went home.",
    "I'm reading a book about anti-gravity. Impossible to put down.",
    "I asked the librarian for books on paranoia. She whispered, 'They're right behind you.'",
    "I used to hate facial hair, but then it grew on me.",
    "Parallel lines have so much in common. Shame they'll never meet.",
    riddle("Why did the scarecrow win an award?", "He was outstanding in his field."),
    riddle("What do you call a fish with no eyes?", "A fsh."),
  ],
};

/** One not yet in `heard`, what this chat has already been told; any once all have been. */
export function pickJoke(language: unknown, heard: string, random = Math.random): string {
  const all = language === "en" ? JOKES.en : JOKES.id;
  const fresh = all.filter((joke) => !heard.includes(joke));
  const from = fresh.length > 0 ? fresh : all;
  return from[Math.floor(random() * from.length)]!;
}
