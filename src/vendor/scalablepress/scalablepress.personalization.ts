import { ValidationError } from '../../common/validation';
import { DomainError } from '../../common/errors';
import { designMode, type Personalization } from '../../personalize/design-mode';
import { SCALABLE_PRESS_DTG_FRONT_LAYOUT } from './scalablepress.client';

// The current supplier request has one designId for the entire submission.
export function singlePrintFile(lines: Array<{ printFileUrl: string | null }>) {
  const artwork = lines[0]?.printFileUrl;
  if (!artwork || lines.some((line) => line.printFileUrl !== artwork)) {
    throw new DomainError(409, 'Scalable Press needs separate submissions for different designs. No items were sent.');
  }
  return artwork;
}

export function configuredMode(link: { customizable: boolean; printSpec: unknown }): Personalization {
  return link.customizable && link.printSpec ? designMode(link.printSpec) : 'OFF';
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
