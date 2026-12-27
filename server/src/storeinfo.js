'use strict';
// Category and description of shop products (digital, service, café, goods). Prices, stock and orders stay in the one shop.
const T = `CREATE TABLE IF NOT EXISTS product_info (product TEXT PRIMARY KEY, category TEXT NOT NULL, description TEXT NOT NULL);`;
const CATS = ['DIGITAL', 'SERVICE', 'CAFE', 'GOODS'];
async function attachStoreInfo(engine) {
  const { db, all, get, run, err, authorize, audit } = engine;
  await db.exec(T);
  const list = async actor => { if (!actor) throw err('FORBIDDEN', 'sign in'); return { items: await all('SELECT product, category, description FROM product_info') }; };
  async function set(d, actor) {
    authorize(actor, 'ADMIN'); const str = v => typeof v === 'string' ? v.trim() : '';
    const id = str(d && d.id), category = str(d && d.category), description = str(d && d.description).slice(0, 300);
    if (!id || !CATS.includes(category) || !(await get('SELECT 1 x FROM products WHERE id=?', id))) throw err('BAD_REQUEST', 'give an existing product and a category');
    await run('INSERT INTO product_info(product,category,description) VALUES (?,?,?) ON CONFLICT(product) DO UPDATE SET category=excluded.category, description=excluded.description', id, category, description);
    await audit(actor, 'PRODUCT_INFO_SET', id, { category }); return list(actor);
  }
  return { list, set };
}
module.exports = { attachStoreInfo };
