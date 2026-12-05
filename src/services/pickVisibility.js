// A pick is private until its game kicks off, so nobody can copy a pick they
// can still see. Players always see their own picks (admins included).
export function isPickVisible(pick, viewerId, now = new Date()) {
  return pick.user_id === viewerId || now >= new Date(pick.commence_time);
}
