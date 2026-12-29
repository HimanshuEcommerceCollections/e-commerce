import type { PodDesign, Prisma, PrismaClient, VendorProductLink } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../common/errors';
import { optionalUuid, requiredUuid, ValidationError } from '../common/validation';
import type { Db } from '../db';
import type { ImageUploadService } from '../product/image-upload.service';
import type { GootenService, PrintSpec } from '../vendor/gooten/gooten.service';
import { assertDesignMode, designMode } from './design-mode';
import { savedPrint } from '../vendor/scalablepress/print-method';
import { areaFor, GOOTEN, isArea, MIN_PRINT_DPI, printProblem, sizeProblem, vendorSkuOf } from '../vendor/gooten/gooten.artwork';

/**
 * Print-on-demand personalization: a shopper uploads artwork for a vendor
 * product, places it in the print area in the browser (live preview), and the
 * browser uploads two renders: the print file at the print area's pixel size
 * and a mockup preview. A design ties them to the product; cart and order
 * lines carry its id, and the print file goes to Gooten with the order.
 */

const placementNumber = z.number().finite().min(-100).max(100);

export const DesignCreateSchema = z.object({
  parentProductId: requiredUuid(),
  /** The variant designed for. Gooten's print area differs per variant; absent = the one staff loaded. */
  productId: optionalUuid(),
  printFileUrl: z.string().url().max(2048),
  previewUrl: z.string().url().max(2048),
  /** How the designer left it, for support and re-editing. */
  placement: z
    .object({
      scale: placementNumber,
      x: placementNumber,
      y: placementNumber,
      rotation: z.number().finite().min(-360).max(360).optional(),
      text: z.string().max(200).optional(),
      artworkWidth: z.number().int().min(0).max(50000).optional(),
      artworkHeight: z.number().int().min(0).max(50000).optional(),
    })
    .default({ scale: 1, x: 0, y: 0 }),
});

const pixels = z.number().int().min(1).max(20000);
export const PrintUploadSchema = z.object({ fileSizeBytes: z.number().int().positive(), width: pixels, height: pixels });
export const PrintUploadDoneSchema = z.object({ storageKey: z.string().min(1).max(500) });

/** Print files smaller than this share of the print area print visibly soft. */
const LOW_RES_SHARE = 0.5;

export interface DesignSummary {
  id: string;
  parentProductId: string;
  previewUrl: string;
  vendorPreviewUrl: string | null;
  printFileUrl: string;
  printWidth: number;
  printHeight: number;
  lowResolution: boolean;
  createdAt: Date;
}

export function toDesignSummary(d: PodDesign, spec?: PrintSpec | null): DesignSummary {
  const lowResolution = !!spec && (d.printWidth < spec.width * LOW_RES_SHARE || d.printHeight < spec.height * LOW_RES_SHARE);
  return {
    id: d.id,
    parentProductId: d.parentProductId,
    previewUrl: d.previewUrl,
    vendorPreviewUrl: d.vendorPreviewUrl,
    printFileUrl: d.printFileUrl,
    printWidth: d.printWidth,
    printHeight: d.printHeight,
    lowResolution,
    createdAt: d.createdAt,
  };
}

/** Designs by id (unknown ids are absent). */
export async function loadDesigns(db: Db, ids: (string | null | undefined)[]): Promise<Map<string, PodDesign>> {
  const wanted = [...new Set(ids.filter((i): i is string => !!i))];
  if (!wanted.length) return new Map();
  const rows = await db.podDesign.findMany({ where: { id: { in: wanted } } });
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Checks a cart or order line's design belongs to the line's product and the
 * product still takes personalization. Throws a 400 on `designId`.
 */
export async function assertDesignFits(db: Db, designId: string, product: { parentId: string; sku: string }): Promise<PodDesign> {
  const design = await db.podDesign.findUnique({ where: { id: designId } });
  if (!design || design.parentProductId !== product.parentId) {
    throw new ValidationError({ designId: 'This design is not for this product' });
  }
  const link = await db.vendorProductLink.findUnique({
    where: { parentProductId: product.parentId },
  });
  if (!link?.customizable) throw new ValidationError({ designId: 'This product can no longer be personalized' });
  if (link.vendor === GOOTEN && printProblem(link, product.sku, designId, design)) {
    throw new ValidationError({ designId: "This design doesn't fit the option you chose. Create it again for this option." });
  }
  if (link.vendor === 'SCALABLE_PRESS') {
    if (!link.printSpec) throw new ValidationError({ designId: 'This product has no print area' });
    assertDesignMode(designMode(link.printSpec), design.placement);
    const choice = savedPrint(link.printSpec);
    if (choice.printMethod === 'screenprint' && (!design.printFileUrl.endsWith('.eps') ||
      (design.placement as { ink?: string })?.ink !== choice.ink)) {
      throw new ValidationError({ designId: 'The screen print settings changed. Create a new design.' });
    }
  }
  return design;
}

/**
 * A plain (undesigned) line with no usable standard artwork could never be
 * printed: refuse it with a 400 on `designId`. For Gooten that holds whether
 * or not shoppers may personalize the product.
 */
export async function assertPlainAllowed(db: Db, product: { parentId: string; sku: string; supplierId?: string | null }): Promise<void> {
  if (product.supplierId === null) return;
  const link = await db.vendorProductLink.findUnique({
    where: { parentProductId: product.parentId },
  });
  if (product.supplierId === GOOTEN) {
    if (!printProblem(link, product.sku, null)) return;
    throw new ValidationError({ designId: link?.customizable ? 'Add your design to buy this product' : NOT_PRINTABLE });
  }
  if (link?.customizable && (!link.printFileUrl ||
      (link.vendor === 'SCALABLE_PRESS' && savedPrint(link.printSpec).printMethod === 'screenprint'))) {
    throw new ValidationError({ designId: 'Add your design to buy this product' });
  }
}

const NOT_PRINTABLE = "This option can't be ordered right now.";

/**
 * Cart lines Gooten couldn't print: shown as unavailable, so the
 * shopper sees it in the cart instead of at payment. Other suppliers are untouched.
 */
export async function unprintableLines<T extends { product: { parentId: string; sku: string; supplierId: string | null }; design?: PodDesign | null }>(
  db: Db,
  lines: T[],
): Promise<Set<T>> {
  const gooten = lines.filter((l) => l.product.supplierId === GOOTEN);
  if (!gooten.length) return new Set();
  const links = await db.vendorProductLink.findMany({ where: { parentProductId: { in: [...new Set(gooten.map((l) => l.product.parentId))] } } });
  const byParent = new Map(links.map((l) => [l.parentProductId, l]));
  return new Set(
    gooten.filter((l) => {
      const link = byParent.get(l.product.parentId) ?? null;
      return (l.design && !link?.customizable) || printProblem(link, l.product.sku, l.design?.id ?? null, l.design);
    }),
  );
}

export class PersonalizeService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly images: ImageUploadService,
    private readonly gooten: GootenService,
  ) {}

  /** The designer's settings for a product; `enabled: false` when it can't be personalized. */
  async spec(parentProductId: string, productId?: string) {
    const link = await this.prisma.vendorProductLink.findFirst({
      where: { parentProductId, parent: { deleted: false } },
    });
    if (link?.vendor === GOOTEN) return this.gootenSpec(link, productId);
    const spec = link?.printSpec as PrintSpec | null | undefined;
    if (!link?.customizable || !spec) return { enabled: false as const, parentProductId };
    return {
      enabled: true as const,
      parentProductId,
      vendor: link.vendor,
      ...(link.vendor === 'SCALABLE_PRESS' ? { mode: designMode(spec), ...savedPrint(spec) } : {}),
      /** No standard artwork: the shopper must add their own design to buy it. */
      requiresDesign: !link.printFileUrl || (link.vendor === 'SCALABLE_PRESS' && savedPrint(spec).printMethod === 'screenprint'),
      uploadsEnabled: this.images.enabled,
      maxUploadBytes: 4 * 1024 * 1024,
      printWidth: spec.width,
      printHeight: spec.height,
      dpi: spec.dpi,
      mockupUrl: spec.mockupUrl,
      area: spec.area,
    };
  }

  /** Gooten: the print area of the variant asked for, or why it can't be bought. */
  private async gootenSpec(link: VendorProductLink, productId?: string) {
    const { parentProductId } = link;
    const spec = link.printSpec as PrintSpec | null;
    const sku = productId ? await this.variantSku(parentProductId, productId) : null;
    const vendorSku = sku ? vendorSkuOf(link.skuMap, sku) : spec?.vendorSku;
    const area = vendorSku ? areaFor(spec, vendorSku) : null;
    const plainPrints = sku ? !printProblem(link, sku, null) : !!link.printFileUrl;
    if (!link.customizable || !spec || !isArea(area)) {
      return { enabled: false as const, parentProductId, ...(plainPrints ? {} : { unavailable: true as const }) };
    }
    return {
      enabled: true as const,
      parentProductId,
      productId: productId ?? null,
      vendor: link.vendor,
      requiresDesign: !plainPrints,
      uploadsEnabled: this.images.enabled,
      maxUploadBytes: 4 * 1024 * 1024,
      /** Set when print files may go straight to storage (POST /uploads/direct), past the API's size cap. */
      directUploadBytes: this.images.directMaxFileSizeBytes,
      minPrintDpi: MIN_PRINT_DPI,
      printWidth: area.width,
      printHeight: area.height,
      dpi: area.dpi,
      mockupUrl: spec.mockupUrl,
      area: spec.area,
    };
  }

  private async variantSku(parentProductId: string, productId: string): Promise<string> {
    const variant = await this.prisma.product.findFirst({ where: { id: productId, parentId: parentProductId, deleted: false }, select: { sku: true } });
    if (!variant) throw new ValidationError({ productId: 'is not an option of this product' });
    return variant.sku;
  }

  /** Stores one artwork / print / preview image for the designer. */
  async upload(body: Buffer, userId: string | null) {
    const stored = await this.images.store(body, userId);
    return { url: stored.url, width: stored.width, height: stored.height, contentType: stored.contentType };
  }

  async createDesign(input: z.output<typeof DesignCreateSchema>, userId: string | null): Promise<DesignSummary> {
    const link = await this.prisma.vendorProductLink.findFirst({
      where: { parentProductId: input.parentProductId, parent: { deleted: false } },
    });
    const spec = link?.printSpec as PrintSpec | null | undefined;
    if (!link?.customizable || !spec) throw new DomainError(409, 'This product cannot be personalized');

    if (link.vendor === 'SCALABLE_PRESS') assertDesignMode(designMode(spec), input.placement);
    const print = await this.ownUpload(input.printFileUrl, 'printFileUrl');
    const preview = await this.ownUpload(input.previewUrl, 'previewUrl');
    if (print.contentType !== 'image/png') throw new ValidationError({ printFileUrl: 'must be a PNG' });
    // Gooten prints per SKU: check against the variant designed for, and keep its SKU.
    const vendorSku = link.vendor === GOOTEN && input.productId
      ? vendorSkuOf(link.skuMap, await this.variantSku(link.parentProductId, input.productId))
      : spec.vendorSku;
    const area = link.vendor === GOOTEN ? areaFor(spec, vendorSku) : null;
    if (area) {
      const problem = isArea(area) ? sizeProblem(print, area) : area.problem;
      if (problem) throw new ValidationError({ printFileUrl: `The print file ${problem}` });
      if (print.id === preview.id) throw new ValidationError({ printFileUrl: 'must be the print file, not the preview' });
    }
    // The print file must have the print area's shape, or the supplier would stretch or crop it.
    const want = spec.width / spec.height;
    const got = print.width / print.height;
    if (!area && Math.abs(got - want) / want > 0.02) {
      throw new ValidationError({ printFileUrl: `must be ${spec.width}×${spec.height} or the same shape` });
    }

    const choice = link.vendor === 'SCALABLE_PRESS' ? savedPrint(spec) : undefined;
    const ink = choice?.printMethod === 'screenprint' ? choice.ink : undefined;
    if (ink && (print.width !== spec.width || print.height !== spec.height || print.uploadedBy !== userId)) {
      throw new ValidationError({ printFileUrl: 'Upload a new full-size design for this screen print.' });
    }
    const production = ink ? await this.images.storeScreenPrint(print.storageKey, ink, userId) : print;
    const design = await this.prisma.podDesign.create({
      data: {
        parentProductId: input.parentProductId,
        userId,
        printFileUrl: production.url,
        printWidth: print.width,
        printHeight: print.height,
        previewUrl: preview.url,
        placement: (ink ? { ...input.placement, ink } : input.placement) as Prisma.InputJsonValue,
        vendorSku,
      },
    });

    // Gooten's own mockup, in the background: the browser's preview shows meanwhile.
    if (isArea(area)) {
      void this.gooten
        .vendorPreview(vendorSku, area.spaceId, print.url)
        .then((url) => (url ? this.prisma.podDesign.update({ where: { id: design.id }, data: { vendorPreviewUrl: url.slice(0, 2048) } }) : null))
        .catch(() => undefined);
    }
    return toDesignSummary(design, isArea(area) ? { ...spec, ...area } : spec);
  }

  async getDesign(id: string): Promise<DesignSummary> {
    const design = await this.prisma.podDesign.findUnique({ where: { id } });
    if (!design) throw new DomainError(404, 'Design not found');
    const link = await this.prisma.vendorProductLink.findUnique({
      where: { parentProductId: design.parentProductId },
      select: { printSpec: true, vendor: true },
    });
    const spec = link?.printSpec as PrintSpec | null;
    const area = link?.vendor === GOOTEN && design.vendorSku ? areaFor(spec, design.vendorSku) : null;
    return toDesignSummary(design, spec && isArea(area) ? { ...spec, ...area } : spec);
  }

  /** A URL in our storage with its recorded size and type; anything else is a 400. */
  private async ownUpload(url: string, field: string) {
    const meta = this.images.owns(url) ? this.images.describe(url) : null;
    const row = meta ? await this.prisma.imageUpload.findUnique({ where: { storageKey: meta.storageKey } }) : null;
    if (!row || row.deletedAt) throw new ValidationError({ [field]: 'upload the image first' });
    return row;
  }
}
