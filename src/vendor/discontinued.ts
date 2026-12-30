import { Prisma } from '@prisma/client';
import { ValidationError } from '../common/validation';

/**
 * Vendors we no longer sell from (ids as in vendor_product_links.vendor and
 * products.supplier_id). Whatever their products' status says, they stay off
 * the storefront, can't be bought or set ACTIVE, and their API is never called.
 * Products, orders and artwork are kept.
 *
 * To bring a vendor back: remove it here, deploy, then run
 * `npm run vendor:deactivate -- <VENDOR> --restore --apply`.
 */
export const discontinuedVendors = new Set<string>(['GOOTEN']);

export const isDiscontinuedVendor = (vendor: string | null | undefined) => !!vendor && discontinuedVendors.has(vendor);

/** The supplier id can be edited in a spreadsheet, so the vendor link counts too. */
export const isDiscontinued = (p: { supplierId: string | null; parent: { vendorLink: { vendor: string } | null } }) =>
  isDiscontinuedVendor(p.supplierId) || isDiscontinuedVendor(p.parent.vendorLink?.vendor);

/** Products of these vendors, by supplier id or vendor link. */
export const productsOf = (vendors: Iterable<string>) => {
  const list = [...vendors];
  return { OR: [{ supplierId: { in: list } }, { parent: { vendorLink: { vendor: { in: list } } } }] } satisfies Prisma.ProductWhereInput;
};

/** ACTIVE products shoppers may see and buy. */
export const onSale = () =>
  ({
    deleted: false,
    status: 'ACTIVE',
    AND: [
      // `NOT IN` alone would also drop products without a supplier id.
      { OR: [{ supplierId: null }, { supplierId: { notIn: [...discontinuedVendors] } }] },
      { OR: [{ parent: { vendorLink: null } }, { parent: { vendorLink: { vendor: { notIn: [...discontinuedVendors] } } } }] },
    ],
  }) satisfies Prisma.ProductWhereInput;

/** The same rule for raw SQL, on `products p`. */
export const onSaleSql = () => {
  const vendors = [...discontinuedVendors];
  return Prisma.sql`p.deleted = false AND p.status = 'ACTIVE'
    AND (p.supplier_id IS NULL OR p.supplier_id <> ALL(${vendors}::text[]))
    AND NOT EXISTS (SELECT 1 FROM vendor_product_links dl WHERE dl.parent_product_id = p.parent_id AND dl.vendor = ANY(${vendors}::text[]))`;
};

export const discontinuedMessage = (sku: string) => `${sku} is from a supplier we no longer sell; it can't be active`;

/** Run after a status change, inside its transaction: refuses ACTIVE products of a discontinued vendor. */
export async function assertNoneReactivated(tx: Prisma.TransactionClient, parentIds: string[]) {
  const p = await tx.product.findFirst({
    where: { parentId: { in: parentIds }, deleted: false, status: 'ACTIVE', ...productsOf(discontinuedVendors) },
    select: { sku: true },
  });
  if (p) throw new ValidationError({ status: discontinuedMessage(p.sku) });
}
