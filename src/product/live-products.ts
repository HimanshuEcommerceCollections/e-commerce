import type { Prisma } from '@prisma/client';
import type { Db } from '../db';

/**
 * A product is live on the storefront when its parent is not deleted and at
 * least one of its SKUs is ACTIVE: the storefront shows one card per such
 * parent (see loadCatalog in storefront.service.ts). Stock doesn't matter:
 * sold-out products stay listed.
 */
export const LIVE_PARENT = {
  deleted: false,
  variants: { some: { deleted: false, status: 'ACTIVE' } },
} satisfies Prisma.ParentProductWhereInput;

/** Live storefront products per merchant account (accounts with none are left out). */
export async function liveProductCounts(db: Db, merchantIds: string[]): Promise<Map<string, number>> {
  const ids = [...new Set(merchantIds)];
  if (!ids.length) return new Map();
  const groups = await db.parentProduct.groupBy({
    by: ['merchantId'],
    where: { ...LIVE_PARENT, merchantId: { in: ids } },
    _count: { _all: true },
  });
  return new Map(groups.map((g) => [g.merchantId, g._count._all]));
}

/** Live storefront products across the given merchant accounts. */
export async function liveProductTotal(db: Db, merchantIds: string[]): Promise<number> {
  const ids = [...new Set(merchantIds)];
  if (!ids.length) return 0;
  return db.parentProduct.count({ where: { ...LIVE_PARENT, merchantId: { in: ids } } });
}

export interface VendorProductCounts {
  /** Vendor products imported into our catalog (not deleted). */
  inCatalog: number;
  /** Of those, live on the storefront now. */
  live: number;
}

/** Per vendor (VendorProductLink.vendor, e.g. GOOTEN): its products in our catalog and live on the storefront. */
export async function vendorProductCounts(db: Db): Promise<Map<string, VendorProductCounts>> {
  const [all, live] = await Promise.all([
    db.vendorProductLink.groupBy({ by: ['vendor'], where: { parent: { deleted: false } }, _count: { _all: true } }),
    db.vendorProductLink.groupBy({ by: ['vendor'], where: { parent: LIVE_PARENT }, _count: { _all: true } }),
  ]);
  const liveBy = new Map(live.map((g) => [g.vendor, g._count._all]));
  return new Map(all.map((g) => [g.vendor, { inCatalog: g._count._all, live: liveBy.get(g.vendor) ?? 0 }]));
}
