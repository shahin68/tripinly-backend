import { ApiProperty } from '@nestjs/swagger';

/** Icons the apps draw for a star perk; an app that doesn't know a newer one draws `check`. */
export const STAR_PERK_ICONS = [
  'star',
  'vote',
  'photo',
  'spot',
  'trip',
  'comment',
  'flame',
  'check',
] as const;
export type StarPerkIcon = (typeof STAR_PERK_ICONS)[number];

export class StarPerkDto {
  @ApiProperty({
    type: String,
    example: 'vote',
    description: `A plain string, so newer icons never break an older app: ${STAR_PERK_ICONS.join(', ')}. An app that doesn't know one draws check`,
  })
  icon: StarPerkIcon;

  @ApiProperty({ example: 'Your vote on new spots counts more' })
  text: string;
}

/**
 * The trusted star screen (Shahin 2026-12-13): every word and line comes from here, in the Accept-Language language,
 * so the list changes without an app update.
 */
export class StarScreenDto {
  @ApiProperty({
    enum: ['shown', 'paused', 'none'],
    description:
      'shown: the star shows (as `trusted`), the screen celebrates once. paused: earned, then a strike or a suspension paused it, it comes back by itself. none: not earned yet. paused and none draw an outlined star and dimmed perks',
  })
  state: 'shown' | 'paused' | 'none';

  @ApiProperty({ example: "You're a star!" })
  title: string;

  @ApiProperty({ example: 'People trust your spots and photos.' })
  body: string;

  @ApiProperty({
    type: [StarPerkDto],
    description:
      'What the star gives, in order. Only what is true today (a vote weight of 1 is left out)',
  })
  perks: StarPerkDto[];

  @ApiProperty({ example: 'Keep sharing real places to keep it.' })
  footer: string;

  @ApiProperty({ example: 'Yay!', description: 'The button that closes it' })
  button: string;
}
