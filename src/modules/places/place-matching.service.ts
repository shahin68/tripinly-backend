import { Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception';
import {
  Prisma,
  type PlaceCategory,
  type PlaceMapState,
  type PlaceSource,
} from '../../generated/prisma/client';
import { BlocksService } from '../moderation/blocks.service';
import { TripAccessService } from '../trips/trip-access.service';
import { normalizePlaceName } from './normalize-name';
import { PUBLIC_STOP_WHERE } from './popularity';
import { LISTED, notBlockedMaker } from './spot-sql';
import { isListed } from './spot-rules';

type Tx = Prisma.TransactionClient;

/** Custom pins within this distance and with the same normalized name share a place. */
export const PLACE_MATCH_RADIUS_METERS = 30;

export type PlaceInput =
  | { placeId: string }
  | {
      name: string;
      lat: number;
      lng: number;
      osm?: { type: 'node' | 'way' | 'relation'; id: bigint };
      category?: PlaceCategory;
      /** A quick tap on the map with no address there: nobody made it, so it is no spot and goes with its last stop. */
      madeByTap?: true;
    };

export interface MatchedPlace {
  id: string;
  name: string;
  lat: number;
  lng: number;
  /** A new custom spot made for this stop (not an existing place, not from Photon). */
  created?: boolean;
}

/** What visibility and like checks need of a place. */
export interface PlaceRef {
  id: string;
  source: PlaceSource;
  mapState: PlaceMapState;
  createdById: string | null;
}

const PLACE_REF_SELECT = {
  id: true,
  source: true,
  mapState: true,
  createdById: true,
} as const;

/**
 * Links markers to places (geo-discovery skill): an existing place by id, by
 * OSM ids, or by name within 30 m (an OSM place, a custom spot on the map of
 * the same kind, or one of the caller's own; never a stranger's private spot);
 * otherwise a new `user` place. Runs inside the caller's transaction. Never
 * takes Google data.
 */
@Injectable()
export class PlaceMatchingService {
  constructor(private readonly access: TripAccessService) {}

  /** `userId` is the caller: a place picked by id must be one they can see. */
  async match(
    tx: Tx,
    input: PlaceInput,
    userId: string,
  ): Promise<MatchedPlace> {
    if ('placeId' in input) {
      const place = await tx.place.findFirst({
        where: { id: input.placeId, isActive: true },
        select: { ...PLACE_REF_SELECT, name: true, lat: true, lng: true },
      });
      if (!place || !(await this.isVisible(tx, userId, place))) {
        throw AppException.validation({ placeId: ['notFound'] });
      }
      return { id: place.id, name: place.name, lat: place.lat, lng: place.lng };
    }

    const normalizedName = normalizePlaceName(input.name);
    if (input.osm) {
      const existing = await tx.place.findUnique({
        where: {
          osmType_osmId: { osmType: input.osm.type, osmId: input.osm.id },
        },
        select: { id: true, name: true, lat: true, lng: true },
      });
      if (existing) return existing;
    } else {
      const sameKind = input.category
        ? Prisma.sql`p.category = ${input.category}::"PlaceCategory"`
        : Prisma.sql`TRUE`;
      const [nearby] = await tx.$queryRaw<MatchedPlace[]>`
        SELECT p.id, p.name, p.lat, p.lng FROM places p
        WHERE p."normalizedName" = ${normalizedName} AND p."isActive"
          AND (p.source = 'osm'
            OR (p."createdById" = ${userId}::uuid AND p."mapState" <> 'hidden')
            OR (${LISTED} AND ${sameKind} AND ${notBlockedMaker(userId)}))
          AND ST_DWithin(p.location, ST_SetSRID(ST_MakePoint(${input.lng}, ${input.lat}), 4326)::geography, ${PLACE_MATCH_RADIUS_METERS})
        ORDER BY p.location <-> ST_SetSRID(ST_MakePoint(${input.lng}, ${input.lat}), 4326)::geography
        LIMIT 1`;
      if (nearby) return nearby;
    }

    const data: Prisma.PlaceCreateInput = {
      name: input.name,
      normalizedName,
      searchText: normalizedName,
      category: input.category ?? 'other',
      lat: input.lat,
      lng: input.lng,
      source: 'user',
      osmType: input.osm?.type,
      osmId: input.osm?.id,
      createdBy: input.madeByTap ? undefined : { connect: { id: userId } },
    };
    if (!input.osm) {
      const created = await tx.place.create({
        data,
        select: { id: true, name: true, lat: true, lng: true },
      });
      return { ...created, created: true };
    }
    // Two markers for the same OSM feature may race; the unique (osmType, osmId) decides.
    const [created] = await tx.$queryRaw<MatchedPlace[]>`
      INSERT INTO places (id, name, "normalizedName", "searchText", category, lat, lng, source, "osmType", "osmId", "createdById", "updatedAt")
      VALUES (gen_random_uuid(), ${data.name}, ${normalizedName}, ${normalizedName}, ${data.category}::"PlaceCategory",
              ${input.lat}, ${input.lng}, 'user', ${input.osm.type}::"OsmType", ${input.osm.id}, ${userId}::uuid, now())
      ON CONFLICT ("osmType", "osmId") DO UPDATE SET "updatedAt" = places."updatedAt"
      RETURNING id, name, lat, lng`;
    return created;
  }

  /**
   * OSM places are public, and so are custom spots on the map (new, hot or public)
   * except to someone with a block with their maker. A maker always sees their
   * own. Any other custom spot (private, hidden) only to people
   * who can see a stop at it.
   */
  async isVisible(db: Tx, userId: string, place: PlaceRef): Promise<boolean> {
    if (place.source === 'osm' || place.createdById === userId) return true;
    if (isListed(place.mapState)) {
      if (!place.createdById) return true;
      const blocked = await BlocksService.blockedAmong(db, userId, [
        place.createdById,
      ]);
      if (blocked.size === 0) return true;
    }
    const marker = await db.marker.findFirst({
      where: { placeId: place.id, trip: this.access.visibleTripsWhere(userId) },
      select: { id: true },
    });
    return marker !== null;
  }

  /**
   * Whoever can see a place can flame it (E1), except a hidden spot, one out of
   * Spotlight and a private one that no public trip has (a spot only in private trips).
   */
  async isLikeable(db: Tx, userId: string, place: PlaceRef): Promise<boolean> {
    if (!(await this.isVisible(db, userId, place))) return false;
    if (place.source === 'osm') return true;
    // Hidden after reports, or out of Spotlight (Two worlds, 2026-12-13): no flames.
    if (place.mapState === 'hidden' || place.mapState === 'out') return false;
    if (place.mapState !== 'private') return true;
    const stop = await db.marker.findFirst({
      where: { placeId: place.id, ...PUBLIC_STOP_WHERE },
      select: { id: true },
    });
    return stop !== null;
  }

  /** An active place the caller can see (isVisible), else 404. */
  async assertVisible(db: Tx, userId: string, placeId: string): Promise<void> {
    const place = await db.place.findFirst({
      where: { id: placeId, isActive: true },
      select: PLACE_REF_SELECT,
    });
    if (!place || !(await this.isVisible(db, userId, place))) {
      throw AppException.notFound();
    }
  }
}
