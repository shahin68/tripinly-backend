import { HttpStatus, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import {
  type Comment,
  type Marker,
  type Photo,
  type Place,
  Prisma,
  PrismaClient,
  type Trip,
} from '../../generated/prisma/client';
import { photoKeys } from '../photos/photo-keys';
import { PopularityService } from '../places/popularity.service';
import { recountLikes } from '../social/counters.service';
import { DeletionNotesService } from './deletion-notes.service';

export const RESTORE_OUTCOMES = [
  /** Copied back. */
  'restored',
  /** Dry run: would be copied back. */
  'would_restore',
  /** The trip is still here: nothing is copied. */
  'already_here',
  /** Its owner deleted their account (or isn't here): never copied back. */
  'owner_gone',
] as const;
export type RestoreOutcome = (typeof RESTORE_OUTCOMES)[number];

export interface RestoreCounts {
  days: number;
  stops: number;
  places: number;
  members: number;
  photos: number;
  comments: number;
  likes: number;
  saves: number;
}

export interface TripRestore {
  id: string;
  title: string;
  outcome: RestoreOutcome;
  copied: RestoreCounts;
  /** Photos whose files are gone or whose uploader is gone. */
  skippedPhotos: number;
  /** Comments by people who are gone (and their replies). */
  skippedComments: number;
  /** Members who are gone. */
  skippedMembers: number;
}

const NONE: RestoreCounts = {
  days: 0,
  stops: 0,
  places: 0,
  members: 0,
  photos: 0,
  comments: 0,
  likes: 0,
  saves: 0,
};
/** One trip with everything in it, in one transaction. */
const TX_TIMEOUT_MS = 60_000;

/**
 * Copies trips back from a restored copy of the database
 * (RESTORE_DATABASE_URL: Railway "Restore into new service"), without
 * touching anything else (docs/cookbook.md, "Backups and restores").
 *
 * Only trips that aren't here any more are copied, with their days, stops,
 * the places those stops use, members, comments, likes and saves. Photos
 * come back only if their files are still in storage: deleted photos' files
 * are removed at once (Shahin, 2026-12-24), so usually none do. Anyone who deleted their
 * account (DeletionNotesService) or isn't here is left out: their trips,
 * comments, photos, likes and memberships stay gone, and stops they added stay
 * without their name, as after their deletion.
 */
@Injectable()
export class TripRestoreService implements OnModuleDestroy {
  private readonly url: string | undefined;
  private client: PrismaClient | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly notes: DeletionNotesService,
    private readonly popularity: PopularityService,
    config: ConfigService<Env, true>,
  ) {
    this.url = config.get('RESTORE_DATABASE_URL', { infer: true });
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.$disconnect();
  }

  /** One trip by its id. 404 when the copy doesn't have it. */
  async restoreTrip(
    adminId: string,
    tripId: string,
    dryRun: boolean,
  ): Promise<TripRestore> {
    const trip = await this.read((copy) =>
      copy.trip.findUnique({ where: { id: tripId } }),
    );
    if (!trip) throw AppException.notFound();
    return this.restore(adminId, trip, await this.deletedIds(), dryRun);
  }

  /** Every trip the person owned in the copy. 404 when they aren't here or deleted their account. */
  async restoreUserTrips(
    adminId: string,
    userId: string,
    dryRun: boolean,
  ): Promise<TripRestore[]> {
    const deleted = await this.deletedIds();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { status: true },
    });
    if (!user || user.status === 'deleting' || deleted.has(userId)) {
      throw AppException.notFound();
    }
    const trips = await this.read((copy) =>
      copy.trip.findMany({
        where: { ownerId: userId },
        orderBy: { createdAt: 'asc' },
      }),
    );
    const results: TripRestore[] = [];
    for (const trip of trips) {
      results.push(await this.restore(adminId, trip, deleted, dryRun));
    }
    return results;
  }

  private async restore(
    adminId: string,
    trip: Trip,
    deleted: Set<string>,
    dryRun: boolean,
  ): Promise<TripRestore> {
    const result = (outcome: RestoreOutcome): TripRestore => ({
      id: trip.id,
      title: trip.title,
      outcome,
      copied: { ...NONE },
      skippedPhotos: 0,
      skippedComments: 0,
      skippedMembers: 0,
    });
    if (await this.prisma.trip.findUnique({ where: { id: trip.id } })) {
      return result('already_here');
    }

    const rows = await this.read(async (copy) => {
      const days = await copy.tripDay.findMany({ where: { tripId: trip.id } });
      const markers = await copy.marker.findMany({
        where: { tripId: trip.id },
      });
      const markerIds = markers.map((marker) => marker.id);
      const comments = await copy.comment.findMany({
        where: { OR: [{ tripId: trip.id }, { markerId: { in: markerIds } }] },
        orderBy: { createdAt: 'asc' },
      });
      const photos = await copy.photo.findMany({
        where: { tripId: trip.id, status: 'ready' },
      });
      return {
        days,
        markers,
        comments,
        photos,
        members: await copy.tripMember.findMany({
          where: { tripId: trip.id },
        }),
        saves: await copy.tripSave.findMany({ where: { tripId: trip.id } }),
        mentions: await copy.commentMention.findMany({
          where: { commentId: { in: comments.map((comment) => comment.id) } },
        }),
        likes: await copy.like.findMany({
          where: {
            OR: [
              { targetType: 'trip', targetId: trip.id },
              {
                targetType: 'photo',
                targetId: { in: photos.map((photo) => photo.id) },
              },
              {
                targetType: 'comment',
                targetId: { in: comments.map((comment) => comment.id) },
              },
            ],
          },
        }),
      };
    });

    // Only people who are here and didn't delete their account.
    const ids = [
      trip.ownerId,
      ...rows.members.flatMap((m) => [m.userId, m.addedById]),
      ...rows.markers.map((m) => m.createdById),
      ...rows.photos.map((p) => p.uploaderId),
      ...rows.comments.map((c) => c.authorId),
      ...rows.mentions.map((m) => m.userId),
      ...rows.likes.map((l) => l.userId),
      ...rows.saves.map((s) => s.userId),
    ].filter((id): id is string => id !== null);
    const people = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(ids)] }, status: { not: 'deleting' } },
      select: { id: true },
    });
    const here = new Set(
      people.map((p) => p.id).filter((id) => !deleted.has(id)),
    );
    if (!here.has(trip.ownerId)) return result('owner_gone');
    const person = (id: string | null) => (id && here.has(id) ? id : null);

    const placeIds = await this.places(rows.markers.map((m) => m.placeId));
    const markers = rows.markers.map((marker): Marker => ({
      ...marker,
      placeId: placeIds.map.get(marker.placeId) ?? marker.placeId,
      createdById: person(marker.createdById),
      // Set below, once the photos are in.
      coverPhotoId: null,
    }));
    const markerIds = new Set(markers.map((m) => m.id));
    const copiedFrom = await this.existing(
      'marker',
      markers.flatMap((m) =>
        m.copiedFromMarkerId && !markerIds.has(m.copiedFromMarkerId)
          ? [m.copiedFromMarkerId]
          : [],
      ),
    );
    for (const marker of markers) {
      const from = marker.copiedFromMarkerId;
      if (from && !markerIds.has(from) && !copiedFrom.has(from)) {
        marker.copiedFromMarkerId = null;
      }
    }

    const members = rows.members
      .filter((m) => here.has(m.userId))
      .map((m) => ({ ...m, addedById: person(m.addedById) }));

    const photos: Photo[] = [];
    for (const photo of rows.photos) {
      if (!here.has(photo.uploaderId)) continue;
      if (!(await this.storage.head(photoKeys(photo.id).thumb))) continue;
      photos.push({
        ...photo,
        markerId:
          photo.markerId && markerIds.has(photo.markerId)
            ? photo.markerId
            : null,
        placeId: photo.placeId ? (placeIds.kept(photo.placeId) ?? null) : null,
      });
    }
    const photoIds = new Set(photos.map((p) => p.id));
    const covers = rows.markers.filter(
      (m) => m.coverPhotoId && photoIds.has(m.coverPhotoId),
    );

    // A comment needs its author here, and its parent copied too.
    const comments: Comment[] = [];
    const commentIds = new Set<string>();
    for (const comment of rows.comments) {
      if (comment.authorId && !here.has(comment.authorId)) continue;
      if (comment.parentId && !commentIds.has(comment.parentId)) continue;
      if (comment.markerId && !markerIds.has(comment.markerId)) continue;
      comments.push({
        ...comment,
        placeId: comment.placeId
          ? (placeIds.kept(comment.placeId) ?? null)
          : null,
      });
      commentIds.add(comment.id);
    }
    const mentions = rows.mentions.filter(
      (m) => commentIds.has(m.commentId) && here.has(m.userId),
    );
    const likes = rows.likes.filter(
      (l) =>
        here.has(l.userId) &&
        (l.targetType === 'trip' ||
          photoIds.has(l.targetId) ||
          commentIds.has(l.targetId)),
    );
    const saves = rows.saves.filter((s) => here.has(s.userId));

    const outcome = result(dryRun ? 'would_restore' : 'restored');
    outcome.copied = {
      days: rows.days.length,
      stops: markers.length,
      places: placeIds.create.length,
      members: members.length,
      photos: photos.length,
      comments: comments.length,
      likes: likes.length,
      saves: saves.length,
    };
    outcome.skippedPhotos = rows.photos.length - photos.length;
    outcome.skippedComments = rows.comments.length - comments.length;
    outcome.skippedMembers = rows.members.length - members.length;
    if (dryRun) return outcome;

    await this.prisma.$transaction(
      async (tx) => {
        await tx.place.createMany({
          data: placeIds.create as Prisma.PlaceCreateManyInput[],
          skipDuplicates: true,
        });
        await tx.trip.create({ data: trip });
        await tx.tripDay.createMany({ data: rows.days });
        await tx.marker.createMany({ data: markers });
        await tx.tripMember.createMany({ data: members });
        await tx.photo.createMany({ data: photos });
        for (const marker of covers) {
          await tx.marker.update({
            where: { id: marker.id },
            data: { coverPhotoId: marker.coverPhotoId },
          });
        }
        await tx.comment.createMany({ data: comments });
        await tx.commentMention.createMany({ data: mentions });
        await tx.like.createMany({ data: likes });
        await tx.tripSave.createMany({ data: saves });

        // Likes and comments of people who are gone weren't copied.
        await recountLikes(tx, 'trip', [trip.id]);
        await recountLikes(tx, 'photo', [...photoIds]);
        await recountLikes(tx, 'comment', [...commentIds]);
        await tx.$executeRaw`
          UPDATE markers m SET "commentCount" = (
            SELECT count(*)::int FROM comments c
            WHERE c."markerId" = m.id AND c.deletion IS NULL AND c."hiddenAt" IS NULL
          )
          WHERE m."tripId" = ${trip.id}::uuid`;
        await this.popularity.recompute(
          tx,
          new Set(markers.map((m) => m.placeId)),
        );
        await tx.adminAuditLog.create({
          data: {
            adminId,
            action: 'restore_trip',
            targetType: 'trip',
            targetId: trip.id,
          },
        });
      },
      { timeout: TX_TIMEOUT_MS },
    );
    return outcome;
  }

  /**
   * The places the stops use. Those still here are used as they are; an OSM
   * place imported again under a new id is matched by its OSM id; the rest
   * are copied back (without their maker if the maker is gone).
   */
  private async places(ids: string[]): Promise<{
    map: Map<string, string>;
    create: Place[];
    kept: (id: string) => string | undefined;
  }> {
    const wanted = [...new Set(ids)];
    const here = await this.existing('place', wanted);
    const missing = wanted.filter((id) => !here.has(id));
    const map = new Map<string, string>();
    const create: Place[] = [];
    if (missing.length) {
      const old = await this.read((copy) =>
        copy.place.findMany({ where: { id: { in: missing } } }),
      );
      const makers = await this.prisma.user.findMany({
        where: {
          id: { in: old.flatMap((p) => p.createdById ?? []) },
          status: { not: 'deleting' },
        },
        select: { id: true },
      });
      const deleted = await this.deletedIds();
      const makersHere = new Set(
        makers.map((m) => m.id).filter((id) => !deleted.has(id)),
      );
      const brands = new Set(
        (
          await this.prisma.brand.findMany({
            where: { id: { in: old.flatMap((p) => p.brandId ?? []) } },
            select: { id: true },
          })
        ).map((b) => b.id),
      );
      for (const place of old) {
        if (place.osmType && place.osmId !== null) {
          const again = await this.prisma.place.findUnique({
            where: {
              osmType_osmId: { osmType: place.osmType, osmId: place.osmId },
            },
            select: { id: true },
          });
          if (again) {
            map.set(place.id, again.id);
            continue;
          }
        }
        create.push({
          ...place,
          createdById:
            place.createdById && makersHere.has(place.createdById)
              ? place.createdById
              : null,
          brandId:
            place.brandId && brands.has(place.brandId) ? place.brandId : null,
        });
      }
    }
    const created = new Set(create.map((p) => p.id));
    return {
      map,
      create,
      kept: (id) => (here.has(id) || created.has(id) ? id : map.get(id)),
    };
  }

  private async existing(
    table: 'marker' | 'place',
    ids: string[],
  ): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows =
      table === 'marker'
        ? await this.prisma.marker.findMany({
            where: { id: { in: ids } },
            select: { id: true },
          })
        : await this.prisma.place.findMany({
            where: { id: { in: ids } },
            select: { id: true },
          });
    return new Set(rows.map((row) => row.id));
  }

  private async deletedIds(): Promise<Set<string>> {
    return new Set((await this.notes.list()).map((note) => note.userId));
  }

  /**
   * Reads from the restored copy. 503 SERVICE_UNAVAILABLE when
   * RESTORE_DATABASE_URL isn't set, the copy can't be reached, or its tables
   * are older than this code (`details.reason`).
   */
  private async read<T>(query: (copy: PrismaClient) => Promise<T>): Promise<T> {
    if (!this.url) throw unavailable('not_set');
    this.client ??= new PrismaClient({
      adapter: new PrismaPg({ connectionString: this.url }),
    });
    try {
      return await query(this.client);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        throw unavailable(
          ['P2021', 'P2022'].includes(error.code) ? 'older_tables' : error.code,
        );
      }
      throw unavailable('unreachable');
    }
  }
}

function unavailable(reason: string): AppException {
  return new AppException(
    ErrorCode.SERVICE_UNAVAILABLE,
    HttpStatus.SERVICE_UNAVAILABLE,
    { service: 'restore_copy', reason },
  );
}
