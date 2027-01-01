'use strict';
// Short videos. The file goes straight from the browser to private S3-compatible storage through a signed link; the server keeps only the record.
// Closed until the GIVANA_S3_* variables are set. Nothing is public until a media manager approves it.
const crypto = require('crypto');
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hm = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
function presign({ method, url, key, secret, region, expires = 900, headers = {}, query = {}, date = new Date() }) {
  const u = new URL(url), t = date.toISOString().replace(/[-:]|\.\d{3}/g, ''), scope = `${t.slice(0, 8)}/${region}/s3/aws4_request`;
  const h = { host: u.host, ...headers }, names = Object.keys(h).sort();
  const q = { ...query, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${key}/${scope}`, 'X-Amz-Date': t, 'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': names.join(';') };
  const qs = Object.keys(q).sort().map(k => enc(k) + '=' + enc(q[k])).join('&');
  const req = [method, u.pathname, qs, names.map(n => `${n}:${h[n]}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const sig = hm(hm(hm(hm(hm('AWS4' + secret, t.slice(0, 8)), region), 's3'), 'aws4_request'), ['AWS4-HMAC-SHA256', t, scope, crypto.createHash('sha256').update(req).digest('hex')].join('\n')).toString('hex');
  return `${u.origin}${u.pathname}?${qs}&X-Amz-Signature=${sig}`;
}
const PURPOSES = ['BLOG', 'HELP', 'PARTNER', 'MEMBER', 'LIVE', 'PRODUCT'], TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
async function attachMedia(engine, env = process.env) {
  const { all, run, err, authorize, audit } = engine;
  const s3 = { url: (env.GIVANA_S3_ENDPOINT || '').replace(/\/$/, '') + '/' + env.GIVANA_S3_BUCKET, key: env.GIVANA_S3_KEY, secret: env.GIVANA_S3_SECRET, region: env.GIVANA_S3_REGION || 'us-east-1' };
  const ready = !!(env.GIVANA_S3_ENDPOINT && env.GIVANA_S3_BUCKET && s3.key && s3.secret);
  const link = (method, k, extra) => presign({ ...s3, method, url: s3.url + '/' + k, ...extra });
  const signedIn = a => { if (!a) throw err('FORBIDDEN', 'sign in'); return a; };
  const manager = a => !!a && ['ADMIN', 'SUPER_ADMIN', 'MEDIA_MANAGER'].includes(a.role);
  const config = async () => { const r = (await all("SELECT body FROM site_content WHERE id='videocfg'"))[0]; return { maxSeconds: 30, maxMB: 25, ...(r ? JSON.parse(r.body) : {}), ready }; };
  const put = (id, kind, v) => run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,?,'-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, kind=excluded.kind", id, kind, JSON.stringify(v), Date.now());
  async function setConfig(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); const s = +(d && d.maxSeconds), m = +(d && d.maxMB);
    if (!(Number.isInteger(s) && s >= 5 && s <= 600 && Number.isInteger(m) && m >= 1 && m <= 500)) throw err('BAD_REQUEST', 'seconds 5 to 600, size 1 to 500 MB');
    await put('videocfg', 'VIDEOCFG', { maxSeconds: s, maxMB: m }); await audit(actor, 'VIDEO_LIMITS', 'video', { s, m }); return config();
  }
  async function start(d, actor) {
    signedIn(actor); const c = await config(); if (!ready) throw err('FEATURE_DISABLED', 'video storage is not set up yet');
    const purpose = String((d && d.purpose) || ''), ext = TYPES[d && d.type], size = +(d && d.size), seconds = +(d && d.seconds), title = String((d && d.title) || '').trim().slice(0, 120);
    if (!PURPOSES.includes(purpose) || !ext || !title) throw err('BAD_REQUEST', 'give a title, a section and an MP4, WebM or MOV video');
    if (purpose === 'BLOG' && !manager(actor)) throw err('FORBIDDEN', 'blog videos are added by the media manager');
    const most = purpose === 'PRODUCT' ? 10 : c.maxSeconds;   // product promotions are 10 seconds at most
    if (!(seconds > 0 && seconds <= most + 0.5)) throw err('BAD_REQUEST', `a video can be ${most} seconds at most`);
    if (!(Number.isInteger(size) && size > 0 && size <= c.maxMB * 1048576)) throw err('BAD_REQUEST', `a video can be ${c.maxMB} MB at most`);
    const id = 'vid:' + crypto.randomUUID(), key = `videos/${id.slice(4)}.${ext}`;
    await put(id, 'VIDEO', { ref: String((d && d.ref) || '').slice(0, 160), owner: actor.id, purpose, title, key, status: 'PENDING' });
    // the size is part of the signature, so a larger file is refused by the storage itself
    return { id, url: link('PUT', key, { headers: { 'content-length': String(size) } }) };
  }
  const rows = async () => (await all("SELECT id, body FROM site_content WHERE kind='VIDEO' ORDER BY created_ms DESC LIMIT 200")).map(r => ({ id: r.id, ...JSON.parse(r.body) }));
  async function list(actor) {
    const c = await config(), mgr = manager(actor);
    const items = ready ? (await rows()).filter(v => v.status === 'APPROVED' || mgr || (actor && v.owner === actor.id)).map(v => ({ ref: v.ref || '', id: v.id, title: v.title, purpose: v.purpose, status: v.status,
      url: link('GET', v.key, { expires: 3600 }), download: link('GET', v.key, { expires: 3600, query: { 'response-content-disposition': 'attachment' } }) })) : [];
    return { ...c, manager: mgr, items };
  }
  async function review(d, actor) {
    if (!manager(actor)) throw err('FORBIDDEN', 'media manager only');
    const v = (await rows()).find(x => x.id === (d && d.id)); if (!v) throw err('NOT_FOUND', 'no such video');
    const { id, ...rest } = v; rest.status = d.approve ? 'APPROVED' : 'HIDDEN';
    await put(id, 'VIDEO', rest); await audit(actor, 'VIDEO_' + rest.status, id); return { id, status: rest.status };
  }
  async function address(d, actor) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN', 'members only');
    if (d) await put('addr:' + actor.id, 'ADDRESS', { street: String(d.street || '').trim().slice(0, 160) });
    const r = (await all('SELECT body FROM site_content WHERE id=?', 'addr:' + actor.id))[0]; return r ? JSON.parse(r.body) : { street: '' };
  }
  return { config, setConfig, start, list, review, address };
}
module.exports = { attachMedia, presign };
