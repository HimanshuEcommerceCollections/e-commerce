import { z } from 'zod';
import { ValidationError } from '../common/validation';

export const DesignMode = z.enum(['PHOTO', 'TEXT', 'BOTH']);
export type DesignMode = z.infer<typeof DesignMode>;
export const Personalization = z.union([z.literal('OFF'), DesignMode]);
export type Personalization = z.infer<typeof Personalization>;

// Legacy print templates predate the mode selector and allow either input.
export function designMode(spec: unknown): DesignMode {
  return DesignMode.safeParse((spec as { mode?: unknown } | null)?.mode).data ?? 'BOTH';
}

/** Check the declared design layers when saving and again when reusing a design. */
export function assertDesignMode(mode: DesignMode, placement: unknown) {
  const layers = z.object({
    artworkWidth: z.number().positive().optional(),
    artworkHeight: z.number().positive().optional(),
    text: z.string().trim().max(40).optional(),
  }).safeParse(placement);
  const { artworkWidth, artworkHeight, text } = layers.data ?? {};
  const photo = !!artworkWidth && !!artworkHeight;
  if (!layers.success || !!artworkWidth !== !!artworkHeight || (!photo && !text)) {
    throw new ValidationError({ placement: 'Add a valid design for this product' });
  }
  if (mode === 'PHOTO' && text) throw new ValidationError({ placement: 'This product accepts a photo only' });
  if (mode === 'TEXT' && photo) throw new ValidationError({ placement: 'This product accepts text only' });
}
