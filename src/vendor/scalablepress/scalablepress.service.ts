import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { CatalogAdminService, Staff } from '../../admin/catalog.service';
import { DomainError, OrderNotFoundError, ProductNotFoundError } from '../../common/errors';
import { decimal, oneOf, optionalString, requiredUuid, ValidationError } from '../../common/validation';
import { PRODUCT_STATUSES } from '../../common/enums';
import type { ConnectionResult, IntegrationService, ResolvedIntegration } from '../../integrations/integration.service';
import { PROVIDERS } from '../../integrations/providers';
import { recordOrderEvent } from '../../order/order-events';
import { LIVE_PARENT, vendorProductCounts } from '../../product/live-products';
import type { ImageUploadService } from '../../product/image-upload.service';
import { productPhotos, storePhotos } from './scalablepress.photos';
import { checkActivation, checkActiveProducts } from './scalablepress.activation';
import { ourSku } from './scalablepress.sku';
import { Personalization } from '../../personalize/design-mode';
import { choosePrint, Ink, methodsFor, layoutFor, printFields, samePrint, savedPrint } from './print-method';
import { configuredMode, frontPrintLayout, customerPrintSpec, singlePrintFile } from './scalablepress.personalization';
import {
  ScalablePressApiError,
  ScalablePressClient,
  type ScalablePressCategory,
  type ScalablePressCategoryDetail,
  type ScalablePressConnection,
  type ScalablePressItemsMatrix,
  type ScalablePressProduct,
} from './scalablepress.client';
import { ScalablePressQuotedPriceSchema, ScalablePressUnitQuotes, type ScalablePressUnitQuoteSchema } from './scalablepress.unit-quote';

export const VENDOR = 'SCALABLE_PRESS';
export const SP_CATALOG_SHOW = ['all', 'imported', 'not-imported'] as const;
export type SpCatalogShow = (typeof SP_CATALOG_SHOW)[number];
export const POD_STOCK = 9999;
const CACHE_MS = 15 * 60 * 1000;
const STOCK_CACHE_MS = 60 * 1000;
const STOCK_CACHE_LIMIT = 1000;
const STOCK_PAGE_SIZE = 50;
const STOCK_CONCURRENCY = 10;
const READINESS_QUOTE_ATTEMPTS = 2;
const stockSchema = z.record(z.string(), z.record(z.string(), z.number().int().nonnegative()));
type SupplierStock = Map<string, number>;
type StockProgress = {
  checked: number;
  candidates: number;
  unverified: number;
  product?: { id: string; inStockVariants: number };
};

const stockKey = (color: string, size: string) => `${color.trim().toLowerCase()}::${size.trim().toLowerCase()}`;

export const SP_SHIP_METHODS = ['STANDARD', 'EXPEDITED', 'OVERNIGHT', 'SUPPLIER_DEFAULT'] as const;
type ShipMethod = (typeof SP_SHIP_METHODS)[number];

const SP_SHIP_FEATURE: Record<Exclude<ShipMethod, 'SUPPLIER_DEFAULT'>, string> = {
  STANDARD: 'US-STD',
  EXPEDITED: 'US-EXP',
  OVERNIGHT: 'US-OVN',
};

export const ScalablePressImportSchema = z.object({
  ...printFields,
  subcategoryId: requiredUuid(),
  /** Apply markup to the quoted total less verified supplier shipping, unless staff sets a price. */
  markupPercent: decimal({ positiveOrZero: true, max: 1000 }),
  status: oneOf(PRODUCT_STATUSES),
  /** Vendor SKUs (`color::size`) to import; all variants when absent (at most 100). */
  skus: z.array(z.string().min(1).max(200)).max(100, 'select at most 100 variants').optional(),
  name: optionalString({ max: 255 }),
  brand: optionalString({ max: 100 }),
  printFileUrl: optionalString({ max: 2048 }),
  personalization: Personalization.default('OFF'),
  /** Older clients may still import with the blank-cost markup. */
  quotedPrices: z.array(ScalablePressQuotedPriceSchema).min(1).max(100).optional(),
});

export const ScalablePressLinkUpdateSchema = z.object({
  screenQuote: ScalablePressQuotedPriceSchema.extend({ ink: Ink, shipping: z.number().positive() }).optional(),
  printFileUrl: optionalString({ max: 2048 }),
  customizable: z.boolean().optional(),
  personalization: Personalization.optional(),
}).refine((v) => v.customizable === undefined || v.personalization === undefined || v.customizable === (v.personalization !== 'OFF'), {
  path: ['personalization'], message: 'Conflicting personalization settings',
});

export const ScalablePressSubmitSchema = z.object({
  shipMethod: oneOf(SP_SHIP_METHODS),
});

const url = (v: string | undefined, field: string) => {
  if (!v) return undefined;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
    return v;
  } catch {
    throw new ValidationError({ [field]: 'must be a valid http(s) URL' });
  }
};

const round2 = (n: Prisma.Decimal) => n.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

function countryCode(country: string): string {
  const c = country.trim();
  if (/^[A-Za-z]{2}$/.test(c)) return c.toUpperCase();
  const known: Record<string, string> = {
    'united states': 'US',
    'united states of america': 'US',
    usa: 'US',
    'u.s.': 'US',
    'u.s.a.': 'US',
    canada: 'CA',
    'united kingdom': 'GB',
    uk: 'GB',
    australia: 'AU',
    germany: 'DE',
    france: 'FR',
    india: 'IN',
  };
  const code = known[c.toLowerCase()];
  if (!code) throw new DomainError(409, `Can't map the ship-to country '${country}' to a country code for Scalable Press`);
  return code;
}

function toConnection(i: ResolvedIntegration, timeoutMs: number): ScalablePressConnection {
  const testMode = i.settings.testMode !== false;
  const apiKey = testMode ? (i.secrets.TEST_API_KEY ?? '') : (i.secrets.LIVE_API_KEY ?? '');
  return {
    apiKey,
    testMode,
    apiBaseUrl: (i.baseUrl ?? PROVIDERS.SCALABLE_PRESS.defaultBaseUrl!).replace(/\/+$/, ''),
    timeoutMs,
  };
}

interface FlatVariant {
  sku: string;
  color: string;
  size: string;
  name: string;
  cost: number | null;
  quantity: number;
}

function flattenItems(p: ScalablePressProduct, matrix: ScalablePressItemsMatrix): FlatVariant[] {
  const out: FlatVariant[] = [];
  for (const [colorKey, sizes] of Object.entries(matrix ?? {})) {
    for (const [sizeKey, item] of Object.entries(sizes ?? {})) {
      const color = item.color || colorKey;
      const size = item.size || sizeKey;
      const cost = typeof item.price === 'number' ? Number((item.price / 100).toFixed(2)) : null;
      out.push({
        sku: `${color}::${size}`,
        color,
        size,
        name: `${color} / ${size}`,
        cost,
        quantity: item.quantity ?? 0,
      });
    }
  }
  if (!out.length && p.colors?.length) {
    const fallbackCost = typeof p.properties?.startingAtPrice === 'number' ? Number((p.properties.startingAtPrice / 100).toFixed(2)) : null;
    for (const c of p.colors) {
      for (const size of c.sizes ?? []) {
        out.push({
          sku: `${c.name}::${size}`,
          color: c.name,
          size,
          name: `${c.name} / ${size}`,
          cost: fallbackCost,
          quantity: 0,
        });
      }
    }
  }
  return out;
}

export class ScalablePressService {
  private categoriesCache = new Map<string, { at: number; categories: ScalablePressCategory[] }>();
  private categoryCache = new Map<string, { at: number; detail: ScalablePressCategoryDetail }>();
  private productCache = new Map<string, { at: number; product: ScalablePressProduct; items: ScalablePressItemsMatrix }>();
  private readonly availabilityCache = new Map<string, { expiresAt: number; stock: Promise<SupplierStock | null> }>();
  private readonly unitQuotes = new ScalablePressUnitQuotes(SP_SHIP_FEATURE.STANDARD);
  // Each cached availability snapshot belongs to a single product and connection.
  private readonly readiness = new WeakMap<SupplierStock, ReturnType<ScalablePressService['checkReadiness']>>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly integrations: IntegrationService,
    private readonly catalog: CatalogAdminService,
    private readonly timeoutMs: number,
    private readonly currency: string,
    private readonly imageUploads: ImageUploadService,
  ) {
    this.integrations.registerTester(VENDOR, (i) => this.testConnection(i));
  }

  private async testConnection(i: ResolvedIntegration): Promise<ConnectionResult> {
    const conn = toConnection(i, this.timeoutMs);
    if (!conn.apiKey) {
      const keyName = conn.testMode ? 'TEST_API_KEY' : 'LIVE_API_KEY';
      return { ok: false, message: `Set ${keyName} first` };
    }
    const started = Date.now();
    const cats = await new ScalablePressClient(conn).getCategories();
    const ms = Date.now() - started;
    return {
      ok: true,
      message: `Connected (${conn.testMode ? 'Test' : 'Live'}): ${cats.length} categories in ${ms} ms`,
      detail: { categories: cats.length, mode: conn.testMode ? 'test' : 'live', ms },
    };
  }

  private async connection(): Promise<{ row: ResolvedIntegration; conn: ScalablePressConnection; client: ScalablePressClient } | null> {
    const row = await this.integrations.resolve(VENDOR);
    if (!row) return null;
    const conn = toConnection(row, this.timeoutMs);
    return { row, conn, client: new ScalablePressClient(conn) };
  }

  private async connect() {
    const c = await this.connection();
    if (!c) {
      throw new DomainError(409, 'Scalable Press is not connected yet. Add it under Settings › API integrations.');
    }
    if (!c.conn.apiKey) {
      const keyName = c.conn.testMode ? 'TEST_API_KEY' : 'LIVE_API_KEY';
      throw new DomainError(409, `Set the ${keyName} on the Scalable Press integration first.`);
    }
    return c;
  }

  private async categories(): Promise<ScalablePressCategory[]> {
    const { conn, client } = await this.connect();
    const hit = this.categoriesCache.get(conn.apiKey);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.categories;
    const categories = (await client.getCategories()).sort((a, b) => a.name.localeCompare(b.name));
    this.categoriesCache.set(conn.apiKey, { at: Date.now(), categories });
    return categories;
  }

  private async categoryDetail(categoryId: string): Promise<ScalablePressCategoryDetail> {
    const { conn, client } = await this.connect();
    const key = `${conn.apiKey}:${categoryId}`;
    const hit = this.categoryCache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.detail;
    const detail = await client.getCategory(categoryId);
    this.categoryCache.set(key, { at: Date.now(), detail });
    return detail;
  }

  private async productAndItems(productId: string, connection?: { conn: ScalablePressConnection; client: ScalablePressClient }) {
    const { conn, client } = connection ?? await this.connect();
    const key = JSON.stringify([conn.apiBaseUrl, conn.testMode, conn.apiKey, productId]);
    const hit = this.productCache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit;
    const [product, items] = await Promise.all([
      client.getProduct(productId),
      client.getProductItems(productId).catch((err) => {
        if (err instanceof ScalablePressApiError) return {} as ScalablePressItemsMatrix;
        throw err;
      }),
    ]);
    const entry = { at: Date.now(), product, items };
    this.productCache.set(key, entry);
    return entry;
  }

  private supplierStock(productId: string, conn: ScalablePressConnection, client: ScalablePressClient) {
    const key = JSON.stringify([conn.apiBaseUrl, conn.testMode, conn.apiKey, productId]);
    const cached = this.availabilityCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.stock;
    this.availabilityCache.delete(key);
    if (this.availabilityCache.size >= STOCK_CACHE_LIMIT) {
      const oldest = this.availabilityCache.keys().next().value;
      if (oldest !== undefined) this.availabilityCache.delete(oldest);
    }
    const stock = client.getProductAvailability(productId).then((body) => {
      const colors = stockSchema.parse(body);
      return new Map(Object.entries(colors).flatMap(([color, sizes]) =>
        Object.entries(sizes).map(([size, quantity]) => [stockKey(color, size), quantity] as const),
      ));
    }).catch(() => {
      if (this.availabilityCache.get(key)?.stock === stock) this.availabilityCache.delete(key);
      return null;
    });
    this.availabilityCache.set(key, { expiresAt: Date.now() + STOCK_CACHE_MS, stock });
    return stock;
  }

  async status() {
    const [resolved, counts, ordersSent] = await Promise.all([
      this.connection(),
      vendorProductCounts(this.prisma),
      this.prisma.vendorOrder.count({ where: { vendor: VENDOR, vendorOrderId: { not: null } } }),
    ]);
    const c = counts.get(VENDOR) ?? { inCatalog: 0, live: 0 };
    if (!resolved) {
      return {
        vendor: VENDOR,
        integration: null,
        testKeyConfigured: false,
        liveKeyConfigured: false,
        testMode: true,
        currency: this.currency,
        connection: { ok: false, error: 'Not connected. Add Scalable Press under Settings › API integrations.' },
        importedProducts: c.inCatalog,
        liveProducts: c.live,
        ordersSent,
      };
    }

    const { row, conn, client } = resolved;
    let connection: { ok: boolean; categories?: number; error?: string };
    if (!conn.apiKey) {
      connection = { ok: false, error: `${conn.testMode ? 'TEST_API_KEY' : 'LIVE_API_KEY'} is not set.` };
    } else {
      try {
        const cats = await client.getCategories();
        connection = { ok: true, categories: cats.length };
      } catch (err) {
        connection = { ok: false, error: err instanceof Error ? err.message : 'Scalable Press did not answer' };
      }
    }

    return {
      vendor: VENDOR,
      integration: { slug: row.slug, name: row.name },
      testKeyConfigured: !!row.secrets.TEST_API_KEY,
      liveKeyConfigured: !!row.secrets.LIVE_API_KEY,
      testMode: conn.testMode,
      currency: this.currency,
      connection,
      importedProducts: c.inCatalog,
      liveProducts: c.live,
      ordersSent,
    };
  }

  async listCatalog(
    search?: string, categoryId?: string, show?: SpCatalogShow, stockOffset?: number,
    stream?: { stopped: () => boolean; emit: (progress: StockProgress) => void },
  ) {
    const [cats, links, live] = await Promise.all([
      this.categories(),
      this.prisma.vendorProductLink.findMany({
        where: { vendor: VENDOR, parent: { deleted: false } },
        select: { vendorProductId: true, parentProductId: true },
      }),
      this.prisma.vendorProductLink.findMany({ where: { vendor: VENDOR, parent: LIVE_PARENT }, select: { vendorProductId: true } }),
    ]);

    const selectedCategory =
      categoryId && cats.some((c) => c.categoryId === categoryId)
        ? categoryId
        : (cats.find((c) => c.categoryId === 'short-sleeve-shirts')?.categoryId ?? cats[0]?.categoryId ?? '');

    const detail = selectedCategory ? await this.categoryDetail(selectedCategory) : null;
    const imported = new Map(links.map((l) => [l.vendorProductId, l.parentProductId]));
    const liveIds = new Set(live.map((l) => l.vendorProductId));
    const q = search?.trim().toLowerCase();

    const rows = (detail?.products ?? [])
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || (p.style ?? '').toLowerCase().includes(q))
      .map((p) => ({
        id: p.id,
        name: p.name,
        style: p.style ?? null,
        categoryId: selectedCategory,
        importedParentId: imported.get(p.id) ?? null,
        live: liveIds.has(p.id),
      }));
    // Start streaming with the supplier's featured styles. Keep legacy pages and plain browsing alphabetical.
    if (!stream) rows.sort((a, b) => a.name.localeCompare(b.name));

    const inCatalog = rows.filter((r) => r.importedParentId).length;
    const counts = { all: rows.length, inCatalog, notImported: rows.length - inCatalog };
    const shown = show === 'imported' ? rows.filter((r) => r.importedParentId) : show === 'not-imported' ? rows.filter((r) => !r.importedParentId) : rows;

    const catalog = {
      selectedCategory,
      categories: cats.map((c) => ({ id: c.categoryId, name: c.name, type: c.type ?? null })),
      counts,
    };
    if (stockOffset === undefined) return { ...catalog, products: shown, total: shown.length };

    const offset = Math.min(stockOffset, shown.length);
    const batch = shown.slice(offset, offset + STOCK_PAGE_SIZE);
    const { conn, client } = await this.connect();
    let unverified = 0;
    let checked = offset;
    let next = 0;
    type Match = (typeof shown)[number] & { inStockVariants: number };
    const matches: Array<Match | undefined> = [];
    // Refill each slot independently. One slow product must not stall the other nine.
    const worker = async () => {
      while (next < batch.length && !stream?.stopped()) {
        const index = next++;
        const row = batch[index];
        const stock = await this.supplierStock(row.id, conn, client);
        if (stream?.stopped()) return;
        if (stock === null) unverified++;
        const inStockVariants = stock ? [...stock.values()].filter((quantity) => quantity > 0).length : 0;
        if (inStockVariants) matches[index] = { ...row, inStockVariants };
        stream?.emit({ checked: ++checked, candidates: shown.length, unverified, product: matches[index] });
      }
    };
    await Promise.all(Array.from({ length: Math.min(STOCK_CONCURRENCY, batch.length) }, worker));
    const products = matches.filter((row): row is Match => !!row);
    const end = offset + batch.length;
    return {
      ...catalog,
      products,
      total: products.length,
      stockScan: {
        offset, end, candidates: shown.length, unverified,
        previousOffset: offset > 0 ? Math.max(0, offset - STOCK_PAGE_SIZE) : null,
        nextOffset: end < shown.length ? end : null,
      },
    };
  }

  async catalogProduct(productId: string) {
    const [{ product: p, items }, link, stock] = await Promise.all([
      this.productAndItems(productId),
      this.prisma.vendorProductLink.findFirst({
        where: { vendor: VENDOR, vendorProductId: productId, parent: { deleted: false } },
        select: { parentProductId: true },
      }),
      this.connect().then(({ conn, client }) => this.supplierStock(productId, conn, client)),
    ]);
    const variants = flattenItems(p, items);
    const photos = productPhotos(p);
    const colorHexCodes = new Map(p.colors?.map((color) => [color.name.trim().toLowerCase(), color.hex]));
    const startingAt = typeof p.properties?.startingAtPrice === 'number' ? Number((p.properties.startingAtPrice / 100).toFixed(2)) : null;

    return {
      id: p.productId || productId,
      name: p.name,
      description: p.description ?? undefined,
      brand: p.properties?.brand ?? null,
      style: p.properties?.style ?? null,
      type: p.type ?? null,
      startingAtPrice: startingAt,
      currency: this.currency,
      images: [...new Set(variants.flatMap((v) => photos(v.color)))],
      available: p.available ?? true,
      stockChecked: stock !== null,
      printMethods: methodsFor(p),
      printLayout: p.properties?.dtg || p.properties?.screenprint ? frontPrintLayout : null,
      uploadsEnabled: this.imageUploads.enabled,
      importedParentId: link?.parentProductId ?? null,
      variants: variants.map((v) => ({
        sku: v.sku,
        ourSku: ourSku(productId, v.color, v.size),
        cost: v.cost,
        color: v.color,
        size: v.size,
        name: v.name,
        imageUrl: photos(v.color)[0] ?? null,
        colorHex: colorHexCodes.get(v.color.trim().toLowerCase()) ?? null,
        supplierStock: stock ? stock.get(stockKey(v.color, v.size)) ?? 0 : null,
      })),
    };
  }

  async quoteVariant(productId: string, input: z.output<typeof ScalablePressUnitQuoteSchema>) {
    const [{ product, items }, { client, conn }] = await Promise.all([this.productAndItems(productId), this.connect()]);
    const choice = choosePrint(product, input);
    const variant = flattenItems(product, items).find((v) => v.sku === input.sku);
    if (!variant) throw new ValidationError({ sku: 'unknown Scalable Press variant' });
    const artwork = url(input.printFileUrl, 'printFileUrl');
    return this.unitQuotes.preview(client, conn, productId, variant, artwork, choice);
  }

  async catalogImportReadiness(productId: string) {
    const { conn, client } = await this.connect();
    const stock = await this.supplierStock(productId, conn, client);
    if (!stock) return { status: 'unverified' } as const;
    if (![...stock.values()].some((n) => n > 0)) return { status: 'no-stock' } as const;
    const cached = this.readiness.get(stock);
    if (cached) return cached;
    const pending = this.checkReadiness(productId, conn, client, stock);
    this.readiness.set(stock, pending);
    try {
      const result = await pending;
      if (result.status === 'unverified') this.readiness.delete(stock);
      return result;
    } catch (err) {
      this.readiness.delete(stock);
      throw err;
    }
  }

  private async checkReadiness(productId: string, conn: ScalablePressConnection, client: ScalablePressClient, stock: SupplierStock) {
    try {
      const { product, items } = await this.productAndItems(productId, { conn, client });
      const methods = methodsFor(product);
      if (!methods.length) return { status: 'unsupported' } as const;

      const photos = productPhotos(product);
      const stockedVariants = flattenItems(product, items)
        .map((variant) => ({ variant, quantity: stock.get(stockKey(variant.color, variant.size)) ?? 0 }))
        .filter(({ quantity, variant }) => quantity > 0 && photos(variant.color).length > 0)
        .sort((a, b) => b.quantity - a.quantity);
      if (!stockedVariants.length) return { status: 'unverified' } as const;

      // Verify a stocked variant using the same signed sample quote as the import drawer.
      for (const printMethod of methods) {
        const choice = choosePrint(product, { printMethod });
        for (const { variant } of stockedVariants.slice(0, READINESS_QUOTE_ATTEMPTS)) {
          try {
            const quote = await this.unitQuotes.preview(client, conn, productId, variant, undefined, choice);
            return { status: 'ready', variant: { color: variant.color, size: variant.size }, quote } as const;
          } catch (err) {
            if (!(err instanceof DomainError) && !(err instanceof ScalablePressApiError)) throw err;
          }
        }
      }
    } catch (err) {
      if (!(err instanceof ScalablePressApiError)) throw err;
    }
    return { status: 'unverified' } as const;
  }

  async importProduct(productId: string, input: z.output<typeof ScalablePressImportSchema>, staff: Staff) {
    const existing = await this.prisma.vendorProductLink.findFirst({
      where: { vendor: VENDOR, vendorProductId: productId },
      include: { parent: { select: { deleted: true } } },
    });
    if (existing && !existing.parent.deleted) {
      throw new DomainError(409, 'This Scalable Press product is already in the catalog');
    }

    const { product: p, items } = await this.productAndItems(productId);
    const choice = choosePrint(p, input);
    const requiresQuote = choice.printMethod !== 'dtg';
    if (requiresQuote && (!input.quotedPrices || input.quotedPrices.some(price => price.shipping === undefined))) {
      throw new ValidationError({ quotedPrices: 'Refresh prices for this print method before import' });
    }
    const printSpec = customerPrintSpec(productId, input.personalization, choice);
    const all = flattenItems(p, items);
    const wanted = input.skus ? new Set(input.skus) : null;
    const chosen = wanted ? all.filter((v) => wanted.has(v.sku)) : all;
    if (!chosen.length) throw new ValidationError({ skus: 'select at least one variant' });
    if (chosen.length > 100) {
      throw new ValidationError({ skus: `this product has ${chosen.length} variants; select at most 100` });
    }
    const missing = wanted ? [...wanted].filter((s) => !all.some((v) => v.sku === s)) : [];
    if (missing.length) throw new ValidationError({ skus: `unknown Scalable Press variants: ${missing.slice(0, 5).join(', ')}` });

    const markup = input.markupPercent ?? new Prisma.Decimal(50);
    const printFileUrl = url(input.printFileUrl, 'printFileUrl');
    if (choice.printMethod === 'screenprint' && input.personalization !== 'OFF' && printFileUrl) {
      throw new ValidationError({ printFileUrl: 'Remove the fixed file for customer screen prints' });
    }
    if (requiresQuote) {
      const { conn, client } = await this.connect();
      const stock = await this.supplierStock(productId, conn, client);
      if (!stock || chosen.some(v => (stock.get(stockKey(v.color, v.size)) ?? 0) <= 0)) {
        throw new DomainError(409, 'Refresh supplier stock before importing these variants');
      }
    }
    const quotedPrices = new Map(input.quotedPrices?.map((price) => [price.sku, price]));
    if (input.quotedPrices) {
      if (quotedPrices.size !== input.quotedPrices.length || quotedPrices.size !== chosen.length || chosen.some((v) => !quotedPrices.has(v.sku))) {
        throw new ValidationError({ quotedPrices: 'provide one supplier quote for each selected variant' });
      }
      const { conn } = await this.connect();
      for (const price of quotedPrices.values()) this.unitQuotes.verify(conn, productId, price, printFileUrl, choice);
    }
    const photos = productPhotos(p);
    const skuMap: Record<string, string> = {};

    const variants = chosen.map((v) => {
      const quote = quotedPrices.get(v.sku);
      const cost = new Prisma.Decimal(quote?.total ?? v.cost ?? 0);
      const pricingBase = cost.minus(quote?.shipping ?? 0);
      if (cost.lte(0)) throw new DomainError(409, `Scalable Press has no price for ${v.sku}`);
      const sku = ourSku(productId, v.color, v.size);
      if (skuMap[sku]) throw new DomainError(409, `Two Scalable Press variants map to ${sku}; import them separately`);
      skuMap[sku] = v.sku;
      const images = photos(v.color);
      if (!images.length) throw new DomainError(409, `Scalable Press has no image for ${v.sku}`);
      return {
        sku,
        variantName: v.name.slice(0, 150),
        color: v.color.slice(0, 50),
        size: v.size.slice(0, 50),
        price: round2(quote?.sellingPrice ?? pricingBase.mul(markup.div(100).add(1))),
        mrp: undefined,
        taxRate: undefined,
        stockQuantity: POD_STOCK,
        lowStockThreshold: 0,
        imageUrls: images,
        cost: round2(cost),
      };
    });

    const customizable = input.personalization !== 'OFF';
    if (input.status === 'ACTIVE') {
      checkActivation({ printFileUrl, customizable, printSpec }, this.imageUploads.enabled, variants);
      if (!input.quotedPrices) throw new ValidationError({ quotedPrices: 'Refresh supplier quotes before activation.' });
    }
    await storePhotos(variants, this.imageUploads, staff.id);
    const created = await this.catalog.createProduct(
      {
        name: input.name ?? p.name,
        brand: input.brand ?? p.properties?.brand?.slice(0, 100),
        subcategoryId: input.subcategoryId,
        productType: p.type?.slice(0, 100),
        shortDescription: p.description?.slice(0, 1000),
        description: p.description?.slice(0, 10000),
        // Only expose the product after its supplier costs and print settings are saved.
        status: input.status === 'ACTIVE' ? 'DRAFT' : input.status ?? 'DRAFT',
        featured: undefined,
        variants: variants.map(({ cost: _cost, ...v }) => v),
      },
      staff,
    );

    await this.prisma.$transaction(async (tx) => {
      for (const v of variants) {
        await tx.product.updateMany({ where: { parentId: created.id, sku: v.sku }, data: { supplierId: VENDOR, cost: v.cost } });
      }
      if (existing) await tx.vendorProductLink.delete({ where: { id: existing.id } });
      await tx.vendorProductLink.create({
        data: {
          vendor: VENDOR,
          vendorProductId: productId,
          vendorName: p.name.slice(0, 255),
          parentProductId: created.id,
          skuMap,
          printFileUrl: printFileUrl ?? null,
          customizable,
          printSpec: printSpec ?? Prisma.DbNull,
          markupPercent: markup,
          importedBy: staff.email,
        },
      });
      if (input.status === 'ACTIVE') {
        await tx.product.updateMany({ where: { parentId: created.id, deleted: false }, data: { status: 'ACTIVE' } });
        await checkActiveProducts(tx, [created.id], this.imageUploads.enabled);
      }
    });

    return { parentId: created.id, name: created.name, variants: variants.length };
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
            variants: { where: { deleted: false }, select: { price: true, cost: true, status: true } },
          },
        },
      },
    });
    return links.map((l) => {
      const prices = l.parent.variants.map((v) => Number(v.price));
      return {
        id: l.id,
        parentId: l.parent.id,
        name: l.parent.name,
        code: l.parent.code,
        vendorProductId: l.vendorProductId,
        vendorName: l.vendorName,
        variants: l.parent.variants.length,
        minPrice: prices.length ? Math.min(...prices) : null,
        maxPrice: prices.length ? Math.max(...prices) : null,
        statuses: [...new Set(l.parent.variants.map((v) => v.status))],
        markupPercent: Number(l.markupPercent),
        printFileUrl: l.printFileUrl,
        customizable: l.customizable,
        personalization: configuredMode(l),
        ...savedPrint(l.printSpec),
        printLayout: savedPrint(l.printSpec).printMethod !== 'poster' ? frontPrintLayout : null,
        uploadsEnabled: this.imageUploads.enabled,
        vendorSkus: [...new Set(Object.values(l.skuMap as Record<string, string>))],
        importedBy: l.importedBy,
        createdAt: l.createdAt,
      };
    });
  }

  /** Validate with the supplier before starting the catalog edit transaction. */
  async prepareLinkUpdate(target: { id: string } | { parentProductId: string }, input: z.output<typeof ScalablePressLinkUpdateSchema>) {
    const link = await this.prisma.vendorProductLink.findFirst({ where: { ...target, vendor: VENDOR, parent: { deleted: false } } });
    if (!link) throw new ProductNotFoundError('id' in target ? target.id : target.parentProductId);
    const current = configuredMode(link);
    const mode = input.personalization ?? (input.customizable === false ? 'OFF'
      : input.customizable && current === 'OFF' ? 'BOTH' : current);
    const choice = savedPrint(link.printSpec);
    if (choice.printMethod === 'screenprint' && mode !== 'OFF' && (input.printFileUrl ?? link.printFileUrl)?.trim()) {
      throw new ValidationError({ printFileUrl: 'Clear fixed artwork in Scalable Press settings before enabling customer screen prints' });
    }
    const changesMode = mode !== current || (mode === 'OFF' && link.customizable) || !!input.screenQuote;
    if (input.screenQuote) {
      if (mode === 'OFF' || choice.printMethod !== 'screenprint') {
        throw new ValidationError({ screenQuote: 'Choose customer screen printing before changing the ink' });
      }
      choice.ink = input.screenQuote.ink;
      const { conn } = await this.connect();
      this.unitQuotes.verify(conn, link.vendorProductId, input.screenQuote, undefined, choice);
    }
    if (changesMode && mode !== 'OFF') {
      const { product } = await this.productAndItems(link.vendorProductId);
      if (!methodsFor(product).includes(choice.printMethod)) {
        throw new ValidationError({ personalization: 'The supplier has not confirmed the selected front print method' });
      }
    }
    return {
      where: { id: link.id, vendor: VENDOR, vendorProductId: link.vendorProductId },
      data: {
        printFileUrl: input.printFileUrl === undefined ? undefined : url(input.printFileUrl, 'printFileUrl') ?? null,
        customizable: changesMode ? mode !== 'OFF' : undefined,
        printSpec: changesMode ? customerPrintSpec(link.vendorProductId, mode, choice) ?? Prisma.DbNull : undefined,
      },
    } satisfies Prisma.VendorProductLinkUpdateArgs;
  }

  async updateLink(id: string, input: z.output<typeof ScalablePressLinkUpdateSchema>) {
    const change = await this.prepareLinkUpdate({ id }, input);
    const updated = await this.prisma.$transaction(async (tx) => {
      const link = await tx.vendorProductLink.update(change);
      // A new ink invalidates the previous cost. Bind the replacement receipt
      // to the only mapped draft SKU and never alter its selling price.
      if (input.screenQuote) {
        const receipt = input.screenQuote;
        const variants = await tx.product.findMany({
          where: { parentId: link.parentProductId, deleted: false }, select: { id: true, sku: true },
        });
        const variant = variants[0];
        const mapped = link.skuMap as Record<string, string> | null;
        if (variants.length !== 1 || mapped?.[variant.sku] !== receipt.sku) {
          throw new ValidationError({ screenQuote: 'Quote the exact variant of a single-SKU draft' });
        }
        const result = await tx.product.updateMany({
          where: { id: variant.id, status: 'DRAFT', deleted: false, supplierId: VENDOR, sku: variant.sku },
          data: { cost: receipt.total },
        });
        if (!result.count) throw new DomainError(409, 'Only draft products can change ink');
      }
      await checkActiveProducts(tx, [link.parentProductId], this.imageUploads.enabled);
      return link;
    });
    return { id, printFileUrl: updated.printFileUrl, customizable: updated.customizable, personalization: configuredMode(updated) };
  }

  private async vendorLines(orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, deleted: false },
      include: { items: { where: { deleted: false } }, user: { select: { email: true } } },
    });
    if (!order) throw new OrderNotFoundError(orderId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: order.items.map((i) => i.productId) }, supplierId: VENDOR },
      select: { id: true, sku: true, color: true, size: true, parent: { select: { name: true, vendorLink: true } } },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const designIds = order.items.map((i) => i.designId).filter((d): d is string => !!d);
    const designs = new Map(
      (designIds.length ? await this.prisma.podDesign.findMany({ where: { id: { in: designIds } } }) : []).map((d) => [d.id, d]),
    );
    const lines = order.items
      .filter((i) => byId.has(i.productId))
      .map((i) => {
        const p = byId.get(i.productId)!;
        const link = p.parent.vendorLink;
        const skuMap = (link?.skuMap ?? {}) as Record<string, string>;
        const rawVendorSku = skuMap[p.sku] ?? '';
        const [mappedColor, mappedSize] = rawVendorSku.split('::');
        const design = i.designId ? designs.get(i.designId) : undefined;
        const choice = savedPrint(link?.printSpec);
        const matches = design && design.parentProductId === link?.parentProductId &&
          (choice.printMethod !== 'screenprint' || (design.printFileUrl.endsWith('.eps') &&
            (design.placement as { ink?: string })?.ink === choice.ink));
        return {
          item: i,
          ...choice,
          productName: p.parent.name,
          vendorProductId: link?.vendorProductId ?? '',
          color: mappedColor || p.color || '',
          size: mappedSize || p.size || '',
          printFileUrl: i.designId ? (matches ? design.printFileUrl : null)
            : choice.printMethod === 'screenprint' && link?.customizable ? null : link?.printFileUrl ?? null,
          quantity: i.quantity - i.returnedQuantity,
        };
      })
      .filter((l) => l.quantity > 0);
    return { order, lines };
  }

  async listOrders() {
    const spProducts = await this.prisma.product.findMany({ where: { supplierId: VENDOR }, select: { id: true } });
    const ids = spProducts.map((p) => p.id);
    const orders = ids.length
      ? await this.prisma.order.findMany({
          where: { deleted: false, items: { some: { productId: { in: ids }, deleted: false } } },
          orderBy: { createdAt: 'desc' },
          take: 100,
          include: {
            items: {
              where: { deleted: false, productId: { in: ids } },
              select: { productName: true, sku: true, quantity: true, designId: true, imageUrl: true },
            },
            vendorOrders: { where: { vendor: VENDOR }, orderBy: { createdAt: 'desc' } },
          },
        })
      : [];

    return orders.map((o) => {
      const sent = o.vendorOrders.find((v) => v.vendorOrderId);
      return {
        orderId: o.id,
        orderNumber: o.orderNumber,
        createdAt: o.createdAt,
        status: o.status,
        paymentStatus: o.paymentStatus,
        recipient: o.shipRecipientName,
        shipTo: `${o.shipCity}, ${o.shipState} ${o.shipPostalCode}`,
        items: o.items,
        submission: sent ?? o.vendorOrders[0] ?? null,
        attempts: o.vendorOrders.map((v) => ({
          id: v.id,
          createdAt: v.createdAt,
          status: v.status,
          vendorOrderId: v.vendorOrderId,
          testMode: v.testMode,
          shipMethod: v.shipMethod,
          error: v.error,
          submittedBy: v.submittedBy,
        })),
      };
    });
  }

  async submitOrder(orderId: string, shipMethod: ShipMethod, staff: Staff) {
    const { conn, client } = await this.connect();
    const { order, lines } = await this.vendorLines(orderId);
    if (!lines.length) throw new DomainError(409, 'This order has no Scalable Press items to send');
    if (['CANCELLED', 'REFUNDED', 'PAYMENT_FAILED', 'PENDING_PAYMENT'].includes(order.status)) {
      throw new DomainError(409, `Order ${order.orderNumber} is ${order.status.toLowerCase().replace('_', ' ')}; it can't be sent to Scalable Press`);
    }
    if (!conn.testMode && order.paymentStatus !== 'SUCCEEDED') {
      throw new DomainError(409, `Order ${order.orderNumber} is not paid yet`);
    }
    const already = await this.prisma.vendorOrder.findFirst({
      where: { orderId, vendor: VENDOR, vendorOrderId: { not: null }, testMode: conn.testMode },
    });
    if (already) {
      throw new DomainError(409, `Order ${order.orderNumber} was already sent to Scalable Press (${already.vendorOrderId})`);
    }
    const noArt = [...new Set(lines.filter((l) => !l.printFileUrl).map((l) => l.productName))];
    if (noArt.length) {
      throw new DomainError(409, `Add a print file on the Scalable Press products page first: ${noArt.join(', ')}`);
    }

    const choice = samePrint(lines);
    const artwork = singlePrintFile(lines);
    const address = {
      name: order.shipRecipientName,
      address1: order.shipAddressLine1,
      ...(order.shipAddressLine2 ? { address2: order.shipAddressLine2 } : {}),
      city: order.shipCity,
      state: order.shipState,
      zip: order.shipPostalCode,
      country: countryCode(order.shipCountry),
    };

    const actor = `ADMIN:${staff.email}`;
    const requestSnapshot: Record<string, unknown> = {
      address,
      shipMethod,
      ...choice,
      lines: lines.map((l) => ({
        productId: l.vendorProductId,
        color: l.color,
        size: l.size,
        quantity: l.quantity,
        printFileUrl: l.printFileUrl,
      })),
    };

    try {
      const design = await client.createDesign({
        type: choice.printMethod,
        sides: { front: { artwork, ...layoutFor(choice) } },
      });
      const mode = conn.testMode ? 'test' : 'live';
      if (!design.designId || design.mode !== mode) throw new DomainError(409, 'Check the supplier design and mode');
      const quote = await client.createQuote({
        type: choice.printMethod,
        designId: design.designId,
        products: lines.map((l) => ({
          id: l.vendorProductId,
          color: l.color,
          size: l.size,
          quantity: l.quantity,
        })),
        address,
        features: shipMethod === 'SUPPLIER_DEFAULT' ? undefined : { shipping: SP_SHIP_FEATURE[shipMethod] },
      });

      if (!quote.orderToken || quote.mode !== mode || quote.issues?.length || quote.orderIssues?.length) {
        throw new ScalablePressApiError(409, 'Scalable Press could not confirm the design, shipping or order token', quote);
      }

      const res = await client.placeOrder(quote.orderToken);
      const row = await this.prisma.$transaction(async (tx) => {
        const created = await tx.vendorOrder.create({
          data: {
            vendor: VENDOR,
            orderId,
            vendorOrderId: String(res.orderId),
            status: 'SUBMITTED',
            testMode: conn.testMode,
            shipMethod,
            request: requestSnapshot as Prisma.InputJsonValue,
            response: res as unknown as Prisma.InputJsonValue,
            submittedBy: staff.email,
          },
        });
        await recordOrderEvent(tx, orderId, {
          note: `Sent to Scalable Press${conn.testMode ? ' (test mode)' : ''} as order ${res.orderId}, ${shipMethod.toLowerCase()} shipping`,
          actor,
        });
        return created;
      });
      return { id: row.id, vendorOrderId: row.vendorOrderId, status: row.status, testMode: row.testMode };
    } catch (err) {
      if (err instanceof ScalablePressApiError) {
        await this.prisma.vendorOrder.create({
          data: {
            vendor: VENDOR,
            orderId,
            status: 'FAILED',
            testMode: conn.testMode,
            shipMethod,
            request: requestSnapshot as Prisma.InputJsonValue,
            response: (err.body ?? Prisma.JsonNull) as Prisma.InputJsonValue,
            error: err.message.slice(0, 2000),
            submittedBy: staff.email,
          },
        });
      }
      throw err;
    }
  }

  async refreshSubmission(id: string) {
    const row = await this.prisma.vendorOrder.findFirst({ where: { id, vendor: VENDOR } });
    if (!row) throw new DomainError(404, `Scalable Press submission ${id} was not found`);
    if (!row.vendorOrderId) throw new DomainError(409, 'This attempt was rejected by Scalable Press; there is nothing to refresh');
    const { client } = await this.connect();
    const res = await client.getOrder(row.vendorOrderId);
    const status = (typeof res.status === 'string' && res.status ? res.status : row.status).slice(0, 60);
    const updated = await this.prisma.vendorOrder.update({
      where: { id },
      data: { status, response: res as unknown as Prisma.InputJsonValue },
    });
    const tracking = Array.isArray(res.tracking) ? res.tracking.filter((t): t is string => typeof t === 'string') : [];
    return { id, status: updated.status, tracking, raw: res };
  }
}
