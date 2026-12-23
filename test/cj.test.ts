import { createHmac, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cjRound } from '../src/vendor/cj/cj.job';
import { groupByWarehouse, htmlToText, priceOf, toCategories, toListings, toProduct, toShipOptions, toUsStock } from '../src/vendor/cj/cj.mapper';
import { parseCjJson } from '../src/vendor/cj/cj.client';
import { validSignature } from '../src/vendor/cj/cj.webhook';
import { Prisma } from '@prisma/client';
import { accountShopping } from './support/account-shopping';
import { CjMock } from './support/cj-mock';
import { harness } from './support/harness';

/** CJdropshipping over HTTP against a mock of its documented API: no network, no CJ account. */
const h = harness({ env: { VENDOR_API_TIMEOUT_MS: '300' } });
const { app, prisma, container, fixtures } = h;
const shop = accountShopping(h);
const run = randomUUID().slice(0, 6);
const mock = new CjMock({ apiKey: `cj-key-${run}-secret`, prefix: run });
const HOST = 'developers.cjdropshipping.com';
const BASE = '/api/admin/vendors/cj';

const realFetch = globalThis.fetch;
const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== HOST) return realFetch(input, init);
  const token = new Headers(init?.headers).get('CJ-Access-Token');
  const a = mock.handle(init?.method ?? 'GET', url.pathname.replace('/api2.0/v1/', ''), url.searchParams, init?.body ? JSON.parse(String(init.body)) : undefined, token);
  if (a === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  return new Response(a.raw ?? JSON.stringify(a.json), { status: a.status });
};

const as = (token: string) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url: string, body: object = {}) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url: string, body: object) => request(app).patch(url).set('Authorization', `Bearer ${token}`).send(body),
});
const count = (path: string) => mock.calls.filter((c) => c.path === path).length;
const last = (path: string) => mock.calls.filter((c) => c.path === path).at(-1)!;
const settings = (s: object) => as(admin).patch('/api/admin/integrations/cj-dropshipping', { settings: s });

let admin: string;
let catalog: string;
let subcategoryId: string;

beforeAll(async () => {
  vi.stubGlobal('fetch', fakeFetch);
  admin = await fixtures.registerUser('ROLE_ADMIN');
  catalog = await fixtures.registerUser('ROLE_CATALOG');
  subcategoryId = (await prisma.productCategory.findUniqueOrThrow({ where: { slug: 'home-kitchen-kitchen' } })).id;
  await prisma.integration.deleteMany({ where: { provider: 'CJ_DROPSHIPPING' } });
});
beforeEach(() => {
  mock.script.length = 0;
});
afterAll(async () => {
  await prisma.integration.deleteMany({ where: { provider: 'CJ_DROPSHIPPING' } });
  vi.unstubAllGlobals();
});

describe('CJ answers', () => {
  it('reads US stock only, telling CJ’s own units from supplier-held ones', () => {
    const stock = toUsStock({ variantInventories: [{ vid: 'a', inventory: [{ countryCode: 'US', cjInventory: 3, totalInventory: '10' }, { countryCode: 'CN', cjInventory: 99, totalInventory: 99 }] }, { vid: 'b', inventory: null }] });
    expect(stock!.get('a')).toEqual({ cj: 3, total: 10 });
    expect(stock!.get('b')).toEqual({ cj: 0, total: 0 });
    expect(toUsStock({ inventories: [] })).toBeNull();
  });
  it('splits options only when names and values line up', () => {
    const of = (productKeyEn: string, variantKey: string) => {
      const [v] = toProduct({ pid: 'p', productKeyEn, variants: [{ vid: 'v', variantKey }] }).variants;
      return [v.color, v.size, v.name];
    };
    expect(of('Color-Size', 'Black-XL')).toEqual(['Black', 'XL', 'Black-XL']);
    expect(of('Color', 'Navy-Blue')).toEqual(['Navy-Blue', null, 'Navy-Blue']);
    expect(of('Color-Size', 'Navy-Blue-XL')).toEqual([null, null, 'Navy-Blue-XL']);
  });
  it('turns HTML into text and drops scripts', () => {
    expect(htmlToText('<p>A &amp; B</p><script>x()</script><li>one<br/>two</li>')).toBe('A & B\none\ntwo');
  });
  it('keeps 19-digit ids exact', () => {
    expect(parseCjJson('{"openId":1234567890123456789,"n":12}')).toEqual({ openId: '1234567890123456789', n: 12 });
  });
  it('keeps pet shoes and luggage out of Footwear, and shows price ranges one way', () => {
    const tree = (a: string, b: string, categoryName: string) => ({ categoryFirstName: a, categoryFirstList: [{ categorySecondName: b, categorySecondList: [{ categoryId: '1', categoryName }] }] });
    const of = (a: string, b: string, c: string) => toCategories([tree(a, b, c)])[0].targets;
    expect(of('Bags & Shoes', "Men's Shoes", 'Boots')).toEqual(['FOOTWEAR']);
    expect(of('Bags & Shoes', "Men's Luggage & Bags", 'Wallets')).toEqual([]);
    expect(of('Pet Supplies', 'Pet Apparels', 'Pet Shoes & Socks')).toEqual(['PET_CARE']);
    const price = (sellPrice: string) => toListings({ content: [{ productList: [{ id: '1', nameEn: 'x', sellPrice }] }] }).products[0].price;
    expect([price('2.86 -- 3.35'), price('6-8.49'), price('3.05')]).toEqual(['2.86 – 3.35', '6 – 8.49', '3.05']);
  });
  it('groups lines by the warehouse that holds them', () => {
    const line = (vid: string, quantity = 1) => ({ vid, quantity });
    const stock = new Map([['a', new Map([['east', 5]])], ['b', new Map([['west', 5], ['east', 1]])], ['c', new Map([['west', 5]])]]);
    const of = (...lines: { vid: string; quantity: number }[]) => groupByWarehouse(lines, stock).map((g) => g.map((l) => l.vid).join(''));
    expect(of(line('a'), line('b'))).toEqual(['ab']);
    expect(of(line('a'), line('b', 2))).toEqual(['a', 'b']);
    expect(of(line('a'), line('b'), line('c'))).toEqual(['ab', 'c']);
    expect(of(line('b', 3), line('b', 3))).toEqual(['b', 'b']);
    expect(of(line('a'), line('x'), line('y'))).toEqual(['a', 'xy']);
  });
  it('finds the target departments in category names and orders shipping by price', () => {
    const cats = toCategories([{ categoryFirstName: 'Pet Supplies', categoryFirstList: [{ categorySecondName: 'Pet Toys', categorySecondList: [{ categoryId: '1', categoryName: 'Dog Toys' }] }] }]);
    expect(cats[0]).toMatchObject({ path: 'Pet Supplies › Pet Toys › Dog Toys', targets: ['PET_CARE'] });
    expect(toShipOptions([{ logisticName: 'A', logisticPrice: 9 }, { logisticName: 'B', logisticPrice: 4, totalPostageFee: 5 }]).map((o) => [o.name, o.price])).toEqual([['B', 5], ['A', 9]]);
  });
  it('marks up the goods and only passes shipping on when asked', () => {
    const p = (inc: boolean) => { const r = priceOf(10, 4, new Prisma.Decimal(50), inc); return [r.price.toFixed(2), r.cost.toFixed(2)]; };
    expect(p(false)).toEqual(['15.00', '14.00']);
    expect(p(true)).toEqual(['19.00', '14.00']);
  });
  it('checks signatures with the example from CJ’s documentation', () => {
    const body = Buffer.from('{"messageId":"123111","messageType":"INSERT","params":"123","type":"PRODUCT"}');
    expect(validSignature(body, 'AHxoGFMoS/4mZfJ5vFes5//Pz2QibFQhh3GlrTtnWpk=', '123')).toBe(true);
    expect(validSignature(body, 'AHxoGFMoS/4mZfJ5vFes5//Pz2QibFQhh3GlrTtnWpk=', '124')).toBe(false);
    expect(validSignature(body, undefined, '123')).toBe(false);
  });
});

describe('CJdropshipping integration', () => {
  const pid = (n: number) => mock.products[n].pid;
  let linkId: string;
  let parentId: string;
  const skus = (parent = parentId) => prisma.product.findMany({ where: { parentId: parent }, orderBy: { sku: 'asc' } });

  it('connects with a sealed key and shows a refused one', async () => {
    expect((await as(catalog).get(`${BASE}/catalog`)).status).toBe(409);
    const made = await as(admin).post('/api/admin/integrations', { provider: 'CJ_DROPSHIPPING', name: 'CJdropshipping', secrets: { API_KEY: 'wrong' }, settings: { qps: '6' } });
    expect(made.status).toBe(201);
    expect(made.body.data.settings).toMatchObject({ testMode: true, walletPayments: false, stockSource: 'cj', syncHours: '12' });
    const refused = await as(admin).post('/api/admin/integrations/cj-dropshipping/test');
    expect(refused.body.data).toMatchObject({ ok: false });
    expect(refused.body.data.message).toContain('APIkey is wrong');

    await as(admin).patch('/api/admin/integrations/cj-dropshipping', { secrets: { API_KEY: mock.apiKey } });
    expect((await as(admin).post('/api/admin/integrations/cj-dropshipping/test')).body.data.ok).toBe(true);
    const row = await prisma.integration.findUniqueOrThrow({ where: { slug: 'cj-dropshipping' } });
    expect(`${row.secrets}${row.session}`).not.toMatch(new RegExp(`${mock.apiKey}|${mock.accessToken}`));
    const view = JSON.stringify((await as(admin).get('/api/admin/integrations/cj-dropshipping')).body);
    expect(view).not.toContain(mock.accessToken);
    expect(view).not.toContain('session');
  });

  it('reuses its token, refreshes a refused one, and falls back to the key', async () => {
    const before = count('authentication/getAccessToken');
    expect((await as(catalog).get(`${BASE}/status`)).body.data).toMatchObject({ connection: { ok: true }, apiKeyConfigured: true, testMode: true });
    expect(count('authentication/getAccessToken')).toBe(before);

    mock.accessToken = 'expired-elsewhere';
    expect((await as(catalog).get(`${BASE}/status`)).body.data.connection.ok).toBe(true);
    expect(count('authentication/refreshAccessToken')).toBe(1);
    expect(count('authentication/getAccessToken')).toBe(before);

    mock.accessToken = mock.refreshToken = 'both-gone';
    expect((await as(catalog).get(`${BASE}/status`)).body.data.connection.ok).toBe(true);
    expect(count('authentication/getAccessToken')).toBe(before + 1);
  });

  it('retries when CJ says it is too fast, but not when the quota is gone', async () => {
    mock.script.push({ path: 'setting/get', answer: { status: 429, json: { code: 1600200, result: false, message: 'Too much request', pointsInfo: { remaining: 0 } } } });
    expect((await as(catalog).get(`${BASE}/status`)).body.data.connection.ok).toBe(true);
    const n = count('setting/get');
    mock.script.push({ path: 'setting/get', answer: { status: 429, json: { code: 429, result: false, message: 'Insufficient points', pointsInfo: { remaining: 0 } } } });
    expect((await as(catalog).get(`${BASE}/status`)).body.data.connection).toMatchObject({ ok: false, error: expect.stringContaining('quota') });
    expect(count('setting/get')).toBe(n + 1);
  });

  it('browses US stock by department, category and words', async () => {
    const cats = (await as(catalog).get(`${BASE}/categories`)).body.data;
    expect(cats.targets.map((t: { id: string }) => t.id)).toEqual(['FOOTWEAR', 'GIFTING', 'HOME_KITCHEN', 'BEAUTY', 'PET_CARE']);
    for (const t of cats.targets) expect(cats.categories.some((c: { targets: string[] }) => c.targets.includes(t.id))).toBe(true);
    const list = await as(catalog).get(`${BASE}/catalog`).query({ target: 'PET_CARE' });
    expect(list.body.data).toMatchObject({ total: 1, products: [{ id: pid(4), category: 'Dog Toys', importedParentId: null }] });
    expect(last('product/listV2').query.get('countryCode')).toBe('US');
    expect((await as(catalog).get(`${BASE}/catalog`).query({ page: 0 })).status).toBe(400);
    expect((await as(await fixtures.registerUser()).get(`${BASE}/catalog`)).status).toBe(403);
  });

  it('shows a product with US stock per variant and a shipping quote', async () => {
    const d = (await as(catalog).get(`${BASE}/catalog/${pid(0)}`)).body.data;
    expect(d.variants.map((v: any) => [v.color, v.size, v.available])).toEqual([['White', '38', 40], ['White', '39', 25], ['Black', '39', 0]]);
    expect(d.description).not.toMatch(/<|alert/);
    const q = await as(catalog).post(`${BASE}/catalog/${pid(0)}/shipping`, { vid: d.variants[0].vid, quantity: 2, zip: '97214' });
    expect(q.body.data.options.map((o: { name: string }) => o.name)).toEqual(['Mock USPS+', 'Mock FedEx 2Day']);
    expect(last('logistic/freightCalculate').body).toMatchObject({ startCountryCode: 'US', endCountryCode: 'US', zip: '97214' });
  });

  it('imports only variants in US stock, at cost plus markup, and never twice', async () => {
    const none = await as(catalog).post(`${BASE}/catalog/${pid(0)}/import`, { subcategoryId, markupPercent: 100, vids: [mock.products[0].variants[2].vid] });
    expect(none.status).toBe(400);
    const loss = await as(catalog).post(`${BASE}/catalog/${pid(0)}/import`, { subcategoryId, markupPercent: 5, status: 'ACTIVE' });
    expect(loss.status).toBe(400);

    const both = await Promise.all([0, 1].map(() => as(catalog).post(`${BASE}/catalog/${pid(0)}/import`, { subcategoryId, markupPercent: 100, status: 'ACTIVE' })));
    expect(both.map((r) => r.status).sort()).not.toEqual([201, 201]);
    parentId = both.find((r) => r.status === 201)!.body.data.parentId;
    expect(await prisma.vendorProductLink.count({ where: { vendorProductId: pid(0) } })).toBe(1);
    // 640 g → 3.50 + 1.60 = 5.10 shipping.
    expect((await skus()).map((s) => [s.stockQuantity, s.price.toFixed(2), s.cost?.toFixed(2), s.status, s.supplierId])).toEqual([
      [40, '22.40', '16.30', 'ACTIVE', 'CJ_DROPSHIPPING'],
      [25, '22.40', '16.30', 'ACTIVE', 'CJ_DROPSHIPPING'],
    ]);
    expect((await as(catalog).post(`${BASE}/catalog/${pid(0)}/import`, { subcategoryId, markupPercent: 100 })).status).toBe(409);
    const [link] = (await as(catalog).get(`${BASE}/products`)).body.data;
    expect(link).toMatchObject({ parentId, stock: 65, shipping: { price: 5.1, method: 'Mock USPS+', days: '2-5', included: false } });
    linkId = link.id;
    const page = await request(app).get(`/api/products/${(await skus())[0].id}`);
    expect(page.status).toBe(200);
  });

  it('can be imported again after deletion', async () => {
    const first = await as(catalog).post(`${BASE}/catalog/${pid(1)}/import`, { subcategoryId, markupPercent: 100 });
    await container.catalogAdmin.deleteProducts({ parentIds: [first.body.data.parentId] });
    expect((await as(catalog).post(`${BASE}/catalog/${pid(1)}/import`, { subcategoryId, markupPercent: 100, includeShipping: true })).status).toBe(201);
  });

  it('syncs stock less unsent sales, and reprices only prices it set', async () => {
    const [a, b] = await skus();
    const { userId } = await shop.shopper();
    await shop.newOrder(userId, [{ price: '22.40', qty: 3, product: a }], { status: 'PAID' });
    await prisma.product.update({ where: { id: b.id }, data: { price: 30 } });
    mock.products[0].variants[0].us = 10;
    mock.products[0].variants[0].price = 12;
    mock.products[0].variants[1].price = 12;
    const r = await as(catalog).post(`${BASE}/products/${linkId}/sync`);
    expect(r.body.data.changes).toEqual({ stock: 1, cost: 2, price: 1 });
    expect((await skus()).map((s) => [s.stockQuantity, s.price.toFixed(2), s.cost?.toFixed(2)])).toEqual([[7, '24.00', '17.10'], [25, '30.00', '17.10']]);
    const move = await prisma.stockMovement.findFirstOrThrow({ where: { productId: a.id, actor: 'SYSTEM:cj-sync' } });
    expect(move).toMatchObject({ delta: -33, quantityAfter: 7 });
    expect((await as(catalog).post(`${BASE}/products/${linkId}/sync`)).body.data.changes).toEqual({ stock: 0, cost: 0, price: 0 });
  });

  it('keeps our stock when CJ fails, and clears it when CJ drops the product', async () => {
    mock.script.push({ path: 'product/query', answer: { json: { code: 1600300, result: false, message: 'Param error' } } });
    expect((await as(catalog).post(`${BASE}/products/${linkId}/sync`)).status).toBe(502);
    expect((await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: linkId } })).syncError).toContain('Param error');
    expect((await skus())[1].stockQuantity).toBe(25);

    mock.products[0].status = '2';
    expect((await as(catalog).post(`${BASE}/products/${linkId}/sync`)).body.data.gone).toBe(true);
    expect((await skus()).map((s) => s.stockQuantity)).toEqual([0, 0]);
    mock.products[0].status = '3';
    await as(catalog).post(`${BASE}/products/${linkId}/sync`);
    expect((await skus()).map((s) => s.stockQuantity)).toEqual([7, 25]);
  });

  it('asks for the shipping price again after a week, and prices the cost with it', async () => {
    const quotes = count('logistic/freightCalculate');
    mock.baseShipping = 4.5;
    await as(catalog).post(`${BASE}/products/${linkId}/sync`);
    expect(count('logistic/freightCalculate')).toBe(quotes);
    const link = await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: linkId } });
    await prisma.vendorProductLink.update({ where: { id: linkId }, data: { syncState: { ...(link.syncState as object), quotedAt: '2026-01-01T00:00:00Z' } } });
    await as(catalog).post(`${BASE}/products/${linkId}/sync`);
    expect((await skus()).map((s) => [s.price.toFixed(2), s.cost?.toFixed(2)])).toEqual([['24.00', '18.10'], ['30.00', '18.10']]);
    mock.baseShipping = 3.5;
  });

  it('syncs what is due on schedule, and not when switched off', async () => {
    await prisma.vendorProductLink.updateMany({ where: { vendor: 'CJ_DROPSHIPPING' }, data: { syncedAt: null } });
    await settings({ syncHours: 'off' });
    expect((await cjRound(container)).products).toBeNull();
    await settings({ syncHours: '6' });
    expect((await cjRound(container)).products).toMatchObject({ failed: 0, remaining: 0 });
    const calls = count('product/query');
    await cjRound(container);
    expect(count('product/query')).toBe(calls);
    // By hand: everything, once per run, however recent.
    const all = (await as(catalog).post(`${BASE}/sync`)).body.data;
    expect(all).toMatchObject({ synced: 2, failed: 0, remaining: 0 });
    expect((await as(catalog).post(`${BASE}/sync`, { before: all.before })).body.data).toMatchObject({ synced: 0, remaining: 0 });
  });

  // ── Orders ────────────────────────────────────────────────────────────────

  const paidOrder = async (qty = 2, extra: Parameters<typeof shop.newOrder>[1] = []) => {
    const { userId } = await shop.shopper();
    return shop.newOrder(userId, [{ price: '24.00', qty, product: (await skus())[0] }, ...extra], { status: 'PAID' });
  };
  const submit = (orderId: string, body: object = {}) => as(admin).post(`${BASE}/orders/${orderId}/submit`, body);

  it('sells through the cart and checkout, down to the last unit', async () => {
    const [sku] = await skus();
    const buyer = await shop.shopper();
    expect((await buyer.post('/api/cart/items', { productId: sku.id, quantity: 8 })).status).toBeGreaterThanOrEqual(400);
    const added = await buyer.post('/api/cart/items', { productId: sku.id, quantity: 1 });
    expect([200, 201]).toContain(added.status);
    const address = await fixtures.newAddress(buyer.userId);
    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${buyer.token}`).set('Idempotency-Key', randomUUID()).send({ addressId: address.id, shippingMethod: 'STANDARD' });
    expect(res.status, res.text).toBe(201);
    expect(await fixtures.stockOf(sku.id)).toBe(6);
  });

  it('creates one sandbox order however often it is sent, then pays it by simulation', async () => {
    const order = await paidOrder();
    expect((await as(catalog).post(`${BASE}/orders/${order.id}/submit`)).status).toBe(403);
    const quoted = (await as(admin).get(`${BASE}/orders/${order.id}/shipping`)).body.data.parcels;
    expect(quoted).toHaveLength(1);
    expect(quoted[0].options).toHaveLength(2);
    const n = mock.orders.size;
    const all = await Promise.all([1, 2, 3].map(() => submit(order.id)));
    expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(mock.orders.size).toBe(n + 1);
    expect(last('shopping/order/createOrderV2').body).toMatchObject({
      orderNumber: `SANDBOX-${order.orderNumber}`, isSandbox: 1, payType: 3, fromCountryCode: 'US', shippingCountryCode: 'US', shippingZip: '97214',
      shippingProvince: 'OR', logisticName: 'Mock USPS+', products: [{ vid: mock.products[0].variants[0].vid, quantity: 2 }],
    });
    const sent = all.find((r) => r.status === 201)!.body.data[0];
    const paid = await as(admin).post(`${BASE}/submissions/${sent.id}/pay`);
    expect(paid.status, paid.text).toBe(200);
    expect(paid.body.data.status).toBe('PENDING');
    expect(count('shopping/sandbox/simulatePay')).toBe(1);
    expect(count('shopping/pay/payBalanceV2')).toBe(0);
    expect((await as(admin).post(`${BASE}/submissions/${sent.id}/pay`)).status).toBe(409);
    // A sandbox order never ships ours by itself.
    Object.assign([...mock.orders.values()].at(-1)!, { status: 'SHIPPED', track: 'SANDBOX1' });
    expect((await as(admin).post(`${BASE}/submissions/${sent.id}/refresh`)).body.data).toMatchObject({ status: 'SHIPPED', trackingNumber: 'SANDBOX1' });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PAID');
    await as(admin).post(`${BASE}/submissions/${sent.id}/shipment`);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('SHIPPED');
  });

  it('moves an order off a method whose warehouse has no stock, and shows CJ’s reason when none has', async () => {
    mock.unstocked.add('Mock USPS+');
    const sent = (await submit((await paidOrder(1)).id)).body.data[0];
    expect(sent).toMatchObject({ shipMethod: 'Mock FedEx 2Day', orderAmount: expect.any(Number) });
    expect(sent.notes[0]).toContain('without stock');
    expect((await as(admin).post(`${BASE}/submissions/${sent.id}/pay`)).status).toBe(200);
    mock.unstocked.add('Mock FedEx 2Day');
    const stuck = (await submit((await paidOrder(1)).id)).body.data[0];
    expect((await as(admin).post(`${BASE}/submissions/${stuck.id}/pay`)).body.message).toContain('Insufficient inventory');
    mock.unstocked.clear();
  });

  it('after an unclear answer sends the same order number and gets the same order', async () => {
    const order = await paidOrder(1);
    mock.script.push({ path: 'shopping/order/createOrderV2', answer: 'after-timeout' });
    const n = mock.orders.size;
    expect((await submit(order.id)).status).toBe(502);
    expect(await prisma.vendorOrder.findFirstOrThrow({ where: { orderId: order.id } })).toMatchObject({ status: 'UNKNOWN', vendorOrderId: null });
    const again = await submit(order.id);
    expect(again.status).toBe(201);
    expect(mock.orders.size).toBe(n + 1);
    expect(await prisma.vendorOrder.count({ where: { orderId: order.id } })).toBe(1);
  });

  it('records a refusal, then allows another try; a deleted CJ order gets a new number', async () => {
    const order = await paidOrder(1);
    mock.script.push({ path: 'shopping/order/createOrderV2', answer: { json: { code: 1603000, result: false, message: 'Order create fail' } } });
    expect((await submit(order.id)).status).toBe(502);
    const sent = await submit(order.id);
    expect(sent.status).toBe(201);
    expect((await as(admin).post(`${BASE}/submissions/${sent.body.data[0].id}/cancel`)).body.data.status).toBe('CANCELLED');
    expect((await submit(order.id)).status).toBe(201);
    expect(last('shopping/order/createOrderV2').body.orderNumber).toBe(`SANDBOX-${order.orderNumber}-R2`);
  });

  it('refuses unpaid orders, foreign addresses and unknown methods', async () => {
    const { userId } = await shop.shopper();
    const unpaid = await shop.newOrder(userId, [{ price: '24.00', qty: 1, product: (await skus())[0] }], { status: 'PENDING_PAYMENT' });
    expect((await submit(unpaid.id)).status).toBe(409);
    const abroad = await paidOrder(1);
    await prisma.order.update({ where: { id: abroad.id }, data: { shipCountry: 'Canada' } });
    expect((await submit(abroad.id)).status).toBe(409);
    expect((await submit((await paidOrder(1)).id, { shipMethod: 'Teleport' })).body.message).toContain('Mock USPS+');
  });

  it('pays live orders only when allowed, at the quoted amount, once', async () => {
    await settings({ testMode: false });
    const order = await paidOrder(1);
    const sent = (await submit(order.id)).body.data[0];
    const pay = () => as(admin).post(`${BASE}/submissions/${sent.id}/pay`);
    expect(last('shopping/order/createOrderV2').body).toMatchObject({ isSandbox: 0, orderNumber: order.orderNumber });
    expect((await pay()).body.message).toContain('turned off');
    await settings({ walletPayments: true });

    const cj = mock.orders.get(order.orderNumber)!;
    cj.amount += 3;
    expect((await pay()).body.message).toContain('nothing was paid');
    cj.amount -= 3;
    mock.balance = 1;
    expect((await pay()).body.message).toContain('balance');
    mock.balance = 500;

    // The payment goes through but its answer is lost: no second attempt until CJ has been asked.
    mock.script.push({ path: 'shopping/pay/payBalanceV2', answer: 'after-timeout' });
    expect((await pay()).status).toBe(502);
    expect((await pay()).status).toBe(409);
    expect((await as(admin).post(`${BASE}/submissions/${sent.id}/refresh`)).body.data.status).toBe('PENDING');
    expect((await pay()).status).toBe(409);
    expect(mock.balance).toBeCloseTo(500 - cj.amount, 2);
  });

  it('ships and delivers a live order from CJ’s tracking, but not one with other suppliers’ items', async () => {
    const mixed = await paidOrder(1, [{ price: '5.00', qty: 1 }]);
    const order = await paidOrder(1);
    for (const o of [mixed, order]) {
      const sent = (await submit(o.id)).body.data[0];
      Object.assign(mock.orders.get(o.orderNumber)!, { status: 'SHIPPED', track: `9400${o.orderNumber.slice(3)}` });
      await as(admin).post(`${BASE}/submissions/${sent.id}/refresh`);
    }
    expect((await prisma.order.findUniqueOrThrow({ where: { id: mixed.id } })).status).toBe('PAID');
    const shipped = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { shipments: true } });
    expect(shipped.status).toBe('SHIPPED');
    expect(shipped.shipments).toHaveLength(1);

    mock.orders.get(order.orderNumber)!.status = 'DELIVERED';
    await prisma.vendorOrder.updateMany({ where: { orderId: order.id }, data: { syncedAt: null } });
    expect((await cjRound(container)).orders).toBeGreaterThanOrEqual(1);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('DELIVERED');
  });

  it('sends items from different warehouses as parcels, and ships the order once all have tracking', async () => {
    // Live mode, set by the tests above. The gift box lies in another warehouse than the shoes.
    const gift = await prisma.vendorProductLink.findFirstOrThrow({ where: { vendorProductId: pid(1), parent: { deleted: false } }, include: { parent: { include: { variants: true } } } });
    const order = await paidOrder(1, [{ price: '9.00', qty: 1, product: gift.parent.variants[0] }]);
    expect((await as(admin).get(`${BASE}/orders/${order.id}/shipping`)).body.data.parcels.map((p: any) => p.items.length)).toEqual([1, 1]);

    // The second parcel is refused: the first stands, and only the second is sent again.
    const n = mock.orders.size;
    const create = 'shopping/order/createOrderV2';
    const realHandle = mock.handle.bind(mock);
    let refused = false;
    mock.handle = (method, path, query, body, token) => {
      if (path === create && body.orderNumber.endsWith('-P2') && !refused) {
        refused = true;
        return { status: 200, json: { code: 1603000, result: false, message: 'Order create fail' } };
      }
      return realHandle(method, path, query, body, token);
    };
    expect((await submit(order.id)).status).toBe(502);
    const row = async () => (await as(admin).get(`${BASE}/orders`)).body.data.find((o: { orderId: string }) => o.orderId === order.id);
    expect(await row()).toMatchObject({ unsent: true, submissions: [{ parcel: 1, status: 'CREATED' }] });
    const again = await submit(order.id);
    mock.handle = realHandle;
    expect(again.body.data).toHaveLength(1);
    expect(mock.orders.size).toBe(n + 2);
    expect((await submit(order.id)).status).toBe(409);
    const { unsent, submissions } = await row();
    expect([unsent, submissions.map((x: any) => x.parcel)]).toEqual([false, [1, 2]]);
    for (const x of submissions) expect((await as(admin).post(`${BASE}/submissions/${x.id}/pay`)).status).toBe(200);

    const move = async (i: number, status: string) => {
      const number = `${order.orderNumber}${i ? '-P2' : ''}`;
      Object.assign(mock.orders.get(number)!, { status, track: `PARCEL${i}${order.orderNumber.slice(3)}` });
      await as(admin).post(`${BASE}/submissions/${submissions[i].id}/refresh`);
      return prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { shipments: true } });
    };
    expect((await move(0, 'SHIPPED')).status).toBe('PAID');
    const shipped = await move(1, 'SHIPPED');
    expect([shipped.status, shipped.shipments.length]).toEqual(['SHIPPED', 2]);
    expect((await move(0, 'DELIVERED')).status).toBe('SHIPPED');
    const done = await move(1, 'DELIVERED');
    expect([done.status, done.shipments.length]).toEqual(['DELIVERED', 2]);
  });

  // ── Webhooks ──────────────────────────────────────────────────────────────

  const push = (message: object, key = mock.openId) => {
    const body = JSON.stringify(message);
    return request(app).post('/api/webhooks/cj').set('Content-Type', 'application/json').set('sign', createHmac('sha256', key).update(body).digest('base64')).send(body);
  };

  it('takes signed pushes once and never moves an order back', async () => {
    const stock = { messageId: `m1-${run}`, type: 'STOCK', messageType: 'REDUCE', params: { [mock.products[0].variants[0].vid]: [] } };
    expect((await push(stock, 'forged')).status).toBe(401);
    expect((await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: linkId } })).syncedAt).not.toBeNull();
    expect((await push(stock)).status).toBe(200);
    expect((await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: linkId } })).syncedAt).toBeNull();
    await as(catalog).post(`${BASE}/products/${linkId}/sync`);
    expect((await push(stock)).status).toBe(200);
    expect((await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: linkId } })).syncedAt).not.toBeNull();

    const order = await paidOrder(1);
    const sent = (await submit(order.id)).body.data[0];
    const orderPush = (n: number, orderStatus: string) => push({ messageId: `o${n}-${run}`, type: 'ORDER', messageType: 'UPDATE', params: { cjOrderId: sent.vendorOrderId, orderStatus, trackNumber: orderStatus === 'SHIPPED' ? 'PUSHED1' : null } });
    await orderPush(1, 'SHIPPED');
    await orderPush(2, 'UNSHIPPED');
    expect((await prisma.vendorOrder.findUniqueOrThrow({ where: { id: sent.id } })).status).toBe('SHIPPED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('SHIPPED');
    await push({ messageId: `l1-${run}`, type: 'LOGISTIC', messageType: 'UPDATE', params: { orderId: 'another-cj-id', storeOrderNumbers: [order.orderNumber], trackingNumber: 'PUSHED1', trackingStatus: 12 } });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('DELIVERED');
    expect((await push({ messageId: `t-${run}`, type: 'PRODUCT', params: '123' })).status).toBe(200);
  });

  it('registers only a public https callback', async () => {
    expect((await as(admin).post(`${BASE}/webhooks`, { enabled: true, callbackUrl: 'http://localhost:8080/x' })).status).toBe(400);
    expect((await as(admin).post(`${BASE}/webhooks`, { enabled: true, callbackUrl: 'https://api.example.com/api/webhooks/cj' })).status).toBe(200);
    expect(last('webhook/set').body.stock).toEqual({ type: 'ENABLE', callbackUrls: ['https://api.example.com/api/webhooks/cj'] });
  });
});
