'use strict';
// Builds a throw-away engine (engine + benefits + giving) so we read the REAL schema, never a hand-copied one.
const { createEngine } = require('../src/engine');
const { attachBenefits } = require('../src/benefits');
const { attachGiving } = require('../src/giving');
function liveSchema(path = ':memory:') {
  const e = createEngine({ path });
  attachBenefits(e, {}); attachGiving(e, { hashKey: 'schema-only' });
  return { e, rows: e.all("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY rowid") };
}
module.exports = { liveSchema };
