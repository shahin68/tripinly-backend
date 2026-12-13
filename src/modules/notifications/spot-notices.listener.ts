import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { Queue } from 'bullmq';
import {
  type DomainEvent,
  DomainEvents,
} from '../../common/events/domain-events';
import type { SpotChange } from '../places/spot-state.service';
import type { ContentHidden } from '../moderation/moderation.service';
import type { TrustChange } from '../users/trust.service';
import {
  NotificationJobs,
  NOTIFICATIONS_QUEUE,
  type PlanInput,
} from './notifications.queue';

/**
 * A custom spot's moves, appeal answers, trust star changes and my hidden photos, trips and stops → plan jobs. Runs in the api (flames,
 * shares, reports, appeals, likes) and the worker (the 15-minute check, the nightly trust check), each for the
 * events raised in its own process.
 */
@Injectable()
export class SpotNoticesListener {
  private readonly logger = new Logger(SpotNoticesListener.name);

  constructor(
    @InjectQueue(NOTIFICATIONS_QUEUE) private readonly queue: Queue,
  ) {}

  @OnEvent(DomainEvents.PLACE_STATE_CHANGED)
  onPlaceStateChanged(event: DomainEvent<SpotChange>): Promise<void> {
    const change = event.data;
    if (!change.makerId) return Promise.resolve();
    return this.enqueue({
      kind: 'spot_changed',
      placeId: change.placeId,
      makerId: change.makerId,
      from: change.from,
      to: change.to,
      reason: change.reason,
      outReason: change.outReason,
    });
  }

  @OnEvent(DomainEvents.APPEAL_DECIDED)
  onAppealDecided(event: DomainEvent<{ appealId: string }>): Promise<void> {
    return this.enqueue({
      kind: 'appeal_decided',
      appealId: event.data.appealId,
    });
  }

  @OnEvent(DomainEvents.TRUST_CHANGED)
  onTrustChanged(event: DomainEvent<TrustChange>): Promise<void> {
    return this.enqueue({
      kind: 'trust_star',
      userId: event.data.userId,
      change: event.data.change,
    });
  }

  @OnEvent(DomainEvents.CONTENT_HIDDEN)
  onContentHidden(event: DomainEvent<ContentHidden>): Promise<void> {
    return this.enqueue({ kind: 'content_hidden', ...event.data });
  }

  private async enqueue(input: PlanInput): Promise<void> {
    try {
      await this.queue.add(NotificationJobs.PLAN, input, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: true,
        removeOnFail: { age: 24 * 60 * 60 },
      });
    } catch (error) {
      // A lost notice must not fail the change that caused it.
      this.logger.warn(
        `Spot notice not queued: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
