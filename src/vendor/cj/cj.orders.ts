import { Prisma, type Order, type PrismaClient, type VendorOrder } from '@prisma/client';
import { z } from 'zod';
import type { Staff } from '../../admin/catalog.service';
import type { AdminOrderService } from '../../admin/orders.service';
import { isIntegrityViolation } from '../../common/error-handler';
import { DomainError, OrderNotFoundError } from '../../common/errors';
import { logger } from '../../common/logger';
import { optionalString } from '../../common/validation';
import { recordOrderEvent } from '../../order/order-events';
import { CjApiError, type CjClient } from './cj.client';
import { num, str } from './cj.mapper';
import { VENDOR, type CjConnected, type CjService } from './cj.service';

/**
 * Orders sent to CJ. An order whose items lie in several CJ warehouses becomes
 * several CJ orders, its parcels (CjService.parcels). vendor_orders.status holds, in order:
 *
 *   SENDING  reserved here, being created at CJ (one per order, mode and parcel: a unique index)
 *   UNKNOWN  CJ gave no clear answer; sending again is safe, CJ returns the same
 *            order for the same orderNumber
 *   FAILED   CJ refused it
 *   CREATED, IN_CART, UNPAID          at CJ, not paid
 *   PAYING, PAYMENT_UNKNOWN           being paid / no clear answer: only a refresh moves on
 *   PENDING, PROCESSING, UNSHIPPED, SHIPPED, DELIVERED, CANCELLED, TRASH   as CJ reports
 */
const log = logger('cj-orders');
const UNPAID = ['CREATED', 'IN_CART', 'UNPAID'];
const CLOSED = ['FAILED', 'CANCELLED', 'TRASH'];
const RANK = ['CREATED', 'IN_CART', 'UNPAID', 'PAYING', 'PAYMENT_UNKNOWN', 'UNSHIPPED', 'PENDING', 'PROCESSING', 'SHIPPED', 'DELIVERED'];
const CJ_STATUSES = [...RANK.filter((s) => !s.startsWith('PAY')), 'CANCELLED', 'TRASH'];
/** A SENDING/PAYING row this old belongs to a process that died. */
const STALE_MS = 2 * 60_000;

export const CjSubmitSchema = z.object({
  /** One of the methods quoted for this order; the cheapest when absent. */
  shipMethod: optionalString({ max: 100 }),
});

interface VendorData {
  orderNumber?: string;
  orderAmount?: number | null;
  productAmount?: number | null;
  postageAmount?: number | null;
  shipmentOrderId?: string;
  payId?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  carrier?: string;
  trackingStatus?: string;
  notes?: string[];
}
type Raw = Record<string, unknown>;
/** An order line as CJ is asked for it. */
interface Line {
  itemId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  pid: string;
  vid: string;
}

/** As ManualShippingProvider stores it. */
const trackingKey = (n: string) => n.replace(/\s+/g, '').toUpperCase().slice(0, 100);

/** The order lines a CJ order holds. */
const lineIds = (row: VendorOrder) => (((row.request as Raw).products as Raw[] | undefined) ?? []).map((p) => str(p.storeLineItemId));

const COUNTRIES: Record<string, string> = { 'united states': 'US', 'united states of america': 'US', usa: 'US', 'u.s.': 'US', 'u.s.a.': 'US' };
const interceptReasons = (d: Raw | null | undefined): string[] =>
  [d?.interceptOrderReasons, d?.interceptOrders]
    .flatMap((v) => (Array.isArray(v) ? (v as Raw[]) : []))
    .flatMap((r) => (Array.isArray(r?.interceptReason) ? (r.interceptReason as Raw[]).map((x) => str(x?.simpleTip) || str(x?.completeTip)) : [str(r?.message)]))
    .filter(Boolean);

export class CjOrderService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly cj: CjService,
    private readonly adminOrders: AdminOrderService,
  ) {}

  private data(row: VendorOrder) {
    return (row.vendorData ?? {}) as VendorData;
  }

  private view(row: VendorOrder) {
    const { shipmentOrderId: _s, payId: _p, ...data } = this.data(row);
    return {
      id: row.id,
      createdAt: row.createdAt,
      status: row.status,
      vendorOrderId: row.vendorOrderId,
      testMode: row.testMode,
      shipMethod: row.shipMethod,
      error: row.error,
      submittedBy: row.submittedBy,
      syncedAt: row.syncedAt,
      parcel: row.parcel,
      itemIds: lineIds(row),
      ...data,
    };
  }

  private async lines(orderId: string) {
    const order = await this.prisma.order.findFirst({ where: { id: orderId, deleted: false }, include: { items: { where: { deleted: false } } } });
    if (!order) throw new OrderNotFoundError(orderId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: order.items.map((i) => i.productId) }, supplierId: VENDOR },
      select: { id: true, sku: true, parent: { select: { vendorLink: { select: { vendor: true, vendorProductId: true, skuMap: true } } } } },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const wanted = order.items.filter((i) => i.quantity > i.returnedQuantity);
    const lines = wanted
      .filter((i) => byId.has(i.productId))
      .map((i) => {
        const p = byId.get(i.productId)!;
        const link = p.parent.vendorLink;
        return {
          itemId: i.id,
          name: i.productName,
          quantity: i.quantity - i.returnedQuantity,
          unitPrice: Number(i.unitPrice),
          // The order line keeps the SKU it was bought under, also after the product is deleted.
          pid: link?.vendorProductId ?? '',
          vid: link?.vendor === VENDOR ? ((link.skuMap as Record<string, string>)[i.sku] ?? '') : '',
        };
      });
    return { order, lines, onlyCj: lines.length > 0 && lines.length === wanted.length };
  }

  /** The order's CJ lines, checked to be sendable, with where they go. */
  private async sendable(orderId: string, testMode: boolean) {
    const found = await this.lines(orderId);
    const { order, lines } = found;
    if (!lines.length) throw new DomainError(409, 'This order has no CJ items to send');
    if (!['PAID', 'CONFIRMED'].includes(order.status) || (!testMode && order.paymentStatus !== 'SUCCEEDED')) {
      throw new DomainError(409, `Order ${order.orderNumber} is ${order.status.toLowerCase().replace(/_/g, ' ')} (payment ${order.paymentStatus?.toLowerCase() ?? 'none'}); only a paid, unshipped order can be sent to CJ`);
    }
    const unmapped = lines.filter((l) => !l.vid).map((l) => l.name);
    if (unmapped.length) throw new DomainError(409, `No CJ variant is linked to: ${unmapped.join(', ')}`);
    const country = order.shipCountry.trim();
    const countryCode = /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : COUNTRIES[country.toLowerCase()];
    if (countryCode !== 'US') throw new DomainError(409, `CJ orders ship from US stock to US addresses only (this one goes to ${country})`);
    return found;
  }

  /** The parcels still to send, each with CJ's shipping methods for it. */
  async shippingOptions(orderId: string) {
    const c = await this.cj.connect();
    const { order, lines } = await this.sendable(orderId, c.settings.testMode);
    const { unsent } = await this.progress(orderId, c.settings.testMode, lines);
    const parcels = [];
    for (const parcel of unsent.length ? await this.cj.parcels(c, unsent) : []) {
      parcels.push({ items: parcel.map((l) => l.name), options: await this.cj.freight(c.client, parcel, order.shipPostalCode) });
    }
    return { parcels };
  }

  /** What was sent for this order and which lines no CJ order holds yet. */
  private async progress<T extends { itemId: string }>(orderId: string, testMode: boolean, lines: T[]) {
    const live = await this.prisma.vendorOrder.findMany({
      where: { orderId, vendor: VENDOR, testMode, status: { notIn: CLOSED } },
      orderBy: { parcel: 'asc' },
    });
    const held = new Set(live.flatMap(lineIds));
    return { live, unsent: lines.filter((l) => !held.has(l.itemId)) };
  }

  /** Orders holding CJ items, newest first. */
  async list() {
    const products = await this.prisma.product.findMany({ where: { supplierId: VENDOR }, select: { id: true } });
    const items = { some: { deleted: false, productId: { in: products.map((p) => p.id) } } };
    const orders = products.length
      ? await this.prisma.order.findMany({
          where: { deleted: false, items },
          orderBy: { createdAt: 'desc' },
          take: 100,
          include: {
            items: { where: items.some, select: { id: true, productName: true, variantName: true, sku: true, quantity: true, imageUrl: true } },
            vendorOrders: { where: { vendor: VENDOR }, orderBy: { createdAt: 'desc' } },
          },
        })
      : [];
    const testMode = (await this.cj.connection())?.settings.testMode ?? true;
    return orders.map((o) => ({
      orderId: o.id,
      orderNumber: o.orderNumber,
      createdAt: o.createdAt,
      status: o.status,
      paymentStatus: o.paymentStatus,
      /** What the customer paid for: STANDARD or EXPRESS. */
      shippingMethod: o.shippingMethod,
      total: Number(o.grandTotal),
      recipient: o.shipRecipientName,
      shipTo: `${o.shipCity}, ${o.shipState} ${o.shipPostalCode}`,
      items: o.items,
      ...this.submissions(o.vendorOrders, o.items.map((i) => i.id), testMode),
    }));
  }

  /**
   * What staff see of an order: its open CJ orders by parcel, else the last
   * attempt; and whether something is still to be sent in the current mode.
   */
  private submissions(rows: VendorOrder[], itemIds: string[], testMode: boolean) {
    const open = rows.filter((r) => !CLOSED.includes(r.status));
    const held = new Set(open.filter((r) => r.testMode === testMode && r.status !== 'UNKNOWN').flatMap(lineIds));
    return {
      submissions: (open.length ? open.sort((a, b) => Number(a.testMode) - Number(b.testMode) || a.parcel - b.parcel) : rows.slice(0, 1)).map((r) => this.view(r)),
      unsent: itemIds.some((i) => !held.has(i)),
    };
  }

  // ── Sending ───────────────────────────────────────────────────────────────

  /** Sends what isn't at CJ yet: one CJ order per parcel. Each parcel stands alone if another fails. */
  async submit(orderId: string, shipMethod: string | undefined, staff: Staff) {
    const c = await this.cj.connect();
    const { testMode } = c.settings;
    const { order, lines } = await this.sendable(orderId, testMode);
    const { live, unsent } = await this.progress(orderId, testMode, lines);

    // No clear answer last time: the same request again, CJ returns the order if it did create it.
    const again = live.filter((r) => !r.vendorOrderId && (r.status === 'UNKNOWN' || (r.status === 'SENDING' && Date.now() - r.updatedAt.getTime() > STALE_MS)));
    if (!again.length && !unsent.length) {
      const ids = live.map((r) => r.vendorOrderId).filter(Boolean).join(', ');
      throw new DomainError(409, ids ? `Order ${order.orderNumber} was already sent to CJ (${ids})` : `Order ${order.orderNumber} is being sent to CJ`);
    }

    const rows: VendorOrder[] = [];
    for (const r of again) {
      const claimed = await this.prisma.vendorOrder.updateMany({ where: { id: r.id, updatedAt: r.updatedAt }, data: { status: 'SENDING' } });
      if (!claimed.count) throw new DomainError(409, `Order ${order.orderNumber} is being sent to CJ`);
      rows.push(r);
    }
    if (unsent.length) rows.push(...(await this.reserve(c, order, unsent, live, shipMethod, staff)));

    const sent = [];
    let failure: unknown;
    for (const row of rows) {
      try {
        sent.push(await this.create(c.client, order, row, rows.length + live.length - again.length, staff));
      } catch (err) {
        failure ??= err;
        // Sending the rest would fail alike; they are released to be sent later.
        if (err instanceof CjApiError && err.accountWide) {
          const rest = rows.slice(rows.indexOf(row) + 1).map((r) => r.id);
          await this.prisma.vendorOrder.updateMany({ where: { id: { in: rest }, status: 'SENDING' }, data: { status: 'FAILED', error: 'Not sent: CJ was not available' } });
          break;
        }
      }
    }
    if (failure) throw failure;
    return sent;
  }

  /** Plans the parcels and claims them in the database before CJ hears of any. */
  private async reserve(c: CjConnected, order: Order, lines: Line[], live: VendorOrder[], shipMethod: string | undefined, staff: Staff) {
    const { testMode } = c.settings;
    const parcels = await this.cj.parcels(c, lines);
    const planned = [];
    for (const parcel of parcels) {
      const options = await this.cj.freight(c.client, parcel, order.shipPostalCode);
      // The method was chosen for the order as a whole; a parcel may not have it.
      const ship = options.find((o) => o.name === shipMethod) ?? (shipMethod && parcels.length === 1 ? undefined : options[0]);
      if (!ship) {
        throw new DomainError(409, `CJ doesn't offer ${shipMethod ?? 'shipping'} for ${parcel.map((l) => l.name).join(', ')} (offered: ${options.map((o) => o.name).join(', ') || 'none'})`);
      }
      planned.push({ parcel, ship });
    }
    // CJ refuses a cancelled order's number, and a sandbox order must never answer for the live one.
    const closed = await this.prisma.vendorOrder.count({
      where: { orderId: order.id, vendor: VENDOR, testMode, vendorOrderId: { not: null }, status: { in: CLOSED } },
    });
    const first = Math.max(0, ...live.map((r) => r.parcel)) + 1;
    try {
      return await this.prisma.$transaction(
        planned.map(({ parcel, ship }, i) => {
          const n = first + i;
          const orderNumber = `${testMode ? 'SANDBOX-' : ''}${order.orderNumber}${n > 1 ? `-P${n}` : ''}${closed ? `-R${closed + 1}` : ''}`;
          return this.prisma.vendorOrder.create({
            data: {
              vendor: VENDOR,
              orderId: order.id,
              parcel: n,
              status: 'SENDING',
              testMode,
              shipMethod: ship.name.slice(0, 100),
              submittedBy: staff.email,
              vendorData: { orderNumber },
              request: {
                orderNumber,
                shippingCustomerName: order.shipRecipientName.slice(0, 50),
                shippingAddress: order.shipAddressLine1,
                shippingAddress2: order.shipAddressLine2 ?? undefined,
                shippingCity: order.shipCity,
                shippingProvince: order.shipState,
                shippingZip: order.shipPostalCode,
                shippingCountry: 'United States',
                shippingCountryCode: 'US',
                shippingPhone: order.shipPhone ?? undefined,
                logisticName: ship.name,
                fromCountryCode: 'US',
                /** 3 = create only; paying is a separate, explicit step. */
                payType: 3,
                isSandbox: testMode ? 1 : 0,
                products: parcel.map((l) => ({ vid: l.vid, quantity: l.quantity, unitPrice: l.unitPrice, storeLineItemId: l.itemId })),
              } as Prisma.InputJsonValue,
            },
          });
        }),
      );
    } catch (err) {
      if (isIntegrityViolation(err)) throw new DomainError(409, `Order ${order.orderNumber} is already being sent to CJ`);
      throw err;
    }
  }

  private async create(client: CjClient, order: Order, row: VendorOrder, parcels: number, staff: Staff) {
    let answer: Raw;
    try {
      answer = await client.command<Raw>('shopping/order/createOrderV2', row.request);
      if (!str(answer?.orderId)) throw new CjApiError('CJ answered without an order ID', 'unavailable', null, true, answer);
    } catch (err) {
      const uncertain = !(err instanceof CjApiError) || err.uncertain;
      await this.prisma.vendorOrder.update({
        where: { id: row.id },
        data: {
          status: uncertain ? 'UNKNOWN' : 'FAILED',
          error: (err instanceof Error ? err.message : 'Unknown error').slice(0, 2000),
          response: err instanceof CjApiError && err.body ? (err.body as Prisma.InputJsonValue) : undefined,
        },
      });
      throw err;
    }

    const cjId = str(answer.orderId);
    const status = str(answer.orderStatus).toUpperCase();
    const fit = await this.useStockedMethod(client, cjId, row.shipMethod);
    const notes = [...(answer.logisticsMiss === true ? ['CJ has no shipping method on this order; choose one on cjdropshipping.com'] : []), ...interceptReasons(answer), ...(fit.note ? [fit.note] : [])];
    const saved = await this.prisma.$transaction(async (tx) => {
      await recordOrderEvent(tx, order.id, {
        note: `Sent to CJdropshipping${row.testMode ? ' (sandbox)' : ''} as order ${cjId}${parcels > 1 ? `, parcel ${row.parcel}` : ''}, ${fit.method}`,
        actor: `ADMIN:${staff.email}`,
      });
      return tx.vendorOrder.update({
        where: { id: row.id },
        data: {
          vendorOrderId: cjId,
          status: CJ_STATUSES.includes(status) ? status : 'CREATED',
          shipMethod: fit.method.slice(0, 100),
          error: null,
          response: answer as Prisma.InputJsonValue,
          syncedAt: new Date(),
          vendorData: {
            ...this.data(row),
            orderAmount: num(answer.orderAmount),
            productAmount: num(answer.productAmount),
            postageAmount: num(answer.postageAmount),
            notes,
          },
        },
      });
    });
    log.info(`Order ${order.orderNumber} created at CJ as ${cjId}${row.testMode ? ' (sandbox)' : ''}`);
    // CJ leaves the total out of its answer; the order itself has it.
    return this.refreshWith(client, saved.id).catch((err) => {
      if (err instanceof CjApiError) return this.view(saved);
      throw err;
    });
  }

  /**
   * A CJ method ships from one warehouse, and the quote offers methods of
   * warehouses that don't hold the item: such an order can't be confirmed. Only
   * the created order tells which do, so it is moved to the cheapest that does.
   * Best effort: the order exists either way, and the note tells staff.
   */
  private async useStockedMethod(client: CjClient, orderCode: string, method: string): Promise<{ method: string; note?: string }> {
    try {
      const options = (await client.get<Raw[]>('shopping/order/getOrderLogisticsInfo', { orderCode })) ?? [];
      if (options.find((o) => str(o.logisticsName) === method)?.hasStock !== false) return { method };
      const cost = (o: Raw) => num(o.postageDiscountPrice) ?? num(o.postage) ?? Infinity;
      const [best] = options.filter((o) => o.hasStock === true).sort((a, b) => cost(a) - cost(b));
      if (!best) return { method, note: `The warehouse behind ${method} has no stock, and no other method has; CJ won't confirm this order` };
      const name = str(best.logisticsName);
      const done = await client.command<Raw>('shopping/order/updateLogistics', { id: best.id, orderCode, logisticsName: name, from: 1 });
      const refused = Array.isArray(done?.interceptAbnormalReasons) && done.interceptAbnormalReasons.length > 0;
      if (refused) return { method, note: `The warehouse behind ${method} has no stock; change the method to ${name} on cjdropshipping.com` };
      return { method: name, note: `Changed from ${method} to ${name}: the first ships from a warehouse without stock` };
    } catch (err) {
      if (!(err instanceof CjApiError)) throw err;
      return { method, note: `Couldn't check the warehouse stock: ${err.message}` };
    }
  }

  private async sent(id: string) {
    const row = await this.prisma.vendorOrder.findFirst({ where: { id, vendor: VENDOR } });
    if (!row) throw new DomainError(404, `CJ submission ${id} was not found`);
    if (!row.vendorOrderId) throw new DomainError(409, 'CJ has no order for this attempt');
    return { row, cjId: row.vendorOrderId };
  }

  // ── Paying ────────────────────────────────────────────────────────────────

  /**
   * Pays a created order the documented way: cart → confirm → payment order →
   * balance. Sandbox orders end in CJ's simulated payment. A live payment needs
   * the integration's wallet setting, a paid customer order, the amount quoted
   * when the order was created, and enough balance.
   */
  async pay(id: string, staff: Staff) {
    const { client, settings } = await this.cj.connect();
    const { row, cjId } = await this.sent(id);
    if (!row.testMode && !settings.walletPayments) {
      throw new DomainError(409, 'Paying from the CJ wallet is turned off. Pay this order on cjdropshipping.com, or turn it on in the integration settings.');
    }
    await this.sendable(row.orderId, row.testMode);
    const claimed = await this.prisma.vendorOrder.updateMany({ where: { id, status: { in: UNPAID } }, data: { status: 'PAYING' } });
    if (!claimed.count) throw new DomainError(409, `This CJ order can't be paid now (${row.status.toLowerCase().replace(/_/g, ' ')}); refresh it first`);

    const data = this.data(row);
    let status = row.status;
    let paying = false;
    const fail = (what: string, d?: Raw | null) => new DomainError(409, [what, ...interceptReasons(d)].join(': '));
    try {
      const detail = await client.get<Raw>('shopping/order/getOrderDetail', { orderId: cjId });
      if (row.testMode && num(detail.isSandbox) !== 1) throw fail('CJ does not mark this as a sandbox order, so it was not paid');
      status = str(detail.orderStatus).toUpperCase() || status;
      if (UNPAID.includes(status)) {
        if (status === 'CREATED') {
          await client.command('shopping/order/addCart', { cjOrderIdList: [cjId] });
          status = 'IN_CART';
        }
        if (status === 'IN_CART') {
          const d = await client.command<Raw>('shopping/order/addCartConfirm', { cjOrderIdList: [cjId] });
          if (num(d?.result) !== 0 || !str(d?.shipmentsId)) throw fail('CJ did not confirm the order', d);
          data.shipmentOrderId = str(d.shipmentsId);
          status = 'UNPAID';
        }
        if (!data.shipmentOrderId) throw fail('This order was confirmed on cjdropshipping.com; pay it there');
        const { shipmentOrderId } = data;
        const g = await client.command<Raw>('shopping/order/saveGenerateParentOrder', { shipmentOrderId });
        if (num(g?.result) !== 0 || !str(g?.payId)) throw fail('CJ did not prepare the payment', g);
        data.payId = str(g.payId);
        const due = num(g.orderMoney);
        if (!row.testMode) {
          if (due === null || data.orderAmount == null || due > data.orderAmount + 0.01) {
            throw fail(`CJ now asks $${due?.toFixed(2) ?? '?'} but quoted $${data.orderAmount?.toFixed(2) ?? '?'}; nothing was paid`);
          }
          const balance = num((await client.get<Raw>('shopping/pay/getBalance')).amount) ?? 0;
          if (balance < due) throw fail(`The CJ balance is $${balance.toFixed(2)}; this order needs $${due.toFixed(2)}`);
        }
        paying = true;
        if (row.testMode) await client.command('shopping/sandbox/simulatePay', { shipmentOrderId });
        else await client.command('shopping/pay/payBalanceV2', { shipmentOrderId, payId: data.payId });
      }
    } catch (err) {
      const uncertain = paying && (!(err instanceof CjApiError) || err.uncertain);
      await this.prisma.vendorOrder.update({
        where: { id },
        data: {
          status: uncertain ? 'PAYMENT_UNKNOWN' : status,
          error: (err instanceof Error ? err.message : 'Unknown error').slice(0, 2000),
          vendorData: data as Prisma.InputJsonValue,
        },
      });
      throw err;
    }
    if (paying) {
      await this.prisma.$transaction(async (tx) => {
        await tx.vendorOrder.update({ where: { id }, data: { status: 'UNSHIPPED', error: null, vendorData: data as Prisma.InputJsonValue } });
        await recordOrderEvent(tx, row.orderId, {
          note: `CJ order ${cjId} ${row.testMode ? 'marked paid (sandbox)' : 'paid from the CJ balance'}`,
          actor: `ADMIN:${staff.email}`,
        });
      });
      log.info(`CJ order ${cjId} ${row.testMode ? 'simulated as paid' : 'paid'}`);
    }
    return this.refresh(id, true).catch((err) => {
      // The payment itself went through; the next poll brings the details.
      if (err instanceof CjApiError) return this.current(id);
      throw err;
    });
  }

  /** Withdraws an order CJ hasn't been paid for. It can then be sent again. */
  async cancel(id: string, staff: Staff) {
    const { client } = await this.cj.connect();
    const { row, cjId } = await this.sent(id);
    if (!['CREATED', 'IN_CART'].includes(row.status)) {
      throw new DomainError(409, 'CJ lets an order be deleted only before it is confirmed; contact CJ about this one');
    }
    await client.delete('shopping/order/deleteOrder', { orderId: cjId });
    const saved = await this.prisma.$transaction(async (tx) => {
      await recordOrderEvent(tx, row.orderId, { note: `CJ order ${cjId} deleted`, actor: `ADMIN:${staff.email}` });
      return tx.vendorOrder.update({ where: { id }, data: { status: 'CANCELLED', syncedAt: new Date() } });
    });
    return this.view(saved);
  }

  // ── Status and tracking ───────────────────────────────────────────────────

  private async current(id: string) {
    return this.view(await this.prisma.vendorOrder.findUniqueOrThrow({ where: { id } }));
  }

  /** @param paid this call just paid, so the PAYING guard doesn't apply */
  async refresh(id: string, paid = false) {
    const { client } = await this.cj.connect();
    return this.refreshWith(client, id, paid);
  }

  private async refreshWith(client: CjClient, id: string, paid = false) {
    const { row, cjId } = await this.sent(id);
    if (!paid && row.status === 'PAYING' && Date.now() - row.updatedAt.getTime() < STALE_MS) {
      throw new DomainError(409, 'This order is being paid; refresh in a couple of minutes');
    }
    const d = await client.get<Raw>('shopping/order/getOrderDetail', { orderId: cjId });
    const main = str(d.orderStatus).toUpperCase();
    const sub = str(d.subStatus).toUpperCase();
    const tracking: VendorData = {
      trackingNumber: str(d.trackNumber) || undefined,
      trackingUrl: str(d.trackingUrl) || undefined,
      carrier: str(d.trackingProvider) || str(d.logisticName) || undefined,
      orderAmount: num(d.orderAmount) ?? undefined,
      productAmount: num(d.productAmount) ?? undefined,
      postageAmount: num(d.postageAmount) ?? undefined,
    };
    if (tracking.trackingNumber && main !== 'DELIVERED') {
      // Extra detail only: the order's own status decides.
      const [t] = await client.get<Raw[]>('logistic/trackInfo', { trackNumber: tracking.trackingNumber }).catch(() => []) ?? [];
      tracking.trackingStatus = str(t?.trackingStatus) || undefined;
      tracking.carrier = str(t?.lastMileCarrier) || tracking.carrier;
    }
    return this.apply(row, main === 'UNSHIPPED' && CJ_STATUSES.includes(sub) ? sub : main, tracking, d);
  }

  /** Stores what CJ reports and, for live orders made only of CJ items, ships or delivers ours. */
  private async apply(row: VendorOrder, status: string, tracking: VendorData, response?: Raw) {
    const known = Object.fromEntries(Object.entries(tracking).filter(([, v]) => v !== undefined));
    const saved = await this.prisma.vendorOrder.update({
      where: { id: row.id },
      data: {
        status: CJ_STATUSES.includes(status) ? status : row.status,
        error: null,
        syncedAt: new Date(),
        vendorData: { ...this.data(row), ...known } as Prisma.InputJsonValue,
        ...(response ? { response: response as Prisma.InputJsonValue } : {}),
      },
    });
    if (!saved.testMode && this.data(saved).trackingNumber && (await this.lines(saved.orderId)).onlyCj) {
      await this.passOn(saved, 'SYSTEM:cj', true).catch((err) => {
        // Someone shipped or cancelled it here meanwhile.
        if (!(err instanceof DomainError)) throw err;
        log.warn(`CJ tracking for order ${saved.orderId} not applied: ${err.message}`);
      });
    }
    return this.view(saved);
  }

  /**
   * Ships our order with CJ's tracking (the customer is emailed), and delivers
   * it when CJ says so. Shipping is one step for the whole order, so by itself
   * (`wait`) it happens once every parcel has a tracking number; the parcels
   * after the first become further shipments. Delivered means all of them.
   */
  private async passOn(row: VendorOrder, actor: string, wait = false) {
    if (!this.data(row).trackingNumber) throw new DomainError(409, 'CJ has not given a tracking number yet');
    const { lines } = await this.lines(row.orderId);
    const { live, unsent } = await this.progress(row.orderId, row.testMode, lines);
    const moving = live.filter((r) => this.data(r).trackingNumber);
    const complete = !unsent.length && moving.length === live.length;
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: row.orderId } });
    let shipped = ['SHIPPED', 'DELIVERED'].includes(order.status);
    if (!shipped && wait && !complete) return;

    const known = async () => new Set((await this.prisma.shipment.findMany({ where: { orderId: row.orderId } })).map((s) => s.trackingNumber));
    for (const r of shipped || complete ? moving : [row]) {
      const d = this.data(r);
      const number = trackingKey(d.trackingNumber!);
      if ((await known()).has(number)) continue;
      const carrier = d.carrier?.slice(0, 100);
      const trackingUrl = d.trackingUrl && /^https?:\/\/\S+$/.test(d.trackingUrl) ? d.trackingUrl : undefined;
      if (!shipped) {
        await this.adminOrders.createShipment(row.orderId, { carrier, service: r.shipMethod, trackingNumber: number, trackingUrl }, actor);
        shipped = true;
        continue;
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.shipment.create({
          data: {
            orderId: row.orderId,
            provider: 'manual',
            carrier: carrier ?? 'CJ',
            service: r.shipMethod,
            trackingNumber: number,
            trackingUrl,
            status: 'LABEL_CREATED',
            events: { create: { status: 'LABEL_CREATED', description: 'Shipping label created', occurredAt: new Date() } },
          },
        });
        await recordOrderEvent(tx, row.orderId, { note: `Another parcel shipped with ${carrier ?? 'CJ'} (${number})`, actor });
      });
    }

    if (!complete || !live.every((r) => r.status === 'DELIVERED')) return;
    const open = await this.prisma.shipment.findMany({
      where: { orderId: row.orderId, trackingNumber: { in: live.map((r) => trackingKey(this.data(r).trackingNumber!)) }, status: { not: 'DELIVERED' } },
    });
    for (const s of open) {
      await this.adminOrders.addTrackingEvent(s.id, { status: 'DELIVERED', description: 'Delivered', location: undefined, occurredAt: undefined }, actor);
    }
  }

  /** Staff pass the tracking on themselves: sandbox orders, and orders with other suppliers' items. */
  async recordShipment(id: string, staff: Staff) {
    const { row } = await this.sent(id);
    await this.passOn(row, `ADMIN:${staff.email}`);
    return this.view(row);
  }

  /** Polls open orders not looked at for an hour; CJ never repeats a missed webhook. */
  async pollOpen(budgetMs = 15_000) {
    const c = await this.cj.connection();
    if (!c?.row.secrets.API_KEY) return 0;
    const until = Date.now() + budgetMs;
    const rows = await this.prisma.vendorOrder.findMany({
      where: {
        vendor: VENDOR,
        vendorOrderId: { not: null },
        status: { notIn: [...CLOSED, 'DELIVERED'] },
        OR: [{ syncedAt: null }, { syncedAt: { lt: new Date(Date.now() - 3_600_000) } }],
      },
      orderBy: { syncedAt: { sort: 'asc', nulls: 'first' } },
      take: 50,
      select: { id: true },
    });
    let done = 0;
    for (const { id } of rows) {
      if (Date.now() > until) break;
      try {
        await this.refreshWith(c.client, id);
        done++;
      } catch (err) {
        if (err instanceof CjApiError && err.accountWide) break;
        log.warn(`Polling CJ submission ${id} failed: ${err instanceof Error ? err.message : err}`);
        await this.prisma.vendorOrder.updateMany({ where: { id }, data: { syncedAt: new Date() } });
      }
    }
    return done;
  }

  /** ORDER and LOGISTIC webhooks. Pushes may arrive out of order, so they never move a status back. */
  async applyPush(ids: { cjId: string; orderNumbers: string[] }, status: string | null, tracking: VendorData) {
    // CJ has several ids for an order; our own order number is certain.
    const row = await this.prisma.vendorOrder.findFirst({
      where: {
        vendor: VENDOR,
        vendorOrderId: { not: null },
        OR: [{ vendorOrderId: ids.cjId }, ...ids.orderNumbers.map((n) => ({ request: { path: ['orderNumber'], equals: n } }))],
      },
    });
    if (!row) return false;
    const s = status?.toUpperCase() ?? '';
    const forward = CLOSED.includes(s) || RANK.indexOf(s) > RANK.indexOf(row.status);
    await this.apply(row, forward && !CLOSED.includes(row.status) ? s : row.status, tracking);
    return true;
  }
}
