import type { Sharp } from 'sharp';

/**
 * Makes a square WebP thumb with sharp's attention crop (the busiest part of the picture stays in) and says where
 * it was cut, so the app can line the full photo up with its tile when it opens (Shahin, 2026-12-07).
 */
export async function attentionThumb(
  image: Sharp,
  size: number,
  pictureWidth: number,
  pictureHeight: number,
  xmp?: string,
): Promise<{ data: Buffer; crop: number }> {
  const thumb = image
    .resize(size, size, { fit: 'cover', position: 'attention' })
    .webp({ quality: 80 });
  const { data, info } = await (xmp ? thumb.withXmp(xmp) : thumb).toBuffer({
    resolveWithObject: true,
  });
  return { data, crop: thumbCrop(info, pictureWidth, pictureHeight, size) };
}

/**
 * Where a square thumb of `size` was cut along the picture's long side: 0 at the left or top, 0.5 in the middle,
 * 1 at the right or bottom. sharp reports the cut as a negative offset into the picture scaled to cover the square.
 * A square picture (nothing cut) and a missing offset both give 0.5.
 */
export function thumbCrop(
  info: { cropOffsetLeft?: number; cropOffsetTop?: number },
  pictureWidth: number,
  pictureHeight: number,
  size: number,
): number {
  const wide = pictureWidth >= pictureHeight;
  const long = wide ? pictureWidth : pictureHeight;
  const short = wide ? pictureHeight : pictureWidth;
  const overflow = Math.round((long * size) / short) - size;
  const offset = wide ? info.cropOffsetLeft : info.cropOffsetTop;
  if (overflow <= 0 || offset === undefined) return 0.5;
  const crop = -offset / overflow;
  return Math.round(Math.min(1, Math.max(0, crop)) * 1000) / 1000;
}

/** The card copy's size: about the widest card in Explore (Shahin, 2026-12-28). */
export const CARD_SIZE = 640;

/**
 * Makes the square WebP for Explore's cards: the thumb's own cut (`crop`, see `thumbCrop`) at CARD_SIZE, never
 * enlarged, so a card shows the same part of the picture as its thumb.
 */
export async function cardCopy(
  image: Sharp,
  crop: number,
  pictureWidth: number,
  pictureHeight: number,
  xmp?: string,
): Promise<Buffer> {
  const side = Math.min(pictureWidth, pictureHeight);
  const card = image
    .extract({
      left: Math.round(crop * (pictureWidth - side)),
      top: Math.round(crop * (pictureHeight - side)),
      width: side,
      height: side,
    })
    .resize(CARD_SIZE, CARD_SIZE, { withoutEnlargement: true })
    .webp({ quality: 80 });
  return (xmp ? card.withXmp(xmp) : card).toBuffer();
}
