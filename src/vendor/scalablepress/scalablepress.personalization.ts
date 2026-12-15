import { ValidationError } from '../../common/validation';
import { designMode, type Personalization } from '../../personalize/design-mode';
import { SCALABLE_PRESS_DTG_FRONT_LAYOUT } from './scalablepress.client';

export function configuredMode(link: { customizable: boolean; printSpec: unknown }): Personalization {
  return link.customizable && link.printSpec ? designMode(link.printSpec) : 'OFF';
}

// The square transparent canvas uses the same front width as the supplier quote.
// The area on the garment image is an estimate, never part of the print file.
export function frontPrintSpec(productId: string, mode: Personalization, dtg?: boolean) {
  if (mode === 'OFF') return null;
  if (dtg !== true) throw new ValidationError({ personalization: 'Front DTG printing is not confirmed for this product' });
  const dpi = 300;
  const side = SCALABLE_PRESS_DTG_FRONT_LAYOUT.dimensions.width * dpi;
  return {
    mode, vendorSku: productId, spaceId: 'front', width: side, height: side, dpi,
    mockupUrl: null, area: { x: 0.31, y: 0.28, w: 0.38, h: 0.38 },
  };
}
