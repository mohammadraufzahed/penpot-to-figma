// Document identifiers only. Figma's sandbox has no Web Crypto, and its
// embedded UI and workers may lack the secure-context randomUUID API.
export function uuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) =>
    (
      ((Math.random() * 16) & (c === "y" ? 3 : 15)) |
      (c === "y" ? 8 : 0)
    ).toString(16),
  );
}
