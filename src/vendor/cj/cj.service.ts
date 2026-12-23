import { Prisma, type PrismaClient, type VendorProductLink } from '@prisma/client';
import { z } from 'zod';
import type { CatalogAdminService, Staff } from '../../admin/catalog.service';
import { PRODUCT_STATUSES } from '../../common/enums';
import { DomainError, ProductNotFoundError } from '../../common/errors';
import { logger } from '../../common/logger';
import { decimal, oneOf, optionalString, requiredUuid, ValidationError } from '../../common/validation';
import { TX } from '../../db';
import type { ConnectionResult, IntegrationService, ResolvedIntegration } from '../../integrations/integration.service';
import { PROVIDERS } from '../../integrations/providers';
import { LIVE_PARENT, vendorProductCounts } from '../../product/live-products';
import { CjApiError, CjClient } from './cj.client';
import {
  CJ_TARGET_IDS,
  CJ_TARGETS,
  groupByWarehouse,
  priceOf,
  toCategories,
  toListings,
  toProduct,
  toShipOptions,
  toUsStock,
  toUsWarehouses,
  type CjCategory,
  type CjProduct,
  type CjShipOption,
  type CjStock,
} from './cj.mapper';

export const VENDOR = 'CJ_DROPSHIPPING';
const log = logger('cj');
const PAGE_SIZE = 40;
const CATEGORY_CACHE_MS = 6 * 60 * 60 * 1000;
const PRODUCT_CACHE_MS = 5 * 60 * 1000;
const CACHE_LIMIT = 200;
const MAX_VARIANTS = 100;
/** Shipping changes rarely, and asking costs API points: not at every sync. */
const QUOTE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SYNC_ACTOR = 'SYSTEM:cj-sync';
/** CJ order states in which CJ has taken the units out of its own stock count. */
export const CJ_PAID_STATUSES = ['PENDING', 'PROCESSING', 'UNSHIPPED', 'SHIPPED', 'DELIVERED'];

const id = z.string().trim().min(1).max(100);
const zip = z.string().trim().regex(/^\d{5}(-\d{4})?$/, 'must be a US ZIP code');

export const CjCatalogQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  target: z.enum(CJ_TARGET_IDS).optional(),
  categoryId: id.optional(),
  minPrice: z.coerce.number().min(0).max(100_000).optional(),
  maxPrice: z.coerce.number().min(0).max(100_000).optional(),
  /** Only stock CJ has verified in its warehouse. */
  verified: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

export const CjQuoteSchema = z.object({
  vid: id,
  quantity: z.number().int().min(1).max(1000).default(1),
  zip: zip.optional(),
});

export const CjImportSchema = z.object({
  subcategoryId: requiredUuid(),
  /** On the wholesale price; see priceOf. */
  markupPercent: decimal({ positiveOrZero: true, max: 1000 }),
  includeShipping: z.boolean().default(false),
  status: oneOf(PRODUCT_STATUSES),
  /** CJ variant ids; every variant with US stock when absent. */
  vids: z.array(id).min(1).max(MAX_VARIANTS, `select at most ${MAX_VARIANTS} variants`).optional(),
  name: optionalString({ max: 255 }),
  brand: optionalString({ max: 100 }),
});

export const CjSyncSchema = z.object({ before: z.coerce.date().optional() });

/** vendor_product_links.sync_state */
interface SyncState {
  shipping: number;
  shippingMethod: string;
  shippingDays: string | null;
  quotedAt?: string;
  includeShipping: boolean;
  /** Prices we computed, per SKU: a different current price was set by staff. */
  prices: Record<string, string>;
  alerts: string[];
  /** Last time CJ answered (synced_at is the last attempt). */
  okAt: string;
}

export interface CjSettings {
  testMode: boolean;
  walletPayments: boolean;
  stockSource: 'cj' | 'total';
  autoReprice: boolean;
  syncHours: number | null;
  quoteZip: string;
}

export interface CjConnected {
  row: ResolvedIntegration;
  client: CjClient;
  settings: CjSettings;
}

interface Fetched {
  product: CjProduct;
  stock: Map<string, CjStock> | null;
}

const heaviest = <T extends { weight: number | null }>(variants: T[]) => variants.reduce((a, b) => ((b.weight ?? 0) > (a.weight ?? 0) ? b : a));

export class CjService {
  private categoryCache: { key: string; at: number; categories: CjCategory[] } | null = null;
  private readonly productCache = new Map<string, { at: number; value: Fetched }>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly integrations: IntegrationService,
    private readonly catalog: CatalogAdminService,
    private readonly timeoutMs: number,
    private readonly currency: string,
  ) {
    integrations.registerTester(VENDOR, (i) => this.testConnection(i));
  }

  // ── Connection ────────────────────────────────────────────────────────────

  private open(row: ResolvedIntegration): CjConnected {
    const s = row.settings;
    return {
      row,
      client: new CjClient(
        {
          apiKey: row.secrets.API_KEY ?? '',
          apiBaseUrl: (row.baseUrl ?? PROVIDERS.CJ_DROPSHIPPING.defaultBaseUrl!).replace(/\/+$/, ''),
          timeoutMs: this.timeoutMs,
          intervalMs: Math.ceil(1000 / Number(s.qps ?? 1)) + 50,
        },
        { read: () => this.integrations.readSession(row.id), write: (v) => this.integrations.writeSession(row.id, v) },
      ),
      settings: {
        testMode: s.testMode !== false,
        walletPayments: s.walletPayments === true,
        stockSource: s.stockSource === 'total' ? 'total' : 'cj',
        autoReprice: s.autoReprice !== false,
        syncHours: s.syncHours === 'off' ? null : Number(s.syncHours ?? 12),
        quoteZip: /^\d{5}$/.test(String(s.quoteZip)) ? String(s.quoteZip) : '10001',
      },
    };
  }

  async connection(): Promise<CjConnected | null> {
    const row = await this.integrations.resolve(VENDOR);
    return row ? this.open(row) : null;
  }

  async connect(): Promise<CjConnected> {
    const c = await this.connection();
    if (!c) throw new DomainError(409, 'CJdropshipping is not connected. Add it under Settings › API integrations.');
    if (!c.row.secrets.API_KEY) throw new DomainError(409, 'Add the API key to the CJdropshipping integration first');
    return c;
  }

  private async testConnection(i: ResolvedIntegration): Promise<ConnectionResult> {
    if (!i.secrets.API_KEY) return { ok: false, message: 'Add the API key first' };
    const { client, settings } = this.open(i);
    const started = Date.now();
    await client.get('setting/get');
    const ms = Date.now() - started;
    return {
      ok: true,
      message: `Connected in ${ms} ms; orders are ${settings.testMode ? 'sandbox' : 'LIVE'}`,
      detail: { ms, testMode: settings.testMode },
    };
  }

  async status() {
    const [counts, ordersSent, failing, last, c] = await Promise.all([
      vendorProductCounts(this.prisma).then((m) => m.get(VENDOR) ?? { inCatalog: 0, live: 0 }),
      this.prisma.vendorOrder.count({ where: { vendor: VENDOR, vendorOrderId: { not: null } } }),
      this.prisma.vendorProductLink.count({ where: { vendor: VENDOR, parent: { deleted: false }, syncError: { not: null } } }),
      this.prisma.vendorProductLink.aggregate({ where: { vendor: VENDOR, parent: { deleted: false } }, _max: { syncedAt: true } }),
      this.connection(),
    ]);
    let connection: { ok: boolean; error?: string } = { ok: false, error: 'CJdropshipping is not connected.' };
    if (c) {
      try {
        await c.client.get('setting/get');
        connection = { ok: true };
      } catch (err) {
        connection = { ok: false, error: err instanceof Error ? err.message : 'Unknown error' };
      }
    }
    return {
      vendor: VENDOR,
      integration: c ? { slug: c.row.slug, name: c.row.name } : null,
      apiKeyConfigured: !!c?.row.secrets.API_KEY,
      testMode: c?.settings.testMode ?? true,
      walletPayments: c?.settings.walletPayments ?? false,
      stockSource: c?.settings.stockSource ?? 'cj',
      syncHours: c?.settings.syncHours ?? null,
      quoteZip: c?.settings.quoteZip ?? null,
      currency: this.currency,
      connection,
      importedProducts: counts.inCatalog,
      liveProducts: counts.live,
      ordersSent,
      syncErrors: failing,
      lastSyncAt: last._max.syncedAt,
    };
  }

  // ── Catalog ───────────────────────────────────────────────────────────────

  async categories() {
    const { client, row } = await this.connect();
    const key = `${row.id}:${row.baseUrl}`;
    if (this.categoryCache?.key !== key || Date.now() - this.categoryCache.at > CATEGORY_CACHE_MS) {
      this.categoryCache = { key, at: Date.now(), categories: toCategories(await client.get('product/getCategory')) };
    }
    return {
      targets: CJ_TARGETS.map(({ id: target, label, sections }) => ({ id: target, label, sections })),
      categories: this.categoryCache.categories,
    };
  }

  /** One page of CJ products with stock in the US. */
  async listCatalog(q: z.output<typeof CjCatalogQuerySchema>) {
    const { client } = await this.connect();
    // CJ has no such departments, but searches any number of its categories at once.
    const department =
      q.target && !q.categoryId ? (await this.categories()).categories.filter((x) => x.targets.includes(q.target!)).map((x) => x.id) : [];
    const { products, total, pages } = toListings(
      await client.get('product/listV2', {
        page: q.page,
        size: PAGE_SIZE,
        countryCode: 'US',
        keyWord: q.search || undefined,
        categoryId: q.categoryId,
        lv3categoryList: department.length ? department.join(',') : undefined,
        features: 'enable_category',
        startSellPrice: q.minPrice,
        endSellPrice: q.maxPrice,
        startWarehouseInventory: 1,
        verifiedWarehouse: q.verified === 'true' ? 1 : undefined,
      }),
    );
    const links = await this.prisma.vendorProductLink.findMany({
      where: { vendor: VENDOR, vendorProductId: { in: products.map((p) => p.id) }, parent: { deleted: false } },
      select: { vendorProductId: true, parentProductId: true },
    });
    const live = new Set(
      (await this.prisma.parentProduct.findMany({ where: { id: { in: links.map((l) => l.parentProductId) }, ...LIVE_PARENT }, select: { id: true } })).map((p) => p.id),
    );
    const imported = new Map(links.map((l) => [l.vendorProductId, l.parentProductId]));
    return {
      products: products.map((p) => {
        const parentId = imported.get(p.id) ?? null;
        return { ...p, importedParentId: parentId, live: parentId !== null && live.has(parentId) };
      }),
      total,
      page: q.page,
      pages,
    };
  }

  private async fetchProduct(client: CjClient, pid: string): Promise<Fetched> {
    const product = toProduct(await client.get('product/query', { pid }));
    if (!product.pid) throw new CjApiError(`CJ product ${pid} was not found`, 'rejected', 1602001);
    return { product, stock: toUsStock(await client.get('product/stock/getInventoryByPid', { pid })) };
  }

  private async product(client: CjClient, pid: string): Promise<Fetched> {
    const hit = this.productCache.get(pid);
    if (hit && Date.now() - hit.at < PRODUCT_CACHE_MS) return hit.value;
    const value = await this.fetchProduct(client, pid);
    if (this.productCache.size >= CACHE_LIMIT) this.productCache.delete(this.productCache.keys().next().value!);
    this.productCache.set(pid, { at: Date.now(), value });
    return value;
  }

  async catalogProduct(pid: string) {
    const { client, settings } = await this.connect();
    const [{ product: p, stock }, link] = await Promise.all([
      this.product(client, pid),
      this.prisma.vendorProductLink.findFirst({
        where: { vendor: VENDOR, vendorProductId: pid, parent: { deleted: false } },
        select: { parentProductId: true },
      }),
    ]);
    return {
      id: p.pid,
      name: p.name,
      sku: p.sku,
      description: p.description,
      category: p.category,
      images: p.images,
      onSale: p.onSale,
      currency: this.currency,
      stockChecked: stock !== null,
      stockSource: settings.stockSource,
      importedParentId: link?.parentProductId ?? null,
      variants: p.variants.map((v) => ({
        ...v,
        usStock: stock ? (stock.get(v.vid) ?? { cj: 0, total: 0 }) : null,
        available: stock ? (stock.get(v.vid)?.[settings.stockSource] ?? 0) : 0,
      })),
    };
  }

  /** CJ's methods and prices from its US warehouses to a US ZIP code. */
  async freight(client: CjClient, items: Array<{ vid: string; quantity: number }>, toZip: string, toCountry = 'US'): Promise<CjShipOption[]> {
    return toShipOptions(
      await client.query('logistic/freightCalculate', {
        startCountryCode: 'US',
        endCountryCode: toCountry,
        zip: toZip,
        products: items.map(({ vid, quantity }) => ({ vid, quantity })),
      }),
    );
  }

  /**
   * An order's lines as the parcels CJ can ship: one per warehouse. In one
   * piece when CJ doesn't say where the stock is; CJ then decides.
   */
  async parcels<T extends { vid: string; pid: string; quantity: number }>({ client, settings }: CjConnected, lines: T[]): Promise<T[][]> {
    if (lines.length < 2) return [lines];
    const stock = new Map<string, Map<string, number>>();
    for (const pid of new Set(lines.map((l) => l.pid))) {
      const found = toUsWarehouses(await client.get('product/stock/getInventoryByPid', { pid }), settings.stockSource);
      for (const [vid, units] of found) stock.set(vid, units);
    }
    return groupByWarehouse(lines, stock);
  }

  async quote(pid: string, input: z.output<typeof CjQuoteSchema>) {
    const { client, settings } = await this.connect();
    const { product } = await this.product(client, pid);
    if (!product.variants.some((v) => v.vid === input.vid)) throw new ValidationError({ vid: 'is not a variant of this product' });
    const toZip = input.zip ?? settings.quoteZip;
    return { zip: toZip, quantity: input.quantity, options: await this.freight(client, [input], toZip) };
  }

  /**
   * Adds a CJ product through the regular Add-product path, with the stock CJ
   * holds in the US and one verified shipping quote. Created as a draft and
   * switched on only once its costs and supplier link are saved.
   */
  async importProduct(pid: string, input: z.output<typeof CjImportSchema>, staff: Staff) {
    const existing = await this.prisma.vendorProductLink.findFirst({
      where: { vendor: VENDOR, vendorProductId: pid },
      include: { parent: { select: { deleted: true } } },
    });
    if (existing && !existing.parent.deleted) throw new DomainError(409, 'This CJ product is already in the catalog');

    const { client, settings } = await this.connect();
    const { product: p, stock } = await this.fetchProduct(client, pid);
    if (!p.onSale) throw new DomainError(409, 'CJ no longer sells this product');
    if (!stock) throw new DomainError(409, 'CJ did not report stock per variant, so US stock can’t be confirmed');
    const available = (vid: string) => stock.get(vid)?.[settings.stockSource] ?? 0;

    const unknown = (input.vids ?? []).filter((v) => !p.variants.some((x) => x.vid === v));
    if (unknown.length) throw new ValidationError({ vids: `unknown CJ variants: ${unknown.slice(0, 5).join(', ')}` });
    const wanted = input.vids ? new Set(input.vids) : null;
    const chosen = p.variants.filter((v) => (wanted ? wanted.has(v.vid) : available(v.vid) > 0));
    if (!chosen.length) throw new DomainError(409, 'No variant of this product has US stock');
    if (chosen.length > MAX_VARIANTS) {
      throw new ValidationError({ vids: `${chosen.length} variants have US stock; select at most ${MAX_VARIANTS}` });
    }
    const without = chosen.filter((v) => available(v.vid) <= 0);
    if (without.length) throw new ValidationError({ vids: `no US stock: ${without.slice(0, 5).map((v) => v.name).join(', ')}` });

    // One quote, for the heaviest variant, stands for all: a call per variant would take minutes.
    const [ship] = await this.freight(client, [{ vid: heaviest(chosen).vid, quantity: 1 }], settings.quoteZip);
    if (!ship) throw new DomainError(409, `CJ offers no shipping for this product from its US warehouses to ${settings.quoteZip}`);

    const markup = input.markupPercent ?? new Prisma.Decimal(50);
    const skuMap: Record<string, string> = {};
    const variants = chosen.map((v) => {
      if (!v.cost || v.cost <= 0) throw new DomainError(409, `CJ has no price for ${v.sku}`);
      if (skuMap[v.ourSku]) throw new DomainError(409, `Two CJ variants map to ${v.ourSku}; import them separately`);
      skuMap[v.ourSku] = v.vid;
      const images = [...new Set([v.imageUrl, ...p.images].filter((u): u is string => !!u))].slice(0, 5);
      if (!images.length) throw new DomainError(409, `CJ has no image for ${v.sku}`);
      const { price, cost } = priceOf(v.cost, ship.price, markup, input.includeShipping);
      if (input.status === 'ACTIVE' && price.lt(cost)) {
        throw new ValidationError({
          markupPercent: `${v.name} would sell at $${price.toFixed(2)} but costs $${cost.toFixed(2)} with shipping. Raise the markup, include shipping, or import as a draft.`,
        });
      }
      return { v, images, price, cost };
    });

    const created = await this.catalog.createProduct(
      {
        name: (input.name ?? p.name).slice(0, 255),
        brand: input.brand,
        subcategoryId: input.subcategoryId,
        productType: p.category?.split(/[>/]/).pop()?.trim().slice(0, 100) || undefined,
        shortDescription: p.description?.split('\n').find((l) => l.length > 20)?.slice(0, 300),
        description: p.description?.slice(0, 10000),
        status: input.status === 'ACTIVE' ? 'DRAFT' : (input.status ?? 'DRAFT'),
        featured: undefined,
        variants: variants.map(({ v, images, price }) => ({
          sku: v.ourSku,
          variantName: v.name,
          color: v.color ?? undefined,
          size: v.size ?? undefined,
          price,
          mrp: undefined,
          taxRate: undefined,
          stockQuantity: available(v.vid),
          lowStockThreshold: undefined,
          imageUrls: images,
        })),
      },
      staff,
    );

    const state: SyncState = {
      shipping: ship.price,
      shippingMethod: ship.name,
      shippingDays: ship.days,
      quotedAt: new Date().toISOString(),
      includeShipping: input.includeShipping,
      prices: Object.fromEntries(variants.map(({ v, price }) => [v.ourSku, price.toFixed(2)])),
      alerts: [],
      okAt: new Date().toISOString(),
    };
    await this.prisma.$transaction(async (tx) => {
      for (const { v, cost } of variants) {
        await tx.product.updateMany({
          where: { parentId: created.id, sku: v.ourSku },
          data: {
            supplierId: VENDOR,
            warehouseId: 'CJ-US',
            cost,
            weight: v.weight ? `${v.weight} g` : null,
            dimensions: v.dimensions,
            ...(input.status === 'ACTIVE' ? { status: 'ACTIVE' } : {}),
          },
        });
      }
      if (existing) await tx.vendorProductLink.delete({ where: { id: existing.id } });
      await tx.vendorProductLink.create({
        data: {
          vendor: VENDOR,
          vendorProductId: pid,
          vendorName: p.name.slice(0, 255),
          parentProductId: created.id,
          skuMap,
          markupPercent: markup,
          importedBy: staff.email,
          syncState: state as unknown as Prisma.InputJsonValue,
          syncedAt: new Date(),
        },
      });
    }, TX.default);
    log.info(`Imported CJ product ${pid} with ${variants.length} variant(s)`);
    return { parentId: created.id, name: created.name, variants: variants.length, shipping: ship };
  }

  async listLinks() {
    const links = await this.prisma.vendorProductLink.findMany({
      where: { vendor: VENDOR, parent: { deleted: false } },
      orderBy: { createdAt: 'desc' },
      include: {
        parent: {
          select: {
            id: true,
            name: true,
            code: true,
            variants: {
              where: { deleted: false },
              select: { price: true, cost: true, status: true, stockQuantity: true, images: { where: { deleted: false }, orderBy: { position: 'asc' }, take: 1, select: { url: true } } },
            },
          },
        },
      },
    });
    return links.map((l) => {
      const v = l.parent.variants;
      const range = (of: number[]) => (of.length ? { min: Math.min(...of), max: Math.max(...of) } : null);
      const state = l.syncState as unknown as SyncState | null;
      return {
        id: l.id,
        parentId: l.parent.id,
        name: l.parent.name,
        code: l.parent.code,
        imageUrl: v[0]?.images[0]?.url ?? null,
        vendorProductId: l.vendorProductId,
        variants: v.length,
        price: range(v.map((x) => Number(x.price))),
        cost: range(v.filter((x) => x.cost).map((x) => Number(x.cost))),
        stock: v.reduce((n, x) => n + x.stockQuantity, 0),
        statuses: [...new Set(v.map((x) => x.status))],
        markupPercent: Number(l.markupPercent),
        shipping: state ? { price: state.shipping, method: state.shippingMethod, days: state.shippingDays, included: state.includeShipping } : null,
        alerts: state?.alerts ?? [],
        syncError: l.syncError,
        syncedAt: l.syncedAt,
        importedBy: l.importedBy,
        createdAt: l.createdAt,
      };
    });
  }

  // ── Stock and price sync ──────────────────────────────────────────────────

  async syncOne(linkId: string) {
    const link = await this.prisma.vendorProductLink.findFirst({ where: { id: linkId, vendor: VENDOR, parent: { deleted: false } } });
    if (!link) throw new ProductNotFoundError(linkId);
    return this.sync(await this.connect(), link);
  }

  /**
   * Syncs the products waiting longest. Each is claimed first, so overlapping
   * runs share the work. Stops at the time budget, or when CJ turns the account
   * away (then the claimed product is due again).
   */
  async syncDue(options: { before?: Date; limit?: number; budgetMs?: number } = {}) {
    const cutoff = options.before ?? new Date();
    /** Passing `before` back continues the same run: products it has done are not due again. */
    const result = { synced: 0, failed: 0, remaining: 0, error: null as string | null, before: cutoff };
    const c = await this.connection();
    if (!c?.row.secrets.API_KEY) return result;
    const until = Date.now() + (options.budgetMs ?? 40_000);
    const due: Prisma.VendorProductLinkWhereInput = {
      vendor: VENDOR,
      parent: { deleted: false },
      OR: [{ syncedAt: null }, { syncedAt: { lt: cutoff } }],
    };
    for (let n = 0; n < (options.limit ?? 50) && Date.now() < until; n++) {
      const link = await this.prisma.vendorProductLink.findFirst({ where: due, orderBy: { syncedAt: { sort: 'asc', nulls: 'first' } } });
      if (!link) break;
      const claimed = await this.prisma.vendorProductLink.updateMany({
        where: { id: link.id, syncedAt: link.syncedAt },
        data: { syncedAt: new Date() },
      });
      if (!claimed.count) continue;
      try {
        await this.sync(c, link);
        result.synced++;
      } catch (err) {
        result.failed++;
        if (err instanceof CjApiError && err.accountWide) {
          await this.prisma.vendorProductLink.update({ where: { id: link.id }, data: { syncedAt: link.syncedAt } });
          result.error = err.message;
          break;
        }
        if (!(err instanceof CjApiError)) log.error(`Syncing CJ product ${link.vendorProductId} failed`, err);
      }
    }
    result.remaining = await this.prisma.vendorProductLink.count({ where: due });
    return result;
  }

  /** The scheduled run: nothing when CJ is absent or automatic sync is off. */
  async scheduledSync(budgetMs?: number) {
    const c = await this.connection();
    if (!c?.row.secrets.API_KEY || c.settings.syncHours === null) return null;
    return this.syncDue({ before: new Date(Date.now() - c.settings.syncHours * 3_600_000), budgetMs });
  }

  /** A webhook said these changed: read them from CJ at the next run. */
  async markDue(ids: { pid?: string; vids?: string[] }) {
    const vids = ids.vids ?? [];
    return this.prisma.$executeRaw`
      UPDATE vendor_product_links SET synced_at = NULL
       WHERE vendor = ${VENDOR}
         AND (vendor_product_id = ${ids.pid ?? ''}
              OR EXISTS (SELECT 1 FROM jsonb_each_text(sku_map) m WHERE m.value = ANY(${vids}::text[])))`;
  }

  /** Takes the cost, price and stock of one product from CJ. CJ's failure leaves ours as they are. */
  private async sync({ client, settings }: CjConnected, link: VendorProductLink) {
    let fetched: Fetched | null = null;
    let gone = false;
    try {
      fetched = await this.fetchProduct(client, link.vendorProductId);
      if (!fetched.product.onSale) gone = true;
      else if (!fetched.stock) throw new CjApiError('CJ did not report stock per variant', 'rejected');
    } catch (err) {
      if (err instanceof CjApiError && err.gone) gone = true;
      else {
        const message = err instanceof Error ? err.message : 'Sync failed';
        await this.prisma.vendorProductLink.updateMany({ where: { id: link.id }, data: { syncError: message.slice(0, 1000), syncedAt: new Date() } });
        throw err;
      }
    }
    this.productCache.delete(link.vendorProductId);

    const skuMap = link.skuMap as Record<string, string>;
    const old = link.syncState as unknown as SyncState | null;
    const state: SyncState = {
      shipping: old?.shipping ?? 0,
      shippingMethod: old?.shippingMethod ?? '',
      shippingDays: old?.shippingDays ?? null,
      quotedAt: old?.quotedAt,
      includeShipping: old?.includeShipping ?? false,
      prices: { ...old?.prices },
      alerts: gone ? ['CJ no longer sells this product; its stock is set to 0'] : [],
      okAt: new Date().toISOString(),
    };
    const changes = { stock: 0, cost: 0, price: 0 };

    const vids = new Set(Object.values(skuMap));
    const stocked = gone ? [] : (fetched?.product.variants ?? []).filter((v) => vids.has(v.vid) && (fetched?.stock?.get(v.vid)?.[settings.stockSource] ?? 0) > 0);
    if (stocked.length && Date.now() - Date.parse(old?.quotedAt ?? '1970-01-01') > QUOTE_MAX_AGE_MS) {
      try {
        const [ship] = await this.freight(client, [{ vid: heaviest(stocked).vid, quantity: 1 }], settings.quoteZip);
        if (ship) Object.assign(state, { shipping: ship.price, shippingMethod: ship.name, shippingDays: ship.days, quotedAt: new Date().toISOString() });
        else state.alerts.push(`CJ offers no shipping for this product to ${settings.quoteZip} now`);
      } catch (err) {
        // The last quote stands; the next sync asks again.
        if (!(err instanceof CjApiError)) throw err;
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Locked in a fixed order: checkout takes the same rows.
      await tx.$queryRaw`SELECT id FROM products WHERE parent_id = ${link.parentProductId}::uuid AND deleted = false ORDER BY id FOR UPDATE`;
      const ours = await tx.product.findMany({ where: { parentId: link.parentProductId, deleted: false, supplierId: VENDOR } });
      const pending = await this.unsentUnits(tx, ours.map((o) => o.id));
      for (const o of ours) {
        const vid = skuMap[o.sku];
        if (!vid) continue;
        const theirs = gone ? undefined : fetched?.product.variants.find((v) => v.vid === vid);
        if (!theirs && !gone) state.alerts.push(`CJ dropped ${o.variantName ?? o.sku}; its stock is set to 0`);
        const atCj = theirs ? (fetched?.stock?.get(vid)?.[settings.stockSource] ?? 0) : 0;
        const stock = Math.max(0, atCj - (pending.get(o.id) ?? 0));
        const data: Prisma.ProductUpdateInput = {};
        if (stock !== o.stockQuantity) {
          data.stockQuantity = stock;
          changes.stock++;
          await tx.stockMovement.create({
            data: { productId: o.id, delta: stock - o.stockQuantity, quantityAfter: stock, source: 'ADJUSTMENT', reason: 'CJ US stock sync', actor: SYNC_ACTOR },
          });
        }
        if (theirs?.cost && theirs.cost > 0) {
          const { price, cost } = priceOf(theirs.cost, state.shipping, link.markupPercent, state.includeShipping);
          if (!o.cost?.equals(cost)) {
            data.cost = cost;
            changes.cost++;
          }
          const byStaff = state.prices[o.sku] !== o.price.toFixed(2);
          let selling = o.price;
          if (!byStaff && settings.autoReprice && !price.equals(o.price)) {
            if (o.mrp && o.mrp.lt(price)) state.alerts.push(`${o.variantName ?? o.sku}: the new price ${price.toFixed(2)} is above its MRP, so it was not changed`);
            else {
              data.price = selling = price;
              state.prices[o.sku] = price.toFixed(2);
              changes.price++;
            }
          }
          if (selling.lt(cost)) state.alerts.push(`${o.variantName ?? o.sku} sells at ${selling.toFixed(2)}, below its cost of ${cost.toFixed(2)} with shipping`);
        }
        if (Object.keys(data).length) await tx.product.update({ where: { id: o.id }, data: { ...data, version: { increment: 1 } } });
      }
      await tx.vendorProductLink.update({
        where: { id: link.id },
        data: { syncState: { ...state, alerts: state.alerts.slice(0, 20) } as unknown as Prisma.InputJsonValue, syncError: null, syncedAt: new Date() },
      });
    }, TX.default);
    return { id: link.id, changes, alerts: state.alerts, gone };
  }

  /** Units sold here that CJ doesn't know of yet: its count still includes them. */
  private async unsentUnits(tx: Prisma.TransactionClient, productIds: string[]): Promise<Map<string, number>> {
    if (!productIds.length) return new Map();
    const rows = await tx.$queryRaw<Array<{ id: string; units: number }>>`
      SELECT i.product_id::text AS id, sum(i.quantity - i.returned_quantity)::int AS units
        FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE i.product_id = ANY(${productIds}::uuid[]) AND i.deleted = false AND o.deleted = false
         AND o.status IN ('PENDING_PAYMENT', 'PAID', 'CONFIRMED')
         AND NOT EXISTS (SELECT 1 FROM vendor_orders v
                          WHERE v.order_id = o.id AND v.vendor = ${VENDOR} AND v.test_mode = false
                            AND v.status = ANY(${CJ_PAID_STATUSES})
                            AND v.request->'products' @> jsonb_build_array(jsonb_build_object('storeLineItemId', i.id::text)))
       GROUP BY i.product_id`;
    return new Map(rows.map((r) => [r.id, r.units]));
  }
}
