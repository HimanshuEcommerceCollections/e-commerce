import { Prisma, type PodDesign, type Promotion } from '@prisma/client';
import { isDiscontinued } from '../vendor/discontinued';
import { displayPhotos } from '../vendor/scalablepress/scalablepress.photos';
import { money } from '../common/api-response';
import type { ShippingMethod } from '../common/enums';
import type { Db } from '../db';
import {
  lineAmounts,
  priceLines,
  savings,
  shippingOptions,
  shipsExpress,
  taxIsEstimate,
  type OrderTotals,
  type PricingRules,
  type TaxDestination,
} from '../order/pricing';
import { primaryImageUrl } from '../product/product.mapper';
import { toPromoResponse } from '../promo/promotion.service';

/**
 * Prices cart lines — the signed-in cart, a guest's browser cart and the
 * checkout quote all go through here, with the rules in src/order/pricing.ts,
 * so every total the shopper sees is the one checkout charges.
 */

export const CART_PRODUCT_INCLUDE = {
  images: { where: { deleted: false }, orderBy: { position: 'asc' } },
  parent: { select: { brand: true, vendorLink: { select: { vendor: true } } } },
} satisfies Prisma.ProductInclude;

export type CartProduct = Prisma.ProductGetPayload<{ include: typeof CART_PRODUCT_INCLUDE }>;

export interface CartLine {
  product: CartProduct;
  quantity: number;
  /** A personalized line's design (print on demand). */
  design?: PodDesign | null;
}

/** Live (not deleted) products by id, with images. Unknown ids are simply absent. */
export async function loadCartProducts(db: Db, ids: string[]): Promise<Map<string, CartProduct>> {
  if (!ids.length) return new Map();
  const rows = await db.product.findMany({
    where: { id: { in: [...new Set(ids)] }, deleted: false },
    include: CART_PRODUCT_INCLUDE,
  });
  return new Map(rows.map((p) => [p.id, p]));
}

/** Buyable right now: published, with stock (FR-ST-13), and from a vendor we still sell. */
export const isPurchasable = (p: Pick<CartProduct, 'status' | 'stockQuantity' | 'supplierId' | 'parent'>) =>
  p.status === 'ACTIVE' && p.stockQuantity > 0 && !isDiscontinued(p);

/** Σ price × qty over the buyable lines: what a promotion's minimum and percentage apply to. */
export function purchasableSubtotal(lines: CartLine[]): Prisma.Decimal {
  return lines
    .filter((l) => isPurchasable(l.product))
    .reduce((acc, l) => acc.add(l.product.price.mul(l.quantity)), new Prisma.Decimal(0));
}

/** Optional pricing context: an applied promotion (or why a code didn't apply) and where the order ships. */
export interface CartPricingOptions {
  promo?: Promotion | null;
  promoError?: string | null;
  destination?: TaxDestination | null;
}

export interface PricedCart {
  items: ReturnType<typeof toCartItem>[];
  totalItems: number;
  totals: OrderTotals;
  savings: Prisma.Decimal;
  freeShipping: boolean;
}

function toCartItem(line: CartLine, amounts: ReturnType<typeof lineAmounts> | null, rules: PricingRules, destination?: TaxDestination | null) {
  const { product, quantity, design } = line;
  const zero = new Prisma.Decimal(0);
  // Unavailable lines stay visible but count for nothing.
  const available = amounts !== null;
  const shown = amounts ?? lineAmounts(product.price, quantity, product.taxRate, rules, { destination });
  const subtotal = available ? shown.subtotal : zero;
  return {
    productId: product.id,
    productName: product.name,
    parentId: product.parentId,
    brand: product.parent.brand,
    sku: product.sku,
    variantName: product.variantName,
    color: product.color,
    size: product.size,
    urlSlug: product.urlSlug,
    // A personalized line shows the shopper's design.
    primaryImageUrl: design ? design.vendorPreviewUrl ?? design.previewUrl : primaryImageUrl(displayPhotos(product)),
    designId: design?.id ?? null,
    personalization: design ? { designId: design.id, previewUrl: design.previewUrl, vendorPreviewUrl: design.vendorPreviewUrl } : null,
    unitPrice: money(product.price),
    mrp: product.mrp === null ? null : money(product.mrp),
    taxRate: Number(shown.taxRate),
    quantity,
    stockQuantity: Math.max(0, product.stockQuantity),
    lineTotal: money(subtotal),
    subtotal: money(subtotal),
    discount: money(available ? shown.discount : zero),
    taxAmount: money(available ? shown.taxAmount : zero),
    available,
  };
}

export function priceCart(
  lines: CartLine[],
  rules: PricingRules,
  method: ShippingMethod = 'STANDARD',
  options: CartPricingOptions = {},
): PricedCart {
  const live = lines.filter((l) => isPurchasable(l.product));
  const priced = priceLines(
    live.map((l) => ({ unitPrice: l.product.price, quantity: l.quantity, taxRate: l.product.taxRate })),
    method,
    rules,
    { promo: options.promo, destination: options.destination },
  );
  const byLine = new Map(live.map((l, i) => [l, priced.lines[i]]));
  return {
    items: lines.map((l) => toCartItem(l, byLine.get(l) ?? null, rules, options.destination)),
    totalItems: live.reduce((n, l) => n + l.quantity, 0),
    totals: priced.totals,
    savings: savings(live.map((l) => ({ unitPrice: l.product.price, mrp: l.product.mrp, quantity: l.quantity }))),
    freeShipping: priced.freeShipping,
  };
}

const freeThresholdOf = (rules: PricingRules) =>
  rules.shipping.freeThreshold === null ? null : money(new Prisma.Decimal(rules.shipping.freeThreshold));

/** The applied code and what it took off; null without one. */
function promoOf(options: CartPricingOptions, priced: PricedCart) {
  return options.promo ? toPromoResponse(options.promo, priced.totals.discountTotal) : null;
}

/** `CartResponse`: the signed-in cart, or a guest preview (`cart` null). */
export function toCartResponse(
  cart: { id: string; userId: string; updatedAt: Date } | null,
  lines: CartLine[],
  rules: PricingRules,
  options: CartPricingOptions = {},
) {
  const priced = priceCart(lines, rules, 'STANDARD', options);
  const { totals } = priced;
  return {
    cartId: cart?.id ?? null,
    customerId: cart?.userId ?? null,
    items: priced.items,
    totalItems: priced.totalItems,
    totalPrice: money(totals.subtotal),
    savings: money(priced.savings),
    discountTotal: money(totals.discountTotal),
    promo: promoOf(options, priced),
    promoError: options.promoError ?? null,
    taxTotal: money(totals.taxTotal),
    taxIsEstimate: taxIsEstimate(rules, options.destination),
    shippingEstimate: money(totals.shippingTotal),
    grandTotalEstimate: money(totals.grandTotal),
    pricesIncludeTax: rules.pricesIncludeTax,
    freeShippingThreshold: freeThresholdOf(rules),
    updatedAt: cart?.updatedAt ?? null,
  };
}

/** `CheckoutQuote`: totals for one shipping method, plus the methods this cart can use. Express falls back to Standard when it can't. */
export function toCheckoutQuote(
  lines: CartLine[],
  requested: ShippingMethod,
  rules: PricingRules,
  currency: string,
  options: CartPricingOptions = {},
) {
  const live = lines.filter((l) => isPurchasable(l.product));
  const express = live.length > 0 && live.every((l) => shipsExpress(l.product));
  const method = requested === 'EXPRESS' && !express ? 'STANDARD' : requested;
  const priced = priceCart(lines, rules, method, options);
  const { totals } = priced;
  return {
    currency,
    shippingMethod: method,
    shippingOptions: shippingOptions(totals.subtotal, rules.shipping, priced.freeShipping)
      .filter((o) => express || o.method !== 'EXPRESS')
      .map((o) => ({ ...o, fee: money(o.fee) })),
    freeShippingThreshold: freeThresholdOf(rules),
    subtotal: money(totals.subtotal),
    savings: money(priced.savings),
    discountTotal: money(totals.discountTotal),
    promo: promoOf(options, priced),
    promoError: options.promoError ?? null,
    taxTotal: money(totals.taxTotal),
    taxIsEstimate: taxIsEstimate(rules, options.destination),
    shippingTotal: money(totals.shippingTotal),
    grandTotal: money(totals.grandTotal),
    pricesIncludeTax: rules.pricesIncludeTax,
    lines: priced.items,
  };
}

/** A line's identity: the product, and its design when personalized. */
export const lineKey = (l: { productId: string; designId?: string | null }) => `${l.productId}|${l.designId ?? ''}`;

/** Same product (and design) twice in one request counts once, with the quantities added. */
export function mergeLineInputs(items: { productId: string; quantity: number; designId?: string | null }[]) {
  const merged = new Map<string, { productId: string; quantity: number; designId: string | null }>();
  for (const i of items) {
    const key = lineKey(i);
    const prev = merged.get(key);
    merged.set(key, { productId: i.productId, designId: i.designId ?? null, quantity: (prev?.quantity ?? 0) + i.quantity });
  }
  return [...merged.values()];
}
