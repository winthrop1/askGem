/** Owner-only access: you decide which groups the bot works in. */

const IN_CHAT = new Set(["member", "administrator", "creator", "restricted"]);

export type MembershipAction = "approve" | "leave" | "forget" | "none";

/**
 * What to do when the bot's membership of a chat changes. Added by you: approve the group.
 * Added by anyone else: leave. Removed: forget the approval. Promotions and permission
 * changes do nothing, so the bot never leaves your own groups by mistake.
 */
export function membershipAction(
  chatType: string,
  oldStatus: string,
  newStatus: string,
  addedById: number | undefined,
  ownerId: number,
): MembershipAction {
  if (chatType !== "group" && chatType !== "supergroup") return "none";
  if (IN_CHAT.has(oldStatus) && !IN_CHAT.has(newStatus)) return "forget";
  const wasAdded = !IN_CHAT.has(oldStatus) && (newStatus === "member" || newStatus === "administrator");
  if (!wasAdded) return "none";
  return addedById === ownerId ? "approve" : "leave";
}
