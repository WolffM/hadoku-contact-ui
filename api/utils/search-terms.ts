/**
 * The mail search query, as terms that must ALL match.
 *
 * Whitespace separates terms; a `"double quoted"` run stays whole, which is the
 * only way to ask for words in a given order. An unterminated quote runs to the
 * end of the input, because the query is being typed and a phrase that matched
 * nothing until its closing quote arrived would blank the list mid-word.
 *
 * The same grammar as the command station's own filter over the mail it already
 * holds (hadoku_site `src/components/ContactAdmin/Mail/search.ts`), so the
 * server never answers a narrower question than the screen asks.
 */

/**
 * Each term is a bound parameter, and D1 binds at most 100 per statement. This
 * leaves room for the mailbox filters (MAX_FILTER_MAILBOXES) plus LIMIT and
 * OFFSET, and is far past any query a person types.
 */
export const MAX_SEARCH_TERMS = 16

export function parseSearchTerms(query: string): string[] {
  const terms: string[] = []
  // Either a quoted run (capture 1) or a bare run of non-space (capture 2).
  const pattern = /"([^"]*)"?|(\S+)/g
  for (const match of query.toLowerCase().matchAll(pattern)) {
    const term = (match[1] ?? match[2] ?? '').trim()
    if (term) terms.push(term)
  }
  return terms
}
