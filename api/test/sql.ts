/**
 * Split SQL into individual statements, stripping comments.
 *
 * Comments are stripped BEFORE the split, not after. Splitting first means a
 * `;` inside a `--` comment cuts the statement it documents in half, and the
 * two halves then fail as "incomplete input" — an error that points at the
 * migration runner rather than at the prose that actually caused it. Migration
 * 0008 hit exactly that.
 *
 * Still not a real SQL parser: a `;` inside a quoted string literal would split
 * wrongly too. No migration has one, and the ones that come closest (0005's
 * seeded template bodies) contain no semicolons.
 */
export function splitStatements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0)
}
