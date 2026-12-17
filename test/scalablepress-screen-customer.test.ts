import sharp from 'sharp';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { harness } from './support/harness';
import { MemoryStorage, png } from './support/design-images';
import { customerPrintSpec } from '../src/vendor/scalablepress/scalablepress.personalization';
import { checkActivation } from '../src/vendor/scalablepress/scalablepress.activation';
import { screenArt } from '../src/personalize/screen-art';

const storage = new MemoryStorage();
const { app, prisma, fixtures, container } = harness({ storage });
const choice = { printMethod: 'screenprint', ink: 'white' } as const;

async function canvas(color: number, visible = true) {
  const data = Buffer.alloc(3000 * 3000 * 4);
  if (visible) {
    for (let y = 200; y < 300; y++) {
      for (let x = 40; x < 120; x++) data.writeUInt32BE(color, (y * 3000 + x) * 4);
    }
  }
  return sharp(data, { raw: { width: 3000, height: 3000, channels: 4 } }).png().toBuffer();
}

it('preserves quoted ink and method, requires storage, and keeps posters fixed', () => {
  const printSpec = customerPrintSpec('test', 'BOTH', choice);
  const settings = { customizable: true, printSpec };
  const variants = [{ sku: 'tee', cost: new Prisma.Decimal(30), price: new Prisma.Decimal(31) }];
  expect(() => checkActivation(settings, true, variants)).not.toThrow();
  expect(() => checkActivation(settings, false, variants)).toThrow();
  expect(() => checkActivation({ ...settings, printFileUrl: 'https://example.test/fixed.eps' }, true, variants)).toThrow();
  expect(customerPrintSpec('test', 'OFF', choice)).toEqual(choice);
  expect(() => customerPrintSpec('test', 'BOTH', { printMethod: 'poster' })).toThrow();
});

it('rejects blank, wrong-ink and malformed PNGs and produces black vector paths', async () => {
  await expect(screenArt(await canvas(0, false), 'white')).rejects.toThrow();
  const black = await canvas(0x000000ff);
  await expect(screenArt(black, 'white')).rejects.toThrow();
  await expect(screenArt(png(3000, 3000), 'white')).rejects.toThrow();
  expect((await screenArt(black, 'black')).toString()).toContain('0 setgray\n40 2700 80 100 rectfill');
});

it('edits a screen draft, accepts shopper art or text, stores EPS and blocks plain and stale cart lines', async () => {
  const p = await fixtures.newActiveProduct(10, '42');
  const id = 'test-screen-customer';
  await prisma.product.update({ where: { id: p.id }, data: { supplierId: 'SCALABLE_PRESS', cost: 32, status: 'DRAFT' } });
  const link = await prisma.vendorProductLink.create({ data: {
    vendor: 'SCALABLE_PRESS', vendorProductId: id, parentProductId: p.parentId, vendorName: 'Test tee',
    markupPercent: 50, importedBy: 'fixture@example.test', customizable: false, printSpec: choice,
  } });
  const auth = 'Bearer ' + await fixtures.registerUser('ROLE_ADMIN');
  const edit = (mode: string) => request(app).patch('/api/admin/products/' + p.parentId)
    .set('Authorization', auth).send({ scalablePressPersonalization: mode });
  const source = vi.spyOn(container.scalablePress as any, 'productAndItems')
    .mockResolvedValue({ product: { properties: { screenprint: true } } });
  try {
    await edit('BOTH').expect(200);
    await edit('OFF').expect(200);
    expect((await prisma.vendorProductLink.findUniqueOrThrow({ where: { id: link.id } })).printSpec).toEqual(choice);
    const enabled = await edit('BOTH').expect(200);
    expect(enabled.body.data.scalablePress).toMatchObject({ ...choice, personalization: 'BOTH', hasDefault: false });
  } finally { source.mockRestore(); }
  await request(app).post('/api/admin/products/status').set('Authorization', auth)
    .send({ parentIds: [p.parentId], status: 'ACTIVE' }).expect(200);
  const spec = (await request(app).get('/api/personalize/products/' + p.parentId).expect(200)).body.data;
  expect(spec).toMatchObject({ ...choice, mode: 'BOTH', requiresDesign: true, printWidth: 3000 });
  const upload = async (b: Buffer) => (await request(app).post('/api/personalize/uploads')
    .attach('file', b, 'design.png').expect(201)).body.data.url;
  const files = { printFileUrl: await upload(await canvas(0xffffffff)), previewUrl: await upload(png(800, 800)) };
  const save = (layers: object) => request(app).post('/api/personalize/designs').send({
    ...files, parentProductId: p.parentId, placement: { scale: 1, x: 0, y: 0, ...layers },
  });
  const shopper = 'Bearer ' + await fixtures.registerUser();
  const cart = (designId?: string) => request(app).post('/api/cart/items').set('Authorization', shopper)
    .send({ productId: p.id, quantity: 1, designId });
  await cart().expect(400);
  await save({}).expect(400);
  const logo = { artworkWidth: 1000, artworkHeight: 900 };
  for (const layers of [logo, { text: 'My club' }, { text: 'Hello', ...logo }]) {
    const design = (await save(layers).expect(201)).body.data;
    expect(design.printFileUrl).toMatch(/\.eps$/);
    const eps = storage.objects.get(storage.keyOf(design.printFileUrl)!)!.toString();
    expect(eps).toContain('%%BoundingBox: 0 0 720 720');
    expect(eps).toContain('1 setgray\n40 2700 80 100 rectfill');
    await cart(design.id).expect(200);
  }
  const old = (await save(logo).expect(201)).body.data;
  await prisma.vendorProductLink.update({ where: { id: link.id }, data: {
    printSpec: customerPrintSpec(id, 'BOTH', { ...choice, ink: 'black' })!,
  } });
  await cart(old.id).expect(400);
}, 30000);
