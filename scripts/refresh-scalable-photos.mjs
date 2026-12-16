// Run from the API repo with node scripts/refresh-scalable-photos.mjs.
// Build an offline index of exact color photos. No third-party page requests at checkout or preview.
import { writeFile } from 'node:fs/promises';

const styles = {
  'canvas-usa-short-sleeve-t-shirt': '9261',
  'gildan-softstyle-t-shirt': '3480',
  'comfort-colors-ringspun-t-shirt': '9671',
  'canvas-unisex-t-shirt': '9260',
};
const normalize = (s) => s.trim().toLowerCase();
const brandKey = (s) => normalize(s).replace(/[^a-z0-9]/g, '');
async function get(url, method = 'GET') {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(url + ' HTTP ' + res.status);
  return res;
}

async function garment(code, brand, style) {
  const html = await (await get('https://www.sanmar.com/p/' + encodeURIComponent(code))).text();
  const json = html.match(/^\s*\.\.\.(\{"code":.*\}),?\s*$/m)?.[1];
  if (!json) throw new Error('Missing product data for ' + code);
  const data = JSON.parse(json);
  if (data.styleNumber !== style || brandKey(data.brandName) !== brandKey(brand)) {
    throw new Error('Brand or style mismatch for ' + code);
  }
  return data;
}

const index = {};
for (const [id, code] of Object.entries(styles)) {
  const endpoint = 'https://api.scalablepress.com/v2/products/' + id;
  const { properties, colors } = await (await get(endpoint)).json();
  const style = properties.alternateStyles.SANMAR;
  const product = await garment(code, properties.brand, style);
  const options = product.baseOptions[0].filterOptions.find((group) => group.name === 'All Colors').variantOptions;
  const names = new Set(colors.map((color) => normalize(color.name)));
  const queue = options.filter((o) => names.has(normalize(o.variantOptionQualifiers[0].value)));
  const photos = new Map();
  async function worker() {
    while (queue.length) {
      const option = queue.shift();
      const item = option.code === product.code ? product : await garment(option.code, properties.brand, style);
      const color = normalize(item.baseOptions[0].selected.variantOptionQualifiers[0].value);
      if (item.code !== option.code || color !== normalize(option.variantOptionQualifiers[0].value)) throw new Error('Color mismatch for ' + option.code);
      const zoom = item.images.filter((i) => i.format === 'zoom' && i.mediaCode.startsWith(item.code + '-'));
      const image = zoom.find((i) => /FlatFront/i.test(i.mediaCode)) ?? zoom.find((i) => /ModelFront/i.test(i.mediaCode));
      if (!image?.url.startsWith('//cdnp.sanmar.com/medias/')) continue;
      const url = 'https:' + image.url;
      const response = await get(url, 'HEAD');
      if (!response.headers.get('content-type')?.startsWith('image/')) throw new Error('Invalid image ' + url);
      photos.set(color, url);
    }
  }
  await Promise.all(Array.from({ length: 3 }, worker));
  if (!photos.size) throw new Error('No photos found for ' + id);
  index[id] = { brand: properties.brand, style: properties.style, colors: Object.fromEntries([...photos].sort()) };
  console.log(id, photos.size, 'verified color images');
}
await writeFile(new URL('../src/vendor/scalablepress/photos.json', import.meta.url), JSON.stringify(index, null, 2) + '\n');
