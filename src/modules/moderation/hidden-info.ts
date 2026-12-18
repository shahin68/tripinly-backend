import { ApiProperty } from '@nestjs/swagger';
import type {
  AppealStatus,
  Prisma,
  ReportReason,
} from '../../generated/prisma/client';

/**
 * One of my own things hidden after reports (Shahin, 2026-12-13: "I only should be able to visibly see it needs an
 * appeal"): why, and its appeal. Only its owner ever gets it.
 */
export class HiddenInfoDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The reason key (app-config reportReasons); null when no reason is known. The apps never show it (Shahin, 2026-12-18: reasons are talked about outside the app)',
  })
  reason: ReportReason | null;

  @ApiProperty({
    enum: ['open', 'upheld', 'restored'],
    nullable: true,
    description:
      'Its appeal, if any: open shows a greyed Appealed, upheld none; null shows Appeal (POST /appeals)',
  })
  appealStatus: AppealStatus | null;
}

/**
 * Why each of [ids] (photos, trips, stops or comments the viewer owns, already hidden) is hidden, and its appeal: the one check every
 * list uses, so the flag is the same everywhere. The newest strike and appeal of each win.
 */
export async function hiddenInfoOf(
  db: Pick<Prisma.TransactionClient, 'userStrike' | 'appeal'>,
  targetType: 'photo' | 'trip' | 'marker' | 'comment',
  ids: readonly string[],
): Promise<Map<string, HiddenInfoDto>> {
  if (!ids.length) return new Map();
  const [strikes, appeals] = await Promise.all([
    db.userStrike.findMany({
      where: { targetType, targetId: { in: [...ids] } },
      orderBy: { createdAt: 'desc' },
      select: { targetId: true, reason: true },
    }),
    db.appeal.findMany({
      where: { targetType, targetId: { in: [...ids] } },
      orderBy: { createdAt: 'desc' },
      select: { targetId: true, status: true },
    }),
  ]);
  const reason = new Map<string, ReportReason>();
  for (const strike of strikes) {
    if (!reason.has(strike.targetId))
      reason.set(strike.targetId, strike.reason);
  }
  const appeal = new Map<string, AppealStatus>();
  for (const row of appeals) {
    if (!appeal.has(row.targetId)) appeal.set(row.targetId, row.status);
  }
  return new Map(
    ids.map((id) => [
      id,
      { reason: reason.get(id) ?? null, appealStatus: appeal.get(id) ?? null },
    ]),
  );
}

/**
 * Why each of the viewer's own stops among [stops] (ones they added) is hidden after reports, and its appeal: the one
 * check the trip and a stop use. Someone else's stop never gets it.
 */
export function myHiddenStops(
  db: Pick<Prisma.TransactionClient, 'userStrike' | 'appeal'>,
  userId: string,
  stops: readonly {
    id: string;
    createdById: string | null;
    hiddenAt: Date | null;
  }[],
): Promise<Map<string, HiddenInfoDto>> {
  return hiddenInfoOf(
    db,
    'marker',
    stops
      .filter((stop) => stop.createdById === userId && stop.hiddenAt)
      .map((stop) => stop.id),
  );
}
