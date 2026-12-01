/**
 * The key a description or counterparty is remembered and looked up by.
 * Matches v_category_hints and counterparties.name_key in the database
 * (migration 0034): whitespace collapsed, trimmed, lower-cased.
 * Pure — zero Supabase imports so offline scripts can use it directly.
 */
export function normalizeStatementText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}
