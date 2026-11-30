import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { keyUnder, type ObjectStorage } from '../src/storage/object-storage';
import { harness } from './support/harness';

/**
 * Print-on-demand personalization end to end: staff load a Gooten product's
 * print area and turn personalization on; a guest uploads a print file and a
 * preview, saves a design, carts it, checks out; the design's print file is
 * what Gooten receives. Gooten is scripted (no network).
 */
class MemoryStorage implements ObjectStorage {
  readonly provider = 'memory';
  readonly objects = new Map<string, Buffer>();
  async put(key: string, body: Buffer) {
    this.objects.set(key, body);
    return `https://img.test.local/${key}`;
  }
  async delete(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
  }
  keyOf(url: string) {
    return keyUnder(url, 'https://img.test.local');
  }
  urlFor(key: string) {
    return `https://img.test.local/${key}`;
  }
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
}

/** The smallest buffer image-size reads as a PNG of this size. */
function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.set([8, 6, 0, 0, 0], 16);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
}

const storage = new MemoryStorage();
const { app, prisma, fixtures, container } = harness({ storage });

const run = randomUUID().slice(0, 6);
const PRODUCT_ID = 800000 + Math.floor(Math.random() * 99999);
const SKU = `TShirt-Black-M-${run}`;
const PRINT_W = 3600;
const PRINT_H = 4800;

const calls: Array<{ method: string; path: string; body: any }> = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const realFetch = globalThis.fetch;
const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== 'api.print.io') return realFetch(input, init);
  const path = url.pathname.replace('/api/v/5/source/api/', '');
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method: init?.method ?? 'GET', path, body });
  if (path === 'products/') {
    return json({
      Products: [
        {
          Id: PRODUCT_ID,
          Name: `Custom Tee ${run}`,
          HasAvailableProductVariants: true,
          Images: [{ Url: 'https://cdn.gooten.test/tee.png' }],
          Categories: [{ Name: 'Apparel' }],
        },
      ],
    });
  }
  if (path === 'productvariants/') {
    return json({
      ProductVariants: [
        { Sku: SKU, PriceInfo: { Price: 12, CurrencyCode: 'USD' }, Options: [{ OptionId: 'a', ValueId: 'b', Name: 'Color', Value: 'Black' }] },
      ],
    });
  }
  if (path === 'producttemplates/') {
    return json({
      Options: [
        {
          Name: 'Single',
          DPI: 300,
          IsDefault: true,
          Spaces: [
            {
              Id: 'FRONT1',
              Index: 1,
              Layers: [
                { Id: 'L1', Type: 'Image', IncludeInPrint: true, X1: 0, X2: PRINT_W, Y1: 0, Y2: PRINT_H },
                { Id: 'L2', Type: 'Design', IncludeInPrint: false, X1: 0, X2: 10, Y1: 0, Y2: 10 },
              ],
            },
          ],
        },
      ],
    });
  }
  if (path === 'productpreview/') return json({ Images: [{ Url: `https://previews.gooten.test/${run}.jpg`, SpaceId: 'FRONT1' }], HadError: false });
  if (path === 'shippingprices/') {
    return json({ Result: [{ SKUs: [SKU], ShipOptions: [{ Id: 7, MethodType: 'Standard', Name: 'Standard', Price: { Price: 5, CurrencyCode: 'USD' } }] }] });
  }
  if (path === 'orders/' && init?.method === 'POST') return json({ Id: `GT-POD-${run}` });
  return json({ HadError: true, Errors: [{ ErrorMessage: 'unknown path' }] }, 404);
};

const as = (token: string) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url: string, body: object) => request(app).patch(url).set('Authorization', `Bearer ${token}`).send(body),
});
const upload = (file: Buffer) => request(app).post('/api/personalize/uploads').attach('file', file, 'f.png');

let admin: string;
let parentId: string;
let linkId: string;
let productId: string;

beforeAll(async () => {
  vi.stubGlobal('fetch', fakeFetch);
  admin = await fixtures.registerUser('ROLE_ADMIN');
  await prisma.integration.deleteMany({ where: { provider: 'GOOTEN' } });
  const conn = await as(admin).post('/api/admin/integrations', {
    provider: 'GOOTEN',
    name: 'Gooten',
    secrets: { RECIPE_ID: 'recipe-pod', PARTNER_BILLING_KEY: 'billing-pod' },
    settings: { testMode: true },
  });
  expect(conn.status).toBe(201);
  const subcategoryId = (await prisma.productCategory.findUniqueOrThrow({ where: { slug: 'clothing-men' } })).id;
  const imported = await as(admin).post(`/api/admin/vendors/gooten/catalog/${PRODUCT_ID}/import`, { subcategoryId, markupPercent: 100, status: 'ACTIVE' });
  expect(imported.status).toBe(201);
  parentId = imported.body.data.parentId;
  productId = (await prisma.product.findFirstOrThrow({ where: { parentId } })).id;
  linkId = (await prisma.vendorProductLink.findUniqueOrThrow({ where: { parentProductId: parentId } })).id;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.integration.deleteMany({ where: { provider: 'GOOTEN' } });
});

const BASE = '/api/admin/vendors/gooten';

describe('print-on-demand personalization', () => {
  it('is off until staff load the print area from Gooten and turn it on', async () => {
    expect((await request(app).get(`/api/personalize/products/${parentId}`)).body.data).toEqual({ enabled: false, parentProductId: parentId });
    // Turning it on needs a print area first.
    expect((await as(admin).patch(`${BASE}/products/${linkId}`, { customizable: true })).status).toBe(400);

    const loaded = await as(admin).post(`${BASE}/products/${linkId}/print-spec`, {});
    expect(loaded.status).toBe(200);
    expect(loaded.body.data).toMatchObject({ vendorSku: SKU, spaceId: 'FRONT1', width: PRINT_W, height: PRINT_H, dpi: 300 });
    expect(calls.find((c) => c.path === 'producttemplates/')).toBeTruthy();

    const bad = await as(admin).patch(`${BASE}/products/${linkId}`, { customizable: true, printSpec: { ...loaded.body.data, area: { x: 0.8, y: 0, w: 0.5, h: 0.5 } } });
    expect(bad.status).toBe(400);
    const saved = await as(admin).patch(`${BASE}/products/${linkId}`, { customizable: true, printSpec: loaded.body.data });
    expect(saved.status).toBe(200);

    const spec = await request(app).get(`/api/personalize/products/${parentId}`);
    expect(spec.body.data).toMatchObject({ enabled: true, printWidth: PRINT_W, printHeight: PRINT_H, dpi: 300, uploadsEnabled: true });
  });

  let designId: string;

  it('lets a guest save a design from uploaded print and preview files', async () => {
    const print = await upload(png(1800, 2400));
    const preview = await upload(png(1000, 1000));
    expect(print.status).toBe(201);
    expect(print.body.data).toMatchObject({ width: 1800, height: 2400, contentType: 'image/png' });

    // Not ours, or the wrong shape: refused.
    const foreign = await request(app)
      .post('/api/personalize/designs')
      .send({ parentProductId: parentId, printFileUrl: 'https://elsewhere.test/a.png', previewUrl: preview.body.data.url });
    expect(foreign.status).toBe(400);
    const square = await upload(png(2000, 2000));
    const wrongShape = await request(app)
      .post('/api/personalize/designs')
      .send({ parentProductId: parentId, printFileUrl: square.body.data.url, previewUrl: preview.body.data.url });
    expect(wrongShape.status).toBe(400);

    const res = await request(app)
      .post('/api/personalize/designs')
      .send({ parentProductId: parentId, printFileUrl: print.body.data.url, previewUrl: preview.body.data.url, placement: { scale: 0.8, x: 0, y: -0.1 } });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ printWidth: 1800, printHeight: 2400, lowResolution: false, previewUrl: preview.body.data.url });
    designId = res.body.data.id;

    // Gooten's own mockup arrives in the background.
    await vi.waitFor(async () => {
      const d = await request(app).get(`/api/personalize/designs/${designId}`);
      expect(d.body.data.vendorPreviewUrl).toBe(`https://previews.gooten.test/${run}.jpg`);
    });
    const previewCall = calls.find((c) => c.path === 'productpreview/')!;
    expect(previewCall.body).toMatchObject({ SKU, Template: 'Single', Images: [{ Image: { Url: print.body.data.url }, SpaceId: 'FRONT1' }] });
  });

  it('prices a personalized line apart from the plain one, and refuses a design for another product', async () => {
    const preview = await request(app)
      .post('/api/cart/preview')
      .send({ items: [{ productId, quantity: 1 }, { productId, quantity: 2, designId }] });
    expect(preview.status).toBe(200);
    expect(preview.body.data.items).toHaveLength(2);
    const personalized = preview.body.data.items.find((i: { designId: string | null }) => i.designId === designId);
    expect(personalized).toMatchObject({ quantity: 2, primaryImageUrl: `https://previews.gooten.test/${run}.jpg`, personalization: { designId } });

    const other = await fixtures.newActiveProduct(5, '9.00');
    const wrong = await request(app).post('/api/cart/preview').send({ items: [{ productId: other.id, quantity: 1, designId }] });
    expect(wrong.body.data.items).toHaveLength(0);
  });

  it('keeps the design on a signed-in cart line', async () => {
    const token = await fixtures.registerUser('ROLE_CUSTOMER');
    const shopper = as(token);
    // No standard artwork yet: only a personalized line can be printed.
    expect((await request(app).get(`/api/personalize/products/${parentId}`)).body.data.requiresDesign).toBe(true);
    const plain = await shopper.post('/api/cart/items', { productId, quantity: 1 });
    expect(plain.status).toBe(400);
    expect((await as(admin).patch(`${BASE}/products/${linkId}`, { printFileUrl: 'https://cdn.test.local/standard.png' })).status).toBe(200);
    expect((await request(app).get(`/api/personalize/products/${parentId}`)).body.data.requiresDesign).toBe(false);
    expect((await shopper.post('/api/cart/items', { productId, quantity: 1 })).status).toBe(200);
    const added = await shopper.post('/api/cart/items', { productId, quantity: 1, designId });
    expect(added.status).toBe(200);
    expect(added.body.data.items).toHaveLength(2);

    const other = await fixtures.newActiveProduct(5, '9.00');
    expect((await shopper.post('/api/cart/items', { productId: other.id, quantity: 1, designId })).status).toBe(400);

    const put = await request(app).put(`/api/cart/items/${productId}?designId=${designId}`).set('Authorization', `Bearer ${token}`).send({ quantity: 3 });
    expect(put.status).toBe(200);
    const lines = put.body.data.items.map((i: { designId: string | null; quantity: number }) => [i.designId, i.quantity]);
    expect(lines).toEqual(expect.arrayContaining([[null, 1], [designId, 3]]));

    const del = await request(app).delete(`/api/cart/items/${productId}?designId=${designId}`).set('Authorization', `Bearer ${token}`);
    expect(del.status).toBe(200);
    expect((await shopper.get('/api/cart')).body.data.items.map((i: { designId: string | null }) => i.designId)).toEqual([null]);
  });

  it('carries the design into the order and sends its print file to Gooten', async () => {
    const res = await request(app)
      .post('/api/checkout/guest')
      .set('Idempotency-Key', `pod-${run}`)
      .send({
        email: `pod-${run}@test.local`,
        shippingAddress: { recipientName: 'Ada Lovelace', phone: '+1 503 555 0100', addressLine1: '12 Market St', city: 'Portland', state: 'OR', postalCode: '97214' },
        items: [{ productId, quantity: 2, designId }],
      });
    expect(res.status).toBe(201);
    const item = res.body.data.order.items[0];
    expect(item).toMatchObject({ designId, imageUrl: `https://previews.gooten.test/${run}.jpg`, quantity: 2 });

    const order = await prisma.order.update({ where: { orderNumber: res.body.data.order.orderNumber }, data: { status: 'PAID', paymentStatus: 'SUCCEEDED' } });
    // No product-wide print file is needed: the shopper's design is the artwork.
    const sent = await as(admin).post(`${BASE}/orders/${order.id}/submit`, { shipMethod: 'STANDARD' });
    expect(sent.status).toBe(201);
    const design = await prisma.podDesign.findUniqueOrThrow({ where: { id: designId } });
    const call = calls.filter((c) => c.path === 'orders/' && c.method === 'POST').at(-1)!;
    expect(call.body.Items).toEqual([
      expect.objectContaining({ SKU, Quantity: 2, Images: [{ Url: design.printFileUrl, Index: 0, SpaceId: 'FRONT1' }] }),
    ]);
  });

  it('keeps design files out of the orphan-image cleanup', async () => {
    await prisma.imageUpload.updateMany({ data: { createdAt: new Date('2020-01-01') } });
    const design = await prisma.podDesign.findUniqueOrThrow({ where: { id: designId } });
    const { storageKeys } = await container.imageUploads.cleanup({ dryRun: true, limit: 5000 });
    const keyOf = (url: string) => storage.keyOf(url)!;
    expect(storageKeys).not.toContain(keyOf(design.printFileUrl));
    expect(storageKeys).not.toContain(keyOf(design.previewUrl));
  });
});
