import { Prisma } from '@prisma/client';

/** CJ's answers, reduced to what we use. Prices are USD, weights grams, sizes mm. */

/** The five departments management asked for, as CJ category paths ("First>Second>Third"). */
export const CJ_TARGETS = [
  {
    id: 'FOOTWEAR',
    label: 'Footwear',
    match: /^Bags & Shoes>.*Shoes>|>Sneakers>|>Shoes & Bags>.*(shoe|boot|sandal|sneaker|slipper)/i,
    sections: ['footwear-unisex', 'footwear-women', 'footwear-men'],
  },
  { id: 'GIFTING', label: 'Gifting', match: />Festive & Party Supplies>|\bgifts?\b/i, sections: ['lifestyle-gifts'] },
  {
    id: 'HOME_KITCHEN',
    label: 'Home & Kitchen',
    match: /^Home\b.*>(Home Textiles|Kitchen|Home Storage|Home Decor|Home Appliances)/i,
    sections: ['home-kitchen-kitchen', 'home-kitchen-home'],
  },
  { id: 'BEAUTY', label: 'Beauty & Personal Care', match: /^Health, Beauty/i, sections: ['beauty-beauty', 'beauty-personal-care'] },
  { id: 'PET_CARE', label: 'Pet Care', match: /^Pet Supplies>/i, sections: ['pet-care-dogs', 'pet-care-cats', 'pet-care-other'] },
] as const;
export type CjTarget = (typeof CJ_TARGETS)[number]['id'];
export const CJ_TARGET_IDS = CJ_TARGETS.map((t) => t.id) as [CjTarget, ...CjTarget[]];

type Raw = Record<string, unknown>;
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter((x): x is Raw => !!x && typeof x === 'object') : []);
export const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
/** Numbers arrive as numbers or strings depending on the endpoint. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const httpUrl = (v: unknown) => (/^https?:\/\/\S+$/i.test(str(v)) && str(v).length <= 2048 ? str(v) : null);

export interface CjCategory {
  id: string;
  name: string;
  path: string;
  targets: CjTarget[];
}

export function toCategories(data: unknown): CjCategory[] {
  return list(data).flatMap((first) =>
    list(first.categoryFirstList).flatMap((second) =>
      list(second.categorySecondList).map((third) => {
        const names = [first.categoryFirstName, second.categorySecondName, third.categoryName].map(str);
        return {
          id: str(third.categoryId),
          name: names[2],
          path: names.join(' › '),
          targets: CJ_TARGETS.filter((t) => t.match.test(names.join('>'))).map((t) => t.id),
        };
      }),
    ),
  ).filter((c) => c.id);
}

/** A listV2 row. */
export function toListing(p: Raw) {
  return {
    id: str(p.id) || str(p.pid),
    name: str(p.nameEn) || str(p.productNameEn),
    sku: str(p.sku) || str(p.productSku),
    imageUrl: httpUrl(p.bigImage) ?? httpUrl(p.productImage),
    /** May be a range ("2.86 – 3.35") for products with several variants; CJ writes "-" or " -- ". */
    price: (str(p.nowPrice) || str(p.sellPrice)).replace(/\s*-+\s*/, ' – ') || null,
    category: str(p.threeCategoryName) || str(p.categoryName) || null,
    listedNum: num(p.listedNum),
    inventory: num(p.warehouseInventoryNum),
  };
}

/** listV2: data.content[].productList[]. */
export function toListings(data: unknown) {
  const d = (data ?? {}) as Raw;
  return {
    products: list(d.content).flatMap((c) => list(c.productList)).map(toListing).filter((p) => p.id && p.name),
    total: num(d.totalRecords) ?? 0,
    pages: num(d.totalPages) ?? 0,
  };
}

export interface CjVariant {
  vid: string;
  sku: string;
  ourSku: string;
  name: string;
  color: string | null;
  size: string | null;
  cost: number | null;
  weight: number | null;
  dimensions: string | null;
  imageUrl: string | null;
}

export interface CjProduct {
  pid: string;
  name: string;
  sku: string;
  description: string | null;
  category: string | null;
  images: string[];
  onSale: boolean;
  variants: CjVariant[];
}

export const ourSku = (variantSku: string) => `CJ-${variantSku.replace(/[^A-Za-z0-9._-]+/g, '-')}`.slice(0, 100);

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** CJ descriptions are HTML with inline pictures; ours are plain text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*(br|\/p|\/div|\/li|\/tr|\/h\d)[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (m, e: string) => {
      if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? ' ';
      const cp = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ' ';
    })
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** "Color-Size" + "Black-XL". Values may hold dashes themselves: then only the name is certain. */
function optionsOf(keys: string, values: string) {
  const k = keys.split('-').map((s) => s.trim());
  const v = k.length === 1 ? [values] : values.split('-').map((s) => s.trim());
  if (!values || k.length !== v.length) return { color: null, size: null };
  const pick = (re: RegExp) => v[k.findIndex((x) => re.test(x))]?.slice(0, 50) || null;
  return { color: pick(/colou?r/i), size: pick(/size/i) };
}

export function toProduct(data: unknown): CjProduct {
  const p = (data ?? {}) as Raw;
  const images = [p.bigImage, ...(Array.isArray(p.productImageSet) ? p.productImageSet : [])].map(httpUrl);
  const status = str(p.status);
  return {
    pid: str(p.pid),
    name: str(p.productNameEn),
    sku: str(p.productSku),
    description: htmlToText(str(p.description)) || null,
    category: str(p.categoryName) || null,
    images: [...new Set(images.filter((u): u is string => !!u))],
    /** 3 = approved for sale. */
    onSale: status === '' || status === '3',
    variants: list(p.variants)
      .map((v) => {
        const key = str(v.variantKey);
        const sides = [v.variantLength, v.variantWidth, v.variantHeight].map(num);
        const vid = str(v.vid);
        return {
          vid,
          sku: str(v.variantSku) || vid,
          ourSku: ourSku(str(v.variantSku) || vid),
          name: (key || str(v.variantNameEn) || str(v.variantSku)).slice(0, 150),
          ...optionsOf(str(p.productKeyEn), key),
          cost: num(v.variantSellPrice),
          weight: num(v.variantWeight),
          dimensions: sides.every((n) => n !== null && n > 0) ? `${sides.join(' × ')} mm` : null,
          imageUrl: httpUrl(v.variantImage),
        };
      })
      .filter((v) => v.vid),
  };
}

export interface CjStock {
  /** In CJ's own US warehouses. */
  cj: number;
  /** Including units US suppliers hold. */
  total: number;
}

/** getInventoryByPid → US units per variant id. Null when CJ sent no per-variant list. */
export function toUsStock(data: unknown): Map<string, CjStock> | null {
  const rows = (data as Raw | null)?.variantInventories;
  if (!Array.isArray(rows)) return null;
  return new Map(
    list(rows).map((v) => {
      const us = list(v.inventory).filter((i) => str(i.countryCode).toUpperCase() === 'US');
      const sum = (f: string) => us.reduce((n, i) => n + Math.max(0, Math.trunc(num(i[f]) ?? 0)), 0);
      return [str(v.vid), { cj: sum('cjInventory'), total: sum('totalInventory') }] as const;
    }),
  );
}

/** getInventoryByPid → US units per variant and warehouse: {vid: {warehouse: units}}. */
export function toUsWarehouses(data: unknown, source: 'cj' | 'total'): Map<string, Map<string, number>> {
  return new Map(
    list((data as Raw | null)?.variantInventories).map((v) => {
      const units = new Map<string, number>();
      for (const i of list(v.inventory).filter((x) => str(x.countryCode).toUpperCase() === 'US')) {
        for (const s of list(i.stock)) {
          const n = (num(s.inventory) ?? 0) + (source === 'total' ? (num(s.factoryInventory) ?? 0) : 0);
          if (str(s.stockId) && n > 0) units.set(str(s.stockId), (units.get(str(s.stockId)) ?? 0) + n);
        }
      }
      return [str(v.vid), units] as const;
    }),
  );
}

/**
 * Lines grouped so that one warehouse holds each group: as few groups as a
 * greedy pick finds. Lines no warehouse holds stay together as the last group.
 */
export function groupByWarehouse<T extends { vid: string; quantity: number }>(lines: T[], stock: Map<string, Map<string, number>>): T[][] {
  const groups: T[][] = [];
  let left = [...lines];
  while (left.length) {
    const fits = new Map<string, T[]>();
    for (const warehouse of new Set(left.flatMap((l) => [...(stock.get(l.vid)?.keys() ?? [])]))) {
      // The same variant can be on two lines: together they must fit.
      const used = new Map<string, number>();
      const group = left.filter((l) => {
        const total = (used.get(l.vid) ?? 0) + l.quantity;
        if (total > (stock.get(l.vid)?.get(warehouse) ?? 0)) return false;
        used.set(l.vid, total);
        return true;
      });
      if (group.length) fits.set(warehouse, group);
    }
    const [best] = [...fits.values()].sort((a, b) => b.length - a.length);
    if (!best) {
      groups.push(left);
      break;
    }
    groups.push(best);
    left = left.filter((l) => !best.includes(l));
  }
  return groups;
}

export interface CjShipOption {
  name: string;
  price: number;
  /** CJ's own text, e.g. "2-5" (days). */
  days: string | null;
}

/** freightCalculate, cheapest first. The total includes duties and clearance when CJ reports them. */
export function toShipOptions(data: unknown): CjShipOption[] {
  return list(data)
    .map((o) => ({ name: str(o.logisticName), price: num(o.totalPostageFee) || num(o.logisticPrice), days: str(o.logisticAging) || null }))
    .filter((o): o is CjShipOption => !!o.name && o.price !== null && o.price >= 0)
    .sort((a, b) => a.price - b.price);
}

export const round2 = (n: Prisma.Decimal) => n.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/**
 * The store's supplier pricing rule (same as Scalable Press): the markup
 * applies to the goods, `cost` holds goods + supplier shipping. `includeShipping`
 * also passes the shipping on in the price.
 */
export function priceOf(goods: number, shipping: number, markupPercent: Prisma.Decimal, includeShipping: boolean) {
  const marked = new Prisma.Decimal(goods).mul(markupPercent.div(100).add(1));
  return {
    price: round2(includeShipping ? marked.add(shipping) : marked),
    cost: round2(new Prisma.Decimal(goods).add(shipping)),
  };
}
