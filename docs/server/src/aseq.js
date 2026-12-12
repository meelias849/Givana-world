'use strict';
// Sequential async array helpers. Database work inside one transaction must run in order, so these never use Promise.all.
async function mapA(arr, fn) { const out = []; let i = 0; for (const x of arr) out.push(await fn(x, i++)); return out; }
async function filterA(arr, fn) { const out = []; let i = 0; for (const x of arr) if (await fn(x, i++)) out.push(x); return out; }
module.exports = { mapA, filterA };
