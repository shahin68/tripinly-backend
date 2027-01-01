import { ApiProperty } from '@nestjs/swagger';

/** A city with public transport routes: at least one end of a route must be inside one. */
export class TransitAreaDto {
  @ApiProperty({ example: 'vienna' })
  id!: string;

  @ApiProperty({ example: 'Vienna' })
  name!: string;

  @ApiProperty({ example: 48.11 })
  south!: number;

  @ApiProperty({ example: 16.18 })
  west!: number;

  @ApiProperty({ example: 48.33 })
  north!: number;

  @ApiProperty({ example: 16.58 })
  east!: number;
}

/** A place kind the apps show (spot card, filter chips, pins). */
export class PlaceKindDto {
  @ApiProperty({
    example: 'cafe',
    description: 'The key places carry as `category`',
  })
  key!: string;

  @ApiProperty({
    example: 'Café',
    description: 'In the Accept-Language language',
  })
  label!: string;

  @ApiProperty({
    type: 'integer',
    example: 4,
    description:
      "An ID in the apps' icon table; never reused. An ID the app doesn't know shows the plain Spot icon",
  })
  icon!: number;

  @ApiProperty({ description: 'People can pick it for a spot they make' })
  forSpots!: boolean;

  @ApiProperty({ description: 'Offered as a filter chip' })
  forFilters!: boolean;
}

/** An Explore period the apps offer (Near me is the apps' own toggle on top). */
export class ExplorePeriodItemDto {
  @ApiProperty({
    example: 'month',
    description: 'Sent back as `period` to GET /explore with kind=trips',
  })
  key!: string;

  @ApiProperty({ example: 'This month' })
  label!: string;

  @ApiProperty({
    type: 'integer',
    example: 60,
    description: 'As PlaceKindDto.icon',
  })
  icon!: number;

  @ApiProperty({ description: 'The one picked when Explore opens' })
  isDefault!: boolean;
}

/** A reason people can give when they report something. */
export class ReportReasonDto {
  @ApiProperty({
    example: 'spam',
    description: 'Sent back as `reason` to POST /reports',
  })
  key!: string;

  @ApiProperty({ example: 'Spam' })
  label!: string;

  @ApiProperty({
    type: [String],
    nullable: true,
    example: null,
    description:
      'The report targets (POST /reports `targetType`) this reason is offered for; null for every target. `fake_place` is only for spots (`place`)',
  })
  targets!: string[] | null;
}

/**
 * Values that steer the apps' behaviour, served so they change without an app
 * update. The app keeps a default for each, used until this answers.
 */
export class AppConfigDto {
  @ApiProperty({
    example: 300,
    description:
      "Seconds a map square's places stay fresh. The app keeps showing older ones and reloads them in the background when they come into view.",
  })
  placesRefreshSeconds!: number;

  @ApiProperty({
    example: 2560,
    description:
      'Longest edge, in pixels, the app shrinks a photo to before uploading it.',
  })
  photoMaxEdgePx!: number;

  @ApiProperty({
    example: 85,
    description:
      'JPEG quality (50–100) the app encodes photos with before uploading.',
  })
  photoJpegQuality!: number;

  @ApiProperty({
    example: 2,
    description: 'How many photos the app uploads at the same time.',
  })
  photoParallelUploads!: number;

  @ApiProperty({
    example: 95,
    description:
      "A place's `prominence` from which its map pin is drawn largest.",
  })
  pinLargeMinProminence!: number;

  @ApiProperty({
    example: 60,
    description:
      "A place's `prominence` from which its map pin is drawn middle-sized; below it, smallest.",
  })
  pinMediumMinProminence!: number;

  @ApiProperty({
    example: 150,
    description:
      'Most place pins the app draws on the map at once: liked places first, then the best known.',
  })
  mapMaxPins!: number;

  @ApiProperty({
    example: 90,
    description:
      "A place's pin shows its photo (`coverThumbUrl`) when it is a Pindover place (`isPindover`: a custom spot on the map, or a place with flames), or when its `prominence` is at least this; no flames needed (Shahin, 2026-11-30).",
  })
  photoPinMinProminence!: number;

  @ApiProperty({
    example: 100,
    description:
      'Most pins the app draws with a photo at once, in pin order (liked places first, then the best known); the rest keep their icon.',
  })
  mapMaxPhotoPins!: number;

  @ApiProperty({
    example: 14,
    description:
      'Below this camera zoom (0–22), the app draws place pins as small dots, growing back to pins when zoomed in; the tapped place stays a pin.',
  })
  pinDotBelowZoom!: number;

  @ApiProperty({
    example: 18,
    description:
      'From this camera zoom (0–22) on, every place pin grows to full size, even where its rank and room would keep it a dot, so small places show what they are when zoomed in deep.',
  })
  pinGrowAllFromZoom!: number;

  @ApiProperty({
    type: [TransitAreaDto],
    description:
      'Where public transport routes (mode=transit) work. The tram button is dimmed where a route would start and end outside every area (one covered end is enough: the rest is a straight walk), and everywhere when this is empty (switched off). Grows as cities are added on the server, without an app update.',
  })
  transitAreas!: TransitAreaDto[];

  @ApiProperty({
    example: true,
    description:
      "Whether OpenStreetMap places are listed (OSM_PINS_ENABLED). Off: the server leaves them out of in-view, tiles, search (no addresses), along the way, Around, Nearby and Popular, so only users' own spots come back; routes stay. The apps then show the OpenStreetMap credit only with a route.",
  })
  osmPinsEnabled!: boolean;

  @ApiProperty({
    example: true,
    description:
      "Whether the apps' living logo moves (LOGO_ANIMATIONS_ENABLED). Off: it stays still everywhere. The apps keep the last value and start with true before the first answer; the phone's reduce-motion setting also keeps it still.",
  })
  logoAnimationsEnabled!: boolean;

  @ApiProperty({
    example: true,
    description:
      "Whether maps open with their Google Map ID and Google's cloud style (GOOGLE_MAP_IDS_ENABLED); Google bills each such map past a monthly free number. Off: the apps use their own style, which is free. The apps keep the last value and start with true before the first answer; an open map keeps its style.",
  })
  mapIdsEnabled!: boolean;

  @ApiProperty({
    example: 200,
    description:
      "Longest custom spot description (APP_SPOT_DESCRIPTION_MAX_CHARS); the field's counter and the server's limit",
  })
  spotDescriptionMaxChars!: number;

  @ApiProperty({
    example: 14,
    description:
      'Days a spot is promoted on the map after it goes public (APP_SPOT_TRIAL_DAYS): the Spots note names them (2026-12-05)',
  })
  spotPromotedDays!: number;

  @ApiProperty({
    example: 300,
    description: 'Longest appeal message (APP_APPEAL_MAX_CHARS)',
  })
  appealMaxChars!: number;

  @ApiProperty({
    example: 1000,
    description: 'Longest note on a report (APP_REPORT_NOTE_MAX_CHARS)',
  })
  reportNoteMaxChars!: number;

  @ApiProperty({
    example: 20,
    description:
      'Most days in one trip (APP_TRIP_MAX_DAYS): the date picker greys out the days past it once a start is picked',
  })
  tripMaxDays!: number;

  @ApiProperty({
    type: [PlaceKindDto],
    description:
      'Every place kind in display order, labels in the Accept-Language language. The apps keep it with the config, per language.',
  })
  placeKinds!: PlaceKindDto[];

  @ApiProperty({
    type: [ExplorePeriodItemDto],
    description: "Explore's periods in menu order",
  })
  explorePeriods!: ExplorePeriodItemDto[];

  @ApiProperty({
    type: [ReportReasonDto],
    description: 'Report reasons in display order',
  })
  reportReasons!: ReportReasonDto[];
}
