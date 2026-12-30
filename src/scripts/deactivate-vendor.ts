import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { loadConfig } from '../config';
import { deactivateVendor, openVendorOrders, restoreVendor } from '../vendor/deactivate-vendor';

/**
 * Takes a discontinued vendor's products off sale (see src/vendor/discontinued.ts).
 *
 *   npm run vendor:deactivate -- GOOTEN                      dry run: only reports
 *   npm run vendor:deactivate -- GOOTEN --apply              sets them INACTIVE
 *   npm run vendor:deactivate -- GOOTEN --restore [--apply]  puts the earlier statuses back
 */
async function main() {
  const args = process.argv.slice(2);
  const flags = args.filter((a) => a.startsWith('--'));
  const [vendor, ...extra] = args.filter((a) => !a.startsWith('--'));
  const unknown = flags.filter((f) => f !== '--apply' && f !== '--restore');
  if (!vendor || extra.length || unknown.length) throw new Error('Usage: npm run vendor:deactivate -- <VENDOR> [--restore] [--apply]');
  const apply = flags.includes('--apply');

  const { databaseUrl } = loadConfig({ JWT_SECRET: 'x'.repeat(32), ...process.env });
  const { host, pathname } = new URL(databaseUrl);
  console.log(`Database: ${host}${pathname}\nMode:     ${apply ? 'APPLY' : 'dry run (add --apply to change anything)'}\n`);
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const run = flags.includes('--restore') ? restoreVendor : deactivateVendor;
    const c = await run(prisma, vendor, apply);
    console.log(`${c.vendor}: ${c.products} products, ${c.skus} SKUs. Before: ${JSON.stringify(c.before)}`);
    console.log(`${apply ? 'Changed' : 'Would change'}: ${c.productsToChange} products, ${c.skusToChange} SKUs\n`);
    const orders = await openVendorOrders(prisma, vendor);
    console.log(`Unshipped orders with ${vendor} items, for manual review: ${orders.length}`);
    if (orders.length) console.table(orders);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
