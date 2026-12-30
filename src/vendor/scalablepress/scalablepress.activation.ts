import { Prisma } from '@prisma/client';
import { ValidationError } from '../../common/validation';
import { assertNoneReactivated } from '../discontinued';
import { savedPrint } from './print-method';
import { configuredMode } from './scalablepress.personalization';

type PrintSettings = { printFileUrl?: string | null; customizable: boolean; printSpec: unknown };
type PricedVariant = { sku: string; price: Prisma.Decimal; cost: Prisma.Decimal | null };

/** Only a working customer design flow can replace default production artwork. */
export function checkActivation(settings: PrintSettings, uploadsEnabled: boolean, variants: PricedVariant[]) {
  if (!variants.length) return;
  if (!settings.printFileUrl?.trim()) {
    if (configuredMode(settings) === 'OFF') {
      throw new ValidationError({ printFileUrl: 'Add production artwork in Scalable Press print settings or keep the product in draft.' });
    }
    if (!uploadsEnabled) {
      throw new ValidationError({ personalization: 'Customer uploads are off. Enable uploads or add default artwork before activation.' });
    }
  }
  if (settings.printFileUrl && savedPrint(settings.printSpec).printMethod === 'screenprint' && configuredMode(settings) !== 'OFF') {
    throw new ValidationError({ printFileUrl: 'Remove the fixed artwork before enabling customer screen prints.' });
  }
  for (const { sku, price, cost } of variants) {
    if (!cost || cost.lte(0)) throw new ValidationError({ cost: `${sku} needs a verified supplier cost before activation.` });
    if (price.lt(cost)) {
      throw new ValidationError({ price: `${sku} would lose money with free shipping. Set the price to at least $${cost.toFixed(2)} or keep it in draft.` });
    }
  }
}

/** Validate the resulting state inside the write transaction so rejected changes roll back.
 * Lock the vendor links in stable order to serialize publishing against artwork changes. */
export async function checkActiveProducts(tx: Prisma.TransactionClient, ids: string[], uploadsEnabled: boolean) {
  if (!ids.length) return;
  await assertNoneReactivated(tx, ids);
  const links = await tx.$queryRaw<Array<PrintSettings & { parentId: string }>>`
    SELECT parent_product_id AS "parentId", print_file_url AS "printFileUrl", customizable, print_spec AS "printSpec"
    FROM vendor_product_links
    WHERE vendor = 'SCALABLE_PRESS' AND parent_product_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})
    ORDER BY parent_product_id FOR UPDATE`;
  if (!links.length) return;
  const active = await tx.product.findMany({
    where: { parentId: { in: links.map(l => l.parentId) }, deleted: false, status: 'ACTIVE' },
    select: { parentId: true, sku: true, price: true, cost: true },
  });
  const groups = new Map<string, PricedVariant[]>();
  for (const v of active) {
    const group = groups.get(v.parentId) ?? [];
    group.push(v);
    groups.set(v.parentId, group);
  }
  for (const link of links) checkActivation(link, uploadsEnabled, groups.get(link.parentId) ?? []);
}
