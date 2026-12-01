'use strict';
// Field-level encryption (AES-256-GCM) and private evidence storage for family, death, badge and payment evidence.
// Sensitive data never goes to the browser's storage; files are encrypted at rest and only served after an access check.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function makeVault({ env = 'sandbox', key = process.env.GIVANA_DATA_KEY, storageDir = process.env.GIVANA_STORAGE_DIR } = {}) {
  let k = key ? Buffer.from(key, 'base64') : null;
  if (k && k.length !== 32) throw new Error('GIVANA_DATA_KEY must be 32 bytes, base64-encoded');
  if (!k) {
    if (env === 'production') throw new Error('GIVANA_DATA_KEY is required in production');
    k = crypto.randomBytes(32);                     // sandbox only: data is unreadable after a restart
  }
  const dir = storageDir || fs.mkdtempSync(path.join(os.tmpdir(), 'givana-evidence-'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const encBuf = buf => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv), ct = Buffer.concat([c.update(buf), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]); };
  const decBuf = buf => { const d = crypto.createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12)); d.setAuthTag(buf.subarray(12, 28)); return Buffer.concat([d.update(buf.subarray(28)), d.final()]); };
  const seal = v => (v == null || v === '') ? null : 'v1:' + encBuf(Buffer.from(String(v), 'utf8')).toString('base64');
  const open = v => (v == null) ? null : decBuf(Buffer.from(String(v).slice(3), 'base64')).toString('utf8');
  const sniff = b => b.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ? 'image/jpeg' : (b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) ? 'image/png' : null;
  const saveFile = buf => { const id = crypto.randomBytes(16).toString('hex'); fs.writeFileSync(path.join(dir, id), encBuf(buf), { mode: 0o600 }); return id; };
  const loadFile = id => { if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('bad id'); return decBuf(fs.readFileSync(path.join(dir, id))); };
  return { seal, open, sniff, saveFile, loadFile, dir };
}
module.exports = { makeVault };
