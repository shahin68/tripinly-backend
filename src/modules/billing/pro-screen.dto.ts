import { ApiProperty } from '@nestjs/swagger';

/** One plan's words. The app fills in the store's prices: `{price}` and, for yearly, `{perMonth}`. */
export class ProPlanTextsDto {
  @ApiProperty({ example: 'Yearly' })
  name: string;

  @ApiProperty({
    example: '{perMonth} a month',
    description:
      "Next to the name. Yearly holds {perMonth} (the store's price per month); the app leaves the note out when the store gives none",
  })
  note: string;

  @ApiProperty({
    example:
      '{price} today, then every year. Cancel any time in your store settings, at least a day before it renews.',
    description:
      "Under the button while this plan is picked: when and how often it charges, and how to cancel. {price} is the store's price",
  })
  billing: string;
}

export class ProPlansTextsDto {
  @ApiProperty({ type: ProPlanTextsDto })
  yearly: ProPlanTextsDto;

  @ApiProperty({ type: ProPlanTextsDto })
  monthly: ProPlanTextsDto;

  @ApiProperty({ type: ProPlanTextsDto })
  lifetime: ProPlanTextsDto;
}

/**
 * The paywall's words (Shahin 2026-12-14, like the star screen): every text comes from here, in the Accept-Language
 * language, so they change without an app update. Prices always come from the store.
 */
export class ProScreenDto {
  @ApiProperty({ example: 'Tripinly Pro' })
  title: string;

  @ApiProperty({
    type: [String],
    example: ['Walking, cycling and driving routes'],
    description:
      'What Pro adds, in order, as plain texts: the app draws one icon for all. Only what is true today (transit only while it runs somewhere). Never numbers',
  })
  perks: string[];

  @ApiProperty({ type: ProPlansTextsDto })
  plans: ProPlansTextsDto;

  @ApiProperty({ example: 'Continue', description: 'The buy button' })
  button: string;

  @ApiProperty({ example: 'Restore purchases' })
  restore: string;

  @ApiProperty({ example: 'Terms' })
  terms: string;

  @ApiProperty({ example: 'Privacy' })
  privacy: string;

  @ApiProperty({
    example: 'You have Tripinly Pro',
    description: 'Shown instead of the plans while I have Pro',
  })
  activeTitle: string;

  @ApiProperty({
    example:
      'Everything above is on for your account, on every device you sign in to.',
  })
  activeBody: string;

  @ApiProperty({
    example: 'Manage subscription',
    description: "Opens the store's page for my subscription",
  })
  manage: string;
}
