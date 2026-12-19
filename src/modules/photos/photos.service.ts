import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  StorageService,
  UPLOAD_URL_TTL_SECONDS,
} from '../../common/storage/storage.service';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  toPage,
} from '../../common/pagination/pagination';
import { BlocksService } from '../moderation/blocks.service';
import { type HiddenInfoDto, hiddenInfoOf } from '../moderation/hidden-info';
import { PlaceMatchingService } from '../places/place-matching.service';
import { placeImageCredit } from '../places/commons-metadata';
import { placeImageKeys } from '../places/place-image-keys';
import {
  hasPublicAlbum,
  PUBLIC_ALBUM_PLACE,
} from '../places/place-covers.service';
import { COMMONS_ORDER } from '../places/places.service';
import { likedAmong } from '../social/liked';
import { normalizeUsername } from '../users/username';
import { LimitsService } from '../billing/limits.service';
import { TripAccessService } from '../trips/trip-access.service';
import { lockTrip } from '../trips/trips.service';
import { Prisma, type PhotoStatus } from '../../generated/prisma/client';
import { photoKeys } from './photo-keys';
import {
  MAX_PHOTO_BYTES,
  PLACE_ALBUM_PAGE,
  PHOTO_INCLUDE,
  PHOTO_MIME_TYPES,
  type PhotoDto,
  type PhotoMimeType,
  type PhotoWithUploader,
  type ProfilePhotoDto,
  type ProfilePhotoPageDto,
  type StopPhotosDto,
  toPhotoDto,
  type UploadUrlRequestDto,
  type UploadUrlResponseDto,
} from './photos.dto';
import { PhotoJobsService } from './photos.queue';
import { announceCovers, refreshStopCovers, takeOffTrip } from './stop-covers';
import { canAddPublicPhoto } from '../places/spot-rules';
import { isCustomSpot } from '../places/spot-sql';

/** A row of a profile's Photos tab: where the photo shows now (`shownKind` null: nowhere). */
interface ProfilePhotoRow {
  id: string;
  createdAt: Date;
  shownKind: 'stop' | 'place' | null;
  tripId: string | null;
  dayId: string | null;
  markerId: string | null;
  placeId: string | null;
  name: string | null;
  isHidden: boolean;
}

/** The parts of a photo that say where it belongs. */
type PhotoRef = {
  id: string;
  markerId: string | null;
  tripId: string | null;
  placeId: string | null;
};

/**
 * Photo uploads, gallery, order, cover and deletion (photo-pipeline skill).
 * Files go straight from the app to storage with pre-signed URLs; the worker
 * processes them. Trip photos: trip access decides everything; uploads need
 * edit rights. Place photos: anyone who can see the place may add one, up to
 * APP_PLACE_PHOTO_DAILY_LIMIT a day; only the uploader deletes it. Profile
 * photos: only the user's own, through /me/avatar.
 */
@Injectable()
export class PhotosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TripAccessService,
    private readonly blocks: BlocksService,
    private readonly storage: StorageService,
    private readonly jobs: PhotoJobsService,
    private readonly places: PlaceMatchingService,
    private readonly config: ConfigService<Env, true>,
    private readonly events: EventEmitter2,
    private readonly limits: LimitsService,
  ) {}

  async requestUpload(
    userId: string,
    markerId: string,
    input: UploadUrlRequestDto,
  ): Promise<UploadUrlResponseDto> {
    this.storage.assertEnabled();
    const { trip } = await this.access.assertForMarker(
      userId,
      markerId,
      'edit_content',
    );
    assertUploadable(input);
    const room = await this.photoRoom(userId);

    const photo = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      // Always the stop's trip album: nothing added in a trip goes public (Two worlds, 2026-12-13).
      await room.assert(tx, { markerId });
      const last = await tx.photo.aggregate({
        where: { markerId },
        _max: { position: true },
      });
      return tx.photo.create({
        data: {
          kind: 'trip',
          markerId,
          tripId: trip.id,
          uploaderId: userId,
          mimeType: input.mimeType,
          bytes: input.bytes,
          position: (last._max.position ?? -1) + 1,
        },
        include: PHOTO_INCLUDE,
      });
    });
    return this.uploadResponse(photo, input);
  }

  /** A place photo (B1–B3): no trip; counts toward the uploader's daily limit. */
  async requestPlaceUpload(
    userId: string,
    placeId: string,
    input: UploadUrlRequestDto,
  ): Promise<UploadUrlResponseDto> {
    this.storage.assertEnabled();
    await this.places.assertVisible(this.prisma, userId, placeId);
    // A trip spot (not on the map) has no public album: its photos go in trip albums (Two worlds, 2026-12-13).
    if (!(await hasPublicAlbum(this.prisma, placeId)))
      throw AppException.forbidden();
    // Who adds depends on the place: anyone on an OSM place and an open spot, only its maker on a new or approved
    // spot, only trusted people on a brand place (spot-rules canAddPublicPhoto).
    const target = await this.prisma.place.findUniqueOrThrow({
      where: { id: placeId },
      select: {
        source: true,
        osmType: true,
        brandId: true,
        createdById: true,
        photosOpenAt: true,
        communityAt: true,
      },
    });
    const me = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { trustedAt: true },
    });
    if (
      !canAddPublicPhoto(
        {
          isSpot: isCustomSpot(target),
          isBrand: target.brandId !== null,
          makerId: target.createdById,
          photosOpen:
            target.photosOpenAt !== null || target.communityAt !== null,
        },
        { id: userId, trusted: me.trustedAt !== null },
      )
    ) {
      throw AppException.forbidden();
    }
    assertUploadable(input);
    const room = await this.photoRoom(userId);

    const photo = await this.prisma.$transaction(async (tx) => {
      // The place lock keeps a user place from being removed (with its photos) mid-upload.
      const place = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM places WHERE id = ${placeId}::uuid FOR UPDATE`;
      if (place.length === 0) throw AppException.notFound();
      await room.assert(tx, { kind: 'place', placeId });
      return tx.photo.create({
        data: {
          kind: 'place',
          placeId,
          uploaderId: userId,
          mimeType: input.mimeType,
          bytes: input.bytes,
          position: 0,
        },
        include: PHOTO_INCLUDE,
      });
    });
    return this.uploadResponse(photo, input);
  }

  /**
   * A profile photo: no trip, no place. It becomes the avatar once processed
   * (the previous one is deleted then). Allowed during onboarding.
   */
  async requestAvatarUpload(
    userId: string,
    input: UploadUrlRequestDto,
  ): Promise<UploadUrlResponseDto> {
    this.storage.assertEnabled();
    assertUploadable(input);
    const photo = await this.prisma.photo.create({
      data: {
        kind: 'avatar',
        uploaderId: userId,
        mimeType: input.mimeType,
        bytes: input.bytes,
        position: 0,
      },
      include: PHOTO_INCLUDE,
    });
    return this.uploadResponse(photo, input);
  }

  /** Back to the letter avatar. Harmless without a profile photo. */
  async removeAvatar(userId: string): Promise<void> {
    const photoId = await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ avatarPhotoId: string | null }[]>`
        SELECT "avatarPhotoId" FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      if (!user?.avatarPhotoId) return null;
      await tx.photo.delete({ where: { id: user.avatarPhotoId } });
      return user.avatarPhotoId;
    });
    if (!photoId) return;
    await this.jobs.deleteFiles([photoId]);
    this.events.emit(
      DomainEvents.ME_CHANGED,
      domainEvent(DomainEvents.ME_CHANGED, userId, {}),
    );
  }

  private async uploadResponse(
    photo: PhotoWithUploader,
    input: UploadUrlRequestDto,
  ): Promise<UploadUrlResponseDto> {
    const uploadUrl = await this.storage.presignPut(
      photoKeys(photo.id).original,
      input.mimeType,
      input.bytes,
    );
    return {
      photo: toPhotoDto(photo, this.storage),
      uploadUrl,
      uploadHeaders: {
        'Content-Type': input.mimeType,
        'Content-Length': String(input.bytes),
      },
      expiresAt: new Date(
        Date.now() + UPLOAD_URL_TTL_SECONDS * 1000,
      ).toISOString(),
    };
  }

  /** The uploader confirms the upload; the worker takes it from here. Repeating it is harmless. */
  async complete(userId: string, photoId: string): Promise<PhotoDto> {
    this.storage.assertEnabled();
    const photo = await this.findPhoto(photoId);
    if (photo.tripId) {
      await this.access.assert(userId, photo.tripId, 'edit_content');
    }
    if (photo.uploaderId !== userId) throw AppException.forbidden();
    if (photo.status !== 'pending_upload')
      return toPhotoDto(photo, this.storage);

    const uploaded = await this.storage.head(photoKeys(photo.id).original);
    if (!uploaded) throw AppException.validation({ upload: ['notUploaded'] });
    if (uploaded.bytes > MAX_PHOTO_BYTES) {
      await this.prisma.photo.update({
        where: { id: photo.id },
        data: { status: 'failed' },
      });
      throw uploadTooLarge();
    }
    if (uploaded.bytes !== photo.bytes) {
      throw AppException.validation({ upload: ['sizeMismatch'] });
    }

    const { count } = await this.prisma.photo.updateMany({
      where: { id: photo.id, status: 'pending_upload' },
      data: { status: 'processing' },
    });
    const current = await this.findPhoto(photo.id);
    if (count === 1) {
      await this.jobs.process(photo.id);
      const dto = toPhotoDto(current, this.storage);
      this.events.emit(
        DomainEvents.PHOTO_PROCESSING,
        domainEvent(
          DomainEvents.PHOTO_PROCESSING,
          userId,
          { photo: dto },
          photo.tripId ?? undefined,
        ),
      );
      return dto;
    }
    return toPhotoDto(current, this.storage);
  }

  /**
   * A stop's Photos sheet (Two worlds, 2026-12-13): its trip album and its
   * place's public album, never mixed. The trip album: members' uploads still
   * processing or failed first (newest first), then the trip owner's photos,
   * then members', each most liked, then first uploaded. The public album:
   * see `placeItems`, empty for a place without one (`hasPublicAlbum`).
   */
  async gallery(userId: string, markerId: string): Promise<StopPhotosDto> {
    const { role, trip } = await this.access.assertForMarker(
      userId,
      markerId,
      'view',
    );
    const { placeId } = await this.prisma.marker.findUniqueOrThrow({
      where: { id: markerId },
      select: { placeId: true },
    });
    const [own, place, publicAlbumExists] = await Promise.all([
      this.prisma.photo.findMany({
        where: {
          markerId,
          status: role ? { in: ['processing', 'ready', 'failed'] } : 'ready',
          OR: [{ hiddenAt: null }, { uploaderId: userId }],
        },
        orderBy: [{ likeCount: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
        include: PHOTO_INCLUDE,
      }),
      this.placeItems(userId, placeId, { ownUploads: false }),
      hasPublicAlbum(this.prisma, placeId),
    ]);
    const hidden = await this.blocks.blockedAmong(
      userId,
      own.map((photo) => photo.uploaderId),
    );
    const visible = own.filter((photo) => !hidden.has(photo.uploaderId));
    const pending = visible
      .filter((photo) => photo.status !== 'ready')
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      );
    // Already most liked, then first uploaded: the owner's photos go first, keeping that order.
    const ready = visible.filter((photo) => photo.status === 'ready');
    const ordered = [
      ...pending,
      ...ready.filter((photo) => photo.uploaderId === trip.ownerId),
      ...ready.filter((photo) => photo.uploaderId !== trip.ownerId),
    ];
    const mineHidden = await this.hiddenInfo(userId, ordered);
    const album = ordered.map((photo) =>
      toPhotoDto(photo, this.storage, hidden, new Set(), mineHidden),
    );
    const publicAlbum = [...place.photos, ...place.commons];
    const liked = await this.likedOf(userId, [...album, ...publicAlbum]);
    return {
      trip: album.map((dto) => withLiked(dto, liked)),
      public: publicAlbum.map((dto) => withLiked(dto, liked)),
      hasPublicAlbum: publicAlbumExists,
    };
  }

  /**
   * A place's public album, one page (`offset`, `limit`; no total cap):
   * people's public photos (see `placeItems`), then its Commons images, most
   * liked first. The uploader also sees their own place photos still
   * processing or failed. A page shorter than `limit` is the last.
   */
  async placeGallery(
    userId: string,
    placeId: string,
    page: { offset?: number; limit?: number } = {},
  ): Promise<PhotoDto[]> {
    await this.places.assertVisible(this.prisma, userId, placeId);
    const { photos, commons } = await this.placeItems(userId, placeId, {
      ownUploads: true,
      ...page,
    });
    const gallery = [...photos, ...commons];
    const liked = await this.likedOf(userId, gallery);
    return gallery.map((dto) => withLiked(dto, liked));
  }

  /**
   * Room for one more photo (Shahin 2026-12-19): APP_PHOTOS_PER_LOCATION per
   * person at one stop, place or spot, and APP_PHOTOS_PER_ACCOUNT in all (Pro:
   * the APP_PRO_* numbers; failed uploads don't count). Locks the user so the
   * counts hold under parallel uploads. A free person over it is offered Pro
   * (details.upgrade); messages never name the number.
   */
  private async photoRoom(userId: string) {
    const [perLocation, perAccount, isPro] = await Promise.all([
      this.limits.photosPerLocation(userId),
      this.limits.photosPerAccount(userId),
      this.limits.isPro(userId),
    ]);
    const full = (scope: 'location' | 'account', max: number) =>
      new AppException(
        ErrorCode.PHOTO_LIMIT_REACHED,
        HttpStatus.UNPROCESSABLE_ENTITY,
        { scope, max, ...(!isPro && { upgrade: true }) },
        {},
        isPro ? undefined : 'limits.photosPro',
      );
    return {
      assert: async (
        tx: Prisma.TransactionClient,
        location: Prisma.PhotoWhereInput,
      ): Promise<void> => {
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        const mine = {
          uploaderId: userId,
          status: { not: 'failed' as const },
        };
        const [here, all] = await Promise.all([
          tx.photo.count({ where: { ...mine, ...location } }),
          tx.photo.count({
            where: { ...mine, kind: { in: ['trip', 'place'] } },
          }),
        ]);
        if (here >= perLocation) throw full('location', perLocation);
        if (all >= perAccount) throw full('account', perAccount);
      },
    };
  }

  /** Which of these photos and Commons images the viewer liked. */
  private likedOf(userId: string, dtos: PhotoDto[]): Promise<Set<string>> {
    return likedAmong(
      this.prisma,
      userId,
      {
        type: 'photo',
        ids: dtos.filter((dto) => dto.source === 'user').map((dto) => dto.id),
      },
      {
        type: 'place_image',
        ids: dtos
          .filter((dto) => dto.source === 'commons')
          .map((dto) => dto.id),
      },
    );
  }

  /**
   * A place's public album (Two worlds, 2026-12-13), when it has one
   * (`hasPublicAlbum`): the photos added to the place, most liked, then first
   * uploaded (one page of the album); with `ownUploads`, the viewer's own
   * still processing or failed too. Trip photos never show here. And its
   * ready Commons images, most liked first. Blocks don't hide place photos
   * (C7), only who uploaded them. likedByMe is left false.
   */
  private async placeItems(
    userId: string,
    placeId: string,
    {
      ownUploads,
      offset = 0,
      limit = PLACE_ALBUM_PAGE,
    }: { ownUploads: boolean; offset?: number; limit?: number },
  ): Promise<{ photos: PhotoDto[]; commons: PhotoDto[] }> {
    if (!(await hasPublicAlbum(this.prisma, placeId))) {
      return { photos: [], commons: [] };
    }
    // One window over people's photos, then its Commons images: the album has no cap (Shahin 2026-12-19).
    const where: Prisma.PhotoWhereInput = {
      kind: 'place',
      placeId,
      OR: [
        {
          status: 'ready',
          hiddenAt: null,
          // A block either way hides their photos for the viewer (Two worlds, 2026-12-13).
          uploader: {
            status: 'active',
            ...BlocksService.notBlockedWith(userId),
          },
        },
        ...(ownUploads
          ? [
              {
                uploaderId: userId,
                status: {
                  in: ['processing', 'ready', 'failed'] as PhotoStatus[],
                },
              },
            ]
          : []),
      ],
    };
    const [photos, people] = await Promise.all([
      this.prisma.photo.findMany({
        where,
        orderBy: [{ likeCount: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
        skip: offset,
        take: limit,
        include: PHOTO_INCLUDE,
      }),
      this.prisma.photo.count({ where }),
    ]);
    const images =
      photos.length < limit
        ? await this.prisma.placeImage.findMany({
            where: { placeId, status: 'ready' },
            orderBy: COMMONS_ORDER,
            skip: Math.max(0, offset - people),
            take: limit - photos.length,
          })
        : [];
    const mineHidden = await this.hiddenInfo(userId, photos);
    return {
      photos: photos.map((photo) =>
        toPhotoDto(photo, this.storage, new Set(), new Set(), mineHidden),
      ),
      commons: images.map((image): PhotoDto => {
        const keys = placeImageKeys(image.id);
        return {
          id: image.id,
          markerId: null,
          placeId,
          status: 'ready',
          thumbUrl: this.storage.signedGetUrl(keys.thumb),
          displayUrl: this.storage.signedGetUrl(keys.display),
          width: image.width,
          height: image.height,
          thumbCrop: image.thumbCrop,
          position: 0,
          likeCount: image.likeCount,
          likedByMe: false,
          uploader: null,
          createdAt: image.createdAt.toISOString(),
          source: 'commons',
          credit: placeImageCredit(image),
          hidden: null,
        };
      }),
    };
  }

  /**
   * My photos, newest first (Profile, Photos): wherever they show, and those
   * that show nowhere (`shownIn` null), which wait here for me to delete.
   */
  async myPhotos(
    userId: string,
    cursor: string | undefined,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<ProfilePhotoPageDto> {
    return this.profilePhotos(userId, userId, cursor, limit, false);
  }

  /**
   * Someone's photos on the public map, newest first (their profile's Photos):
   * their place photos on places with a public album. Unknown, suspended or
   * blocked either way: 404, as for their spots.
   */
  async userPhotos(
    viewerId: string,
    username: string,
    cursor: string | undefined,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<ProfilePhotoPageDto> {
    const user = await this.prisma.user.findFirst({
      where: {
        username: normalizeUsername(username),
        status: 'active',
        onboardedAt: { not: null },
        ...BlocksService.notBlockedWith(viewerId),
      },
      select: { id: true },
    });
    if (!user) throw AppException.notFound();
    return this.profilePhotos(viewerId, user.id, cursor, limit, true);
  }

  /**
   * Why each of the viewer's own photos among [photos] is hidden after reports, and its appeal (Shahin, 2026-12-13):
   * someone else's photo never gets it.
   */
  private hiddenInfo(
    viewerId: string,
    photos: { id: string; uploaderId: string; hiddenAt: Date | null }[],
  ): Promise<Map<string, HiddenInfoDto>> {
    return hiddenInfoOf(
      this.prisma,
      'photo',
      photos
        .filter((photo) => photo.uploaderId === viewerId && photo.hiddenAt)
        .map((photo) => photo.id),
    );
  }

  private async profilePhotos(
    viewerId: string,
    ownerId: string,
    cursor: string | undefined,
    limit: number,
    publicOnly: boolean,
  ): Promise<ProfilePhotoPageDto> {
    const after = cursor ? decodeCursor(cursor) : null;
    const rows = await this.prisma.$queryRaw<ProfilePhotoRow[]>`
      SELECT ph.id, ph."createdAt",
        CASE
          WHEN ph."markerId" IS NOT NULL THEN 'stop'
          WHEN ph."placeId" IS NOT NULL AND ${PUBLIC_ALBUM_PLACE} THEN 'place'
        END AS "shownKind",
        m."tripId", m."dayId", ph."markerId", coalesce(m."placeId", ph."placeId") AS "placeId",
        coalesce(m.name, p.name) AS name,
        ph."hiddenAt" IS NOT NULL AS "isHidden"
      FROM photos ph
      LEFT JOIN markers m ON m.id = ph."markerId"
      LEFT JOIN places p ON p.id = ph."placeId"
      WHERE ph."uploaderId" = ${ownerId}::uuid AND ph.kind <> 'avatar'
        AND ph.status = 'ready'
        ${
          publicOnly
            ? Prisma.sql`AND ph.kind = 'place' AND ph."hiddenAt" IS NULL AND ph."placeId" IS NOT NULL AND ${PUBLIC_ALBUM_PLACE}`
            : Prisma.empty
        }
        ${
          after
            ? Prisma.sql`AND (ph."createdAt", ph.id) < (${new Date(after.at)}, ${after.id}::uuid)`
            : Prisma.empty
        }
      ORDER BY ph."createdAt" DESC, ph.id DESC
      LIMIT ${limit + 1}`;
    const photos = await this.prisma.photo.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
      include: PHOTO_INCLUDE,
    });
    const byId = new Map(photos.map((photo) => [photo.id, photo]));
    const [liked, mineHidden] = await Promise.all([
      likedAmong(this.prisma, viewerId, {
        type: 'photo',
        ids: photos.map((photo) => photo.id),
      }),
      this.hiddenInfo(viewerId, photos),
    ]);
    // Rows read in one statement; a photo deleted in between is left out of this page.
    return toPage(
      rows.filter((row) => byId.has(row.id)),
      limit,
      (row) => ({ at: row.createdAt.toISOString(), id: row.id }),
      (row): ProfilePhotoDto =>
        Object.assign(
          toPhotoDto(
            byId.get(row.id)!,
            this.storage,
            new Set(),
            liked,
            mineHidden,
          ),
          {
            // A hidden photo shows nowhere for anyone else.
            shownIn:
              !row.isHidden && row.shownKind && row.placeId && row.name !== null
                ? {
                    kind: row.shownKind,
                    tripId: row.shownKind === 'stop' ? row.tripId : null,
                    dayId: row.shownKind === 'stop' ? row.dayId : null,
                    markerId: row.shownKind === 'stop' ? row.markerId : null,
                    placeId: row.placeId,
                    name: row.name,
                  }
                : null,
          },
        ),
    );
  }

  /**
   * Only the uploader deletes a photo (Two worlds, 2026-12-13), besides
   * moderation and account deletion. A trip owner takes a member's photo off
   * the trip instead (`removeFromTrip`). Files are deleted by the worker after
   * the commit.
   */
  async delete(userId: string, photoId: string): Promise<void> {
    const photo = await this.findPhoto(photoId);
    if (photo.uploaderId !== userId) {
      // Someone who can't see it learns nothing.
      if (photo.markerId) {
        await this.access.assertForMarker(userId, photo.markerId, 'view');
      } else if (photo.placeId && photo.kind === 'place') {
        await this.places.assertVisible(this.prisma, userId, photo.placeId);
      } else {
        throw AppException.notFound();
      }
      throw AppException.forbidden();
    }
    await this.remove(userId, photo);
  }

  /**
   * The trip owner takes someone's photo off a stop of their trip: it isn't
   * deleted, it waits in its uploader's profile, shown nowhere. No notice.
   * Their own photos the owner deletes instead.
   */
  async removeFromTrip(
    userId: string,
    markerId: string,
    photoId: string,
  ): Promise<void> {
    const { trip } = await this.access.assertForMarker(
      userId,
      markerId,
      'manage',
    );
    const changes = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      const photo = await tx.photo.findFirst({
        where: { id: photoId, markerId },
        select: { uploaderId: true },
      });
      if (!photo) throw AppException.notFound();
      if (photo.uploaderId === userId) throw AppException.forbidden();
      await takeOffTrip(tx, { id: photoId });
      return refreshStopCovers(tx, [markerId]);
    });
    // To the trip it is gone; its uploader keeps it.
    this.events.emit(
      DomainEvents.PHOTO_DELETED,
      domainEvent(
        DomainEvents.PHOTO_DELETED,
        userId,
        { photoId, markerId, coverPhotoId: await this.coverOf(markerId) },
        trip.id,
      ),
    );
    announceCovers(this.events, userId, changes);
  }

  /**
   * Deletes a photo without an access check (moderation, account deletion,
   * and delete above). A stop that had it as its cover takes its next best
   * photo. Returns false when it was already gone.
   */
  async remove(actorId: string, target: string | PhotoRef): Promise<boolean> {
    const photo =
      typeof target === 'string'
        ? await this.prisma.photo.findUnique({
            where: { id: target },
            select: { id: true, markerId: true, tripId: true, placeId: true },
          })
        : target;
    if (!photo) return false;
    if (!photo.markerId || !photo.tripId) {
      const { count } = await this.prisma.photo.deleteMany({
        where: { id: photo.id },
      });
      if (count === 0) return false;
      await this.jobs.deleteFiles([photo.id]);
      // A public album photo: whoever has its place open sees it go (place.changed), and its maker's Spots.
      if (photo.placeId) {
        this.events.emit(
          DomainEvents.PHOTO_DELETED,
          domainEvent(DomainEvents.PHOTO_DELETED, actorId, {
            photoId: photo.id,
            markerId: null,
            placeId: photo.placeId,
            coverPhotoId: null,
          }),
        );
      }
      return true;
    }
    const { markerId, tripId } = photo;

    const changes = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, tripId);
      const { count } = await tx.photo.deleteMany({ where: { id: photo.id } });
      if (count === 0) return undefined;
      return refreshStopCovers(tx, [markerId]);
    });

    if (changes === undefined) return false;
    await this.jobs.deleteFiles([photo.id]);
    this.events.emit(
      DomainEvents.PHOTO_DELETED,
      domainEvent(
        DomainEvents.PHOTO_DELETED,
        actorId,
        {
          photoId: photo.id,
          markerId,
          coverPhotoId: await this.coverOf(markerId),
        },
        tripId,
      ),
    );
    announceCovers(this.events, actorId, changes);
    return true;
  }

  /** The stop's cover now, for photo.deleted (null: its place's image). */
  private async coverOf(markerId: string): Promise<string | null> {
    const marker = await this.prisma.marker.findUnique({
      where: { id: markerId },
      select: { coverPhotoId: true },
    });
    return marker?.coverPhotoId ?? null;
  }

  private async findPhoto(photoId: string): Promise<PhotoWithUploader> {
    const photo = await this.prisma.photo.findUnique({
      where: { id: photoId },
      include: PHOTO_INCLUDE,
    });
    if (!photo) throw AppException.notFound();
    return photo;
  }
}

/** Sets likedByMe on a DTO built for this request. */
function withLiked(dto: PhotoDto, liked: ReadonlySet<string>): PhotoDto {
  dto.likedByMe = liked.has(dto.id);
  return dto;
}

function assertUploadable(input: UploadUrlRequestDto): void {
  if (!PHOTO_MIME_TYPES.includes(input.mimeType as PhotoMimeType)) {
    throw new AppException(
      ErrorCode.UNSUPPORTED_MEDIA_TYPE,
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      {
        allowed: PHOTO_MIME_TYPES,
      },
    );
  }
  if (input.bytes > MAX_PHOTO_BYTES) {
    throw uploadTooLarge();
  }
}

function uploadTooLarge(): AppException {
  return new AppException(
    ErrorCode.UPLOAD_TOO_LARGE,
    HttpStatus.PAYLOAD_TOO_LARGE,
    {
      maxBytes: MAX_PHOTO_BYTES,
    },
  );
}
