import { expect, it, vi } from 'vitest';
import { choosePrint, layoutFor, methodsFor, samePrint, savedPrint } from '../src/vendor/scalablepress/print-method';
import { ScalablePressUnitQuotes } from '../src/vendor/scalablepress/scalablepress.unit-quote';
import { ScalablePressClient } from '../src/vendor/scalablepress/scalablepress.client';

const conn = { apiKey: 'test-fixture', apiBaseUrl: 'https://supplier.test', testMode: true, timeoutMs: 5000 };
const item = { sku: 'navy::med', color: 'navy', size: 'med' };
const screen = { printMethod: 'screenprint', ink: 'white' } as const;
const poster = { printMethod: 'poster' } as const;
const success = { mode: 'test', subtotal: 20, tax: 1, fees: 1, shipping: 5, total: 27 };

it('checks explicit supplier flags and keeps existing links on DTG', () => {
  const p = { productId: 'one', name: 'one', properties: { screenprint: true, dtg: true } };
  expect(methodsFor(p)).toEqual(['dtg', 'screenprint']);
  expect(methodsFor({ ...p, available: false })).toEqual([]);
  expect(methodsFor({ ...p, type: 'Poster', properties: { poster: true } })).toEqual(['poster']);
  expect(() => choosePrint(p, poster)).toThrow();
  expect(savedPrint(null)).toEqual({ printMethod: 'dtg' });
  expect(savedPrint({ mode: 'BOTH' })).toEqual({ printMethod: 'dtg' });
  expect(savedPrint(screen)).toEqual(screen);
  expect(() => samePrint([screen, poster])).toThrow();
  expect(() => samePrint([screen, { ...screen, ink: 'black' }])).toThrow();
  expect(layoutFor(screen)).toMatchObject({ dimensions: { width: 10 }, colors: ['white'] });
  expect(layoutFor(poster)).toEqual({ dimensions: { width: 17 } });
});

it('retries only a shipping error, binds ink and method to price, and never shares sample designs across methods', async () => {
  const client = new ScalablePressClient(conn);
  const designs = vi.spyOn(client, 'createQuoteDesign').mockResolvedValue({ mode: 'test', designId: 'sample' });
  const quotes = vi.spyOn(client, 'createQuote').mockResolvedValue(success).mockResolvedValueOnce({
    ...success, orderIssues: [{ message: 'Could not get shipping quote for package and address with service US-STD' }],
  });
  const service = new ScalablePressUnitQuotes('US-STD');
  const q = await service.preview(client, conn, 'one', item, undefined, screen);
  expect(q.supplierDefault).toBe(true);
  expect(quotes.mock.calls[0][0]).toMatchObject({ type: 'screenprint', features: { shipping: 'US-STD' } });
  expect(quotes.mock.calls[1][0].features).toBeUndefined();
  const price = { ...q, proof: q.pricingProof };
  service.verify(conn, 'one', price, undefined, screen);
  expect(() => service.verify(conn, 'one', price, undefined, poster)).toThrow();
  expect(() => service.verify(conn, 'one', price, undefined, { ...screen, ink: 'black' })).toThrow();
  expect(() => service.verify(conn, 'one', price)).toThrow();
  await service.preview(client, conn, 'two', item, undefined, poster);
  expect(quotes.mock.calls[2][0].type).toBe('poster');
  expect(designs).toHaveBeenCalledTimes(2);
  quotes.mockResolvedValueOnce({ ...success, issues: [{ message: 'Unsupported color' }] });
  await expect(service.preview(client, conn, 'one', item, undefined, screen)).rejects.toThrow('Unsupported color');
  expect(quotes).toHaveBeenCalledTimes(4);
});

it('uses production artwork and the saved layout for quotes', async () => {
  const client = new ScalablePressClient(conn);
  const create = vi.spyOn(client, 'createDesign').mockResolvedValue({ mode: 'test', designId: 'custom' });
  vi.spyOn(client, 'createQuote').mockResolvedValue(success);
  const service = new ScalablePressUnitQuotes('US-STD');
  const artwork = 'https://cdn.example.com/print.eps';
  await service.preview(client, conn, 'one', item, artwork, screen);
  expect(create).toHaveBeenCalledWith({ type: 'screenprint', sides: { front: { artwork, ...layoutFor(screen) } } });
});
