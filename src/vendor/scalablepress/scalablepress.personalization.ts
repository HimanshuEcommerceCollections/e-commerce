import { ValidationError } from '../../common/validation';
import { DomainError } from '../../common/errors';
import { designMode, type Personalization } from '../../personalize/design-mode';
import { SCALABLE_PRESS_DTG_FRONT_LAYOUT } from './scalablepress.client';
import { savedPrint, type PrintChoice } from './print-method';

// The current supplier request has one designId for the entire submission.
export function singlePrintFile(lines: Array<{ printFileUrl: string | null }>) {
  const artwork = lines[0]?.printFileUrl;
  if (!artwork || lines.some((line) => line.printFileUrl !== artwork)) {
    throw new DomainError(409, 'Scalable Press needs separate submissions for different designs. No items were sent.');
  }
  return artwork;
}

export function configuredMode(link: { customizable: boolean; printSpec: unknown }): Personalization {
  if (!link.customizable || !link.printSpec) return 'OFF';
  const spec = link.printSpec as Partial<typeof frontPrintLayout> & { mode?: unknown; spaceId?: unknown };
  const choice = savedPrint(spec);
  if (choice.printMethod === 'poster') return 'OFF';
  if (choice.printMethod === 'screenprint' && (spec.width !== frontPrintLayout.width ||
    spec.height !== frontPrintLayout.height || spec.spaceId !== 'front' || spec.mode !== designMode(spec))) return 'OFF';
  return designMode(spec);
}

// The square transparent canvas uses the same front width as the supplier quote.
// The area on the garment image is an estimate, never part of the print file.
const dpi = 300;
const side = SCALABLE_PRESS_DTG_FRONT_LAYOUT.dimensions.width * dpi;
export const frontPrintLayout = {
  width: side, height: side, dpi, area: { x: 0.31, y: 0.28, w: 0.38, h: 0.38 },
};

export function frontPrintSpec(productId: string, mode: Personalization, dtg?: boolean) {
  if (mode === 'OFF') return null;
  if (dtg !== true) throw new ValidationError({ personalization: 'Front DTG printing is not confirmed for this product' });
  return { mode, vendorSku: productId, spaceId: 'front', mockupUrl: null, ...frontPrintLayout };
}

/** Preserve method and quoted ink even when the customer editor is switched off. */
export function customerPrintSpec(productId: string, mode: Personalization, choice: PrintChoice) {
  if (choice.printMethod === 'dtg') return frontPrintSpec(productId, mode, true);
  if (mode === 'OFF') return choice;
  if (choice.printMethod !== 'screenprint' || !choice.ink) {
    throw new ValidationError({ personalization: 'Customer designs require front DTG or single-ink screen printing' });
  }
  return { ...choice, mode, vendorSku: productId, spaceId: 'front', mockupUrl: null, ...frontPrintLayout };
}
