import type { PodDesign } from '@prisma/client';
import { imageSize } from 'image-size';
import type { Db } from '../../db';
import type { GootenTemplates } from './gooten.client';

/**
 * What Gooten may be asked to print. Every Gooten SKU has its own print area
 * (pixel size and SpaceId, from producttemplates), so artwork is checked
 * against the SKU being bought, never against another size of the product.
 */

export const GOOTEN = 'GOOTEN';
export const GOOTEN_SKU_PREFIX = 'GT-';

/** One SKU's print area. */
export interface SkuArea {
  spaceId: string | null;
  width: number;
  height: number;
  dpi: number | null;
}
export type SkuAreaResult = SkuArea | { problem: string };

/** vendor_product_links.print_spec for Gooten: the designer's settings plus what the server read and checked. */
export interface GootenPrintData extends SkuArea {
  vendorSku: string;
  mockupUrl: string | null;
  area: { x: number; y: number; w: number; h: number };
  /** Print area per Gooten SKU. */
  skus?: Record<string, SkuAreaResult>;
  /** The standard print file as it was when checked. */
  file?: { url: string; width: number; height: number } | null;
}

export interface GootenLinkArt {
  parentProductId: string;
  skuMap: unknown;
  printFileUrl: string | null;
  customizable: boolean;
  printSpec: unknown;
}

/** Artwork may differ from the print area's shape by this share before it would be stretched or cropped. */
const SHAPE_TOLERANCE = 0.02;
/** Our floor for artwork at its printed size. Gooten's API docs don't publish one. */
export const MIN_PRINT_DPI = 100;

export const isArea = (a: SkuAreaResult | null | undefined): a is SkuArea => !!a && !('problem' in a);

export function vendorSkuOf(skuMap: unknown, sku: string): string {
  const mapped = (skuMap as Record<string, string> | null)?.[sku];
  return mapped ?? (sku.startsWith(GOOTEN_SKU_PREFIX) ? sku.slice(GOOTEN_SKU_PREFIX.length) : sku);
}

/** The print area in a producttemplates answer. We hold one print file per line, so several spaces can't be filled. */
export function readArea(res: GootenTemplates): SkuAreaResult {
  const options = (res.Options ?? []).filter((o) => !o.IsArchived);
  const template = options.find((o) => o.IsDefault) ?? options.find((o) => o.Name === 'Single') ?? options[0];
  const spaces = template?.Spaces ?? [];
  if (spaces.length > 1) return { problem: `needs artwork for ${spaces.length} print areas; only one is supported` };
  const layers = spaces[0]?.Layers ?? [];
  const layer = layers.find((l) => l.Type === 'Image' && l.IncludeInPrint !== false) ?? layers.find((l) => l.Type === 'Image');
  if (!template || !spaces[0] || !layer) return { problem: 'has no print template at Gooten' };
  const width = Math.round(layer.X2 - layer.X1);
  const height = Math.round(layer.Y2 - layer.Y1);
  if (!(width >= 100 && height >= 100)) return { problem: `has a print area that is too small (${width}×${height})` };
  return { spaceId: spaces[0].Id ?? null, width, height, dpi: template.DPI ?? null };
}

export function areaFor(printSpec: unknown, vendorSku: string): SkuAreaResult {
  const spec = printSpec as GootenPrintData | null;
  const area = spec?.skus?.[vendorSku] ?? (spec?.vendorSku === vendorSku ? spec : null);
  return area ?? { problem: 'has no print area loaded from Gooten' };
}

/** Why a file of this size can't be printed in this area; null when it can. */
export function sizeProblem(file: { width: number; height: number }, area: SkuArea): string | null {
  const want = area.width / area.height;
  if (Math.abs(file.width / file.height - want) / want > SHAPE_TOLERANCE) {
    return `is ${file.width}×${file.height} but must be ${area.width}×${area.height} or the same shape`;
  }
  const dpi = Math.round(((area.dpi ?? 300) * file.width) / area.width);
  return dpi < MIN_PRINT_DPI ? `is too small: ${file.width}×${file.height} prints at ${dpi} DPI and needs ${MIN_PRINT_DPI}` : null;
}

/** Which file prints on a line, before looking at the file itself. A line with a design never falls back to the standard file. */
export function lineArtwork(link: GootenLinkArt | null, designId: string | null, design: PodDesign | null | undefined): { url: string } | { problem: string } {
  if (designId) {
    if (!design || design.parentProductId !== link?.parentProductId) return { problem: "the customer's design is missing or belongs to another product" };
    if (design.printFileUrl === design.previewUrl) return { problem: "the customer's design has a preview instead of a print file" };
    return { url: design.printFileUrl };
  }
  return link?.printFileUrl ? { url: link.printFileUrl } : { problem: 'it has no print file' };
}

/** Why this SKU can't be printed with this design (or, without one, the standard file); null when it can. Uses stored data only. */
export function printProblem(link: GootenLinkArt | null, sku: string, designId: string | null, design?: PodDesign | null): string | null {
  const art = lineArtwork(link, designId, design);
  if ('problem' in art) return art.problem;
  const area = areaFor(link!.printSpec, vendorSkuOf(link!.skuMap, sku));
  if (!isArea(area)) return area.problem;
  if (designId) return sizeProblem({ width: design!.printWidth, height: design!.printHeight }, area);
  const file = (link!.printSpec as GootenPrintData | null)?.file;
  return file?.url === art.url ? sizeProblem(file, area) : 'the print file has not been checked; save it again';
}

/** True for images shoppers look at: product photos, the designer's mockup, and rendered previews. */
export async function isDisplayImage(db: Db, url: string): Promise<boolean> {
  const [photo, preview, mockup] = await Promise.all([
    db.productImage.findFirst({ where: { url }, select: { id: true } }),
    db.podDesign.findFirst({ where: { OR: [{ previewUrl: url }, { vendorPreviewUrl: url }] }, select: { id: true } }),
    db.vendorProductLink.findFirst({ where: { vendor: GOOTEN, printSpec: { path: ['mockupUrl'], equals: url } }, select: { id: true } }),
  ]);
  return !!(photo || preview || mockup);
}

const PROBE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Opens a print file the way Gooten would, over the public web, and reads its
 * real type and size from the first bytes (print files can be very large).
 * Redirects are followed by hand: every hop must be a public https link too.
 */
export async function probeArtwork(url: string, timeoutMs: number, maxRedirects = MAX_REDIRECTS): Promise<{ width: number; height: number } | { problem: string }> {
  if (!isPublicHttps(url)) return { problem: 'must be a public https:// link' };
  let body: Buffer;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const open = (link: string) => fetch(link, { redirect: 'manual', signal, headers: { Accept: 'image/png,image/jpeg' } });
    let at = url;
    let res = await open(at);
    for (let hops = 0; REDIRECTS.has(res.status); hops++) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (hops >= maxRedirects) return { problem: maxRedirects ? 'redirects too many times' : 'must not redirect' };
      if (!location || !URL.canParse(location, at)) return { problem: 'redirects to a broken link' };
      at = new URL(location, at).href;
      if (!isPublicHttps(at)) return { problem: 'redirects to a link that is not public https://' };
      res = await open(at);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { problem: `can't be opened (HTTP ${res.status})` };
    }
    body = await firstBytes(res, PROBE_BYTES);
  } catch {
    return { problem: "can't be opened (no answer)" };
  }
  try {
    const { type, width, height, orientation } = imageSize(body);
    if ((type === 'png' || type === 'jpg') && width && height) {
      // EXIF orientations 5–8 are a quarter turn.
      return (orientation ?? 1) >= 5 ? { width: height, height: width } : { width, height };
    }
  } catch {
    // Not an image: same answer as an unsupported one.
  }
  return { problem: 'must be a PNG or JPG image' };
}

function isPublicHttps(url: string): boolean {
  try {
    const { protocol, hostname: host } = new URL(url);
    // "localhost." is localhost: drop the root dot before looking at the name.
    const hostname = host.replace(/\.$/, '');
    // Real print files live on named hosts; this also keeps the server off internal addresses.
    return protocol === 'https:' && hostname.includes('.') && !/^[\d.]+$/.test(hostname) && !/\.(internal|localhost)$/.test(hostname);
  } catch {
    return false;
  }
}

async function firstBytes(res: Response, max: number): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks);
}
