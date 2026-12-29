import type { Prisma, PrismaClient } from '@prisma/client';
import { discontinuedVendors, productsOf } from './discontinued';

/**
 * Sets a discontinued vendor's products INACTIVE, and back. Only the status
 * changes. Each product's earlier statuses are written to the audit log in the
 * same transaction, which is what `restoreVendor` reads. Both are dry runs
 * unless `apply` is set, and running either again changes nothing more.
 */

const DEACTIVATED = 'vendor.deactivated';
const RESTORED = 'vendor.restored';
/** Already off sale for good: left as they are. */
const UNTOUCHED = ['INACTIVE', 'ARCHIVED'];
const TX = { maxWait: 10_000, timeout: 60_000 };

export interface VendorChange {
  vendor: string;
  applied: boolean;
  /** Not deleted, whatever their status. */
  products: number;
  skus: number;
  /** SKUs per status before this run. */
  before: Record<string, number>;
  productsToChange: number;
  skusToChange: number;
}

const PRODUCT = {
  id: true, sku: true, status: true, parentId: true, parent: { select: { code: true, name: true } },
} satisfies Prisma.ProductSelect;
type Row = Prisma.ProductGetPayload<{ select: typeof PRODUCT }>;

function change(vendor: string, applied: boolean, all: Row[], changing: Row[]): VendorChange {
  const before: Record<string, number> = {};
  for (const p of all) before[p.status] = (before[p.status] ?? 0) + 1;
  const parents = (rows: Row[]) => new Set(rows.map((r) => r.parentId)).size;
  return {
    vendor, applied, products: parents(all), skus: all.length, before, productsToChange: parents(changing), skusToChange: changing.length,
  };
}

/** The vendor's products, locked so nobody changes a status meanwhile. */
async function lockProducts(tx: Prisma.TransactionClient, vendor: string): Promise<Row[]> {
  await tx.$queryRaw`
    SELECT p.id FROM products p
     WHERE p.deleted = false
       AND (p.supplier_id = ${vendor}
            OR EXISTS (SELECT 1 FROM vendor_product_links l WHERE l.parent_product_id = p.parent_id AND l.vendor = ${vendor}))
     ORDER BY p.id FOR UPDATE OF p`;
  return tx.product.findMany({ where: { deleted: false, ...productsOf([vendor]) }, select: PRODUCT, orderBy: { sku: 'asc' } });
}

/** One audit row per product; `details.previous` maps SKU ids to the status they had. */
function auditRows(vendor: string, action: string, summary: string, rows: Row[]): Prisma.AuditEventCreateManyInput[] {
  const byParent = new Map<string, Row[]>();
  for (const r of rows) byParent.set(r.parentId, [...(byParent.get(r.parentId) ?? []), r]);
  return [...byParent].map(([parentId, skus]) => ({
    action,
    category: 'status',
    actorType: 'system',
    source: 'Vendor deactivation script',
    entityType: 'product',
    entityId: parentId,
    entityCode: skus[0]!.parent.code,
    entityLabel: skus[0]!.parent.name,
    summary,
    details: { vendor, previous: Object.fromEntries(skus.map((s) => [s.id, s.status])) },
  }));
}

export async function deactivateVendor(prisma: PrismaClient, vendor: string, apply = false): Promise<VendorChange> {
  // The code must refuse the vendor first, or its products could be set ACTIVE again right after.
  if (!discontinuedVendors.has(vendor)) throw new Error(`${vendor} is not in discontinuedVendors (src/vendor/discontinued.ts)`);
  return prisma.$transaction(async (tx) => {
    const all = await lockProducts(tx, vendor);
    const changing = all.filter((p) => !UNTOUCHED.includes(p.status));
    if (apply && changing.length) {
      await tx.product.updateMany({ where: { id: { in: changing.map((p) => p.id) } }, data: { status: 'INACTIVE', version: { increment: 1 } } });
      await tx.auditEvent.createMany({ data: auditRows(vendor, DEACTIVATED, `${vendor} discontinued: product set inactive`, changing) });
    }
    return change(vendor, apply, all, changing);
  }, TX);
}

/** Puts back the statuses saved by deactivateVendor, on SKUs still INACTIVE. */
export async function restoreVendor(prisma: PrismaClient, vendor: string, apply = false): Promise<VendorChange> {
  if (discontinuedVendors.has(vendor)) {
    throw new Error(`${vendor} is still in discontinuedVendors (src/vendor/discontinued.ts); remove it and deploy first`);
  }
  return prisma.$transaction(async (tx) => {
    const all = await lockProducts(tx, vendor);
    const ofVendor = { details: { path: ['vendor'], equals: vendor } };
    const last = await tx.auditEvent.findFirst({ where: { action: RESTORED, ...ofVendor }, orderBy: { seq: 'desc' }, select: { seq: true } });
    const saved = await tx.auditEvent.findMany({
      where: { action: DEACTIVATED, ...ofVendor, ...(last ? { seq: { gt: last.seq } } : {}) },
      orderBy: { seq: 'asc' },
      select: { details: true },
    });
    const previous = new Map(saved.flatMap((e) => Object.entries((e.details as { previous: Record<string, string> }).previous)));
    const changing = all.filter((p) => p.status === 'INACTIVE' && previous.has(p.id));
    if (apply && changing.length) {
      for (const status of new Set(changing.map((p) => previous.get(p.id)!))) {
        const ids = changing.filter((p) => previous.get(p.id) === status).map((p) => p.id);
        await tx.product.updateMany({ where: { id: { in: ids } }, data: { status, version: { increment: 1 } } });
      }
      await tx.auditEvent.createMany({ data: auditRows(vendor, RESTORED, `${vendor} brought back: earlier status restored`, changing) });
    }
    return change(vendor, apply, all, changing);
  }, TX);
}

export interface OpenVendorOrder {
  orderNumber: string;
  placed: string;
  status: string;
  paymentStatus: string | null;
  /** Units of this vendor still owed. */
  units: number;
  /** 'live' = the vendor has it; a test-mode order never ships. */
  sent: 'no' | 'test only' | 'live';
  otherItems: boolean;
}

/** Orders not shipped yet that hold this vendor's items: staff must refund, replace or finish each one. No personal data. */
export async function openVendorOrders(prisma: PrismaClient, vendor: string): Promise<OpenVendorOrder[]> {
  const ids = new Set((await prisma.product.findMany({ where: productsOf([vendor]), select: { id: true } })).map((p) => p.id));
  const orders = await prisma.order.findMany({
    where: { deleted: false, status: { in: ['PENDING_PAYMENT', 'PAID', 'CONFIRMED'] }, items: { some: { deleted: false, productId: { in: [...ids] } } } },
    orderBy: { createdAt: 'asc' },
    include: {
      items: { where: { deleted: false }, select: { productId: true, quantity: true, returnedQuantity: true } },
      vendorOrders: { where: { vendor, vendorOrderId: { not: null } }, select: { testMode: true } },
    },
  });
  return orders.flatMap((o) => {
    const units = o.items.filter((i) => ids.has(i.productId)).reduce((n, i) => n + i.quantity - i.returnedQuantity, 0);
    if (units <= 0) return [];
    return [{
      orderNumber: o.orderNumber,
      placed: o.createdAt.toISOString().slice(0, 10),
      status: o.status,
      paymentStatus: o.paymentStatus,
      units,
      sent: o.vendorOrders.some((v) => !v.testMode) ? 'live' as const : o.vendorOrders.length ? 'test only' as const : 'no' as const,
      otherItems: o.items.some((i) => !ids.has(i.productId)),
    }];
  });
}
