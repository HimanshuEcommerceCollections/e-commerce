import { layoutFor, printFields, type PrintChoice } from './print-method';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DomainError } from '../../common/errors';
import { decimal, optionalString } from '../../common/validation';
import { SCALABLE_PRESS_DTG_FRONT_LAYOUT, type ScalablePressClient, type ScalablePressConnection } from './scalablepress.client';

const RECEIPT_TTL_MS = 15 * 60 * 1000;
const DESIGN_TTL_MS = 60 * 60 * 1000;
const MAX_PRICE = 9_999_999_999.99;

// Published company address from the store's Terms of Service, used as the estimate destination.
const ESTIMATE_DESTINATION = {
  name: 'Ecommerce Collections LLC',
  address1: '3915 Beryl Rd',
  address2: 'Ste 130',
  city: 'Raleigh',
  state: 'NC',
  zip: '27607',
  country: 'US',
};

const skuSchema = z.string().trim().min(1).max(200);
const quoteMoney = z.number().nonnegative().max(MAX_PRICE);
const quoteTotals = z.object({
  subtotal: quoteMoney,
  shipping: quoteMoney,
  fees: quoteMoney,
  tax: quoteMoney,
  total: quoteMoney.positive(),
}).refine(({ shipping, total }) => shipping < total, { path: ['shipping'] });

export const ScalablePressUnitQuoteSchema = z.object({
  ...printFields,
  sku: skuSchema,
  printFileUrl: optionalString({ max: 2048 }),
});

export const ScalablePressQuotedPriceSchema = z.object({
  sku: skuSchema,
  total: quoteMoney.positive(),
  shipping: quoteMoney.optional(),
  expiresAt: z.number().int().positive(),
  proof: z.string().regex(/^[a-f0-9]{64}$/),
  sellingPrice: decimal({ positive: true, max: MAX_PRICE }).optional(),
});

type QuotedPrice = z.output<typeof ScalablePressQuotedPriceSchema>;
type Variant = { sku: string; color: string; size: string };

/** Only uses Design and Quote. Receipts carry pricing, never vendor order tokens. */
export class ScalablePressUnitQuotes {
  private readonly designs = new Map<string, { expiresAt: number; pending: Promise<string> }>();

  constructor(private readonly standardShippingCode: string) {}

  private signature(conn: ScalablePressConnection, fields: unknown[]) {
    return createHmac('sha256', conn.apiKey)
      .update(JSON.stringify(['scalablepress-quantity-one-v1', conn.apiBaseUrl, conn.testMode, ...fields]))
      .digest('hex');
  }

  private proof(conn: ScalablePressConnection, productId: string, quote: Pick<QuotedPrice, 'sku' | 'total' | 'shipping' | 'expiresAt'>, artwork?: string, choice: PrintChoice = { printMethod: 'dtg' }) {
    const { sku, total, shipping, expiresAt } = quote;
    const fields: unknown[] = ['receipt', this.standardShippingCode, ESTIMATE_DESTINATION, SCALABLE_PRESS_DTG_FRONT_LAYOUT, productId, sku, artwork ?? null, total, expiresAt];
    // Previously issued receipts signed only the total.
    if (shipping !== undefined) fields.push(shipping);
    if (choice.printMethod !== 'dtg') fields.push(choice.printMethod, layoutFor(choice));
    return this.signature(conn, fields);
  }

  private async design(client: ScalablePressClient, conn: ScalablePressConnection, artwork?: string, choice: PrintChoice = { printMethod: 'dtg' }) {
    const key = this.signature(conn, ['design', choice.printMethod, layoutFor(choice), artwork ?? null]);
    const current = this.designs.get(key);
    if (current && current.expiresAt > Date.now()) return current.pending;
    this.designs.delete(key);
    if (this.designs.size >= 32) {
      const oldest = this.designs.keys().next().value;
      if (oldest) this.designs.delete(oldest);
    }

    const pending = (artwork
      ? client.createDesign({
          type: choice.printMethod,
          sides: { front: { artwork, ...layoutFor(choice) } },
        })
      : client.createQuoteDesign(choice)).then((design) => {
      const mode = conn.testMode ? 'test' : 'live';
      if (!design.designId || design.mode !== mode) throw new DomainError(502, 'Scalable Press did not return a design in the selected mode');
      return design.designId;
    });
    this.designs.set(key, { expiresAt: Date.now() + DESIGN_TTL_MS, pending });
    try {
      return await pending;
    } catch (err) {
      if (this.designs.get(key)?.pending === pending) this.designs.delete(key);
      throw err;
    }
  }

  async preview(client: ScalablePressClient, conn: ScalablePressConnection, productId: string, variant: Variant, artwork?: string, choice: PrintChoice = { printMethod: 'dtg' }) {
    const designId = await this.design(client, conn, artwork, choice);
    const request = {
      type: choice.printMethod, designId,
      products: [{ id: productId, color: variant.color, size: variant.size, quantity: 1 }],
      address: ESTIMATE_DESTINATION,
    };
    let quote = await client.createQuote({ ...request, features: { shipping: this.standardShippingCode } });
    let supplierDefault = false;
    // Only retry shipping failures. Never obscure artwork or stock errors.
    const issues = [...(quote.issues ?? []), ...(quote.orderIssues ?? [])];
    if (choice.printMethod === 'screenprint' && quote.mode === (conn.testMode ? 'test' : 'live')
      && issues.length && issues.every(i => typeof i.message === 'string' && /could not get shipping quote/i.test(i.message))) {
      quote = await client.createQuote(request);
      supplierDefault = true;
    }
    const totals = quoteTotals.safeParse(quote);
    const mode = conn.testMode ? 'test' : 'live';
    if (quote.mode !== mode) throw new DomainError(502, 'Scalable Press returned a quote in the wrong mode');
    const issue = quote.issues?.[0] ?? quote.orderIssues?.[0];
    if (issue) {
      const message = typeof issue.message === 'string' ? issue.message : 'Check supplier availability and artwork';
      throw new DomainError(409, `Scalable Press could not quote this variant: ${message}`);
    }
    if (!totals.success || (choice.printMethod !== 'dtg' && totals.data.shipping <= 0)) throw new DomainError(502, 'Scalable Press did not return the full shipping quote');

    const breakdown = quote.breakdown?.[0];
    const blank = quoteMoney.safeParse(breakdown?.blanks);
    const printing = quoteMoney.safeParse(breakdown?.printing);
    const expiresAt = Date.now() + RECEIPT_TTL_MS;
    const receipt = { sku: variant.sku, total: totals.data.total, expiresAt };
    return {
      ...totals.data,
      ...choice,
      supplierDefault,
      sku: variant.sku,
      quantity: 1,
      mode,
      blank: blank.success ? blank.data : null,
      printing: printing.success ? printing.data : null,
      destination: { city: ESTIMATE_DESTINATION.city, state: ESTIMATE_DESTINATION.state, zip: ESTIMATE_DESTINATION.zip },
      referenceArtwork: !artwork,
      expiresAt,
      proof: this.proof(conn, productId, receipt, artwork, choice),
      pricingProof: this.proof(conn, productId, { ...receipt, shipping: totals.data.shipping }, artwork, choice),
    };
  }

  verify(conn: ScalablePressConnection, productId: string, price: QuotedPrice, artwork?: string, choice: PrintChoice = { printMethod: 'dtg' }) {
    const expected = this.proof(conn, productId, price, artwork, choice);
    if (price.expiresAt <= Date.now() || !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(price.proof, 'hex'))) {
      throw new DomainError(409, 'The Scalable Press quote changed or expired. Refresh the quote before importing.');
    }
  }
}
