import { Prisma } from '@prisma/client';
import { expect, it } from 'vitest';
import { ProductUpdateSchema } from '../src/product/product.service';
import { checkActivation } from '../src/vendor/scalablepress/scalablepress.activation';
import { harness } from './support/harness';

const { container, fixtures, prisma } = harness();

it('requires fixed artwork on screen prints and posters even when uploads are available', () => {
  const variant = { sku: 'blue', price: new Prisma.Decimal(30), cost: new Prisma.Decimal(20) };
  for (const printSpec of [{ printMethod: 'screenprint', ink: 'white' }, { printMethod: 'poster' }]) {
    const settings = { printSpec, customizable: true };
    expect(() => checkActivation(settings, true, [variant])).toThrow();
    expect(() => checkActivation({ ...settings, printFileUrl: 'https://example.test/logo.png' }, true, [variant])).not.toThrow();
  }
});

it('also rolls back below-cost merchant edits and catalog file updates on a linked product', async () => {
  const item = await fixtures.newActiveProduct(2, '25');
  const category = await prisma.productCategory.findUniqueOrThrow({ where: { slug: 'clothing' } });
  await prisma.parentProduct.update({ where: { id: item.parentId }, data: { categoryId: category.id } });
  await prisma.product.update({ where: { id: item.id }, data: { cost: 20, categoryId: category.id } });
  await prisma.vendorProductLink.create({ data: {
    vendor: 'SCALABLE_PRESS', parentProductId: item.parentId, vendorProductId: item.sku,
    vendorName: 'Fixture shirt', markupPercent: 50, importedBy: 'fixture@example.test', printFileUrl: 'https://example.test/logo.png',
  } });
  const belowCost = { fieldErrors: { price: expect.stringContaining('20.00') } };
  await expect(container.products.update(item.id, ProductUpdateSchema.parse({ price: 19 }), item.merchantId)).rejects.toMatchObject(belowCost);
  const csv = 'SKU_ID,Product_Name,Category,Subcategory,Product_Status,Selling_Price,Inventory_Qty,Image_1_URL\n'
    + `${item.sku},Fixture,clothing,clothing-men,ACTIVE,19,5,https://example.test/item.png\n`;
  const file = { originalname: 'prices.csv', buffer: Buffer.from(csv) };
  await expect(container.catalogImport.importFile(file, item.merchantId, { staff: true })).rejects.toMatchObject(belowCost);
  const unchanged = await prisma.product.findUniqueOrThrow({ where: { id: item.id } });
  expect([Number(unchanged.price), unchanged.stockQuantity]).toEqual([25, 2]);
});
