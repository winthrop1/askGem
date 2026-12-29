/** Owner-only access: leave any group that someone other than the owner adds the bot to. */

const IN_CHAT = new Set(["member", "administrator", "creator", "restricted"]);

/**
 * True only when a non-owner has just ADDED the bot to a group.
 * Promotions, demotions and permission changes are ignored, so the bot never
 * leaves the owner's own groups by mistake. (Same rule as the Python version.)
 */
export function shouldLeaveChat(
  chatType: string,
  oldStatus: string,
  newStatus: string,
  addedById: number | undefined,
  ownerId: number,
): boolean {
  if (chatType !== "group" && chatType !== "supergroup") return false;
  const wasAdded = !IN_CHAT.has(oldStatus) && (newStatus === "member" || newStatus === "administrator");
  return wasAdded && addedById !== ownerId;
}
