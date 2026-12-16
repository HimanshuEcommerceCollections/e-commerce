import type { ImageUploadService } from '../../product/image-upload.service';
import type { ScalablePressProduct } from './scalablepress.client';
import index from './photos.json';
import garments from './garment-photos.json';
import { ourSku } from './scalablepress.sku';

type PhotoSet = { code?: string; brand: string; style: string; colors: Record<string, string> };
const photos = new Map<string, PhotoSet>(Object.entries({ ...garments, ...index }));
const indexedUrls = new Set([...photos.values()].flatMap((p) => Object.values(p.colors)));
const key = (name: string) => name.trim().toLowerCase();

function usable(url?: string): url is string {
  if (!url || !URL.canParse(url)) return false;
  const { protocol, hostname, pathname } = new URL(url);
  return /^https?:$/.test(protocol) && !/(^|\.)alphabroder\.com$/i.test(hostname)
    && !/\/image_unavailable\./i.test(pathname);
}

/** Recover old supplier galleries at read time without changing catalog rows or hand-edited photos. */
export function displayPhotos<T extends { url: string; isPrimary: boolean }>(
  product: { sku: string; color: string | null; size: string | null; images: T[] },
): T[] {
  const { sku, color, size, images } = product;
  if (!sku.startsWith('SP-') || !color || !size || !images.length || images.some((i) => usable(i.url))) return images;
  for (const [id, entry] of photos) {
    if (ourSku(id, color, size) !== sku) continue;
    const url = entry.colors[key(color)];
    if (typeof url === 'string') return [{ ...images[0], url, isPrimary: true }];
  }
  return images;
}

/** Same exact-color gallery for admin preview and catalog creation. Never borrow another color's photo. */
export function productPhotos(product: ScalablePressProduct) {
  const match = photos.get(product.productId);
  const fallback = match && (!match.code || match.code === product.properties?.alternateStyles?.SANMAR)
    && match.brand === product.properties?.brand && match.style === product.properties?.style
    ? new Map(Object.entries(match.colors)) : new Map<string, string>();
  const galleries = new Map<string, string[]>();
  for (const color of product.colors ?? []) {
    const images = color.images ?? [];
    const front = images.find((img) => img.label?.toLowerCase() === 'front')?.url;
    const urls = [front, fallback.get(key(color.name)), ...images.map((img) => img.url)].filter(usable);
    galleries.set(key(color.name), [...new Set(urls)].slice(0, 5));
  }
  const general = [product.image?.url, ...(product.additionalImages ?? []).map((img) => img.url)].filter(usable);
  return (color: string) => {
    const name = key(color);
    const gallery = galleries.get(name);
    if (gallery?.length) return gallery;
    const alternate = fallback.get(name);
    if (alternate) return [alternate];
    // Legacy products with no color metadata only supply a product-level gallery.
    if (!galleries.size || (galleries.size === 1 && galleries.has(name))) return [...new Set(general)].slice(0, 5);
    return [];
  };
}

/** Copy verified replacement photos once per color across sizes when catalog storage is configured. */
export async function storePhotos(
  variants: Array<{ imageUrls: string[] }>,
  uploads: Pick<ImageUploadService, 'enabled' | 'storeFromUrl'>,
  staffId: string,
) {
  if (!uploads.enabled) return;
  const queue = [...new Set(variants.flatMap((v) => v.imageUrls).filter((url) => indexedUrls.has(url)))];
  const stored = new Map<string, string>();
  async function copy() {
    for (let url = queue.shift(); url; url = queue.shift()) {
      try {
        stored.set(url, (await uploads.storeFromUrl(url, staffId)).url);
      } catch {
        // Preserve this verified source URL and continue copying the remaining colors.
        continue;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, copy));
  for (const variant of variants) variant.imageUrls = variant.imageUrls.map((url) => stored.get(url) ?? url);
}
