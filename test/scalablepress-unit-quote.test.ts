import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { harness } from './support/harness';

const { app, prisma, fixtures } = harness();
const productId = `shirt-${randomUUID().slice(0, 8)}`;
const catalogPath = '/api/admin/vendors/scalablepress/catalog';
const redSku = 'red::sml';
const blueSku = 'blue::sml';
const unitLines: Array<{ id: string; color: string; size: string; quantity: number }> = [];
const supplierPosts: string[] = [];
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
    if (url.pathname === '/v2/design') {
      expect(init?.body).toBeInstanceOf(FormData);
      const form = init!.body as FormData;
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
        properties: { dtg: true },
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
