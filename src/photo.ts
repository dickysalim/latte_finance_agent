import { Buffer } from "node:buffer";
import type { Who } from "./memory";

/** The photo as a data URL. The key is built from the turn, so only the sender's own photo can be read. */
export async function photoUrl(photos: R2Bucket, who: Who, imageId: string): Promise<string> {
  const found = await photos.get(`${who.householdId}/${who.userId}/${imageId}`);
  if (!found) throw new Error("photo not found");
  return `data:image/jpeg;base64,${Buffer.from(await found.arrayBuffer()).toString("base64")}`;
}
