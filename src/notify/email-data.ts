import type { Order, OrderItem } from '@prisma/client';
import { absoluteUrl, firstName, money } from './email-render';

/**
 * Placeholder values several templates share: an order's link, its item rows
 * and the customer's first name.
 */

export type OrderForMail = Pick<Order, 'id' | 'orderNumber' | 'userId' | 'customerEmail' | 'currency' | 'grandTotal'> &
  Partial<
    Pick<
      Order,
      | 'createdAt'
      | 'subtotal'
      | 'discountTotal'
      | 'shippingTotal'
      | 'taxTotal'
      | 'refundedTotal'
      | 'shipRecipientName'
      | 'promoCode'
      | 'cardBrand'
      | 'cardLast4'
      | 'paymentMethodType'
    >
  > & {
    items?: ItemForMail[];
  };

export type ItemForMail = Pick<OrderItem, 'productName' | 'variantName' | 'quantity'> &
  Partial<Pick<OrderItem, 'imageUrl' | 'lineTotal' | 'designId'>>;

/** Signed-in orders link to the account page; guest orders to the tracking form. */
export function orderUrl(o: Pick<Order, 'userId' | 'orderNumber'>, appBaseUrl: string): string {
  return o.userId
    ? `${appBaseUrl}/account/orders/${encodeURIComponent(o.orderNumber)}`
    : `${appBaseUrl}/track?o=${encodeURIComponent(o.orderNumber)}`;
}

/** The `items` rows (image, name, variant, personalized, quantity, price). */
export function itemRows(items: ItemForMail[] | undefined, currency: string, appBaseUrl: string) {
  return (items ?? []).map((i) => ({
    image: absoluteUrl(i.imageUrl, appBaseUrl),
    name: i.productName,
    variant: i.variantName ?? '',
    personalized: Boolean(i.designId),
    quantity: i.quantity,
    price: i.lineTotal !== undefined ? money(i.lineTotal, currency) : '',
  }));
}

/** First name for the greeting: the account's name, else the ship-to name. */
export function orderFirstName(o: { shipRecipientName?: string | null }, userFullName?: string | null): string {
  return firstName(userFullName || o.shipRecipientName);
}

/** "Visa ending in 4242", or '' when unknown. */
export function paymentLabel(o: Pick<OrderForMail, 'cardBrand' | 'cardLast4' | 'paymentMethodType'>): string {
  if (o.cardLast4) {
    const brand = o.cardBrand ? o.cardBrand.charAt(0).toUpperCase() + o.cardBrand.slice(1) : 'Card';
    return `${brand} ending in ${o.cardLast4}`;
  }
  return '';
}
