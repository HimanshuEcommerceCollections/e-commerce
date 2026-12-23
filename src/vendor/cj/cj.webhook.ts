import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DomainError } from '../../common/errors';
import { logger } from '../../common/logger';
import type { WebhookEventStore } from '../../payment/webhook/event-store';
import { parseCjJson } from './cj.client';
import { str } from './cj.mapper';
import type { CjOrderService } from './cj.orders';
import type { CjService } from './cj.service';

const log = logger('cj-webhook');
const DELIVERED = 12;

export const CjWebhookSetupSchema = z.object({
  enabled: z.boolean(),
  callbackUrl: z
    .string()
    .trim()
    .url()
    .max(2048)
    .refine((u) => /^https:/i.test(u) && !/^https:\/\/(localhost|127\.|\[::1\])/i.test(u), 'must be a public https URL'),
});

/** `sign`: Base64 HMAC-SHA256 of the raw body, keyed with the account's openId. */
export function validSignature(body: Buffer, sign: string | undefined, openId: string): boolean {
  const expected = createHmac('sha256', openId).update(body).digest();
  const given = Buffer.from(sign ?? '', 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * CJ's pushes. CJ wants a 200 within 3 seconds and never retries, so they only
 * speed things up: stock and product pushes mark products due for the next
 * sync, order pushes are applied, and polling catches whatever was missed.
 */
export class CjWebhookService {
  constructor(
    private readonly cj: CjService,
    private readonly orders: CjOrderService,
    private readonly events: WebhookEventStore,
  ) {}

  async receive(body: Buffer, sign: string | undefined) {
    const c = await this.cj.connection();
    const openId = c && (await c.client.openId());
    if (!openId || !validSignature(body, sign, openId)) throw new DomainError(401, 'Invalid signature');
    let message: Record<string, unknown>;
    try {
      message = parseCjJson(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new DomainError(400, 'Invalid JSON');
    }
    const type = str(message.type).toUpperCase();
    const eventId = `CJ:${str(message.messageId) || createHash('sha256').update(body).digest('hex')}`.slice(0, 255);
    // Payloads aren't kept: they aren't replayed, and polling is the recovery.
    if ((await this.events.recordReceived(eventId, `CJ_${type}`.slice(0, 100), null)) !== null) return;
    try {
      await this.apply(type, message.params);
      await this.events.markProcessed(eventId);
    } catch (err) {
      log.error(`CJ ${type} push ${eventId} failed`, err);
      await this.events.markFailed(eventId, err instanceof Error ? err.message : String(err));
    }
  }

  private async apply(type: string, params: unknown) {
    // Registration sends a test push whose params aren't an object.
    if (!params || typeof params !== 'object') return;
    const p = params as Record<string, unknown>;
    if (type === 'STOCK') await this.cj.markDue({ vids: Object.keys(p) });
    else if (type === 'PRODUCT' && str(p.pid)) await this.cj.markDue({ pid: str(p.pid) });
    else if (type === 'VARIANT' && str(p.vid)) await this.cj.markDue({ vids: [str(p.vid)] });
    else if (type === 'ORDER') {
      await this.orders.applyPush({ cjId: str(p.cjOrderId), orderNumbers: [str(p.orderNumber)].filter(Boolean) }, str(p.orderStatus), {
        trackingNumber: str(p.trackNumber) || undefined,
        trackingUrl: str(p.trackingUrl) || undefined,
        carrier: str(p.trackingProvider) || str(p.logisticName) || undefined,
      });
    } else if (type === 'LOGISTIC') {
      const orderNumbers = Array.isArray(p.storeOrderNumbers) ? p.storeOrderNumbers.map(str).filter(Boolean) : [];
      await this.orders.applyPush({ cjId: str(p.orderId), orderNumbers }, Number(p.trackingStatus) === DELIVERED ? 'DELIVERED' : null, {
        trackingNumber: str(p.trackingNumber) || undefined,
        trackingUrl: str(p.trackingUrl) || undefined,
        carrier: str(p.trackingProvider) || str(p.logisticName) || undefined,
      });
    }
  }

  /** Tells CJ where to push. CJ calls the URL at once and refuses it unless that succeeds. */
  async configure(input: z.output<typeof CjWebhookSetupSchema>) {
    const { client } = await this.cj.connect();
    const topic = { type: input.enabled ? 'ENABLE' : 'CANCEL', callbackUrls: [input.callbackUrl] };
    await client.command('webhook/set', { product: topic, stock: topic, order: topic, logistics: topic });
    return { enabled: input.enabled, callbackUrl: input.callbackUrl };
  }
}
