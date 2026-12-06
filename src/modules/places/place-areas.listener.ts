import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  DomainEvents,
  type DomainEvent,
} from '../../common/events/domain-events';
import { PlaceAreaJobsService } from './place-areas.queue';

/**
 * A place Explore can show (a new stop's place, a flamed place) gets its country, region and city right away,
 * looked up by the worker. Only places without them are queued, so this is one small read per stop or flame.
 */
@Injectable()
export class PlaceAreasListener {
  private readonly logger = new Logger(PlaceAreasListener.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: PlaceAreaJobsService,
  ) {}

  @OnEvent(DomainEvents.MARKER_CREATED)
  async onMarkerCreated(
    event: DomainEvent<{ marker: { placeId: string } }>,
  ): Promise<void> {
    await this.fill(event.data.marker.placeId);
  }

  @OnEvent(DomainEvents.PLACE_HOT_CHANGED)
  async onPlaceHot(
    event: DomainEvent<{ placeId: string; hot: boolean }>,
  ): Promise<void> {
    if (event.data.hot) await this.fill(event.data.placeId);
  }

  private async fill(placeId: string): Promise<void> {
    try {
      const place = await this.prisma.place.findUnique({
        where: { id: placeId },
        select: { countryCode: true },
      });
      if (place && place.countryCode === null) {
        await this.jobs.fillPlace(placeId);
      }
    } catch (error) {
      // The next deploy's backfill finds it.
      this.logger.warn(
        `Could not queue a place area lookup: ${(error as Error).message}`,
      );
    }
  }
}
