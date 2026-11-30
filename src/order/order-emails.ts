import type { MailMessage } from '../notify/mailer';
import { itemRows, orderFirstName, orderUrl, paymentLabel, type ItemForMail, type OrderForMail } from '../notify/email-data';
import { day, money } from '../notify/email-render';

/**
 * Customer emails for the order lifecycle the storefront drives (placed,
 * paid, cancelled, return requested, invoice). Each names its designed
 * template (designs/html) and fills its placeholders. The store name and
 * the web client's URL come from config.
 */
export interface MailContext {
  storeName: string;
  appBaseUrl: string;
}

export type { OrderForMail } from '../notify/email-data';

function base(o: OrderForMail): Pick<MailMessage, 'to' | 'orderId' | 'userId'> {
  return { to: o.customerEmail ?? '', orderId: o.id, userId: o.userId };
}

const optionalMoney = (v: { gt(n: number): boolean; toFixed(d: number): string } | undefined, currency: string) =>
  v && v.gt(0) ? money(v, currency) : '';

/** Values the order summary and totals use. */
function totals(o: OrderForMail) {
  const c = o.currency;
  return {
    subtotal: o.subtotal ? money(o.subtotal, c) : '',
    discount: optionalMoney(o.discountTotal, c),
    shipping: o.shippingTotal ? (o.shippingTotal.gt(0) ? money(o.shippingTotal, c) : 'Free') : '',
    tax: o.taxTotal ? money(o.taxTotal, c) : '',
    total: money(o.grandTotal, c),
  };
}

export function orderPlacedMail(o: OrderForMail, ctx: MailContext): MailMessage {
  return {
    ...base(o),
    template: 'ORDER_CONFIRMATION',
    email: '01-order-confirmation',
    data: {
      first_name: orderFirstName(o),
      order: o.orderNumber,
      order_date: o.createdAt ? day(o.createdAt) : '',
      order_url: orderUrl(o, ctx.appBaseUrl),
      items: itemRows(o.items, o.currency, ctx.appBaseUrl),
      ...totals(o),
    },
  };
}

export function paymentReceivedMail(o: OrderForMail, ctx: MailContext): MailMessage {
  return {
    ...base(o),
    template: 'PAYMENT_RECEIVED',
    email: '02-payment-received',
    data: {
      first_name: orderFirstName(o),
      order: o.orderNumber,
      order_url: orderUrl(o, ctx.appBaseUrl),
      amount_paid: money(o.grandTotal, o.currency),
      payment_method: paymentLabel(o),
    },
  };
}

/** `refunded`: money is going back (a paid order); else the customer was never charged. */
export function orderCancelledMail(
  o: OrderForMail & { cancellationReason?: string | null },
  ctx: MailContext,
  refunded: boolean,
  refundAmount?: { toFixed(d: number): string },
): MailMessage {
  return {
    ...base(o),
    template: 'ORDER_CANCELLED',
    email: '05-order-cancelled',
    data: {
      first_name: orderFirstName(o),
      order: o.orderNumber,
      order_url: orderUrl(o, ctx.appBaseUrl),
      cancel_reason: reasonSentence(o.cancellationReason),
      refund_amount: refunded ? money(refundAmount ?? o.grandTotal, o.currency) : '',
      refund_method: refunded ? paymentLabel(o) || 'your original payment method' : '',
    },
  };
}

/** One customer-facing sentence, or '' for the internal defaults. */
function reasonSentence(reason: string | null | undefined): string {
  const r = reason?.trim();
  if (!r || /^cancelled by (admin|customer)$/i.test(r) || /^payment cancelled/i.test(r)) return '';
  return /[.!?]$/.test(r) ? r : `${r}.`;
}

export function returnRequestedMail(
  o: OrderForMail,
  ctx: MailContext,
  rmaNumber: string,
  lines?: Array<{ item: ItemForMail; quantity: number }>,
): MailMessage {
  return {
    ...base(o),
    template: 'RETURN_REQUESTED',
    email: '07-return-requested',
    data: {
      first_name: orderFirstName(o),
      rma: rmaNumber,
      order: o.orderNumber,
      order_url: orderUrl(o, ctx.appBaseUrl),
      items: itemRows(
        (lines ?? []).map((l) => ({ ...l.item, quantity: l.quantity, lineTotal: undefined })),
        o.currency,
        ctx.appBaseUrl,
      ),
    },
  };
}

export function invoiceMail(
  o: OrderForMail & {
    billSameAsShipping?: boolean;
    billAddressLine1?: string | null;
    billPostalCode?: string | null;
    shipAddressLine1?: string;
    shipAddressLine2?: string | null;
    shipCity?: string;
    shipState?: string;
    shipPostalCode?: string;
  },
  ctx: MailContext,
  to: string,
  userId: string | null,
): MailMessage {
  const shipTo = [
    o.shipRecipientName,
    [o.shipAddressLine1, o.shipAddressLine2].filter(Boolean).join(', '),
    [o.shipCity, [o.shipState, o.shipPostalCode].filter(Boolean).join(' ')].filter(Boolean).join(', '),
  ]
    .filter(Boolean)
    .join(', ');
  const billing =
    o.billSameAsShipping === false && o.billAddressLine1
      ? [o.billAddressLine1, o.billPostalCode].filter(Boolean).join(', ')
      : shipTo;
  return {
    to,
    orderId: o.id,
    userId,
    template: 'ORDER_INVOICE',
    email: '06-invoice',
    data: {
      first_name: orderFirstName(o),
      order: o.orderNumber,
      order_date: o.createdAt ? day(o.createdAt) : '',
      order_url: orderUrl(o, ctx.appBaseUrl),
      items: itemRows(o.items, o.currency, ctx.appBaseUrl),
      ...totals(o),
      discount_code: o.promoCode ?? '',
      refunded: optionalMoney(o.refundedTotal, o.currency),
      billing_address: billing,
    },
  };
}
