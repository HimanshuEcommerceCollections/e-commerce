import { expect, it } from 'vitest';
import request from 'supertest';
import { frontPrintSpec } from '../src/vendor/scalablepress/scalablepress.personalization';
import { harness } from './support/harness';
import { MemoryStorage, png } from './support/design-images';

const storage = new MemoryStorage();
const { app, prisma, fixtures } = harness({ storage });

it('saves shopper artwork using isolated storage and rechecks allowed layers at cart time', async () => {
  const product = await fixtures.newActiveProduct(2, '28');
  const vendor = 'SCALABLE_PRESS';
  const vendorProductId = 'fixture-hoodie';
  await prisma.product.update({ where: { id: product.id }, data: { supplierId: vendor, cost: 21, status: 'DRAFT' } });
  const link = await prisma.vendorProductLink.create({ data: {
    vendor, vendorProductId, parentProductId: product.parentId, vendorName: 'Fixture hoodie', markupPercent: 50,
    importedBy: 'fixture@example.test', customizable: true, printSpec: frontPrintSpec(vendorProductId, 'PHOTO', true)!,
  } });
  const admin = await fixtures.registerUser('ROLE_ADMIN');
  await request(app).post('/api/admin/products/status').set('Authorization', 'Bearer ' + admin)
    .send({ parentIds: [product.parentId], status: 'ACTIVE' }).expect(200);
  const spec = await request(app).get(`/api/personalize/products/${product.parentId}`).expect(200);
  expect(spec.body.data).toMatchObject({ mode: 'PHOTO', uploadsEnabled: true, requiresDesign: true });
  const upload = async (side: number) => (await request(app).post('/api/personalize/uploads')
    .attach('file', png(side, side), 'design.png').expect(201)).body.data.url;
  const files = { parentProductId: product.parentId, printFileUrl: await upload(3000), previewUrl: await upload(900) };
  const save = (layers: object) => request(app).post('/api/personalize/designs').send({
    ...files, placement: { scale: 1, x: 0, y: 0, ...layers },
  });
  const customer = await fixtures.registerUser();
  const cart = (designId?: string) => request(app).post('/api/cart/items').set('Authorization', `Bearer ${customer}`)
    .send({ productId: product.id, quantity: 1, designId });
  const photo = { artworkWidth: 1500, artworkHeight: 1200 };
  const text = { text: 'Team hoodie' };
  await cart().expect(400);
  await save(text).expect(400);
  const saved = (await save(photo).expect(201)).body.data;
  expect(saved.printFileUrl).toBe(files.printFileUrl);
  await cart(saved.id).expect(200);

  await prisma.vendorProductLink.update({ where: { id: link.id }, data: { printSpec: frontPrintSpec(vendorProductId, 'TEXT', true)! } });
  await cart(saved.id).expect(400);
  await save(photo).expect(400);
  await save(text).expect(201);
  await prisma.vendorProductLink.update({ where: { id: link.id }, data: { printSpec: frontPrintSpec(vendorProductId, 'BOTH', true)! } });
  await save({ ...text, ...photo }).expect(201);
  expect(storage.objects.size).toBe(2);
});
