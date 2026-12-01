#!/usr/bin/env node
'use strict';
// Static scan of every SQL string in src/ for constructs that behave differently on PostgreSQL than on SQLite. It cannot prove compatibility (only the live tests can);
// it lists what a human must review. Exit code 1 if a construct that can NEVER work on PostgreSQL is found.
const fs = require('node:fs'), path = require('node:path');
const dir = path.join(__dirname, '..', 'src'), out = [];
const RULES = [
  ['BLOCKER', 'sqlite function or table', /\b(sqlite_master|sqlite_sequence|strftime|datetime|julianday|ifnull|group_concat|instr|printf|randomblob|total)\s*\(|\bsqlite_master\b|\bPRAGMA\b/i],
  ['BLOCKER', 'INSERT OR REPLACE / REPLACE INTO', /INSERT\s+OR\s+REPLACE|REPLACE\s+INTO/i],
  ['BLOCKER', 'two-argument MAX()/MIN() (use GREATEST/LEAST)', /\b(MAX|MIN)\s*\(\s*[^()]*,\s*[^()]*\)/i],
  ['BLOCKER', 'untyped parameter compared with NULL (use CAST(? AS TEXT) IS NULL)', /\(\s*\?\s+IS\s+(NOT\s+)?NULL/i],
  ['REVIEW', 'LIKE is case-sensitive on PostgreSQL (case-insensitive for ASCII on SQLite)', /\bLIKE\b/i],
  ['REVIEW', 'GROUP BY: PostgreSQL needs every selected column grouped or aggregated', /\bGROUP\s+BY\b/i],
  ['REVIEW', 'ORDER BY: NULLs sort first on SQLite, last on PostgreSQL', /\bORDER\s+BY\b/i],
  ['REVIEW', 'untyped parameter in SELECT list or COALESCE (PostgreSQL may not infer the type)', /SELECT\s+\?|,\s*\?\s+AS\b|COALESCE\(\s*\?\s*,\s*\?/i],
  ['REVIEW', 'CAST / type-sensitive expression', /\bCAST\s*\(/i],
  ['REVIEW', 'division (integer vs decimal result)', /\b\w+\s*\/\s*(\?|\d+|\w+)\b(?!\/)/],
  ['REVIEW', 'double-quoted text in SQL (an identifier on PostgreSQL)', /"\w+"\s*(?:=|,|\))/],
];
function* sqlStrings(src) { const re = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/gs; let m; while ((m = re.exec(src))) { const s = m[2]; if (/\b(SELECT|INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(s) && s.length > 12) yield { s, idx: m.index }; } }
const counts = {}; let blockers = 0;
function noAliasDerived(src) { const hits = []; for (const m of src.matchAll(/(FROM|JOIN)\s*\(\s*SELECT/g)) { const k = src.indexOf('(', m.index); let d = 0, p = k; for (; p < src.length; p++) { if (src[p] === '(') d++; else if (src[p] === ')' && --d === 0) break; } const a = /^\s+(?:AS\s+)?([A-Za-z_]\w*)/.exec(src.slice(p + 1, p + 30)); if (!a || /^(WHERE|ORDER|GROUP|LIMIT|ON|JOIN|LEFT|INNER|UNION|HAVING|USING)$/i.test(a[1])) hits.push(src.slice(0, m.index).split('\n').length); } return hits; }
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) {
  if (f === 'schema.js' || f === 'db.js' || f === 'db-postgres.js' || f === 'dbconfig.js' || f === 'pgmigrate.js') continue;
  const src = fs.readFileSync(path.join(dir, f), 'utf8'), line = i => src.slice(0, i).split('\n').length;
  for (const ln of noAliasDerived(src)) { counts['derived table without alias (PostgreSQL requires one)'] = (counts['derived table without alias (PostgreSQL requires one)'] || 0) + 1; out.push(`BLOCKER ${f}:${ln}  derived table without alias`); blockers++; }
  for (const { s, idx } of sqlStrings(src)) for (const [sev, what, re] of RULES) if (re.test(s)) {
    if (sev === 'BLOCKER' && /dialect === 'postgres'/.test(src.slice(Math.max(0, idx - 300), idx + 100))) continue;   // guarded SQLite-only legacy migration
    if (sev === 'REVIEW' && what.startsWith('division') && !/\b\w+\s*\/\s*\d+\b/.test(s)) continue;
    counts[what] = (counts[what] || 0) + 1; out.push(`${sev.padEnd(7)} ${f}:${line(idx)}  ${what}`); if (sev === 'BLOCKER') blockers++;
  }
}
if (process.argv.includes('--list')) console.log(out.join('\n'));
console.log('\nSQL constructs to review for PostgreSQL (count by kind):'); for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log(String(v).padStart(5), k);
console.log(blockers ? `\n${blockers} BLOCKER(S): these cannot work on PostgreSQL.` : '\nNo blockers found by the static scan (this is not proof of compatibility; run the live tests).'); process.exit(blockers ? 1 : 0);
