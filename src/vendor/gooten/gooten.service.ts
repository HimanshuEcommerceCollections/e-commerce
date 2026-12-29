import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { CatalogAdminService, Staff } from '../../admin/catalog.service';
import { DomainError, OrderNotFoundError, ProductNotFoundError } from '../../common/errors';
import { decimal, oneOf, optionalString, requiredUuid, ValidationError } from '../../common/validation';
import { PRODUCT_STATUSES } from '../../common/enums';
import type { ConnectionResult, IntegrationService, ResolvedIntegration } from '../../integrations/integration.service';
import { PROVIDERS } from '../../integrations/providers';
import { recordOrderEvent } from '../../order/order-events';
import type { ImageUploadService } from '../../product/image-upload.service';
import { LIVE_PARENT, vendorProductCounts } from '../../product/live-products';
import {
  areaFor,
  GOOTEN,
  GOOTEN_SKU_PREFIX,
  isArea,
  isDisplayImage,
  lineArtwork,
  printProblem,
  probeArtwork,
  readArea,
  sizeProblem,
  vendorSkuOf,
  type GootenPrintData,
  type SkuArea,
  type SkuAreaResult,
} from './gooten.artwork';
import {
  GootenApiError,
  GootenClient,
  type GootenConnection,
  type GootenOrderRequest,
  type GootenProduct,
  type GootenVariant,
} from './gooten.client';

export const VENDOR = GOOTEN;

export const GOOTEN_CATALOG_SHOW = ['all', 'imported', 'not-imported'] as const;
export type GootenCatalogShow = (typeof GOOTEN_CATALOG_SHOW)[number];
/** Print on demand: Gooten makes each unit when ordered, so stock never runs out. */
export const POD_STOCK = 9999;
const SKU_PREFIX = GOOTEN_SKU_PREFIX;
const CACHE_MS = 15 * 60 * 1000;
/** Template reads at once: a product can have 100 SKUs, each with its own. */
const TEMPLATE_CONCURRENCY = 8;

export const SHIP_METHODS = ['STANDARD', 'EXPEDITED', 'OVERNIGHT'] as const;
type ShipMethod = (typeof SHIP_METHODS)[number];

export const GootenImportSchema = z.object({
  subcategoryId: requiredUuid(),
  /** Our price = Gooten's cost × (1 + markup/100). */
  markupPercent: decimal({ positiveOrZero: true, max: 1000 }),
  status: oneOf(PRODUCT_STATUSES),
  /** Gooten SKUs to import; all variants when absent (at most 100). */
  skus: z.array(z.string().min(1).max(200)).max(100, 'select at most 100 variants').optional(),
  name: optionalString({ max: 255 }),
  brand: optionalString({ max: 100 }),
  printFileUrl: optionalString({ max: 2048 }),
});

const fraction = z.number().min(0).max(1);

/** Where shoppers' artwork goes, set on Admin › Gooten › Our products. */
export const PrintSpecSchema = z
  .object({
    vendorSku: z.string().min(1).max(200),
    spaceId: z.string().max(50).nullable(),
    width: z.number().int().min(100).max(20000),
    height: z.number().int().min(100).max(20000),
    dpi: z.number().int().min(50).max(1200).nullable(),
    mockupUrl: z.string().url().max(2048).nullable(),
    area: z.object({ x: fraction, y: fraction, w: fraction.positive(), h: fraction.positive() }),
  })
  .refine((s) => s.area.x + s.area.w <= 1.0001 && s.area.y + s.area.h <= 1.0001, {
    message: 'the print area must fit inside the mockup',
    path: ['area'],
  });
export type PrintSpec = z.output<typeof PrintSpecSchema>;

export const GootenLinkUpdateSchema = z.object({
  /** null or blank removes the print file; absent leaves it. */
  printFileUrl: z.string().trim().max(2048).nullable().optional(),
  customizable: z.boolean().optional(),
  printSpec: PrintSpecSchema.nullable().optional(),
});

export const GootenSubmitSchema = z.object({
  shipMethod: oneOf(SHIP_METHODS),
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

const NOT_A_MOCKUP = 'This is a product photo or preview. Add the print-ready artwork instead.';

/** Default place on the mockup: centred, 40% of its width, keeping the print's shape (mockups are about square). */
function defaultPlacement({ width, height }: SkuArea) {
  const w = 0.4;
  const h = Math.min(0.6, (w * height) / width);
  return { x: (1 - w) / 2, y: Math.max(0, (1 - h) / 2 - 0.05), w, h };
}

const round2 = (n: Prisma.Decimal) => n.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/** Gooten SKUs may hold characters our SKU column refuses. */
const ourSku = (vendorSku: string) => `${SKU_PREFIX}${vendorSku.replace(/[^A-Za-z0-9._-]+/g, '-')}`.slice(0, 100);

const option = (v: GootenVariant, name: string) => v.Options.find((o) => o.Name.toLowerCase() === name)?.Value;

/** "Color"/"Size" fill our columns; the rest ("Print Area", …) make the variant name. */
function variantFields(v: GootenVariant) {
  const color = option(v, 'color');
  const size = option(v, 'size');
  const other = v.Options.filter((o) => !['color', 'size'].includes(o.Name.toLowerCase()))
    .map((o) => o.Value)
    .filter(Boolean);
  const name = [color, size, ...other].filter(Boolean).join(' / ');
  return {
    color: color?.slice(0, 50),
    size: size?.slice(0, 50),
    variantName: (name || v.Sku).slice(0, 150),
    optionImage: v.Options.find((o) => o.ImageUrl)?.ImageUrl,
  };
}

function productTexts(p: GootenProduct) {
  const info = [...(p.Info ?? [])].sort((a, b) => (a.Index ?? 0) - (b.Index ?? 0));
  const paragraphs = info.filter((i) => i.ContentType === 'Text').flatMap((i) => i.Content).filter(Boolean);
  const facts = info
    .filter((i) => i.ContentType === 'List' && i.Key)
    .map((i) => `${i.Key}: ${i.Content.join(', ')}`);
  const placeholder = !p.ShortDescription || /^short description$/i.test(p.ShortDescription.trim());
  return {
    shortDescription: (placeholder ? paragraphs[0] : p.ShortDescription)?.slice(0, 1000),
    description: [...paragraphs, ...(facts.length ? ['', ...facts] : [])].join('\n').slice(0, 10000) || undefined,
  };
}

const productImages = (p: GootenProduct) => [...new Set((p.Images ?? []).map((i) => i.Url).filter(Boolean))];

/** Our ship-to country column holds an ISO code or a name. */
function countryCode(country: string): string {
  const c = country.trim();
  if (/^[A-Za-z]{2}$/.test(c)) return c.toUpperCase();
  const known: Record<string, string> = {
    'united states': 'US', 'united states of america': 'US', usa: 'US', 'u.s.': 'US', 'u.s.a.': 'US',
    canada: 'CA', 'united kingdom': 'GB', uk: 'GB', australia: 'AU', germany: 'DE', france: 'FR', india: 'IN',
  };
  const code = known[c.toLowerCase()];
  if (!code) throw new DomainError(409, `Can't map the ship-to country '${country}' to a country code for Gooten`);
  return code;
}

function splitName(full: string) {
  const parts = full.trim().split(/\s+/);
  const last = parts.length > 1 ? parts.pop()! : '-';
  return { FirstName: parts.join(' ') || '-', LastName: last };
}

const toConnection = (i: ResolvedIntegration, timeoutMs: number): GootenConnection => ({
  recipeId: i.secrets.RECIPE_ID ?? '',
  partnerBillingKey: i.secrets.PARTNER_BILLING_KEY ?? '',
  testMode: i.settings.testMode !== false,
  apiBaseUrl: (i.baseUrl ?? PROVIDERS.GOOTEN.defaultBaseUrl!).replace(/\/+$/, ''),
  timeoutMs,
});

export class GootenService {
  /** Keyed by recipe ID, so a changed recipe never serves the old catalog. */
  private catalogCache = new Map<string, { at: number; products: GootenProduct[] }>();
  private variantCache = new Map<string, { at: number; variants: GootenVariant[] }>();
  private areaCache = new Map<string, { at: number; area: SkuAreaResult }>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly integrations: IntegrationService,
    private readonly catalog: CatalogAdminService,
    private readonly timeoutMs: number,
    private readonly currency: string,
    private readonly images: Pick<ImageUploadService, 'owns'>,
  ) {
    integrations.registerTester(VENDOR, (i) => this.testConnection(i));
  }

  // ── Connection ────────────────────────────────────────────────────────────

  /** The enabled Gooten integration's credentials, or null when there is none. */
  private async connection(): Promise<{ conn: GootenConnection; client: GootenClient; integration: ResolvedIntegration } | null> {
    const integration = await this.integrations.resolve(VENDOR);
    if (!integration) return null;
    const conn = toConnection(integration, this.timeoutMs);
    return { conn, client: new GootenClient(conn), integration };
  }

  private async connect() {
    const c = await this.connection();
    if (!c) throw new DomainError(409, 'Gooten is not connected. Add it under Settings › API integrations.');
    return c;
  }

  /** Used by Settings › API integrations › Test connection. */
  async testConnection(i: ResolvedIntegration): Promise<ConnectionResult> {
    const conn = toConnection(i, this.timeoutMs);
    if (!conn.recipeId) return { ok: false, message: 'Add the recipe ID first' };
    const res = await new GootenClient(conn).products('US', this.currency);
    const count = (res.Products ?? []).length;
    return {
      ok: true,
      message: `Connected: ${count} Gooten products available${conn.partnerBillingKey ? '' : '; add the partner billing key to send orders'}`,
      detail: { products: count, testMode: conn.testMode },
    };
  }

  async status() {
    const [products, ordersSent, c] = await Promise.all([
      vendorProductCounts(this.prisma).then((m) => m.get(VENDOR) ?? { inCatalog: 0, live: 0 }),
      this.prisma.vendorOrder.count({ where: { vendor: VENDOR, vendorOrderId: { not: null } } }),
      this.connection(),
    ]);
    let connection: { ok: boolean; products?: number; error?: string };
    if (!c) connection = { ok: false, error: 'Gooten is not connected. Add it under Settings › API integrations.' };
    else {
      try {
        connection = { ok: true, products: (await this.products(c)).length };
      } catch (err) {
        connection = { ok: false, error: err instanceof Error ? err.message : 'Unknown error' };
      }
    }
    return {
      vendor: VENDOR,
      integration: c ? { slug: c.integration.slug, name: c.integration.name } : null,
      recipeIdConfigured: !!c?.conn.recipeId,
      billingKeyConfigured: !!c?.conn.partnerBillingKey,
      testMode: c?.conn.testMode ?? true,
      currency: this.currency,
      connection,
      /** Gooten products in our catalog (not deleted), and of those, live on the storefront. */
      importedProducts: products.inCatalog,
      liveProducts: products.live,
      ordersSent,
    };
  }

  // ── Catalog ───────────────────────────────────────────────────────────────

  private async products(c?: { conn: GootenConnection; client: GootenClient }): Promise<GootenProduct[]> {
    const { conn, client } = c ?? (await this.connect());
    const hit = this.catalogCache.get(conn.recipeId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.products;
    const res = await client.products('US', this.currency);
    const products = (res.Products ?? []).filter((p) => p.HasAvailableProductVariants !== false && !p.IsComingSoon);
    this.catalogCache.set(conn.recipeId, { at: Date.now(), products });
    return products;
  }

  private async variants(productId: number): Promise<GootenVariant[]> {
    const { conn, client } = await this.connect();
    const key = `${conn.recipeId}:${productId}`;
    const hit = this.variantCache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.variants;
    const res = await client.productVariants(productId, 'US', this.currency);
    const variants = res.ProductVariants ?? [];
    this.variantCache.set(key, { at: Date.now(), variants });
    return variants;
  }

  private async product(productId: number) {
    const p = (await this.products()).find((x) => x.Id === productId);
    if (!p) throw new DomainError(404, `Gooten product ${productId} was not found`);
    return p;
  }

  /**
   * Gooten's catalog, with the products already in ours marked (and whether
   * they are live on the storefront). `show` narrows to imported or not-imported
   * products; `counts` are over the search and category, before `show`.
   */
  async listCatalog(search?: string, category?: string, show?: GootenCatalogShow) {
    const [products, links, live] = await Promise.all([
      this.products(),
      this.prisma.vendorProductLink.findMany({
        where: { vendor: VENDOR, parent: { deleted: false } },
        select: { vendorProductId: true, parentProductId: true },
      }),
      this.prisma.vendorProductLink.findMany({ where: { vendor: VENDOR, parent: LIVE_PARENT }, select: { vendorProductId: true } }),
    ]);
    const imported = new Map(links.map((l) => [l.vendorProductId, l.parentProductId]));
    const liveIds = new Set(live.map((l) => l.vendorProductId));
    const q = search?.trim().toLowerCase();
    const categories = [...new Set(products.flatMap((p) => (p.Categories ?? []).map((c) => c.Name).filter((n): n is string => !!n)))].sort();
    const rows = products
      .filter((p) => !q || p.Name.toLowerCase().includes(q) || String(p.Id) === q)
      .filter((p) => !category || (p.Categories ?? []).some((c) => c.Name === category))
      .map((p) => ({
        id: p.Id,
        name: p.Name,
        shortDescription: productTexts(p).shortDescription ?? null,
        retailPrice: p.RetailPrice?.Price ?? null,
        currency: p.RetailPrice?.CurrencyCode ?? this.currency,
        imageUrl: productImages(p)[0] ?? null,
        categories: (p.Categories ?? []).map((c) => c.Name).filter(Boolean),
        importedParentId: imported.get(String(p.Id)) ?? null,
        /** In our catalog and live on the storefront now. */
        live: liveIds.has(String(p.Id)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const inCatalog = rows.filter((r) => r.importedParentId).length;
    const counts = { all: rows.length, inCatalog, notImported: rows.length - inCatalog };
    const shown = show === 'imported' ? rows.filter((r) => r.importedParentId) : show === 'not-imported' ? rows.filter((r) => !r.importedParentId) : rows;
    return { products: shown, categories, total: shown.length, counts };
  }

  async catalogProduct(productId: number) {
    const p = await this.product(productId);
    const variants = await this.variants(productId);
    const link = await this.prisma.vendorProductLink.findFirst({
      where: { vendor: VENDOR, vendorProductId: String(productId), parent: { deleted: false } },
      select: { parentProductId: true },
    });
    const texts = productTexts(p);
    return {
      id: p.Id,
      name: p.Name,
      ...texts,
      retailPrice: p.RetailPrice?.Price ?? null,
      currency: p.RetailPrice?.CurrencyCode ?? this.currency,
      images: productImages(p),
      categories: (p.Categories ?? []).map((c) => c.Name).filter(Boolean),
      importedParentId: link?.parentProductId ?? null,
      variants: variants.map((v) => {
        const f = variantFields(v);
        return {
          sku: v.Sku,
          ourSku: ourSku(v.Sku),
          cost: v.PriceInfo?.Price ?? null,
          color: f.color ?? null,
          size: f.size ?? null,
          name: f.variantName,
          options: v.Options.map((o) => ({ name: o.Name, value: o.Value })),
          imageUrl: f.optionImage ?? null,
        };
      }),
    };
  }

  /**
   * Adds a Gooten product to our catalog through the regular Add-product path
   * (same checks, codes, slugs and stock log), then marks its SKUs as Gooten's.
   */
  async importProduct(productId: number, input: z.output<typeof GootenImportSchema>, staff: Staff) {
    const existing = await this.prisma.vendorProductLink.findFirst({
      where: { vendor: VENDOR, vendorProductId: String(productId) },
      include: { parent: { select: { deleted: true } } },
    });
    if (existing && !existing.parent.deleted) {
      throw new DomainError(409, 'This Gooten product is already in the catalog');
    }

    const p = await this.product(productId);
    const all = await this.variants(productId);
    const wanted = input.skus ? new Set(input.skus) : null;
    const chosen = wanted ? all.filter((v) => wanted.has(v.Sku)) : all;
    if (!chosen.length) throw new ValidationError({ skus: 'select at least one variant' });
    if (chosen.length > 100) {
      throw new ValidationError({ skus: `this product has ${chosen.length} variants; select at most 100` });
    }
    const missing = wanted ? [...wanted].filter((s) => !all.some((v) => v.Sku === s)) : [];
    if (missing.length) throw new ValidationError({ skus: `unknown Gooten SKUs: ${missing.slice(0, 5).join(', ')}` });

    const markup = input.markupPercent ?? new Prisma.Decimal(50);
    const printFileUrl = url(input.printFileUrl, 'printFileUrl');
    if (printFileUrl && productImages(p).includes(printFileUrl)) throw new ValidationError({ printFileUrl: NOT_A_MOCKUP });
    const printSpec = printFileUrl ? await this.printData(chosen.map((v) => v.Sku), null, printFileUrl) : null;
    const fallbackImages = productImages(p);
    const texts = productTexts(p);
    const skuMap: Record<string, string> = {};

    const variants = chosen.map((v) => {
      const cost = new Prisma.Decimal(v.PriceInfo?.Price ?? 0);
      if (cost.lte(0)) throw new DomainError(409, `Gooten has no price for ${v.Sku}`);
      const f = variantFields(v);
      const sku = ourSku(v.Sku);
      if (skuMap[sku]) throw new DomainError(409, `Two Gooten SKUs map to ${sku}; import them separately`);
      skuMap[sku] = v.Sku;
      const images = [...new Set([f.optionImage, ...fallbackImages].filter((u): u is string => !!u))].slice(0, 5);
      if (!images.length) throw new DomainError(409, `Gooten has no image for ${v.Sku}`);
      return {
        sku,
        variantName: f.variantName,
        color: f.color,
        size: f.size,
        price: round2(cost.mul(markup.div(100).add(1))),
        mrp: undefined,
        taxRate: undefined,
        stockQuantity: POD_STOCK,
        lowStockThreshold: 0,
        imageUrls: images,
        cost: round2(cost),
      };
    });

    const created = await this.catalog.createProduct(
      {
        name: input.name ?? p.Name,
        brand: input.brand,
        subcategoryId: input.subcategoryId,
        productType: p.Categories?.[0]?.Name?.slice(0, 100),
        shortDescription: texts.shortDescription,
        description: texts.description,
        status: input.status ?? 'DRAFT',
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
          vendorProductId: String(productId),
          vendorName: p.Name.slice(0, 255),
          parentProductId: created.id,
          skuMap,
          printFileUrl: printFileUrl ?? null,
          printSpec: printSpec ? (printSpec as unknown as Prisma.InputJsonValue) : undefined,
          markupPercent: markup,
          importedBy: staff.email,
        },
      });
    });
    return { parentId: created.id, name: created.name, variants: variants.length };
  }

  /** Catalog products Gooten fulfils. */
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
            variants: { where: { deleted: false }, select: { sku: true, price: true, cost: true, status: true } },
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
        printSpec: (l.printSpec as PrintSpec | null) ?? null,
        /** Variants shoppers can't order because Gooten couldn't print them, and why. */
        printProblems: l.parent.variants.flatMap((v) => {
          const area = areaFor(l.printSpec, vendorSkuOf(l.skuMap, v.sku));
          const problem = l.customizable ? (isArea(area) ? null : area.problem) : printProblem(l, v.sku, null);
          return problem ? [{ sku: v.sku, problem }] : [];
        }),
        vendorSkus: [...new Set(Object.values(l.skuMap as Record<string, string>))],
        importedBy: l.importedBy,
        createdAt: l.createdAt,
      };
    });
  }

  async updateLink(id: string, input: z.output<typeof GootenLinkUpdateSchema>) {
    const link = await this.prisma.vendorProductLink.findFirst({ where: { id, vendor: VENDOR } });
    if (!link) throw new ProductNotFoundError(id);
    const skus = [...new Set(Object.values(link.skuMap as Record<string, string>))];
    const stored = link.printSpec as GootenPrintData | null;
    const spec = input.printSpec === undefined ? stored : input.printSpec;
    if (spec && !skus.includes(spec.vendorSku)) {
      throw new ValidationError({ 'printSpec.vendorSku': 'must be one of this product’s Gooten SKUs' });
    }
    const customizable = input.customizable ?? link.customizable;
    if (customizable && !spec) {
      throw new ValidationError({ customizable: 'load the print area from Gooten before turning on personalization' });
    }
    const printFileUrl = input.printFileUrl === undefined ? link.printFileUrl : url(input.printFileUrl ?? undefined, 'printFileUrl') ?? null;
    // Print sizes come from Gooten, not from the form; a file is opened and measured before it is accepted.
    const printSpec = customizable || printFileUrl ? await this.printData(skus, spec, printFileUrl) : spec;
    const updated = await this.prisma.vendorProductLink.update({
      where: { id },
      data: { printFileUrl, customizable, printSpec: printSpec ? (printSpec as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
    });
    return { id, printFileUrl: updated.printFileUrl, customizable: updated.customizable, printSpec: updated.printSpec };
  }

  /** Each SKU's own print area, from Gooten's templates. */
  private async skuAreas(skus: string[]): Promise<Record<string, SkuAreaResult>> {
    const { conn, client } = await this.connect();
    const queue = [...new Set(skus)];
    const areas: Record<string, SkuAreaResult> = {};
    const worker = async () => {
      for (let sku = queue.shift(); sku !== undefined; sku = queue.shift()) {
        const key = `${conn.recipeId}:${sku}`;
        const hit = this.areaCache.get(key);
        if (hit && Date.now() - hit.at < CACHE_MS) {
          areas[sku] = hit.area;
          continue;
        }
        areas[sku] = readArea(await client.productTemplates(sku));
        this.areaCache.set(key, { at: Date.now(), area: areas[sku]! });
      }
    };
    await Promise.all(Array.from({ length: Math.min(TEMPLATE_CONCURRENCY, queue.length) }, worker));
    return areas;
  }

  /** Opens and measures a print file. Our own storage never redirects, so a redirect there is refused. */
  private probe(url: string) {
    return probeArtwork(url, this.timeoutMs, this.images.owns(url) ? 0 : undefined);
  }

  /** The print_spec to store: staff's mockup and placement, Gooten's print areas, and the checked print file. */
  private async printData(skus: string[], spec: PrintSpec | null, printFileUrl: string | null): Promise<GootenPrintData> {
    const areas = await this.skuAreas(skus);
    const vendorSku = spec?.vendorSku ?? skus.find((s) => isArea(areas[s])) ?? skus[0]!;
    const base = areas[vendorSku]!;
    if (!isArea(base)) throw new DomainError(409, `${vendorSku} ${base.problem}`);
    let file: GootenPrintData['file'] = null;
    if (printFileUrl) {
      if (printFileUrl === spec?.mockupUrl || (await isDisplayImage(this.prisma, printFileUrl))) {
        throw new ValidationError({ printFileUrl: NOT_A_MOCKUP });
      }
      const found = await this.probe(printFileUrl);
      if ('problem' in found) throw new ValidationError({ printFileUrl: `The print file ${found.problem}` });
      // Sizes it doesn't fit stay unavailable; it has to fit at least one.
      const problems = Object.values(areas).map((a) => (isArea(a) ? sizeProblem(found, a) : a.problem));
      if (problems.every(Boolean)) throw new ValidationError({ printFileUrl: `The print file ${sizeProblem(found, base) ?? problems[0]}` });
      file = { url: printFileUrl, ...found };
    }
    return {
      mockupUrl: spec?.mockupUrl ?? null,
      area: spec?.area ?? defaultPlacement(base),
      ...base,
      vendorSku,
      skus: areas,
      file,
    };
  }

  // ── Personalization (shoppers' own artwork) ──────────────────────────────

  /**
   * Reads the print area of one of this product's SKUs from Gooten's
   * producttemplates: the printed Image layer of the default template's
   * space gives the print file's pixel size. The preview area on the mockup is
   * a centred guess that staff adjust; an existing one is kept.
   */
  async loadPrintSpec(linkId: string, vendorSku?: string): Promise<PrintSpec> {
    const link = await this.prisma.vendorProductLink.findFirst({
      where: { id: linkId, vendor: VENDOR },
      include: { parent: { select: { variants: { where: { deleted: false }, select: { images: { where: { deleted: false }, orderBy: { position: 'asc' }, take: 1 } }, take: 1 } } } },
    });
    if (!link) throw new ProductNotFoundError(linkId);
    const skus = Object.values(link.skuMap as Record<string, string>);
    const sku = vendorSku ?? skus[0];
    if (!sku || !skus.includes(sku)) throw new ValidationError({ vendorSku: 'must be one of this product’s Gooten SKUs' });

    const found = (await this.skuAreas([sku]))[sku]!;
    if (!isArea(found)) throw new DomainError(409, `${sku} ${found.problem}`);

    const previous = link.printSpec as PrintSpec | null;
    const mockupUrl = previous?.mockupUrl ?? link.parent.variants[0]?.images[0]?.url ?? null;
    return { vendorSku: sku, ...found, mockupUrl, area: previous?.area ?? defaultPlacement(found) };
  }

  /**
   * Asks Gooten for a mockup of a print file on a SKU. Best effort: null when
   * Gooten is not connected or refuses (the browser's preview stands in).
   */
  async vendorPreview(vendorSku: string, spaceId: string | null, printFileUrl: string): Promise<string | null> {
    const c = await this.connection();
    if (!c?.conn.recipeId) return null;
    try {
      const res = await c.client.productPreview({
        SKU: vendorSku,
        Template: 'Single',
        Images: [{ Image: { Url: printFileUrl, MaxFit: 'true' }, ...(spaceId ? { SpaceId: spaceId } : {}) }],
        MaxWidth: 1000,
        MaxHeight: 1000,
      });
      return res.Images?.[0]?.Url ?? null;
    } catch {
      return null;
    }
  }

  // ── Orders ────────────────────────────────────────────────────────────────

  private async vendorLines(orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, deleted: false },
      include: { items: { where: { deleted: false } }, user: { select: { email: true } } },
    });
    if (!order) throw new OrderNotFoundError(orderId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: order.items.map((i) => i.productId) }, supplierId: VENDOR },
      select: { id: true, sku: true, parent: { select: { name: true, vendorLink: true } } },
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
        return {
          item: i,
          productName: p.parent.name,
          vendorSku: vendorSkuOf(link?.skuMap, p.sku),
          artwork: lineArtwork(link, i.designId, i.designId ? designs.get(i.designId) : null),
          quantity: i.quantity - i.returnedQuantity,
        };
      })
      .filter((l) => l.quantity > 0);
    return { order, lines };
  }

  /**
   * The image Gooten gets for each line, checked just before sending: the file
   * is opened over the web, measured, and matched to that SKU's print area.
   * A customer's design must be in our own storage; staff may link a print
   * file elsewhere. Any problem stops the whole order, so nothing is printed wrong.
   */
  private async checkedArtwork(lines: Awaited<ReturnType<GootenService['vendorLines']>>['lines']) {
    const problems: string[] = [];
    for (const l of lines) {
      if ('problem' in l.artwork) problems.push(`${l.productName}: ${l.artwork.problem}`);
      else if (l.item.designId && !this.images.owns(l.artwork.url)) problems.push(`${l.productName}: the customer's design is not in our image storage`);
    }
    const images: GootenOrderRequest['Items'][number]['Images'] = [];
    if (!problems.length) {
      const areas = await this.skuAreas(lines.map((l) => l.vendorSku));
      const urls = [...new Set(lines.flatMap((l) => ('url' in l.artwork ? [l.artwork.url] : [])))];
      const files = new Map(
        await Promise.all(
          urls.map(async (u) => {
            const found = (await isDisplayImage(this.prisma, u)) ? { problem: 'is a product photo or preview' } : await this.probe(u);
            return [u, found] as const;
          }),
        ),
      );
      for (const l of lines) {
        if ('problem' in l.artwork) continue;
        const area = areas[l.vendorSku]!;
        const file = files.get(l.artwork.url)!;
        const problem = !isArea(area) ? `${l.vendorSku} ${area.problem}` : 'problem' in file ? `the print file ${file.problem}` : sizeProblem(file, area);
        if (problem) problems.push(`${l.productName}: ${problem}`);
        else images.push({ Url: l.artwork.url, Index: 0, ...(isArea(area) && area.spaceId ? { SpaceId: area.spaceId } : {}) });
      }
    }
    if (problems.length) {
      throw new DomainError(409, `Not sent to Gooten. Fix the print file first. ${[...new Set(problems)].join('; ')}`.slice(0, 1000));
    }
    return images;
  }

  /** Orders holding Gooten items, newest first, with what was sent for each. */
  async listOrders() {
    const gootenProducts = await this.prisma.product.findMany({ where: { supplierId: VENDOR }, select: { id: true } });
    const ids = gootenProducts.map((p) => p.id);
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
    if (!lines.length) throw new DomainError(409, 'This order has no Gooten items to send');
    if (['CANCELLED', 'REFUNDED', 'PAYMENT_FAILED', 'PENDING_PAYMENT'].includes(order.status)) {
      throw new DomainError(409, `Order ${order.orderNumber} is ${order.status.toLowerCase().replace('_', ' ')}; it can't be sent to Gooten`);
    }
    if (!conn.testMode && order.paymentStatus !== 'SUCCEEDED') {
      throw new DomainError(409, `Order ${order.orderNumber} is not paid yet`);
    }
    const already = await this.prisma.vendorOrder.findFirst({
      where: { orderId, vendor: VENDOR, vendorOrderId: { not: null }, testMode: conn.testMode },
    });
    if (already) {
      throw new DomainError(409, `Order ${order.orderNumber} was already sent to Gooten (${already.vendorOrderId})`);
    }
    const images = await this.checkedArtwork(lines);

    const address = {
      ...splitName(order.shipRecipientName),
      Line1: order.shipAddressLine1,
      Line2: order.shipAddressLine2 ?? undefined,
      City: order.shipCity,
      State: order.shipState,
      CountryCode: countryCode(order.shipCountry),
      PostalCode: order.shipPostalCode,
      Phone: order.shipPhone ?? undefined,
      Email: order.customerEmail ?? order.user?.email ?? undefined,
      IsBusinessAddress: false,
    };

    // Gooten wants its ship-method Id for this destination and these SKUs.
    const quote = await client.shippingPrices({
      ShipToPostalCode: address.PostalCode,
      ShipToCountry: address.CountryCode,
      ShipToState: address.State,
      CurrencyCode: this.currency,
      LanguageCode: 'en',
      Items: lines.map((l) => ({ SKU: l.vendorSku, Quantity: l.quantity })),
    });
    const methodFor = (sku: string) => {
      const group = quote.Result?.find((r) => r.SKUs.includes(sku)) ?? quote.Result?.[0];
      const opt = group?.ShipOptions.find((o) => o.MethodType.toUpperCase() === shipMethod);
      if (!opt) {
        const offered = group?.ShipOptions.map((o) => o.MethodType).join(', ') || 'none';
        throw new DomainError(409, `Gooten doesn't offer ${shipMethod.toLowerCase()} shipping for ${sku} to this address (offered: ${offered})`);
      }
      return opt.Id;
    };

    const request: Omit<GootenOrderRequest, 'Payment'> = {
      ShipToAddress: address,
      BillingAddress: address,
      Items: lines.map((l, i) => ({
        Quantity: l.quantity,
        SKU: l.vendorSku,
        ShipCarrierMethodId: methodFor(l.vendorSku),
        SourceId: l.item.id,
        Images: [images[i]!],
      })),
      IsInTestMode: conn.testMode,
      SourceId: order.orderNumber,
    };

    const actor = `ADMIN:${staff.email}`;
    try {
      const res = await client.submitOrder(request);
      const row = await this.prisma.$transaction(async (tx) => {
        const created = await tx.vendorOrder.create({
          data: {
            vendor: VENDOR,
            orderId,
            vendorOrderId: String(res.Id),
            status: 'SUBMITTED',
            testMode: conn.testMode,
            shipMethod,
            request: request as unknown as Prisma.InputJsonValue,
            response: res as unknown as Prisma.InputJsonValue,
            submittedBy: staff.email,
          },
        });
        await recordOrderEvent(tx, orderId, {
          note: `Sent to Gooten${conn.testMode ? ' (test mode)' : ''} as order ${res.Id}, ${shipMethod.toLowerCase()} shipping`,
          actor,
        });
        return created;
      });
      return { id: row.id, vendorOrderId: row.vendorOrderId, status: row.status, testMode: row.testMode };
    } catch (err) {
      if (err instanceof GootenApiError) {
        await this.prisma.vendorOrder.create({
          data: {
            vendor: VENDOR,
            orderId,
            status: 'FAILED',
            testMode: conn.testMode,
            shipMethod,
            request: request as unknown as Prisma.InputJsonValue,
            response: (err.body ?? Prisma.JsonNull) as Prisma.InputJsonValue,
            error: err.message.slice(0, 2000),
            submittedBy: staff.email,
          },
        });
      }
      throw err;
    }
  }

  /** Reads the order back from Gooten and stores its item statuses. */
  async refreshSubmission(id: string) {
    const row = await this.prisma.vendorOrder.findFirst({ where: { id, vendor: VENDOR } });
    if (!row) throw new DomainError(404, `Gooten submission ${id} was not found`);
    if (!row.vendorOrderId) throw new DomainError(409, 'This attempt was rejected by Gooten; there is nothing to refresh');
    const { client } = await this.connect();
    const res = await client.getOrder(row.vendorOrderId);
    const items = Array.isArray(res.Items) ? (res.Items as Array<Record<string, unknown>>) : [];
    const statuses = [...new Set(items.map((i) => i.Status).filter((s): s is string => typeof s === 'string' && s !== ''))];
    const status = (statuses.join(', ') || (typeof res.Status === 'string' ? res.Status : '') || row.status).slice(0, 60);
    const updated = await this.prisma.vendorOrder.update({
      where: { id },
      data: { status, response: res as Prisma.InputJsonValue },
    });
    const tracking = items
      .map((i) => (typeof i.TrackingNumber === 'string' ? i.TrackingNumber : null))
      .filter(Boolean);
    return { id, status: updated.status, tracking: [...new Set(tracking)], raw: res };
  }
}
