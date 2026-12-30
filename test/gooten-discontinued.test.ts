import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deactivateVendor, openVendorOrders, restoreVendor } from '../src/vendor/deactivate-vendor';
import { discontinuedVendors } from '../src/vendor/discontinued';
import { accountShopping } from './support/account-shopping';
import { harness } from './support/harness';

/**
 * Gooten is discontinued: nothing of theirs can be seen, bought, activated or
 * sent, whatever the product's status; history stays; other suppliers don't
 * notice. No Gooten credentials exist here, and any call to its API fails the test.
 */
const h = harness();
const { app, prisma, fixtures, container } = h;
const shop = accountShopping(h);
const run = randomUUID().slice(0, 6);

const gootenCalls: string[] = [];
const realFetch = globalThis.fetch;
const as = (token: string) => {
  const auth = { Authorization: `Bearer ${token}` };
  return {
    get: (url: string) => request(app).get(url).set(auth),
    post: (url: string, body: object = {}) => request(app).post(url).set(auth).send(body),
    patch: (url: string, body: object) => request(app).patch(url).set(auth).send(body),
    file: (url: string, csv: string) => request(app).post(url).set(auth).attach('file', Buffer.from(csv), 'c.csv'),
  };
};

/** An ACTIVE product of one supplier; `link: false` leaves only the supplier id, `supplier: false` only the vendor link. */
async function productOf(vendor: string | null, { link = true, supplier = true, status = 'ACTIVE' } = {}) {
  const p = await fixtures.newActiveProduct(50, '20.00');
  const slug = `item-${randomUUID()}`;
  await prisma.parentProduct.update({ where: { id: p.parentId }, data: { name: `Item ${run} ${slug}` } });
  if (vendor && link) {
    await prisma.vendorProductLink.create({
      data: {
        vendor, vendorProductId: randomUUID().slice(0, 30), vendorName: 'Item', parentProductId: p.parentId, markupPercent: 50,
        skuMap: { [p.sku]: 'V-1' }, printFileUrl: 'https://cdn.test.local/art.png',
      },
    });
  }
  return prisma.product.update({ where: { id: p.id }, data: { supplierId: supplier ? vendor : null, status, urlSlug: slug, cost: 5 } });
}
type P = Awaited<ReturnType<typeof productOf>>;

let admin: string;
let gooten: P[];
let draft: P;
let others: P[];
const statusOf = async (p: P) => (await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).status;
const guestCheckout = (items: object[]) =>
  request(app).post('/api/checkout/guest').set('Idempotency-Key', randomUUID()).send({
    email: `g-${randomUUID()}@test.local`,
    shippingAddress: { recipientName: 'Ada Lovelace', phone: '+1 503 555 0100', addressLine1: '12 Market St', city: 'Portland', state: 'OR', postalCode: '97214' },
    items,
  });

beforeAll(async () => {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.hostname !== 'api.print.io') return realFetch(input, init);
    gootenCalls.push(url.pathname);
    return new Response('{}');
  });
  admin = await fixtures.registerUser('ROLE_ADMIN');
  await prisma.integration.deleteMany({ where: { provider: 'GOOTEN' } });
  gooten = [await productOf('GOOTEN'), await productOf('GOOTEN', { link: false }), await productOf('GOOTEN', { supplier: false })];
  draft = await productOf('GOOTEN', { status: 'DRAFT' });
  others = [await productOf('SCALABLE_PRESS'), await productOf('CJ_DROPSHIPPING'), await productOf(null)];
});
afterAll(async () => {
  vi.unstubAllGlobals();
  // The database is shared: the CJ tests count every CJ product.
  await prisma.vendorProductLink.deleteMany({ where: { parentProductId: { in: [...gooten, draft, ...others].map((p) => p.parentId) } } });
  await prisma.integration.deleteMany({ where: { provider: 'GOOTEN' } });
});

/** Runs twice: on products still ACTIVE (code deployed, script not run yet), then on INACTIVE ones. */
const offSale = () => {
  it('keeps them out of listings, search, recommendations and their own page', async () => {
    const live = new Set((await container.storefront.loadCatalog()).map((x) => x.parentId));
    expect(gooten.map((p) => live.has(p.parentId))).toEqual([false, false, false]);
    expect(others.map((p) => live.has(p.parentId))).toEqual([true, true, true]);

    const all = await request(app).get('/api/products').query({ size: 100, sort: 'createdAt,desc' });
    const listed = all.body.data.content.map((x: { id: string }) => x.id);
    for (const p of gooten) {
      expect(listed).not.toContain(p.id);
      expect((await request(app).get(`/api/products/${p.id}`)).status).toBe(404);
      expect((await request(app).get(`/api/products/slug/${p.urlSlug}`)).status).toBe(404);
    }
    for (const p of others) {
      expect(listed).toContain(p.id);
      expect((await request(app).get(`/api/products/${p.id}`)).status).toBe(200);
    }
    // Staff still open them.
    expect((await as(admin).get(`/api/products/${gooten[0]!.id}`)).status).toBe(200);
  });

  it('refuses them in carts, saved items and checkout, and still sells the rest', async () => {
    const { token, userId } = await shop.shopper();
    const items = [...gooten, ...others].map((p) => ({ productId: p.id, quantity: 1 }));
    const preview = (await request(app).post('/api/cart/preview').send({ items })).body.data;
    expect(preview.items.map((i: { available: boolean }) => i.available)).toEqual([false, false, false, true, true, true]);
    expect(Number(preview.totalPrice)).toBe(60);

    for (const p of gooten) {
      expect((await as(token).post('/api/cart/items', { productId: p.id, quantity: 1 })).status).toBe(400);
      expect((await as(token).post('/api/users/me/saved-items', { productId: p.id })).status).toBe(404);
      expect((await guestCheckout([{ productId: p.id, quantity: 1 }])).status).toBe(409);
    }
    expect((await as(token).post('/api/users/me/saved-items', { productId: others[0]!.id })).status).toBe(201);
    // A line added before Gooten was dropped: shown as unavailable, and checkout stops until it is removed.
    const cart = (await as(token).post('/api/cart/items', { productId: others[2]!.id, quantity: 1 })).body.data;
    await prisma.cartItem.create({ data: { cartId: cart.cartId, productId: gooten[0]!.id, quantity: 1 } });
    const seen = (await as(token).get('/api/cart')).body.data;
    expect(seen.items.find((i: { productId: string }) => i.productId === gooten[0]!.id)).toMatchObject({ available: false, lineTotal: 0 });
    const address = await fixtures.newAddress(userId);
    const buy = () => request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', randomUUID()).send({ addressId: address.id });
    expect((await buy()).status).toBe(409);
    expect((await request(app).delete(`/api/cart/items/${gooten[0]!.id}`).set('Authorization', `Bearer ${token}`)).status).toBe(200);
    expect((await buy()).status).toBe(201);
    for (const p of others) expect((await guestCheckout([{ productId: p.id, quantity: 1 }])).status).toBe(201);
    expect(await fixtures.stockOf(gooten[0]!.id)).toBe(50);
  });
};

describe('Gooten discontinued: before its products are set inactive', offSale);

describe('Gooten discontinued: adapter', () => {
  it('works with no Gooten keys, and never calls Gooten when keys exist', async () => {
    const BASE = '/api/admin/vendors/gooten';
    const { userId } = await shop.shopper();
    const order = await shop.newOrder(userId, [{ price: '20.00', qty: 1, product: gooten[0]! }], { status: 'PAID' });
    const check = async () => {
      expect((await as(admin).get(`${BASE}/status`)).body.data.connection).toEqual({ ok: false, error: expect.stringContaining('discontinued') });
      expect((await as(admin).get(`${BASE}/catalog`)).status).toBe(409);
      expect((await as(admin).post(`${BASE}/catalog/1/import`, { subcategoryId: randomUUID(), markupPercent: 50, status: 'ACTIVE' })).status).toBe(409);
      const sent = await as(admin).post(`${BASE}/orders/${order.id}/submit`, { shipMethod: 'STANDARD' });
      expect([sent.status, sent.body.message]).toEqual([409, expect.stringContaining('discontinued')]);
      expect((await as(admin).get(`${BASE}/orders`)).body.data.map((o: { orderId: string }) => o.orderId)).toContain(order.id);
    };
    await check();
    expect((await as(admin).post('/api/admin/integrations', { provider: 'GOOTEN', name: 'Gooten', secrets: { RECIPE_ID: 'r' } })).status).toBe(409);
    // Keys saved earlier, now unreadable too: same answers.
    await prisma.integration.create({ data: { slug: 'gooten', name: 'Gooten', provider: 'GOOTEN', enabled: true, baseUrl: 'https://api.print.io/api/v/5/source/api', settings: {}, secrets: 'broken' } });
    await check();
    expect((await as(admin).get(`${BASE}/status`)).body.data.integration).toEqual({ slug: 'gooten', name: 'Gooten' });
    expect(gootenCalls).toEqual([]);
    expect(await prisma.vendorOrder.count({ where: { orderId: order.id } })).toBe(0);
  });
});

describe('Gooten discontinued: deactivation script', () => {
  const mine = () => [...gooten, draft];

  it('reports without changing anything, then sets them inactive once', async () => {
    const dry = await deactivateVendor(prisma, 'GOOTEN');
    expect(dry.applied).toBe(false);
    expect(dry.skusToChange).toBeGreaterThanOrEqual(4);
    expect(await Promise.all(mine().map(statusOf))).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE', 'DRAFT']);

    const done = await deactivateVendor(prisma, 'GOOTEN', true);
    expect(done).toEqual({ ...dry, applied: true });
    expect(await Promise.all(mine().map(statusOf))).toEqual(['INACTIVE', 'INACTIVE', 'INACTIVE', 'INACTIVE']);
    expect(await Promise.all(others.map(statusOf))).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);

    const events = () => prisma.auditEvent.count({ where: { action: 'vendor.deactivated' } });
    const logged = await events();
    expect(await deactivateVendor(prisma, 'GOOTEN', true)).toMatchObject({ products: done.products, skus: done.skus, productsToChange: 0, skusToChange: 0 });
    expect(await events()).toBe(logged);
    // Nothing but the status changed.
    expect(await prisma.product.findUniqueOrThrow({ where: { id: gooten[0]!.id } })).toMatchObject({
      deleted: false, sku: gooten[0]!.sku, supplierId: 'GOOTEN', stockQuantity: 50, urlSlug: gooten[0]!.urlSlug,
    });
    expect(await prisma.vendorProductLink.findUniqueOrThrow({ where: { parentProductId: gooten[0]!.parentId } })).toMatchObject({ printFileUrl: 'https://cdn.test.local/art.png' });
  });

  it('will not touch a vendor we still sell', async () => {
    await expect(deactivateVendor(prisma, 'CJ_DROPSHIPPING', true)).rejects.toThrow('not in discontinuedVendors');
  });

  it('cannot be undone from the admin pages or a spreadsheet, which still work for other suppliers', async () => {
    const [g, , , scalable] = [...gooten, ...others];
    expect((await as(admin).post('/api/admin/products/status', { parentIds: [g!.parentId], status: 'ACTIVE' })).status).toBe(400);
    expect((await as(admin).post('/api/admin/products/status', { parentIds: others.map((p) => p.parentId), status: 'ACTIVE' })).status).toBe(200);

    const update = await as(admin).file('/api/catalog/updates', `SKU_ID,Product_Status,Low_Stock_Threshold\n${g!.sku},ACTIVE,3\n${scalable!.sku},ACTIVE,3\n`);
    expect(update.body.data).toMatchObject({ updatedRows: 1, failedRows: 1, errors: [{ sku: g!.sku, reason: expect.stringContaining('no longer sell') }] });

    const staff = { staff: true };
    const row = (sku: string, supplier: string) => `${sku},Lamp ${run},home-kitchen,ACTIVE,10,1,https://cdn.test.local/a.png,${supplier}`;
    const head = 'SKU_ID,Product_Name,Category,Product_Status,Selling_Price,Inventory_Qty,Image_1_URL,Supplier_ID';
    const report = await container.catalogImport.importFile(
      { originalname: 'c.csv', buffer: Buffer.from([head, row(g!.sku, ''), row(`N1-${run}`, 'GOOTEN'), row(`N2-${run}`, 'CJ_DROPSHIPPING')].join('\n')) },
      randomUUID(), staff,
    );
    expect(report).toMatchObject({ failedRows: 2 });
    expect(await prisma.product.findUnique({ where: { sku: `N2-${run}` } })).toMatchObject({ status: 'ACTIVE' });
    expect(await statusOf(g!)).toBe('INACTIVE');
  });
});

describe('Gooten discontinued: after its products are set inactive', offSale);

describe('Gooten discontinued: history and rollback', () => {
  it('keeps past orders readable and lists the unshipped ones for review', async () => {
    const buyer = await shop.shopper();
    const line = { price: '20.00', qty: 2, product: gooten[0]! };
    const delivered = await shop.newOrder(buyer.userId, [line]);
    await shop.newOrder(buyer.userId, [{ price: '20.00', qty: 1, product: others[0]! }]);
    const paid = await shop.newOrder(buyer.userId, [line, { price: '20.00', qty: 1, product: others[1]! }], { status: 'PAID' });
    await prisma.vendorOrder.create({ data: { vendor: 'GOOTEN', orderId: paid.id, vendorOrderId: 'T1', status: 'SUBMITTED', testMode: true, shipMethod: 'STANDARD' } });

    for (const o of [delivered, paid]) {
      const seen = await buyer.get(`/api/orders/${o.id}`);
      expect(seen.status).toBe(200);
      expect(seen.body.data.items[0]).toMatchObject({ sku: gooten[0]!.sku, quantity: 2 });
    }
    expect((await as(admin).get(`/api/admin/orders/${paid.id}`)).status).toBe(200);
    expect((await buyer.get('/api/users/me/buy-again')).body.data.content.map((x: { productId: string }) => x.productId)).toEqual([others[0]!.id]);

    const open = await openVendorOrders(prisma, 'GOOTEN');
    expect(open.find((o) => o.orderNumber === paid.orderNumber)).toMatchObject({ status: 'PAID', units: 2, sent: 'test only', otherItems: true });
    expect(open.map((o) => o.orderNumber)).not.toContain(delivered.orderNumber);
  });

  it('puts every earlier status back once Gooten is off the list', async () => {
    await expect(restoreVendor(prisma, 'GOOTEN', true)).rejects.toThrow('remove it and deploy first');
    discontinuedVendors.delete('GOOTEN');
    try {
      expect((await restoreVendor(prisma, 'GOOTEN')).skusToChange).toBeGreaterThanOrEqual(4);
      await restoreVendor(prisma, 'GOOTEN', true);
      expect(await Promise.all([...gooten, draft].map(statusOf))).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE', 'DRAFT']);
      expect((await restoreVendor(prisma, 'GOOTEN', true)).skusToChange).toBe(0);
      expect((await request(app).get(`/api/products/${gooten[0]!.id}`)).status).toBe(200);
    } finally {
      discontinuedVendors.add('GOOTEN');
    }
  });
});
