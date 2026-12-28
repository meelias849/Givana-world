'use strict';
// Staff-written articles and listings: Blog and the four member-benefit categories. Public to read, ADMIN to write.
const T = `CREATE TABLE IF NOT EXISTS site_content (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, image TEXT NOT NULL, created_ms BIGINT NOT NULL);`;
const KINDS = ['BLOG', 'HEALTH', 'EDU', 'BIZ', 'JOBS'];
async function attachContent(engine) {
  const { db, all, run, err, authorize, audit, clock = Date.now } = engine;
  await db.exec(T);
  const list = async kind => { if (!KINDS.includes(kind)) throw err('BAD_REQUEST', 'unknown kind'); return { items: await all('SELECT id, kind, title, body, image, created_ms FROM site_content WHERE kind=? ORDER BY created_ms DESC LIMIT 100', kind) }; };
  async function add(d, actor) {
    authorize(actor, 'ADMIN'); const s = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
    const kind = s(d && d.kind, 10), title = s(d && d.title, 160), body = s(d && d.body, 5000), image = s(d && d.image, 500);
    if (!KINDS.includes(kind) || !title || !body) throw err('BAD_REQUEST', 'give a section, a title and a text');
    if (image && !/^https:\/\/[^\s"'<>]+$/.test(image)) throw err('BAD_REQUEST', 'the picture link must start with https://');
    const id = require('crypto').randomUUID();
    await run('INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,?,?,?,?,?)', id, kind, title, body, image, Date.now());
    await audit(actor, 'CONTENT_ADDED', id, { kind }); return { id };
  }
  async function remove(d, actor) { authorize(actor, 'ADMIN'); const id = String((d && d.id) || ''); await run('DELETE FROM site_content WHERE id=?', id); await audit(actor, 'CONTENT_REMOVED', id); return { id }; }
  // The whole blog (posts, categories, pictures) as one document, in the shape the page's blog editor already uses.
  const load = async () => { const r = (await all("SELECT body FROM site_content WHERE id='blogdoc'"))[0]; return r ? JSON.parse(r.body) : { posts: [], cats: [], media: [], featuredId: null }; };
  async function blog(actor) {
    const d = await load();
    if (actor && (actor.role === 'ADMIN' || actor.role === 'SUPER_ADMIN')) return d;
    const posts = d.posts.filter(p => p.status === 'PUBLISHED' || (p.status === 'SCHEDULED' && p.publishAt <= Date.now())), ids = new Set(posts.map(p => p.id));   // drafts stay private
    return { ...d, posts, media: d.media.filter(m => ids.has(m.ownerId)) };
  }
  async function saveBlog(d, actor) {
    authorize(actor, 'ADMIN');
    if (!d || !Array.isArray(d.posts) || !Array.isArray(d.cats) || !Array.isArray(d.media)) throw err('BAD_REQUEST', 'not a blog document');
    const body = JSON.stringify({ posts: d.posts, cats: d.cats, media: d.media, featuredId: d.featuredId || null });
    await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES ('blogdoc','BLOGDOC','-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", body, Date.now());
    await audit(actor, 'BLOG_SAVED', 'blog', { posts: d.posts.length }); return { status: 'SAVED' };
  }
  return { list, add, remove, blog, saveBlog };
}
module.exports = { attachContent };
