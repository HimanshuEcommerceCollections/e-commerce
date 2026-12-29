import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { accountShopping } from './support/account-shopping';
import type { ObjectStorage } from '../src/storage/object-storage';
import { MemoryStorage, png } from './support/design-images';
import { harness } from './support/harness';

/**
 * What Gooten is asked to print, across representative products: a mug (one
 * size), a poster (two sizes with different shapes and spaces), a two-sided
 * tee, and a product without a print template. Gooten is scripted and its
 * print areas are invented: this proves our side, not Gooten's.
 */
const storage = new MemoryStorage();
const h = harness({ storage });
const { app, prisma, fixtures, container } = h;
const shop = accountShopping(h);
const run = randomUUID().slice(0, 6);
const BASE = '/api/admin/vendors/gooten';

const base = 700000 + Math.floor(Math.random() * 90000);
const MUG = { id: base, skus: [`Mug-11oz-${run}`] };
const POSTER = { id: base + 1, skus: [`Poster-8x10-${run}`, `Poster-12x36-${run}`] };
const TEE = { id: base + 2, skus: [`Tee-CFCB-${run}`] };
const CLOTH = { id: base + 3, skus: [`Cloth-${run}`] };
const PRODUCTS = [MUG, POSTER, TEE, CLOTH];

const space = (Id: string, w: number, height: number) => ({
  Id, Layers: [{ Id: `${Id}-L`, Type: 'Image', IncludeInPrint: true, X1: 0, X2: w, Y1: 0, Y2: height }],
});
const TEMPLATES: Record<string, unknown[]> = {
  [MUG.skus[0]!]: [space('MUG1', 2700, 1100)],
  [POSTER.skus[0]!]: [space('P810', 2400, 3000)],
  [POSTER.skus[1]!]: [space('P1236', 3600, 10800)],
  [TEE.skus[0]!]: [space('FRONT', 3600, 4800), space('BACK', 3600, 4800)],
};

/** Files on the public web, by URL; a string body is a web page. */
const web = new Map<string, Buffer | string>();
/** Redirects on the public web, by URL; `opened` lists every link asked for. */
const redirects = new Map<string, string>();
const opened: string[] = [];
const orders: any[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const realFetch = globalThis.fetch;
const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const location = redirects.get(url.href);
  if (location !== undefined || web.has(url.href) || url.hostname.endsWith('.test.local')) opened.push(url.href);
  if (location !== undefined) {
    // As the real fetch: 'follow' goes on by itself, 'manual' hands back the 3xx.
    if (init?.redirect === 'manual') return new Response(null, { status: 302, headers: { Location: location } });
    return fakeFetch(new URL(location, url), init);
  }
  if (web.has(url.href) || url.hostname.endsWith('.test.local')) {
    const key = storage.keyOf(url.href);
    const file = web.get(url.href) ?? (key ? storage.objects.get(key) : undefined);
    return file === undefined ? new Response('gone', { status: 404 }) : new Response(typeof file === 'string' ? file : new Uint8Array(file));
  }
  if (url.hostname !== 'api.print.io') return realFetch(input, init);
  const path = url.pathname.replace('/api/v/5/source/api/', '');
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (path === 'products/') {
    return json({ Products: PRODUCTS.map((p) => ({ Id: p.id, Name: `Art ${p.id}`, HasAvailableProductVariants: true, Images: [{ Url: `https://cdn.test.local/mockup-${p.id}.png` }] })) });
  }
  if (path === 'productvariants/') {
    const p = PRODUCTS.find((x) => String(x.id) === url.searchParams.get('productId'))!;
    return json({ ProductVariants: p.skus.map((Sku) => ({ Sku, PriceInfo: { Price: 10, CurrencyCode: 'USD' }, Options: [{ OptionId: 'a', ValueId: Sku, Name: 'Size', Value: Sku }] })) });
  }
  if (path === 'producttemplates/') {
    const Spaces = TEMPLATES[url.searchParams.get('sku')!];
    return json({ Options: Spaces ? [{ Name: 'Single', DPI: 300, IsDefault: true, Spaces }] : [] });
  }
  if (path === 'productpreview/') return json({ Images: [{ Url: 'https://previews.test.local/p.jpg' }] });
  if (path === 'shippingprices/') {
    return json({ Result: [{ SKUs: body.Items.map((i: { SKU: string }) => i.SKU), ShipOptions: [{ Id: 1, MethodType: 'Standard', Name: 'Standard', Price: { Price: 5, CurrencyCode: 'USD' } }] }] });
  }
  if (path === 'orders/' && init?.method === 'POST') {
    orders.push(body);
    return json({ Id: `GT-${orders.length}-${run}` });
  }
  return json({ HadError: true, Errors: [{ ErrorMessage: 'unknown path' }] }, 404);
};

const as = (token: string) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url: string, body: object) => request(app).patch(url).set('Authorization', `Bearer ${token}`).send(body),
});
const upload = async (file: Buffer): Promise<string> =>
  (await request(app).post('/api/personalize/uploads').attach('file', file, 'f.png')).body.data.url;

let admin: string;
let customerId: string;
const linkOf = async (p: { id: number }) => prisma.vendorProductLink.findFirstOrThrow({ where: { vendor: 'GOOTEN', vendorProductId: String(p.id) } });
const productOf = async (sku: string) => prisma.product.findFirstOrThrow({ where: { sku: `GT-${sku}` } });
const setLink = async (p: { id: number }, body: object) => as(admin).patch(`${BASE}/products/${(await linkOf(p)).id}`, body);
const checkout = (items: object[]) =>
  request(app).post('/api/checkout/guest').set('Idempotency-Key', randomUUID()).send({
    email: `art-${randomUUID()}@test.local`,
    shippingAddress: { recipientName: 'Ada Lovelace', phone: '+1 503 555 0100', addressLine1: '12 Market St', city: 'Portland', state: 'OR', postalCode: '97214' },
    items,
  });
/** A paid order written directly, as if checkout had let it through. */
const paidOrder = async (sku: string, designId?: string) => {
  const product = await productOf(sku);
  const order = await shop.newOrder(customerId, [{ price: '20.00', qty: 1, product }], { status: 'PAID' });
  if (designId) await prisma.orderItem.updateMany({ where: { orderId: order.id }, data: { designId } });
  return order.id;
};
const submit = (orderId: string) => as(admin).post(`${BASE}/orders/${orderId}/submit`, { shipMethod: 'STANDARD' });

beforeAll(async () => {
  vi.stubGlobal('fetch', fakeFetch);
  admin = await fixtures.registerUser('ROLE_ADMIN');
  customerId = (await shop.shopper()).userId;
  await prisma.integration.deleteMany({ where: { provider: 'GOOTEN' } });
  await as(admin).post('/api/admin/integrations', {
    provider: 'GOOTEN', name: 'Gooten', secrets: { RECIPE_ID: `recipe-${run}`, PARTNER_BILLING_KEY: 'billing-art' }, settings: { testMode: true },
  });
  const subcategoryId = (await prisma.productCategory.findUniqueOrThrow({ where: { slug: 'clothing-men' } })).id;
  for (const p of PRODUCTS) {
    const res = await as(admin).post(`${BASE}/catalog/${p.id}/import`, { subcategoryId, markupPercent: 100, status: 'ACTIVE' });
    expect(res.status).toBe(201);
  }
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.integration.deleteMany({ where: { provider: 'GOOTEN' } });
});

describe('Gooten print artwork', () => {
  it('refuses to sell a product nobody can print yet', async () => {
    const product = await productOf(MUG.skus[0]!);
    expect((await checkout([{ productId: product.id, quantity: 1 }])).status).toBe(400);
    const cart = (await request(app).post('/api/cart/preview').send({ items: [{ productId: product.id, quantity: 1 }] })).body.data;
    expect(cart).toMatchObject({ totalPrice: 0, items: [{ available: false }] });
    const page = await request(app).get(`/api/personalize/products/${product.parentId}`).query({ productId: product.id });
    expect(page.body.data).toMatchObject({ enabled: false, unavailable: true });
  });

  it('refuses a mockup, a web page, a dead link and a wrongly shaped file as the print file', async () => {
    web.set(`https://cdn.test.local/mockup-${MUG.id}.png`, png(2700, 1100));
    web.set('https://cdn.test.local/page.png', '<html>not an image</html>');
    web.set('https://cdn.test.local/square.png', png(3000, 3000));
    web.set('https://cdn.test.local/tiny.png', png(270, 110));
    for (const file of [`mockup-${MUG.id}.png`, 'page.png', 'missing.png', 'square.png', 'tiny.png']) {
      expect((await setLink(MUG, { printFileUrl: `https://cdn.test.local/${file}` })).status, file).toBe(400);
    }
  });

  it('never prints the standard artwork in place of a missing customer design', async () => {
    web.set('https://cdn.test.local/mug-art.png', png(2700, 1100));
    expect((await setLink(MUG, { printFileUrl: 'https://cdn.test.local/mug-art.png' })).status).toBe(200);
    const sent = orders.length;
    expect((await submit(await paidOrder(MUG.skus[0]!, randomUUID()))).status).toBe(409);
    expect(orders.length).toBe(sent);
  });

  it('keeps an uploaded print file out of the orphan-image cleanup', async () => {
    const url = await upload(png(2700, 1100));
    expect((await setLink(MUG, { printFileUrl: url })).status).toBe(200);
    await prisma.imageUpload.updateMany({ where: { url }, data: { createdAt: new Date('2020-01-01') } });
    const { storageKeys } = await container.imageUploads.cleanup({ dryRun: true, limit: 5000 });
    expect(storageKeys).not.toContain(storage.keyOf(url));
  });

  it('will not print an 8x10 design on a 12x36 poster', async () => {
    const link = await linkOf(POSTER);
    const spec = (await as(admin).post(`${BASE}/products/${link.id}/print-spec`, { vendorSku: POSTER.skus[0] })).body.data;
    expect((await setLink(POSTER, { customizable: true, printSpec: spec })).status).toBe(200);
    const design = await request(app).post('/api/personalize/designs').send({
      parentProductId: link.parentProductId, printFileUrl: await upload(png(2400, 3000)), previewUrl: await upload(png(1000, 1000)),
    });
    expect(design.status).toBe(201);
    const other = await productOf(POSTER.skus[1]!);
    expect((await checkout([{ productId: other.id, quantity: 1, designId: design.body.data.id }])).status).toBe(400);
    const sent = orders.length;
    expect((await submit(await paidOrder(POSTER.skus[1]!, design.body.data.id))).status).toBe(409);
    expect(orders.length).toBe(sent);
  });

  const fileFor = async (p: { id: number }, sku: string, w: number, hgt: number) => {
    const product = await productOf(sku);
    const print = await upload(png(w, hgt));
    const preview = await upload(png(1000, 1000));
    const design = await request(app).post('/api/personalize/designs').send({
      parentProductId: product.parentId, productId: product.id, printFileUrl: print, previewUrl: preview,
    });
    return { product, print, preview, design, id: design.body.data?.id as string };
  };

  it('sends each size its own design, print file and space', async () => {
    const small = await fileFor(POSTER, POSTER.skus[0]!, 2400, 3000);
    const tall = await fileFor(POSTER, POSTER.skus[1]!, 1800, 5400);
    expect([small.design.status, tall.design.status]).toEqual([201, 201]);
    const page = await request(app).get(`/api/personalize/products/${tall.product.parentId}`).query({ productId: tall.product.id });
    expect(page.body.data).toMatchObject({ enabled: true, productId: tall.product.id, printWidth: 3600, printHeight: 10800 });

    const placed = await checkout([
      { productId: small.product.id, quantity: 1, designId: small.id },
      { productId: tall.product.id, quantity: 2, designId: tall.id },
    ]);
    expect(placed.status).toBe(201);
    const order = await prisma.order.update({ where: { orderNumber: placed.body.data.order.orderNumber }, data: { status: 'PAID', paymentStatus: 'SUCCEEDED' } });
    expect((await submit(order.id)).status).toBe(201);
    const sent = orders.at(-1);
    expect(sent.IsInTestMode).toBe(true);
    expect(sent.Items).toHaveLength(2);
    expect(sent.Items).toEqual(expect.arrayContaining([
      expect.objectContaining({ SKU: POSTER.skus[0], Images: [{ Url: small.print, Index: 0, SpaceId: 'P810' }] }),
      expect.objectContaining({ SKU: POSTER.skus[1], Quantity: 2, Images: [{ Url: tall.print, Index: 0, SpaceId: 'P1236' }] }),
    ]));
    for (const shown of [small.preview, tall.preview, 'previews.test.local', 'mockup-']) expect(JSON.stringify(sent)).not.toContain(shown);
  });

  it('refuses a design that would print below the resolution floor', async () => {
    expect((await fileFor(POSTER, POSTER.skus[1]!, 900, 2700)).design.status).toBe(400);
  });

  it('stops an order whose print file has gone, been swapped, or is a preview', async () => {
    const good = await fileFor(POSTER, POSTER.skus[0]!, 2400, 3000);
    const orderId = await paidOrder(POSTER.skus[0]!, good.id);
    const key = storage.keyOf(good.print)!;
    const sent = orders.length;
    storage.objects.delete(key);
    const gone = await submit(orderId);
    expect([gone.status, gone.body.message]).toEqual([409, expect.stringContaining('HTTP 404')]);
    storage.objects.set(key, png(1000, 1000));
    expect((await submit(orderId)).status).toBe(409);
    storage.objects.set(key, png(2400, 3000));
    await prisma.podDesign.update({ where: { id: good.id }, data: { printFileUrl: good.preview } });
    expect((await submit(orderId)).status).toBe(409);
    expect(orders.length).toBe(sent);
    await prisma.podDesign.update({ where: { id: good.id }, data: { printFileUrl: good.print } });
    expect((await submit(orderId)).status).toBe(201);
  });

  it("takes a customer's design only from our own storage", async () => {
    const good = await fileFor(POSTER, POSTER.skus[0]!, 2400, 3000);
    const parentProductId = good.product.parentId;
    const path = new URL(good.print).pathname;
    for (const host of ['other99.public.blob.vercel-storage.com', 'img.test.local.evil.example', 'cdn.test.local']) {
      const theirs = `https://${host}${path}`;
      web.set(theirs, png(2400, 3000));
      const made = await request(app).post('/api/personalize/designs').send({ parentProductId, productId: good.product.id, printFileUrl: theirs, previewUrl: good.preview });
      expect(made.status, host).toBe(400);

      // A design row that already points elsewhere is stopped before the link is opened.
      await prisma.podDesign.update({ where: { id: good.id }, data: { printFileUrl: theirs } });
      const sent = orders.length;
      opened.length = 0;
      const res = await submit(await paidOrder(POSTER.skus[0]!, good.id));
      expect([res.status, res.body.message], host).toEqual([409, expect.stringContaining('not in our image storage')]);
      expect([orders.length, opened]).toEqual([sent, []]);
    }
  });

  it("refuses a customer's design that redirects, even to a good file", async () => {
    const good = await fileFor(POSTER, POSTER.skus[0]!, 2400, 3000);
    const target = 'https://cdn.test.local/redirect-target.png';
    web.set(target, png(2400, 3000));
    redirects.set(good.print, target);
    const sent = orders.length;
    opened.length = 0;
    const res = await submit(await paidOrder(POSTER.skus[0]!, good.id));
    redirects.delete(good.print);
    expect([res.status, res.body.message]).toEqual([409, expect.stringContaining('must not redirect')]);
    expect(orders.length).toBe(sent);
    expect(opened).toEqual([good.print]);
  });

  it('follows a supplier link through public redirects only', async () => {
    const at = (name: string) => `https://cdn.test.local/${name}`;
    web.set(at('final.png'), png(2700, 1100));
    redirects.set(at('share'), '/hop');
    redirects.set(at('hop'), at('final.png'));
    expect((await setLink(MUG, { printFileUrl: at('share') })).status).toBe(200);

    for (const bad of ['http://cdn.test.local/final.png', 'https://169.254.169.254/latest', 'https://2130706433/x.png', 'https://localhost/x.png',
      'https://localhost./x.png', 'https://[::1]/x.png', 'https://metadata.google.internal./x.png', 'file:///etc/passwd']) {
      // Were it opened, it would answer with a perfect file.
      web.set(new URL(bad).href, png(2700, 1100));
      redirects.set(at('trap'), at('trap-2'));
      redirects.set(at('trap-2'), bad);
      opened.length = 0;
      const res = await setLink(MUG, { printFileUrl: at('trap') });
      expect(res.status, bad).toBe(400);
      expect(opened, bad).toEqual([at('trap'), at('trap-2')]);
    }

    redirects.set(at('loop'), at('loop'));
    opened.length = 0;
    expect((await setLink(MUG, { printFileUrl: at('loop') })).status).toBe(400);
    expect(opened).toHaveLength(6);
  });

  it('sells only the sizes a standard print file fits', async () => {
    web.set('https://cdn.test.local/poster.png', png(2400, 3000));
    expect((await setLink(POSTER, { customizable: false, printFileUrl: 'https://cdn.test.local/poster.png' })).status).toBe(200);
    const [small, tall] = [await productOf(POSTER.skus[0]!), await productOf(POSTER.skus[1]!)];
    expect((await checkout([{ productId: small.id, quantity: 1 }])).status).toBe(201);
    expect((await checkout([{ productId: tall.id, quantity: 1 }])).status).toBe(400);
    const listed = (await as(admin).get(`${BASE}/products`)).body.data.find((l: { vendorProductId: string }) => l.vendorProductId === String(POSTER.id));
    expect(listed.printProblems).toEqual([{ sku: tall.sku, problem: expect.stringContaining('3600×10800') }]);
  });

  it('removes a print file when staff clear it', async () => {
    expect((await setLink(MUG, { printFileUrl: '' })).body.data.printFileUrl).toBeNull();
    expect((await checkout([{ productId: (await productOf(MUG.skus[0]!)).id, quantity: 1 }])).status).toBe(400);
  });

  it('refuses two-sided products and products without a template', async () => {
    web.set('https://cdn.test.local/art.png', png(3600, 4800));
    for (const [p, reason] of [[TEE, '2 print areas'], [CLOTH, 'no print template']] as const) {
      const res = await setLink(p, { printFileUrl: 'https://cdn.test.local/art.png' });
      expect([res.status, res.body.message]).toEqual([409, expect.stringContaining(reason)]);
    }
  });

  it('takes a large print file straight to storage and checks what arrived', async () => {
    expect((await request(app).post('/api/personalize/uploads/direct').send({ fileSizeBytes: 9e6, width: 2400, height: 3000 })).status).toBe(501);
    (storage as ObjectStorage).directUpload = async (key) => ({ method: 'vercel-blob', pathname: key, clientToken: 'token' });
    const start = async () => (await request(app).post('/api/personalize/uploads/direct').send({ fileSizeBytes: 9e6, width: 2400, height: 3000 })).body.data;
    const finish = (storageKey: string) => request(app).post('/api/personalize/uploads/direct/complete').send({ storageKey });
    const good = await start();
    storage.objects.set(good.storageKey, png(2400, 3000));
    expect((await finish(good.storageKey)).body.data).toMatchObject({ url: good.url, width: 2400, height: 3000, contentType: 'image/png' });
    const lied = await start();
    storage.objects.set(lied.storageKey, png(100, 100));
    expect((await finish(lied.storageKey)).status).toBe(400);
  });
});
