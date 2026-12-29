import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import type {
  AppealStatus,
  PlaceCategory,
  ReportReason,
  SpotOutReason,
} from '../../generated/prisma/client';
import type { EditableField, SpotStateWord } from './spot-rules';
import { OPENING_STATES, type OpeningState } from './opening-hours';
import { MAP_SCOPES, type MapScope } from './spot-sql';
import {
  LocationDto,
  OSM_TYPES,
  PLACE_CATEGORIES,
  TIME_PATTERN,
} from '../markers/markers.dto';
import { UserSummaryDto } from '../users/user-summary';
import { PageQueryDto } from '../../common/pagination/pagination';

export const OSM_ATTRIBUTION = '© OpenStreetMap contributors';

export const COVER_SOURCES = ['trip', 'commons'] as const;
export type CoverSource = (typeof COVER_SOURCES)[number];

const NUMBER = '-?\\d{1,3}(\\.\\d+)?';
const BBOX_PATTERN = new RegExp(`^${NUMBER},${NUMBER},${NUMBER},${NUMBER}$`);

export const toCategoryList = ({ value }: { value: unknown }) =>
  typeof value === 'string'
    ? value
        .split(',')
        .map((category) => category.trim())
        .filter(Boolean)
    : value;

/** A place's details, seen from a trip: that trip is left out of the place's trips. */
export class PlaceQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The trip on screen: left out of tripCount and tripCovers ("In N other trips")',
  })
  @IsOptional()
  @IsUUID()
  tripId?: string;

  @ApiPropertyOptional({
    format: 'date',
    example: '2027-07-14',
    description:
      "The day the opening hours are for (their season), a stop's trip day; today when left out",
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;
}

export class BboxQueryDto {
  @ApiProperty({
    example: '16.35,48.19,16.39,48.22',
    description: 'minLng,minLat,maxLng,maxLat of the visible map area',
  })
  @Matches(BBOX_PATTERN, { message: 'invalidBbox' })
  bbox: string;
}

export class InViewQueryDto extends BboxQueryDto {
  @ApiProperty({
    minimum: 0,
    maximum: 22,
    example: 15,
    description: 'Map zoom level (fractions allowed)',
  })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(22)
  zoom: number;

  @ApiPropertyOptional({
    type: String,
    example: 'cafe,attraction',
    description: `Comma-separated: ${PLACE_CATEGORIES.join(', ')}`,
  })
  @IsOptional()
  @Transform(toCategoryList)
  @ArrayMaxSize(PLACE_CATEGORIES.length)
  @ArrayUnique()
  @IsIn(PLACE_CATEGORIES, { each: true })
  categories?: PlaceCategory[];

  @ApiPropertyOptional({ minimum: 10, maximum: 200, default: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(10)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional({
    enum: MAP_SCOPES,
    default: 'trip',
    description:
      '`trip`: a trip map, only OSM places and hot spots. `spotlight`: Spotlight, every listed spot too (new and approved ones). Part of the cache key',
  })
  @IsOptional()
  @IsIn(MAP_SCOPES)
  map?: MapScope;
}

/** Squares in one tiles request; a phone view plus the ring around it fits. */
export const MAX_TILES_PER_REQUEST = 16;
const TILE = '\\d{1,2}/-?\\d{1,7}/-?\\d{1,7}';
const TILES_PATTERN = new RegExp(
  `^${TILE}(,${TILE}){0,${MAX_TILES_PER_REQUEST - 1}}$`,
);

export class TilesQueryDto extends PickType(InViewQueryDto, [
  'zoom',
  'categories',
  'limit',
  'map',
] as const) {
  @ApiProperty({
    example: '13/4469/2840,13/4470/2840',
    description: `Comma-separated map squares \`z/x/y\`, at most ${MAX_TILES_PER_REQUEST}. A square is \`360 / 2^z\` degrees a side on a plain longitude/latitude grid: x covers longitudes \`[x·side, (x+1)·side]\`, y latitudes \`[y·side, (y+1)·side]\` (both may be negative). A square too large for the zoom returns BBOX_TOO_LARGE.`,
  })
  @Matches(TILES_PATTERN, { message: 'invalidTiles' })
  tiles: string;

  @ApiPropertyOptional({
    minLength: 2,
    maxLength: 100,
    example: 'kfc',
    description:
      'The map searched by name: only places whose name matches as in search, at any zoom (no clusters), hot first, then the best known. Ignores `categories`',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(2, 100)
  q?: string;
}

export class PopularQueryDto extends BboxQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Leave out places already in this trip (you must be able to view it)',
  })
  @IsOptional()
  @IsUUID()
  excludeTripId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

/** Coordinates are used for this query only: never stored, logged or echoed in errors. */
export class NearbyQueryDto {
  @ApiProperty({ example: 48.2082 })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 16.3738 })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  lng: number;

  @ApiPropertyOptional({ minimum: 0.1, maximum: 50, default: 5 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.1)
  @Max(50)
  radiusKm?: number;

  @ApiPropertyOptional({ description: 'nextCursor from the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

/** Around a pin: the ring's radius the app may ask for, in metres. */
export const AROUND_MIN_RADIUS_METERS = 50;
export const AROUND_MAX_RADIUS_METERS = 5000;
export const AROUND_DEFAULT_RADIUS_METERS = 500;

/** Coordinates are used for this query only: never stored, logged or echoed in errors. */
export class AroundQueryDto extends PickType(NearbyQueryDto, [
  'lat',
  'lng',
] as const) {
  @ApiPropertyOptional({
    minimum: AROUND_MIN_RADIUS_METERS,
    maximum: AROUND_MAX_RADIUS_METERS,
    default: AROUND_DEFAULT_RADIUS_METERS,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(AROUND_MIN_RADIUS_METERS)
  @Max(AROUND_MAX_RADIUS_METERS)
  radiusMeters?: number;

  @ApiPropertyOptional({
    type: String,
    example: 'cafe,museum',
    description: `Comma-separated: ${PLACE_CATEGORIES.join(', ')}. All when omitted; categoryCounts always counts every kind`,
  })
  @IsOptional()
  @Transform(toCategoryList)
  @ArrayMaxSize(PLACE_CATEGORIES.length)
  @ArrayUnique()
  @IsIn(PLACE_CATEGORIES, { each: true })
  categories?: PlaceCategory[];

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The place the ring is around (the pin itself): left out of the items and the counts',
  })
  @IsOptional()
  @IsUUID()
  excludePlaceId?: string;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 500,
    description:
      'At most this many places; never more than APP_AROUND_MAX_PINS (default 150), which is also the default',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

export const SEARCH_SCOPES = ['all', 'destination'] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

export class SearchQueryDto {
  @ApiProperty({
    minLength: 1,
    maxLength: 100,
    example: 'stephansdom',
    description:
      'From the first letter. A single letter only searches Photon (prefix matches such as cities); our places need two',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 100)
  q: string;

  @ApiPropertyOptional({
    enum: SEARCH_SCOPES,
    default: 'all',
    description:
      '`all`: our places, then Photon addresses and cities. `destination`: only countries, regions, cities and districts: capitals, big cities, countries, then towns, for a trip destination',
  })
  @IsOptional()
  @IsIn(SEARCH_SCOPES)
  scope?: SearchScope;

  @ApiPropertyOptional({
    enum: MAP_SCOPES,
    default: 'trip',
    description:
      '`trip`: a trip map, only OSM places and hot spots. `spotlight`: Spotlight, every listed spot too (new and approved ones). Our places only; Photon results are the same on both',
  })
  @IsOptional()
  @IsIn(MAP_SCOPES)
  map?: MapScope;

  @ApiPropertyOptional({
    example: 48.2082,
    description: 'With lng: ranks results near this point. Not stored.',
  })
  @ValidateIf((o: SearchQueryDto) => o.lat !== undefined || o.lng !== undefined)
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional({ example: 16.3738 })
  @ValidateIf((o: SearchQueryDto) => o.lat !== undefined || o.lng !== undefined)
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  lng?: number;
}

/** A place on the map: in-view, popular, nearby and along-the-way results. */
/** The brand a place is a store of (Zara, KFC); the map draws a square pin with its logo. */
export class PlaceBrandDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'Zara' })
  name: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '/v1/brands/0b5e…/logo/3f2a9c01d4e5b6a7',
    description:
      "Path of the brand's logo on this API (prepend the API's base URL): a square WebP of 96 px, a few KB, public, never changing at this path, so cache it forever. Null when there's no logo, logos are off (BRAND_LOGOS_ENABLED) or this brand isn't listed in BRAND_LOGOS_SHOWN: draw the round pin then",
  })
  logoUrl: string | null;
}

export class PlaceItemDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ description: 'Localized from OSM name:<lang> when available' })
  name: string;

  @ApiProperty({
    type: String,
    example: 'cafe',
    description:
      'A place kind key from app-config `placeKinds`; can be one the app does not know yet (shown as Spot)',
  })
  category: PlaceCategory;

  @ApiProperty({ type: LocationDto })
  location: LocationDto;

  @ApiProperty({
    description:
      'A Pindover place: a custom spot on the map (new, hot or public), or an OSM place with flames. Show the Pindover pin style',
  })
  isPindover: boolean;

  @ApiProperty({
    description:
      'A custom spot new on the map (its first APP_SPOT_TRIAL_DAYS days): its pin gets the small flame badge, the only badge on the map, and its card says "New spot. Flames keep it on the map."',
  })
  isNew: boolean;

  @ApiProperty({
    description:
      "How many people marked the place hot (a stop's flame marks its place). A custom spot's own maker doesn't count, and a hidden spot shows 0",
  })
  hotCount: number;

  @ApiProperty({
    minimum: 0,
    maximum: 100,
    description:
      'How well known the place is, 0–100, from QRank (Wikimedia page views) and OSM tags; 0 when unknown. Size map pins by it (thresholds in GET /v1/app-config)',
  })
  prominence: number;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Id of the cover when it is a Pindover photo (a place photo or a trip photo), or null (a Commons cover has only coverImageId)',
  })
  coverPhotoId: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Id of the cover image, a Pindover photo or a Commons image (stable; cache the image by it and coverSource), or null',
  })
  coverImageId: string | null;

  @ApiProperty({
    enum: COVER_SOURCES,
    nullable: true,
    description:
      '`trip`: a Pindover photo (a place photo or a trip photo); `commons`: a Wikimedia Commons image (credit it on tap from GET /places/{id}); null without a cover',
  })
  coverSource: CoverSource | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "Thumbnail of the cover, also drawn in the map pin: the place's photo, or a photo on a stop here in a public trip, with the most likes (no likes needed; ties: the first uploaded); else the place's first Wikimedia Commons image; signed, valid ≥ 1 h",
  })
  coverThumbUrl: string | null;

  @ApiProperty({ description: 'I marked the place hot' })
  hotByMe: boolean;

  @ApiProperty({
    description:
      'Anyone may flame the place: false only for a custom spot that is only in private trips and a hidden one. The app shows the flame and its count (0 too) whenever this is true',
  })
  showsHot: boolean;

  @ApiProperty({
    description:
      "showsHot, and I'm not the spot's maker (their flame never counts): the flame is a button",
  })
  canMarkHot: boolean;

  @ApiProperty({
    description:
      'A custom spot I made, in any state. Only for me: everyone else gets false. The app draws my own pins in their own look',
  })
  isMine: boolean;

  @ApiProperty({
    type: () => PlaceBrandDto,
    nullable: true,
    description:
      'The brand this place is a store of; with a logoUrl the pin is a rounded square showing the logo, otherwise round as usual',
  })
  brand: PlaceBrandDto | null;
}

export class PlaceClusterDto {
  @ApiProperty({ description: 'Pindover places in this cluster' })
  count: number;

  @ApiProperty({
    type: LocationDto,
    description: 'Centre of the clustered places',
  })
  location: LocationDto;
}

export class InViewResponseDto {
  @ApiProperty({
    type: [PlaceItemDto],
    description:
      'Pindover places first (by popularity), then OSM places from zoom 14',
  })
  places: PlaceItemDto[];

  @ApiProperty({
    type: [PlaceClusterDto],
    description:
      'Below zoom 14, when there are more Pindover places than `limit`; else empty',
  })
  clusters: PlaceClusterDto[];

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution: string;
}

export class PlaceTileDto {
  @ApiProperty({ example: '13/4469/2840', description: 'The square, as asked' })
  tile: string;

  @ApiProperty({
    type: [PlaceItemDto],
    description: 'What in-view returns for the square',
  })
  places: PlaceItemDto[];

  @ApiProperty({ type: [PlaceClusterDto] })
  clusters: PlaceClusterDto[];
}

export class TilesResponseDto {
  @ApiProperty({ type: [PlaceTileDto] })
  tiles: PlaceTileDto[];

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution: string;
}

export class PopularResponseDto {
  @ApiProperty({ type: [PlaceItemDto] })
  items: PlaceItemDto[];

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution: string;
}

export class NearbyPlaceDto extends PlaceItemDto {
  @ApiProperty({ description: 'From the query point, in metres' })
  distanceMeters: number;
}

export class NearbyPageDto {
  @ApiProperty({
    type: [NearbyPlaceDto],
    description:
      'Pindover places by popularity and distance. When fewer than 10 are in range, the first page is topped up with OSM sights by distance.',
  })
  items: NearbyPlaceDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution: string;
}

export class SpotSearchQueryDto extends PageQueryDto {
  @ApiPropertyOptional({
    minLength: 2,
    maxLength: 100,
    example: 'stephansdom',
    description:
      'Part of a spot name, in any language OSM has. Debounce on the client (300 ms). Leave out (or empty) for the grid: around lat/lng, or popular everywhere without them',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsOptional()
  @IsString()
  @Length(2, 100)
  q?: string;

  @ApiPropertyOptional({
    example: 48.2082,
    description:
      'With lng: nearer spots rank higher and come with distanceMeters; without q, the spots around it (5 km). Not stored.',
  })
  @ValidateIf(
    (o: SpotSearchQueryDto) => o.lat !== undefined || o.lng !== undefined,
  )
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional({ example: 16.3738 })
  @ValidateIf(
    (o: SpotSearchQueryDto) => o.lat !== undefined || o.lng !== undefined,
  )
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  lng?: number;
}

export class SpotDto extends PlaceItemDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The cover at up to 640 px square, the thumbnail's cut, for Explore's cards; signed, valid ≥ 1 h. Null without a cover, and while the worker hasn't made this copy yet: show coverThumbUrl then, cached as a thumbnail",
  })
  coverCardUrl: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'From lat/lng, in metres; null without them',
  })
  distanceMeters: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Wien',
    description:
      "The city from OpenStreetMap's address (addr:city), shown instead of a distance without location; null when OSM has none",
  })
  city: string | null;
}

export class SpotPageDto {
  @ApiProperty({
    type: [SpotDto],
    description:
      'Hot spots first, then the rest, each by how well the name matches, how well known and (with lat/lng) how near',
  })
  items: SpotDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution: string;
}

export class CategoryCountDto {
  @ApiProperty({
    type: String,
    example: 'cafe',
    description:
      'A place kind key from app-config `placeKinds`; can be one the app does not know yet (shown as Spot)',
  })
  category: PlaceCategory;

  @ApiProperty({ minimum: 1 })
  count: number;
}

export class AroundResponseDto {
  @ApiProperty({
    type: [NearbyPlaceDto],
    description:
      'Hot spots first (from APP_PLACE_RANK_MIN_HOT_COUNT, most hot first), Pindover spots before OSM places, then nearest first',
  })
  items: NearbyPlaceDto[];

  @ApiProperty({
    type: [CategoryCountDto],
    description:
      'Places in the circle per kind, ignoring `categories`; most first. Kinds with none are left out',
  })
  categoryCounts: CategoryCountDto[];

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution: string;
}

export const SEARCH_SOURCES = ['place', 'photon'] as const;

export class SearchResultDto {
  @ApiProperty({
    enum: SEARCH_SOURCES,
    description:
      'place: one of our places (send placeId). photon: an address, street, city, region or country, from Photon or our own list of cities, regions and countries (send name + location + osmType/osmId).',
  })
  source: (typeof SEARCH_SOURCES)[number];

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Our place id; null for photon',
  })
  id: string | null;

  @ApiProperty()
  name: string;

  @ApiProperty({
    type: String,
    example: 'cafe',
    nullable: true,
    description:
      'A place kind key from app-config `placeKinds`; can be one the app does not know yet (shown as Spot); null for photon',
  })
  category: PlaceCategory | null;

  @ApiProperty({ type: LocationDto })
  location: LocationDto;

  @ApiProperty()
  isPindover: boolean;

  @ApiProperty()
  hotCount: number;

  @ApiProperty({
    minimum: 0,
    maximum: 100,
    description:
      'How well known the place is (OSM/Wikipedia page views, as on map pins); 0 for photon',
  })
  prominence: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'city',
    description:
      'Photon type: house, street, locality, district, city, county, state, country, other',
  })
  type: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Stephansplatz 1, Wien, Austria',
    description:
      'Telling results with the same name apart. Photon: street, city and country. Our places: street and house number, city, from OpenStreetMap (null when it has none)',
  })
  address: string | null;

  @ApiProperty({ enum: OSM_TYPES, nullable: true })
  osmType: (typeof OSM_TYPES)[number] | null;

  @ApiProperty({ type: String, nullable: true, example: '240109189' })
  osmId: string | null;

  @ApiProperty({
    type: () => PlaceBrandDto,
    nullable: true,
    description:
      "Our place's brand (as on in-view places); null for Photon results",
  })
  brand: PlaceBrandDto | null;

  @ApiProperty({
    type: () => SearchCityDto,
    nullable: true,
    description:
      "A city's, region's or country's box (from Photon or our own list), sent as Explore's `bbox` when the place is picked (Shahin 2026-12-03); null for our places and for points",
  })
  bounds: SearchCityDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'AT',
    description:
      "ISO 3166-1 alpha-2 country of a Photon result, sent as Explore's `country` when the place is picked (Shahin 2026-12-06); null for our places and when unknown",
  })
  countryCode: string | null;
}

export class SearchResponseDto {
  @ApiProperty({
    type: [SearchResultDto],
    description: 'Our places first, then Photon results we do not already have',
  })
  items: SearchResultDto[];

  @ApiProperty({
    type: () => SearchCityDto,
    nullable: true,
    description:
      'Bounds of the city the map centre (lat/lng) is in; places, streets and addresses come from it only, cities and countries from anywhere. The app frames search results inside it and leaves the camera alone when there are none. Null without lat/lng or when the city is unknown.',
  })
  city: SearchCityDto | null;

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution: string;
}

export class SearchCityDto {
  @ApiProperty({ example: 16.18 }) west: number;
  @ApiProperty({ example: 48.12 }) south: number;
  @ApiProperty({ example: 16.58 }) east: number;
  @ApiProperty({ example: 48.32 }) north: number;
}

export class ImageCreditDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: "Who to credit (the uploader's own wording when given)",
  })
  author: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Title of the work; set only where the licence requires it (CC before 4.0)',
  })
  title: string | null;

  @ApiProperty({
    example: 'CC BY-SA 4.0',
    description: 'Licence name, or "Public domain"',
  })
  license: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Link the licence name here',
  })
  licenseUrl: string | null;

  @ApiProperty({
    description: 'The file page on Wikimedia Commons; link the author here',
  })
  sourceUrl: string;
}

export class PlaceImageDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Stable; cache the image by it and source',
  })
  id: string;

  @ApiProperty({ enum: COVER_SOURCES })
  source: CoverSource;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '256 px square; signed, valid ≥ 1 h',
  })
  thumbUrl: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Up to 1600 px (trip) or 1280 px wide (Commons), uncropped; signed, valid ≥ 1 h',
  })
  displayUrl: string | null;

  @ApiProperty({ type: Number, nullable: true })
  width: number | null;

  @ApiProperty({ type: Number, nullable: true })
  height: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Where the square thumb was cut along the long side: 0 left or top, 0.5 middle, 1 right or bottom. Line the full picture up with the thumb tile with it; null (not known yet) means the middle',
  })
  thumbCrop: number | null;

  @ApiProperty({
    type: ImageCreditDto,
    nullable: true,
    description:
      'For Commons images: show "© author · licence · Wikimedia Commons" under the image (with the title first when set, and "· cropped" where the app crops it). Null for trip photos',
  })
  credit: ImageCreditDto | null;

  @ApiProperty({
    type: UserSummaryDto,
    nullable: true,
    description:
      'Who uploaded a trip photo, credited as "Photo by @username" under it; null for Commons images and for someone with a block either way',
  })
  uploader: UserSummaryDto | null;
}

export class OpeningTimeDto {
  @ApiProperty({ example: '09:00' })
  from: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '18:00',
    description:
      'Before `from` when it is after midnight; null when the end is open ("from 09:00")',
  })
  to: string | null;
}

/** Days in a row with the same hours (Shahin, 2026-12-29). */
export class OpeningLineDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    example: 1,
    description:
      'First day, 1 Monday to 7 Sunday; null together with toDay for public holidays',
  })
  fromDay: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 5,
    description: 'Last day, the same as fromDay for one day',
  })
  toDay: number | null;

  @ApiProperty({
    enum: OPENING_STATES,
    description:
      'hours (see times), allDay (open 24 hours), open (no times known), closed, closedSeason (closed now, open at another time of the year)',
  })
  state: OpeningState;

  @ApiProperty({
    type: [OpeningTimeDto],
    description: 'More than one with a break; empty unless hours',
  })
  times: OpeningTimeDto[];
}

export class PlaceTagsDto {
  @ApiProperty({ type: String, nullable: true })
  website: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Mo-Su 08:00-21:00',
    description:
      'OSM opening_hours syntax, as it is; shown when openingLines is null',
  })
  openingHours: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'austrian' })
  cuisine: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Q167679' })
  wikidata: string | null;
}

/** The maker's own view of their custom spot (02-domain-rules.md, "Custom spots on the map"). */
export class MySpotDto {
  @ApiProperty({
    enum: [
      'private',
      'new',
      'noticed',
      'almost',
      'hot',
      'approved',
      'out',
      'hidden',
    ],
    description:
      "The spot's state as a word, never a number (Two worlds, 2026-12-13): private (a trip spot, only in its trips), new (on Spotlight for its days; no flames from others yet), noticed (new, with flames), almost (new, one flame from hot), hot (on trip maps too), approved (people said it is real: stays on Spotlight), out (left Spotlight: faded or voted not real, see outReason; only I see it), hidden (after reports)",
  })
  state: SpotStateWord;

  @ApiProperty({
    description: 'The spot is on Spotlight: new, approved or hot',
  })
  isPublic: boolean;

  @ApiProperty({
    description:
      'Put on Spotlight shows: a trip spot of mine (private). Never for an out spot, nor for the trip spot left from deleting an out or hidden spot from Spotlight (2026-12-17). Subject to GET /me spotShareWaitDays unless sharedBefore',
  })
  canPublish: boolean;

  @ApiProperty({
    description:
      'Delete from Spotlight shows: it was put on Spotlight (never for a trip spot, which goes with its last stop; 2026-12-17) and nobody else added to it (a comment, a vote or a photo; flames alone never count). Else canLeave',
  })
  canDelete: boolean;

  @ApiProperty({
    description:
      'Leave this spot shows: others added to it and it is on Spotlight or out. Leaving removes my name and takes my comments off it; it stays for them as a community spot',
  })
  canLeave: boolean;

  @ApiProperty({
    enum: ['faded', 'votes'],
    nullable: true,
    description:
      'Why it is out of Spotlight: faded (not approved in its days) or votes (voted not real); null unless out',
  })
  outReason: SpotOutReason | null;

  @ApiProperty({
    description:
      'It was on the map before (its days started). The first week of a new account (GET /me spotShareWaitDays) does not hold it back, so it can go back on the map',
  })
  sharedBefore: boolean;

  @ApiProperty({
    enum: ['name', 'category', 'description'],
    isArray: true,
    description:
      'What Edit spot may change: name, kind and description anytime, nothing while hidden. A name or kind change on Spotlight asks "Is this spot real?" again',
  })
  editableFields: EditableField[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Hidden after reports: the reason key (app-config reportReasons), shown as "Hidden after reports for “…”."; null otherwise',
  })
  hiddenReason: ReportReason | null;

  @ApiProperty({
    enum: ['open', 'upheld', 'restored'],
    nullable: true,
    description:
      'Its appeal, if any: open shows a greyed Appealed; null with hiddenReason shows Appeal (POST /appeals)',
  })
  appealStatus: AppealStatus | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Whole days left of its APP_SPOT_TRIAL_DAYS, which run from its first share and never restart: new on the map at least 1 ("New on the map · 9 days left"); private after Public off, what is left, 0 once they are over (Public on then puts it back hot with enough flames, else public); null otherwise (never shared, hot, public, hidden)',
  })
  daysLeft: number | null;

  @ApiProperty({
    format: 'date-time',
    description: 'When the spot was made ("Made 5 days ago")',
  })
  madeAt: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The title of my first trip with a stop of mine on it ("in Me3"); null when none is left',
  })
  tripTitle: string | null;

  @ApiProperty({
    description:
      'How many trips have a stop of mine on it, tripTitle first (added 2026-12-04): after Delete from Spotlight they keep it as a trip spot, and its dialog says so only when this is above 0 (2026-12-17)',
  })
  myTripCount: number;
}

/** "Is this spot real?" for this viewer (Two worlds, 2026-12-13). */
export class RealQuestionDto {
  @ApiProperty({
    description:
      'I can still answer (POST /places/{id}/vote); false once I did',
  })
  canVote: boolean;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description: 'My answer: true Yes, false No, null not answered',
  })
  myVote: boolean | null;
}

export class PlaceDetailDto extends PickType(PlaceItemDto, [
  'id',
  'name',
  'category',
  'location',
  'isPindover',
  'isNew',
  'hotCount',
  'prominence',
  'coverPhotoId',
  'coverImageId',
  'coverSource',
  'coverThumbUrl',
  'hotByMe',
  'showsHot',
  'canMarkHot',
  'brand',
] as const) {
  @ApiProperty({ enum: ['osm', 'user'] })
  source: 'osm' | 'user';

  @ApiProperty({
    description: 'false when OSM no longer has it; existing markers keep it',
  })
  isActive: boolean;

  @ApiProperty({ enum: OSM_TYPES, nullable: true })
  osmType: (typeof OSM_TYPES)[number] | null;

  @ApiProperty({ type: String, nullable: true })
  osmId: string | null;

  @ApiProperty({ type: PlaceTagsDto })
  tags: PlaceTagsDto;

  @ApiProperty({
    type: [OpeningLineDto],
    nullable: true,
    description:
      "The opening hours to show, Monday to Sunday, public holidays last; null when there are none or they can't be read for sure: show tags.openingHours (added 2026-12-29)",
  })
  openingLines: OpeningLineDto[] | null;

  @ApiProperty({
    type: [String],
    deprecated: true,
    description:
      'Use images. Up to 10 photos that may represent the place (same rule as coverThumbUrl), most likes first',
  })
  photoThumbUrls: string[];

  @ApiProperty({
    type: () => [PlaceImageDto],
    description:
      'Images for the card: up to 10 photos that may represent the place (place photos and public trip photos, most likes first), then its Wikimedia Commons images. The first one is the cover',
  })
  images: PlaceImageDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Stephansplatz 1, Wien',
    description:
      'Street and house number, city, from OpenStreetMap; null when it has none (user places have none)',
  })
  address: string | null;

  @ApiProperty({
    description:
      "Trips with a visible stop here: my own (owned or joined, private too) and everyone else's public, visible trips, not of people with a block with me either way; the trip given as tripId (the one on screen) left out. 0 for a custom spot that is not on the map (new or hot)",
  })
  tripCount: number;

  @ApiProperty({
    type: [String],
    description:
      "Cover thumbnails of the first three of those trips, most liked first (the 'In N trips' row, the same trips as GET /places/{id}/trips); trips without a cover are left out",
  })
  tripCovers: string[];

  @ApiProperty({
    type: UserSummaryDto,
    nullable: true,
    description:
      "Who made this custom spot, credited as 'Spot by': set while it is on the map (new, hot or public) or in one of their public trips, never for someone with a block either way or a suspended account. Null for OSM places",
  })
  addedBy: UserSummaryDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "A custom spot's description, by its maker only (at most APP_SPOT_DESCRIPTION_MAX_CHARS); shown in full in the ⓘ details. Null for OSM places",
  })
  description: string | null;

  @ApiProperty({
    description:
      'A custom spot someone made (not OSM, not an address from search or a map tap): only these have a maker, Report spot and Spotlight (added 2026-12-17)',
  })
  isSpot: boolean;

  @ApiProperty({ description: 'I made this custom spot' })
  isMine: boolean;

  @ApiProperty({
    type: () => MySpotDto,
    nullable: true,
    description: 'Only for the maker of a custom spot; null for everyone else',
  })
  mySpot: MySpotDto | null;

  @ApiProperty({
    description:
      "The spot's maker deleted it: this is the copy that keeps other people's stops. No one can edit it or put it on the map, and it goes for good once its last stop is removed (added 2026-11-30)",
  })
  spotDeleted: boolean;

  @ApiProperty({
    type: () => RealQuestionDto,
    nullable: true,
    description:
      'A spot on Spotlight not yet approved, seen by someone who may answer (not its maker, account at least APP_MIN_ACCOUNT_DAYS old); null otherwise',
  })
  realQuestion: RealQuestionDto | null;

  @ApiProperty({ description: 'A spot people said is real (approved)' })
  approved: boolean;

  @ApiProperty({
    description:
      'A custom spot on Spotlight that is hot now (its card says "Hot spot"); false for OSM places and every other spot',
  })
  hot: boolean;

  @ApiProperty({
    description:
      'A community spot: its maker left it. No "Spot by", nobody edits or deletes it',
  })
  community: boolean;

  @ApiProperty({
    description:
      'I may add public photos here (POST /places/{id}/photos/upload-url): anyone on an OSM place and on a spot that was ever hot or is a community spot, only trusted people on a brand place, only its maker on a new or approved spot',
  })
  canAddPhotos: boolean;

  @ApiProperty({
    description:
      'Comments on this OSM place or spot on Spotlight I can see (GET /places/{id}/comments); 0 for places without comments of their own',
  })
  commentCount: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: OSM_ATTRIBUTION,
    description: 'Set for OSM-derived places',
  })
  attribution: string | null;
}

export class AddToTripDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  dayId: string;

  @ApiPropertyOptional({ example: '14:30', description: 'Local time HH:mm' })
  @IsOptional()
  @Matches(TIME_PATTERN)
  time?: string;

  @ApiPropertyOptional({
    minimum: 0,
    description: 'Insert position; appended when omitted',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  position?: number;
}
