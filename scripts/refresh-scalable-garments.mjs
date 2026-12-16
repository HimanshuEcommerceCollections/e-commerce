// Usage: node scripts/refresh-scalable-garments.mjs [supplier-id ...]
// Run offline during catalog maintenance. Review the diff before committing.
// Without arguments recheck every style in the index. No API keys or order endpoints.
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';

const file = new URL('../src/vendor/scalablepress/garment-photos.json', import.meta.url);
const catalog = JSON.parse(await readFile(file, 'utf8'));
const ids = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : Object.keys(catalog);
const normalize = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const brands = new Map([['District Made', 'District'], ['Nike Golf', 'Nike'], ['OGIO Endurance', 'OGIO']]);
let stopped = false;

async function request(url, image = false) {
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: image ? { Range: 'bytes=0-2047' } : {},
  });
  if (response.status === 429 || response.status === 403) stopped = true;
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response;
}

async function verify(url) {
  const res = await request(url, true);
  const stream = res.body.getReader();
  const { value } = await stream.read();
  await stream.cancel();
  return res.headers.get('content-type')?.startsWith('image/jpeg') && value?.[0] === 255 && value[1] === 216;
}

async function refresh(id) {
  if (!id || id.includes('/') || id.includes('..') || Object.hasOwn(Object.prototype, id)) throw new Error('Invalid product ID');
  const p = await (await request('https://api.scalablepress.com/v2/products/' + encodeURIComponent(id))).json();
  const { brand, style, alternateStyles } = p.properties;
  const code = alternateStyles?.SANMAR;
  if (p.productId !== id || !brand || !style || !/^[A-Z0-9-]+$/i.test(code ?? '')) throw new Error('No exact supplier style');
  const page = await (await request('https://www.companycasuals.com/CompanyCasuals/b.jsp?productId=' + code)).text();
  const title = page.match(/<h4 class="prod_title_text boldText">(.+?)<\/h4>/)?.[1]
    ?.replace(/<[^>]+>|&#\d+;/g, '').trim().replace(/^(NEW|DISCONTINUED) /, '');
  if (!page.includes('name="productId" value="' + code + '"') ||
      !title || !normalize(title).startsWith(normalize(brands.get(brand) ?? brand))) throw new Error('No matching brand and style');
  const colors = {};
  const names = p.colors.map(c => c.name.toLowerCase().trim());
  for (const [, path, raw] of page.matchAll(/prodimage=imglib\/catl\/([\w.\/-]+\.jpg)&swatch=([^'")&]+)/gi)) {
    if (path.includes('..') || !/front/i.test(path)) continue;
    const label = normalize(decodeURIComponent(raw.replace(/\+/g, ' ')));
    const matches = names.filter(name => normalize(name) === label);
    if (!label || matches.length !== 1 || stopped) continue;
    const url = 'https://cdnm.sanmar.com/imglib/mresjpg/' + path;
    if (await verify(url)) colors[matches[0]] = url;
    await pause(150);
  }
  if (!Object.keys(colors).length) throw new Error('No exact color photos');
  catalog[id] = { brand, style, code, colors: Object.fromEntries(Object.entries(colors).sort()) };
}

async function worker() {
  while (ids.length && !stopped) {
    const id = ids.shift();
    try { await refresh(id); }
    catch (e) { console.warn(id, e.message, '— preserved previous entry'); }
    await pause(350);
  }
}
await Promise.all(Array.from({ length: 3 }, worker));
if (stopped) throw new Error('Supplier paused access. Index unchanged.');
await writeFile(file, JSON.stringify(Object.fromEntries(Object.entries(catalog).sort()), null, 2) + '\n');
