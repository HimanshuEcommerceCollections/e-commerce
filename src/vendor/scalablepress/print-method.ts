import { z } from 'zod';
import { DomainError } from '../../common/errors';
import { ValidationError } from '../../common/validation';
import type { ScalablePressProduct } from './scalablepress.client';

export const PrintMethod = z.enum(['dtg', 'screenprint', 'poster']);
export type PrintMethod = z.infer<typeof PrintMethod>;
export const Ink = z.enum(['black', 'white']);
export type PrintChoice = { printMethod: PrintMethod; ink?: z.infer<typeof Ink> };
export const printFields = { printMethod: PrintMethod.optional(), ink: Ink.optional() };

export function methodsFor(p: ScalablePressProduct) {
  const methods: PrintMethod[] = [];
  if (p.available === false) return methods;
  if (p.properties?.dtg === true) methods.push('dtg');
  if (p.properties?.screenprint === true) methods.push('screenprint');
  if (p.type === 'Poster' && p.properties?.poster === true) methods.push('poster');
  return methods;
}

export function choosePrint(p: ScalablePressProduct, input: Partial<PrintChoice>): PrintChoice {
  // Old clients always send front DTG. Never silently substitute another print process.
  const printMethod = input.printMethod ?? 'dtg';
  if (!methodsFor(p).includes(printMethod)) {
    throw new DomainError(409, 'The supplier has not confirmed this print method for this product');
  }
  if (printMethod === 'screenprint') return { printMethod, ink: input.ink ?? 'black' };
  if (input.ink) throw new ValidationError({ ink: 'Only screen printing accepts an ink selection' });
  return { printMethod };
}

// Fixed artwork stores production settings in the existing vendor printSpec JSON.
// Previously imported Scalable Press products always use front DTG.
export function savedPrint(spec: unknown): PrintChoice {
  if (!spec || typeof spec !== 'object' || !('printMethod' in spec)) return { printMethod: 'dtg' };
  const parsed = z.object({ printMethod: PrintMethod, ink: Ink.optional() }).safeParse(spec);
  if (!parsed.success || (parsed.data.printMethod === 'screenprint' && !parsed.data.ink)) {
    throw new DomainError(409, 'Check the saved Scalable Press print settings');
  }
  return parsed.data;
}

export function samePrint(lines: PrintChoice[]) {
  const first = lines[0];
  if (!first || lines.some(l => l.printMethod !== first.printMethod || l.ink !== first.ink)) {
    throw new DomainError(409, 'Separate submissions are required for different print methods or inks. No items were sent.');
  }
  return { printMethod: first.printMethod, ink: first.ink };
}

export const dtgLayout = { dimensions: { width: 10 }, position: { horizontal: 'C', offset: { top: 2 } } };
export function layoutFor({ printMethod, ink }: PrintChoice): {
  dimensions: { width: number }; position?: typeof dtgLayout.position; colors?: string[];
} {
  if (printMethod === 'poster') return { dimensions: { width: 17 } };
  if (printMethod === 'screenprint') return {
    dimensions: { width: 10 }, position: { horizontal: 'C', offset: { top: 2.5 } }, colors: [ink ?? 'black'],
  };
  return dtgLayout;
}
