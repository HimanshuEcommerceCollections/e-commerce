import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { harness } from './support/harness';
import { ScalablePressClient } from '../src/vendor/scalablepress/scalablepress.client';
import { ScalablePressImportSchema } from '../src/vendor/scalablepress/scalablepress.service';
import { frontPrintSpec, singlePrintFile } from '../src/vendor/scalablepress/scalablepress.personalization';
import { assertDesignMode } from '../src/personalize/design-mode';

const { app, prisma, fixtures, container } = harness();
const productId = `shirt-${randomUUID().slice(0, 8)}`;
const catalogPath = '/api/admin/vendors/scalablepress/catalog';
const redSku = 'red::sml';
const blueSku = 'blue::sml';
const unitLines: Array<{ id: string; color: string; size: string; quantity: number }> = [];
const supplierPosts: string[] = [];
const stockRequests: string[] = [];
const categoryProducts = [
  { id: productId, name: 'A stocked shirt' },
  { id: 'unknown-stock-shirt', name: 'B unknown stock shirt' },
  ...Array.from({ length: 48 }, (_, i) => ({ id: `out-of-stock-${i}`, name: `C out of stock shirt ${i}` })),
  { id: 'next-stocked-shirt', name: 'D stocked shirt next batch' },
];
let admin: string;
let subcategoryId: string;

const post = (path: string, body: object) => request(app).post(path).set('Authorization', `Bearer ${admin}`).send(body);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeAll(async () => {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'api.scalablepress.com') return originalFetch(input, init);
    if (init?.method === 'POST') supplierPosts.push(url.pathname);
    if (url.pathname === '/v2/categories') return json([{ categoryId: 'short-sleeve-shirts', name: 'T-shirts' }, { categoryId: 'other', name: 'Other' }]);
    if (url.pathname === '/v2/categories/other') return json({
      products: Array.from({ length: 50 }, (_, i) => ({ id: `worker-${i}`, name: `Style ${i}` })),
    });
    if (url.pathname === '/v2/categories/short-sleeve-shirts') return json({ products: categoryProducts });
    if (url.pathname.endsWith('/availability')) {
      const id = url.pathname.split('/').at(-2)!;
      stockRequests.push(id);
      if (id === 'unknown-stock-shirt') return json({ message: 'Unavailable upstream' }, 503);
      if (id === 'readiness-fallback') return json({ red: { sml: 12 }, blue: { sml: 8 } });
      if (id === 'readiness-unsupported' || id === 'readiness-quote-failed') return json({ red: { sml: 12 } });
      return json(id === productId || id === 'next-stocked-shirt' ? { Red: { SML: 12 } } : { red: { sml: 0 } });
    }
    if (url.pathname === '/v2/design') {
      if (typeof init?.body === 'string') {
        expect(JSON.parse(init.body).sides.front.artwork).toBe('https://example.test/logo.png');
        return json({ designId: 'quote-reference-art', mode: 'test' });
      }
      expect(init?.body).toBeInstanceOf(FormData);
      const form = init!.body as FormData;
      if (form.get('type') === 'screenprint') {
        expect(form.get('sides[front][colors][0]')).toBe('white');
        return json({ designId: 'quote-reference-art', mode: 'test' });
      }
      expect(form.get('type')).toBe('dtg');
      expect(form.get('sides[front][dimensions][width]')).toBe('10');
      const artwork = form.get('sides[front][artwork]');
      expect(artwork).toBeInstanceOf(Blob);
      const png = Buffer.from(await (artwork as Blob).arrayBuffer());
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([3000, 3000]);
      return json({ designId: 'quote-reference-art', mode: 'test' });
    }
    if (url.pathname === '/v2/quote') {
      const body = JSON.parse(String(init?.body));
      expect(body.designId).toBe('quote-reference-art');
      expect(body.address).toMatchObject({
        name: 'Ecommerce Collections LLC',
        address1: '3915 Beryl Rd',
        address2: 'Ste 130',
        zip: '27607',
      });
      expect(body.features).toEqual({ shipping: 'US-STD' });
      expect(body.products).toHaveLength(1);
      unitLines.push(body.products[0]);
      const blue = body.products[0].color === 'blue';
      if (body.products[0].id === 'readiness-quote-failed' || (body.products[0].id === 'readiness-fallback' && !blue)) {
        return json({ message: 'Cannot quote this variant' }, 500);
      }
      return json({
        mode: 'test',
        total: blue ? 17.41 : 16.41,
        subtotal: blue ? 7.20 : 6.20,
        shipping: 8.10,
        fees: 1,
        tax: 1.11,
        orderToken: 'supplier-order-token',
        breakdown: [{ blanks: blue ? 3.20 : 2.20, printing: 4 }],
      });
    }
    if (url.pathname.endsWith('/items')) {
      return json({
        red: { sml: { color: 'red', size: 'sml', price: 220, quantity: 10 } },
        blue: { sml: { color: 'blue', size: 'sml', price: 320, quantity: 10 } },
      });
    }
    if (url.pathname.startsWith('/v2/products/')) {
      return json({
        productId: url.pathname.split('/').at(-1),
        name: 'DTG shirt',
        type: 'Garment',
        available: true,
        properties: { dtg: !url.pathname.endsWith('/readiness-unsupported'), screenprint: url.pathname.endsWith('/screen-ink-fixture') },
        image: { url: 'https://cdn.scalable.test/shirt.png' },
      });
    }
    return json({ message: 'Unexpected supplier request' }, 500);
  });
  admin = await fixtures.registerUser('ROLE_ADMIN');
  subcategoryId = (await prisma.productCategory.findUniqueOrThrow({ where: { slug: 'clothing-men' } })).id;
  await prisma.integration.deleteMany({ where: { provider: 'SCALABLE_PRESS' } });
  const result = await post('/api/admin/integrations', {
    provider: 'SCALABLE_PRESS',
    name: 'Scalable Press quote fixture',
    secrets: { TEST_API_KEY: 'test_quantity_one_fixture' },
    settings: { testMode: true },
  });
  expect(result.status).toBe(201);
});

afterAll(() => vi.unstubAllGlobals());

it('filters by confirmed supplier stock in batches and exposes stock per color and size', async () => {
  const get = (path: string) => request(app).get(path).set('Authorization', `Bearer ${admin}`);
  const normal = await get(catalogPath);
  expect(normal.status).toBe(200);
  expect(normal.body.data.products).toHaveLength(51);
  expect(stockRequests).toHaveLength(0);

  const first = await get(`${catalogPath}?stockOffset=0`);
  expect(first.status).toBe(200);
  expect(first.body.data.products).toEqual([expect.objectContaining({ id: productId, inStockVariants: 1 })]);
  expect(first.body.data.stockScan).toEqual({ offset: 0, end: 50, candidates: 51, previousOffset: null, nextOffset: 50, unverified: 1 });
  expect(stockRequests).toHaveLength(50);
  const next = await get(`${catalogPath}?stockOffset=50`);
  expect(next.status).toBe(200);
  expect(next.body.data.products).toEqual([expect.objectContaining({ id: 'next-stocked-shirt', inStockVariants: 1 })]);
  expect(next.body.data.stockScan).toMatchObject({ previousOffset: 0, nextOffset: null });
  expect(stockRequests).toHaveLength(51);

  const detail = await get(`${catalogPath}/${productId}`);
  expect(detail.status).toBe(200);
  expect(detail.body.data.stockChecked).toBe(true);
  expect(detail.body.data.variants).toEqual([
    expect.objectContaining({ sku: redSku, supplierStock: 12 }),
    expect.objectContaining({ sku: blueSku, supplierStock: 0 }),
  ]);
  expect(stockRequests).toHaveLength(51);
  const unknown = await get(`${catalogPath}/unknown-stock-shirt`);
  expect(unknown.status).toBe(200);
  expect(unknown.body.data.stockChecked).toBe(false);
  expect(unknown.body.data.variants[0].supplierStock).toBeNull();
  expect((await get(`${catalogPath}?stockOffset=-1`)).status).toBe(400);
});

it('streams checked products before the final envelope and retries failed checks', async () => {
  const getPage = () => request(app).get(`${catalogPath}?stockOffset=0&stream=1`).set('Authorization', `Bearer ${admin}`).buffer(true).parse((res, done) => {
    let raw = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { raw += chunk; });
    res.on('end', () => done(null, raw.trim().split('\n').map((line) => JSON.parse(line))));
  });
  const result = await getPage();
  expect(result.status).toBe(200);
  expect(result.headers['content-type']).toContain('application/x-ndjson');
  const events = result.body as Array<{ progress?: { checked: number; product?: { id: string } }; data?: unknown }>;
  expect(events.slice(0, -1).map((event) => event.progress?.checked)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect(events.find((event) => event.progress?.product)?.progress?.product?.id).toBe(productId);
  expect(events.at(-1)?.data).toMatchObject({ total: 1, stockScan: { nextOffset: 50, unverified: 1 } });
  const before = stockRequests.length;
  await getPage();
  expect(stockRequests.slice(before)).toEqual(['unknown-stock-shirt']);
});

it('streams checked matches without waiting on slower workers and stops scheduling when disconnected', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const availability = vi.spyOn(ScalablePressClient.prototype, 'getProductAvailability').mockImplementation(async (id) => {
    if (id !== 'worker-1') await gate;
    return { red: { sml: 7 } };
  });
  const matches: string[] = [];
  try {
    await container.scalablePress.listCatalog(undefined, 'other', 'all', 0, {
      stopped: () => matches.length > 0,
      emit: ({ product }) => {
        if (product) matches.push(product.id);
        release();
      },
    });
    expect(availability).toHaveBeenCalledTimes(10);
    expect(matches).toEqual(['worker-1']);
  } finally {
    release();
    availability.mockRestore();
  }
});

it('defaults API personalization to OFF and verifies DTG support for DTG templates', () => {
  const base = { subcategoryId, markupPercent: 50, status: 'DRAFT' };
  expect(ScalablePressImportSchema.parse(base).personalization).toBe('OFF');
  expect(ScalablePressImportSchema.safeParse({ ...base, personalization: 'OTHER' }).success).toBe(false);
  for (const mode of ['PHOTO', 'TEXT', 'BOTH'] as const) {
    expect(ScalablePressImportSchema.parse({ ...base, personalization: mode }).personalization).toBe(mode);
    expect(frontPrintSpec(productId, mode, true)).toMatchObject({ mode, width: 3000, height: 3000, spaceId: 'front' });
    expect(() => frontPrintSpec(productId, mode, false)).toThrow();
  }
  expect(frontPrintSpec(productId, 'OFF', false)).toBeNull();
});

it('keeps one shopper design from being printed on other lines', () => {
  const first = { printFileUrl: 'https://store.test/art.png' };
  expect(singlePrintFile([first, first])).toBe(first.printFileUrl);
  expect(() => singlePrintFile([first, { printFileUrl: 'https://store.test/other.png' }])).toThrow(/different designs/);
  expect(() => singlePrintFile([first, { printFileUrl: null }])).toThrow();
});

it('rejects missing or disallowed shopper design layers', () => {
  const photo = { artworkWidth: 900, artworkHeight: 600 };
  const text = { text: 'Hello' };
  const both = { ...photo, ...text };
  expect(() => assertDesignMode('PHOTO', photo)).not.toThrow();
  expect(() => assertDesignMode('TEXT', text)).not.toThrow();
  for (const layers of [photo, text, both]) expect(() => assertDesignMode('BOTH', layers)).not.toThrow();
  expect(() => assertDesignMode('PHOTO', both)).toThrow();
  expect(() => assertDesignMode('TEXT', both)).toThrow();
  expect(() => assertDesignMode('PHOTO', text)).toThrow();
  expect(() => assertDesignMode('TEXT', photo)).toThrow();
  expect(() => assertDesignMode('BOTH', { text: '  ' })).toThrow();
});

it('edits Scalable personalization in Products and shares the setting with vendor and shopper views', async () => {
  const product = await fixtures.newActiveProduct(1, '25');
  await prisma.product.update({ where: { id: product.id }, data: { cost: 20 } });
  const path = '/api/admin/products/' + product.parentId;
  const auth = 'Bearer ' + admin;
  const read = async () => (await request(app).get(path).set('Authorization', auth).expect(200)).body.data;
  const patch = (mode: string, extra = {}) => request(app).patch(path).set('Authorization', auth)
    .send({ scalablePressPersonalization: mode, ...extra });
  expect((await read()).scalablePress).toBeUndefined();
  await patch('BOTH').expect(404);
  const link = await prisma.vendorProductLink.create({ data: {
    vendor: 'SCALABLE_PRESS', parentProductId: product.parentId, vendorProductId: 'readiness-unsupported',
    vendorName: 'Fixture hoodie', markupPercent: 50, importedBy: 'fixture@example.test', printFileUrl: 'https://example.test/logo.png',
  } });
  const original = await read();
  expect(original.scalablePress).toMatchObject({ personalization: 'OFF', hasDefault: true, uploadsEnabled: false });
  await patch('UNKNOWN').expect(400);
  await patch('PHOTO', { name: 'Invalid edit' }).expect(400);
  expect((await read()).name).toBe(original.name);
  await prisma.vendorProductLink.update({ where: { id: link.id }, data: { vendorProductId: 'catalog-hoodie' } });
  for (const mode of ['PHOTO', 'TEXT', 'BOTH', 'OFF']) {
    const saved = await patch(mode).expect(200);
    expect(saved.body.data.scalablePress.personalization).toBe(mode);
    const links = (await request(app).get('/api/admin/vendors/scalablepress/products').set('Authorization', auth).expect(200)).body.data;
    expect(links.find((l: { id: string }) => l.id === link.id)).toMatchObject({ personalization: mode, printFileUrl: 'https://example.test/logo.png' });
    const spec = (await request(app).get('/api/personalize/products/' + product.parentId).expect(200)).body.data;
    expect(spec).toMatchObject(mode === 'OFF' ? { enabled: false } : { enabled: true, mode, requiresDesign: false });
  }
});

it('keeps default artwork on active DTG items when uploads are disabled and rolls back invalid edits', async () => {
  const product = await fixtures.newActiveProduct(1, '25');
  await prisma.product.update({ where: { id: product.id }, data: { cost: 20 } });
  const link = await prisma.vendorProductLink.create({ data: {
    vendor: 'SCALABLE_PRESS', parentProductId: product.parentId, vendorProductId: 'editable-hoodie',
    vendorName: 'Fixture hoodie', markupPercent: 50, importedBy: 'fixture@example.test',
  } });
  const path = `/api/admin/vendors/scalablepress/products/${link.id}`;
  const patch = (body: object) => request(app).patch(path).set('Authorization', `Bearer ${admin}`).send(body);
  const spec = async () => (await request(app).get(`/api/personalize/products/${product.parentId}`).expect(200)).body.data;
  expect((await spec()).enabled).toBe(false);
  await patch({ personalization: 'PHOTO' }).expect(400);
  await patch({ printFileUrl: 'https://example.test/logo.png' }).expect(200);
  for (const mode of ['PHOTO', 'TEXT', 'BOTH']) {
    await patch({ personalization: mode }).expect(200);
    expect(await spec()).toMatchObject({ enabled: true, mode, requiresDesign: false, vendor: 'SCALABLE_PRESS', printWidth: 3000 });
  }
  await patch({ printFileUrl: '', personalization: 'TEXT' }).expect(400);
  await patch({ printFileUrl: '', personalization: 'OFF' }).expect(400);
  expect(await spec()).toMatchObject({ enabled: true, mode: 'BOTH', requiresDesign: false });
  await patch({ personalization: 'OFF' }).expect(200);
  expect((await spec()).enabled).toBe(false);
});

it('verifies shipping and saves full supplier cost with merchandise-only markup or an override', async () => {
  const [red, blue] = await Promise.all([redSku, blueSku].map((sku) => post(`${catalogPath}/${productId}/unit-quote`, { sku })));
  expect(red.status).toBe(200);
  expect(blue.status).toBe(200);
  expect(red.body.data).toMatchObject({ sku: redSku, quantity: 1, mode: 'test', blank: 2.20, printing: 4, shipping: 8.10, total: 16.41 });
  expect(blue.body.data).toMatchObject({ sku: blueSku, quantity: 1, total: 17.41 });
  expect(red.body.data).not.toHaveProperty('orderToken');
  expect(unitLines).toHaveLength(2);
  expect(unitLines.every((line) => line.quantity === 1 && line.id === productId && line.size === 'sml')).toBe(true);

  const receipt = ({ sku, total, shipping, pricingProof, expiresAt }: typeof red.body.data) => ({ sku, total, shipping, proof: pricingProof, expiresAt });
  const redPrice = receipt(red.body.data);
  const bluePrice = { ...receipt(blue.body.data), sellingPrice: 29.99 };
  const importPath = `${catalogPath}/${productId}/import`;
  const form = { subcategoryId, status: 'DRAFT', markupPercent: 50, skus: [redSku, blueSku] };

  const changed = await post(importPath, { ...form, quotedPrices: [{ ...redPrice, total: 1 }, bluePrice] });
  expect(changed.status).toBe(409);
  const changedShipping = await post(importPath, { ...form, quotedPrices: [{ ...redPrice, shipping: 0 }, bluePrice] });
  expect(changedShipping.status).toBe(409);
  const oldProofWithShipping = await post(importPath, { ...form, quotedPrices: [{ ...redPrice, proof: red.body.data.proof }, bluePrice] });
  expect(oldProofWithShipping.status).toBe(409);
  expect(await prisma.vendorProductLink.count({ where: { vendor: 'SCALABLE_PRESS', vendorProductId: productId } })).toBe(0);

  const saved = await post(importPath, { ...form, quotedPrices: [redPrice, bluePrice] });
  expect(saved.status).toBe(201);
  const rows = await prisma.product.findMany({ where: { parentId: saved.body.data.parentId }, orderBy: { color: 'asc' } });
  expect(rows.map((row) => [row.color, Number(row.cost), Number(row.price), row.status])).toEqual([
    ['blue', 17.41, 29.99, 'DRAFT'],
    ['red', 16.41, 12.47, 'DRAFT'],
  ]);
  expect((await prisma.vendorProductLink.findUniqueOrThrow({ where: { parentProductId: saved.body.data.parentId } })).printFileUrl).toBeNull();
  expect(supplierPosts).toEqual(['/v2/design', '/v2/quote', '/v2/quote']);
  expect(await prisma.vendorOrder.count({ where: { vendor: 'SCALABLE_PRESS' } })).toBe(0);
});

it('rejects missing artwork, disabled uploads and any below-cost variant before active import', async () => {
  const path = `${catalogPath}/active-${productId}`;
  const form = { subcategoryId, status: 'ACTIVE', markupPercent: 50, skus: [redSku, blueSku] };
  const printFileUrl = 'https://example.test/logo.png';
  const missing = await post(path + '/import', form).expect(400);
  expect(missing.body.data.printFileUrl).toMatch(/artwork/);
  const disabled = await post(path + '/import', { ...form, personalization: 'TEXT' }).expect(400);
  expect(disabled.body.data.personalization).toMatch(/uploads/);
  await post(path + '/import', { ...form, printFileUrl }).expect(400);
  const [red, blue] = await Promise.all(form.skus.map(async sku => {
    const result = await post(path + '/unit-quote', { sku, printFileUrl }).expect(200);
    const { total, shipping, pricingProof, expiresAt } = result.body.data;
    return { sku, total, shipping, proof: pricingProof, expiresAt, sellingPrice: total };
  }));
  const activate = (sellingPrice?: number) => post(path + '/import', {
    ...form, printFileUrl, quotedPrices: [red, { ...blue, sellingPrice }],
  });
  const low = await activate().expect(400);
  expect(low.body.data.price).toContain('17.41');
  await activate(17.40).expect(400);
  const imported = await activate(17.41).expect(201);
  const rows = await prisma.product.findMany({ where: { parentId: imported.body.data.parentId } });
  expect(rows.map(v => v.status)).toEqual(['ACTIVE', 'ACTIVE']);
});

it('checks draft promotion, bulk activation, price and cost edits against saved Scalable settings', async () => {
  const item = await fixtures.newActiveProduct(1, '15');
  const parentId = item.parentId;
  await prisma.product.update({ where: { id: item.id }, data: { status: 'DRAFT', cost: 20 } });
  const link = await prisma.vendorProductLink.create({ data: {
    vendor: 'SCALABLE_PRESS', parentProductId: parentId, vendorProductId: 'draft-' + productId,
    vendorName: 'Test shirt', markupPercent: 50, importedBy: 'fixture@example.test',
  } });
  const patch = (path: string, body: object) => request(app).patch('/api/admin/' + path).set('Authorization', 'Bearer ' + admin).send(body);
  const variant = (body: object) => patch('variants/' + item.id, body);
  const bulk = () => post('/api/admin/products/status', { parentIds: [parentId], status: 'ACTIVE' });
  await patch('products/' + parentId, { status: 'ACTIVE', name: 'Invalid' }).expect(400);
  expect((await prisma.parentProduct.findUniqueOrThrow({ where: { id: parentId } })).name).toBe('Test Product');
  await bulk().expect(400);
  await patch('vendors/scalablepress/products/' + link.id, { printFileUrl: 'https://example.test/logo.png' }).expect(200);
  await bulk().expect(400);
  await variant({ status: 'ACTIVE' }).expect(400);
  expect((await prisma.product.findUniqueOrThrow({ where: { id: item.id } })).status).toBe('DRAFT');
  await variant({ price: 20 }).expect(200);
  await bulk().expect(200);
  await variant({ price: 19.99 }).expect(400);
  await variant({ cost: 20.01 }).expect(400);
  const saved = await prisma.product.findUniqueOrThrow({ where: { id: item.id } });
  expect([Number(saved.price), Number(saved.cost), saved.status]).toEqual([20, 20, 'ACTIVE']);
  await variant({ status: 'DRAFT', price: 12 }).expect(200);
});

it('preserves imports that use the earlier signed total without shipping', async () => {
  const path = `${catalogPath}/${productId}-earlier-quote`;
  const quote = await post(`${path}/unit-quote`, { sku: redSku });
  expect(quote.status).toBe(200);
  const { sku, total, proof, expiresAt } = quote.body.data;
  const saved = await post(`${path}/import`, {
    subcategoryId, status: 'DRAFT', markupPercent: 50, skus: [redSku],
    quotedPrices: [{ sku, total, proof, expiresAt }],
  });
  expect(saved.status).toBe(201);
  const row = await prisma.product.findFirstOrThrow({ where: { parentId: saved.body.data.parentId } });
  expect([Number(row.cost), Number(row.price)]).toEqual([16.41, 24.62]);
});

it('preserves the blank-cost import for existing clients that send no receipts', async () => {
  const saved = await post(`${catalogPath}/${productId}-legacy/import`, {
    subcategoryId, status: 'DRAFT', markupPercent: 50, skus: [redSku],
  });
  expect(saved.status).toBe(201);
  const row = await prisma.product.findFirstOrThrow({ where: { parentId: saved.body.data.parentId } });
  expect([Number(row.cost), Number(row.price), row.status]).toEqual([2.20, 3.30, 'DRAFT']);
});

it('verifies a stocked front DTG variant through a signed sample quote without importing or ordering', async () => {
  const quoteRequestStart = unitLines.length;
  const check = (id: string) => post(`${catalogPath}/${id}/import-readiness`, {}).expect(200);
  const [ready, unsupported, unverified, noStock] = await Promise.all([
    check('readiness-fallback'),
    check('readiness-unsupported'),
    check('readiness-quote-failed'),
    check('out-of-stock-0'),
  ]);

  expect(ready.body.data).toMatchObject({
    status: 'ready',
    variant: { color: 'blue', size: 'sml' },
    quote: { quantity: 1, sku: blueSku, referenceArtwork: true, pricingProof: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  expect(ready.body.data.quote).not.toHaveProperty('orderToken');
  expect(unsupported.body.data).toEqual({ status: 'unsupported' });
  expect(unverified.body.data).toEqual({ status: 'unverified' });
  expect(noStock.body.data).toEqual({ status: 'no-stock' });
  expect((await check('readiness-fallback')).body.data).toEqual(ready.body.data);
  expect(unitLines.slice(quoteRequestStart)).toHaveLength(3);
  expect(unitLines.slice(quoteRequestStart).filter(({ id }) => id === 'readiness-fallback').map(({ color }) => color)).toEqual(['red', 'blue']);
  expect(supplierPosts).not.toContain('/v2/order');
});

it('changes customer ink only for the exact draft with signed pricing and keeps the selling price', async () => {
  const product = await fixtures.newActiveProduct(1, '28');
  const vendorProductId = 'screen-ink-fixture';
  await prisma.product.update({ where: { id: product.id }, data: { status: 'DRAFT', cost: 21, supplierId: 'SCALABLE_PRESS' } });
  const link = await prisma.vendorProductLink.create({ data: {
    vendor: 'SCALABLE_PRESS', parentProductId: product.parentId, vendorProductId, vendorName: 'Screen tee',
    markupPercent: 50, importedBy: 'fixture@example.test', printSpec: { printMethod: 'screenprint', ink: 'black' },
    skuMap: { [product.sku]: redSku },
  } });
  const getQuote = async (sku: string) => {
    const q = (await post(`${catalogPath}/${vendorProductId}/unit-quote`, { sku, printMethod: 'screenprint', ink: 'white' })).body.data;
    return { sku, total: q.total, shipping: q.shipping, expiresAt: q.expiresAt, proof: q.pricingProof, ink: q.ink };
  };
  const save = (screenQuote: object) => request(app).patch('/api/admin/vendors/scalablepress/products/' + link.id)
    .set('Authorization', 'Bearer ' + admin).send({ personalization: 'BOTH', screenQuote });
  const quote = await getQuote(redSku);
  await save({ ...quote, ink: 'black' }).expect(409);
  await save(await getQuote(blueSku)).expect(400);
  expect((await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: link.id } })).customizable).toBe(false);
  await save(quote).expect(200);
  const after = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
  expect([Number(after.cost), Number(after.price), after.status]).toEqual([16.41, 28, 'DRAFT']);
  const stored = await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: link.id } });
  expect(stored.printSpec).toMatchObject({ printMethod: 'screenprint', ink: 'white', mode: 'BOTH' });
  await prisma.product.update({ where: { id: product.id }, data: { status: 'INACTIVE' } });
  await save(quote).expect(409);
});
