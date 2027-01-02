'use strict';
// Givana official projects: the demo's admin form and status steps, kept on the server (site_content, kind PROJECT).
const crypto = require('crypto');
const NEXT = { DRAFT: ['APPROVED'], APPROVED: ['ACTIVE', 'COMPLETED'], ACTIVE: ['PAUSED', 'COMPLETED'], PAUSED: ['ACTIVE', 'COMPLETED'], COMPLETED: [] };
function attachProjects(engine) {
  const { get, all, run, err, authorize, audit, clock } = engine;
  const s = v => (typeof v === 'string' ? v.trim() : '');
  const rows = async () => (await all("SELECT id, body FROM site_content WHERE kind='PROJECT' ORDER BY created_ms DESC")).map(r => ({ id: r.id, ...JSON.parse(r.body) }));
  const one = async id => { const r = await get("SELECT body FROM site_content WHERE id=? AND kind='PROJECT'", String(id || '')); if (!r) throw err('NOT_FOUND', 'no such project'); return JSON.parse(r.body); };
  const put = (id, p) => run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'PROJECT',?,?,'',?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body", id, p.title, JSON.stringify(p), clock());
  const ready = p => p.title.length >= 3 && p.location && p.short.length >= 10 && p.story.length >= 50;
  const IMG = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
  const youtube = v => { const m = /^(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(s(v)) || /^([A-Za-z0-9_-]{11})$/.exec(s(v)); if (!m) throw err('BAD_REQUEST', 'give a YouTube video link'); return m[1]; };
  // Raised money: the same three sources the donation checks use.
  const sum = async (sql, id) => Number((await get(sql, id)).s);
  const raised = async id => (await sum("SELECT COALESCE(SUM(amount_minor),0) s FROM payments WHERE kind='HELP_DONATION' AND status='VERIFIED' AND case_id=?", id))
    + (await sum("SELECT COALESCE(SUM(etb_minor),0) s FROM giving_allocations WHERE recipient_id=? AND status IN ('OBLIGATED','PAID')", id))
    + Number(engine.sinks.extraRaised ? await engine.sinks.extraRaised(id) : 0);   // point donations
  const published = async () => ({ items: await Promise.all((await rows()).filter(p => p.status !== 'DRAFT').map(async ({ createdBy, ...p }) => ({ ...p, raisedMinor: p.recipient ? await raised(p.recipient) : 0 }))) });
  // A published project is a donation recipient; only an approved or running one accepts money.
  const OPEN = { APPROVED: 'APPROVED', ACTIVE: 'APPROVED', PAUSED: 'SUSPENDED', COMPLETED: 'CLOSED' };
  const recipient = (p, actor) => run("INSERT INTO giving_recipients(id,kind,source,name,purpose,target_minor,owner_member,bank_hash,status,submitted_by,submitted_ms,decided_by,decided_ms) VALUES (?,'PROJECT','GIVANA',?,?,?,NULL,'GIVANA-OFFICIAL',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, purpose=excluded.purpose, target_minor=excluded.target_minor, status=excluded.status",
    p.recipient, p.title, p.short, p.target ? p.target * 100 : 1e15, OPEN[p.status], actor.id, clock(), actor.id, clock());
  const list = async actor => { authorize(actor, 'ADMIN'); return { items: await rows() }; };
  async function save(d, actor) {
    authorize(actor, 'ADMIN'); d = d || {};
    const id = d.id ? String(d.id) : 'project:' + crypto.randomUUID(), old = d.id ? await one(id) : { status: 'DRAFT', createdBy: actor.id };
    const p = { ...old, title: s(d.title), cat: s(d.cat).slice(0, 40), location: s(d.location), short: s(d.short), story: s(d.story), target: Number(d.target || 0), cur: s(d.cur).slice(0, 3) || 'ETB', images: d.images === undefined ? old.images || (old.cover ? [old.cover] : []) : d.images, videos: d.videos === undefined ? old.videos || [] : d.videos };
    delete p.cover;
    if (!Array.isArray(p.images) || p.images.length > 6 || !p.images.every(x => typeof x === 'string' && x.length <= 60000 && IMG.test(x))) throw err('BAD_REQUEST', 'up to 6 small JPG, PNG or WebP images');
    if (!Array.isArray(p.videos) || p.videos.length > 6) throw err('BAD_REQUEST', 'up to 6 videos');
    p.videos = p.videos.map(youtube);
    if (p.target > 1e10) throw err('BAD_REQUEST', 'the target is too large');
    if (p.title.length < 3 || p.title.length > 80 || p.location.length > 80 || p.short.length > 200 || p.story.length > 5000 || !p.cat || !Number.isSafeInteger(p.target) || p.target < 0) throw err('BAD_REQUEST', 'check the title (3 to 80), category, target and text lengths');
    if (p.status !== 'DRAFT' && !ready(p)) throw err('BAD_REQUEST', 'a published project needs its title, location, short description and story');
    if (p.recipient) await recipient(p, actor);
    await put(id, p); await audit(actor, 'PROJECT_SAVED', id, {}); return { id };
  }
  async function setStatus(d, actor) {
    authorize(actor, 'ADMIN'); const p = await one(d && d.id), st = s(d && d.status);
    if (!NEXT[p.status].includes(st)) throw err('BAD_STATUS', 'that change is not allowed');
    if (!ready(p)) throw err('BAD_REQUEST', 'complete the title, location, short description and story before publishing');
    const n = { ...p, status: st, recipient: p.recipient || 'PRJ-' + crypto.randomBytes(8).toString('hex') }; await recipient(n, actor); await put(d.id, n); await audit(actor, 'PROJECT_' + st, d.id, { from: p.status }); return { id: d.id, status: st };
  }
  return { published, list, save, setStatus };
}
module.exports = { attachProjects };
