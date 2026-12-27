import sharp from 'sharp';
import { attentionThumb, cardCopy, CARD_SIZE, thumbCrop } from './thumb-crop';
import { cropOf } from './thumb-crop-backfill.service';

/** A grey picture with one red square at (left, top): the attention crop keeps the red square. */
async function picture(
  width: number,
  height: number,
  left: number,
  top: number,
): Promise<Buffer> {
  const spot = await sharp({
    create: { width: 60, height: 60, channels: 3, background: '#f00' },
  })
    .png()
    .toBuffer();
  return sharp({
    create: { width, height, channels: 3, background: '#888' },
  })
    .composite([{ input: spot, left, top }])
    .png()
    .toBuffer();
}

describe('thumbCrop', () => {
  it('is the cut along the long side as a share of what was cut away', () => {
    // 800×400 covers 256 as 512×256: 256 px cut away, the cut starts 128 px in.
    expect(thumbCrop({ cropOffsetLeft: -128 }, 800, 400, 256)).toBe(0.5);
    expect(thumbCrop({ cropOffsetLeft: 0 }, 800, 400, 256)).toBe(0);
    expect(thumbCrop({ cropOffsetLeft: -256 }, 800, 400, 256)).toBe(1);
    expect(thumbCrop({ cropOffsetTop: -64 }, 400, 800, 256)).toBe(0.25);
  });

  it('is the middle for a square picture or a missing offset, and stays within 0 to 1', () => {
    expect(thumbCrop({ cropOffsetLeft: 0 }, 500, 500, 256)).toBe(0.5);
    expect(thumbCrop({}, 800, 400, 256)).toBe(0.5);
    expect(thumbCrop({ cropOffsetLeft: -300 }, 800, 400, 256)).toBe(1);
    expect(thumbCrop({ cropOffsetLeft: 10 }, 800, 400, 256)).toBe(0);
  });
});

describe('attentionThumb', () => {
  it('says the thumb was cut where the busy part of a wide picture is', async () => {
    const right = await attentionThumb(
      sharp(await picture(800, 400, 700, 170)),
      256,
      800,
      400,
    );
    const left = await attentionThumb(
      sharp(await picture(800, 400, 40, 170)),
      256,
      800,
      400,
    );
    expect(right.crop).toBe(1);
    expect(left.crop).toBe(0);
    expect((await sharp(right.data).metadata()).width).toBe(256);
  });

  it('works along the height of a tall picture', async () => {
    const thumb = await attentionThumb(
      sharp(await picture(400, 800, 170, 700)),
      256,
      400,
      800,
    );
    expect(thumb.crop).toBe(1);
  });
});

describe('cardCopy', () => {
  it("shows the thumb's cut at the card size", async () => {
    const wide = await picture(1600, 800, 1400, 340);
    const card = await cardCopy(sharp(wide), 1, 1600, 800);
    const meta = await sharp(card).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual([
      'webp',
      CARD_SIZE,
      CARD_SIZE,
    ]);
    // The red square's middle, 630 px into the right half's 800, is 504 px into the card.
    const { data, info } = await sharp(card)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const at = (296 * info.width + 504) * info.channels;
    expect(data[at]).toBeGreaterThan(200);
    expect(data[at + 1]).toBeLessThan(80);
  });

  it('never enlarges a small picture', async () => {
    const card = await cardCopy(
      sharp(await picture(200, 400, 70, 170)),
      0.5,
      200,
      400,
    );
    const meta = await sharp(card).metadata();
    expect([meta.width, meta.height]).toEqual([200, 200]);
  });
});

describe('cropOf', () => {
  it('finds the same cut from a display copy', async () => {
    const original = await picture(1600, 800, 1400, 340);
    const display = await sharp(original).resize(800).webp().toBuffer();
    const fromOriginal = await attentionThumb(sharp(original), 256, 1600, 800);
    expect(await cropOf(display, 256)).toBe(fromOriginal.crop);
  });
});
