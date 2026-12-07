import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { UnrecoverableError } from 'bullmq';
import sharp from 'sharp';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { sniffImageType } from './image-type';
import { photoKeys, photoPrefix } from './photo-keys';
import { attentionThumb } from './thumb-crop';
import { PHOTO_INCLUDE, toPhotoDto } from './photos.dto';

export const THUMB_SIZE = 256;
export const DISPLAY_MAX_EDGE = 1600;
/** Refuses decompression bombs: 50 megapixels is far above any phone camera. */
const MAX_INPUT_PIXELS = 50_000_000;

export type ProcessOutcome = 'ready' | 'skipped' | 'deleted';

/**
 * Turns an upload into safe images (photo-pipeline skill): checks the real
 * type, applies the EXIF rotation, drops all metadata (GPS included), writes
 * thumb and display WebPs and a clean original, then marks the photo ready.
 * A stop's first ready photo becomes its cover while none is picked; anyone
 * who can edit the stop switches it later (Shahin, 2026-11-30). A profile photo
 * becomes its uploader's avatar. Safe to run twice.
 */
@Injectable()
export class PhotoProcessingService {
  private readonly logger = new Logger(PhotoProcessingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly events: EventEmitter2,
  ) {}

  async process(photoId: string): Promise<ProcessOutcome> {
    const photo = await this.prisma.photo.findUnique({
      where: { id: photoId },
    });
    if (!photo || photo.status !== 'processing') return 'skipped';

    const keys = photoKeys(photoId);
    const original = await this.storage.get(keys.original);
    const type = sniffImageType(original);
    if (!type || type !== photo.mimeType) {
      throw new UnrecoverableError(
        'file content does not match the declared image type',
      );
    }

    let clean: Buffer;
    let width: number;
    let height: number;
    let thumb: { data: Buffer; crop: number };
    let display: Buffer;
    try {
      // rotate() applies the EXIF orientation; sharp writes no metadata unless asked.
      const oriented = sharp(original, {
        limitInputPixels: MAX_INPUT_PIXELS,
        failOn: 'error',
      }).rotate();
      const encoded = await reencode(oriented.clone(), type).toBuffer({
        resolveWithObject: true,
      });
      clean = encoded.data;
      width = encoded.info.width;
      height = encoded.info.height;
      thumb = await attentionThumb(oriented.clone(), THUMB_SIZE, width, height);
      display = await oriented
        .clone()
        .resize(DISPLAY_MAX_EDGE, DISPLAY_MAX_EDGE, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: 82 })
        .toBuffer();
    } catch (error) {
      throw new UnrecoverableError(
        `image could not be decoded: ${(error as Error).message}`,
      );
    }

    await this.storage.put(keys.thumb, thumb.data, 'image/webp');
    await this.storage.put(keys.display, display, 'image/webp');
    await this.storage.put(keys.original, clean, type);

    const { count } = await this.prisma.photo.updateMany({
      where: { id: photoId, status: 'processing' },
      data: { status: 'ready', width, height, thumbCrop: thumb.crop },
    });

    if (count === 0) {
      // Processed twice at once (a retried or stalled job): the other run won.
      if (await this.prisma.photo.count({ where: { id: photoId } })) {
        return 'skipped';
      }
      // Deleted while we worked; its file cleanup may already have run.
      await this.storage.deletePrefix(photoPrefix(photoId));
      return 'deleted';
    }

    if (!photo.markerId && !photo.placeId) {
      const adopted = await this.adoptAvatar(photo.uploaderId, photoId);
      if (!adopted) return 'deleted';
      // My new photo is in GET /me: my other devices ask again.
      this.events.emit(
        DomainEvents.ME_CHANGED,
        domainEvent(DomainEvents.ME_CHANGED, photo.uploaderId, {}),
      );
    }

    // The cover first: an app reloads the stop on photo.ready, and the
    // uploader's own app skips marker.cover_changed (its actor is them).
    if (photo.markerId)
      await this.coverIfNone(
        photo.markerId,
        photoId,
        photo.uploaderId,
        photo.tripId,
      );
    else if (photo.placeId)
      await this.coverMyStopsAtMySpot(photo.placeId, photoId, photo.uploaderId);
    const ready = await this.prisma.photo.findUniqueOrThrow({
      where: { id: photoId },
      include: PHOTO_INCLUDE,
    });
    this.events.emit(
      DomainEvents.PHOTO_READY,
      domainEvent(
        DomainEvents.PHOTO_READY,
        photo.uploaderId,
        { photo: toPhotoDto(ready, this.storage) },
        photo.tripId ?? undefined,
      ),
    );
    return 'ready';
  }

  /**
   * The stop's first ready photo is its cover until someone picks another
   * (Shahin, 2026-11-30): the pin shows it without a pick. One wins when two
   * finish at once.
   */
  private async coverIfNone(
    markerId: string,
    photoId: string,
    uploaderId: string,
    tripId: string | null,
  ): Promise<void> {
    const { count } = await this.prisma.marker.updateMany({
      where: { id: markerId, coverPhotoId: null, coverImageId: null },
      data: { coverPhotoId: photoId },
    });
    if (count === 0) return;
    this.events.emit(
      DomainEvents.MARKER_COVER_CHANGED,
      domainEvent(
        DomainEvents.MARKER_COVER_CHANGED,
        uploaderId,
        { markerId, photoId },
        tripId ?? undefined,
      ),
    );
  }

  /**
   * My photo on my spot covers my stops there that have no cover yet, as a
   * stop's first photo does (Shahin, 2026-11-30): my stop's uploads belong to
   * the spot, so without this the stop, and its trip's card, never got one.
   */
  private async coverMyStopsAtMySpot(
    placeId: string,
    photoId: string,
    uploaderId: string,
  ): Promise<void> {
    const stops = await this.prisma.marker.findMany({
      where: {
        placeId,
        createdById: uploaderId,
        coverPhotoId: null,
        coverImageId: null,
        place: { source: 'user', createdById: uploaderId },
      },
      select: { id: true, tripId: true },
    });
    for (const stop of stops)
      await this.coverIfNone(stop.id, photoId, uploaderId, stop.tripId);
  }

  /**
   * A ready profile photo becomes its uploader's avatar and the previous one
   * is deleted. When a newer one is already the avatar (an older upload
   * finished later), this one is deleted instead. False when it lost.
   */
  private async adoptAvatar(userId: string, photoId: string): Promise<boolean> {
    const { adopted, removed } = await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ avatarPhotoId: string | null }[]>`
        SELECT "avatarPhotoId" FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      const current = user?.avatarPhotoId
        ? await tx.photo.findUnique({
            where: { id: user.avatarPhotoId },
            select: { id: true, createdAt: true },
          })
        : null;
      const mine = await tx.photo.findUniqueOrThrow({
        where: { id: photoId },
        select: { createdAt: true },
      });
      if (!user || (current && current.createdAt > mine.createdAt)) {
        await tx.photo.delete({ where: { id: photoId } });
        return { adopted: false, removed: photoId };
      }
      await tx.user.update({
        where: { id: userId },
        data: { avatarPhotoId: photoId },
      });
      if (current) await tx.photo.delete({ where: { id: current.id } });
      return { adopted: true, removed: current?.id ?? null };
    });
    if (removed) await this.storage.deletePrefix(photoPrefix(removed));
    return adopted;
  }

  /** After the last attempt: the photo shows as failed to its trip's members. */
  async markFailed(photoId: string, reason: string): Promise<void> {
    const { count } = await this.prisma.photo.updateMany({
      where: { id: photoId, status: 'processing' },
      data: { status: 'failed' },
    });
    if (count === 0) return;
    this.logger.warn(`Photo ${photoId} failed: ${reason}`);
    const photo = await this.prisma.photo.findUniqueOrThrow({
      where: { id: photoId },
    });
    this.events.emit(
      DomainEvents.PHOTO_FAILED,
      domainEvent(
        DomainEvents.PHOTO_FAILED,
        photo.uploaderId,
        { photoId, markerId: photo.markerId, placeId: photo.placeId },
        photo.tripId ?? undefined,
      ),
    );
  }
}

function reencode(image: sharp.Sharp, type: string): sharp.Sharp {
  switch (type) {
    case 'image/png':
      return image.png();
    case 'image/webp':
      return image.webp({ quality: 90 });
    default:
      return image.jpeg({ quality: 90, mozjpeg: true });
  }
}
