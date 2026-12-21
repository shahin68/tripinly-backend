import { HttpStatus, Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { isUUID } from 'class-validator';
import type { Namespace, Socket } from 'socket.io';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AccessTokenService } from '../auth/access-token.service';
import { toProStatusDto } from '../billing/billing.dto';
import { EntitlementService } from '../billing/entitlement.service';
import { ConsentsService } from '../consents/consents.service';
import { PlaceMatchingService } from '../places/place-matching.service';
import { TripAccessService } from '../trips/trip-access.service';
import {
  placeRoom,
  REALTIME_NAMESPACE,
  type RealtimeMessage,
  tripRoom,
  UserEvents,
  userRoom,
} from './realtime.rooms';
import { type View, ViewingService } from './viewing.service';

interface SocketData {
  userId: string;
  expiresAt: number;
  /** What this socket has open, so a disconnect closes it. */
  views?: Set<View>;
}

type AuthedSocket = Socket<
  Record<string, never>,
  Record<string, (...args: unknown[]) => void>,
  Record<string, never>,
  SocketData
>;

export interface SubscribeAck {
  ok: boolean;
  tripId?: string;
  markerId?: string;
  placeId?: string;
  error?: { code: string };
}

/**
 * The /v1/realtime namespace. The handshake must carry a valid access token in
 * `auth.token`; failures reject the connection with a `connect_error` whose
 * `data.code` is the API error code. Sockets close when the token expires.
 */
@WebSocketGateway({ namespace: REALTIME_NAMESPACE })
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly accessTokens: AccessTokenService,
    private readonly access: TripAccessService,
    private readonly prisma: PrismaService,
    private readonly consents: ConsentsService,
    private readonly viewing: ViewingService,
    private readonly entitlements: EntitlementService,
    private readonly places: PlaceMatchingService,
  ) {}

  afterInit(namespace: Namespace): void {
    namespace.use((socket, next) => {
      this.authenticate(socket as AuthedSocket).then(
        () => next(),
        (error: unknown) => {
          const code = errorCode(error);
          const rejection = new Error(code) as Error & {
            data: { code: string };
          };
          rejection.data = { code };
          next(rejection);
        },
      );
    });
  }

  async handleConnection(socket: AuthedSocket): Promise<void> {
    const { userId, expiresAt } = socket.data;
    await socket.join(userRoom(userId));
    // Every (re)connect, also back from the background, brings my Pro as it is
    // now: whatever pro.changed the app missed while offline (2026-11-21).
    // A failed read only skips it: GET /me and the next event still tell it.
    await this.entitlements.status(userId).then(
      (status) =>
        socket.emit(UserEvents.PRO_CHANGED, {
          event: UserEvents.PRO_CHANGED,
          tripId: null,
          actorId: null,
          at: new Date().toISOString(),
          data: toProStatusDto(status),
        } satisfies RealtimeMessage),
      (error: unknown) =>
        this.logger.warn(
          `Pro on connect not sent: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
    const timer = setTimeout(
      () => {
        socket.emit('error', { code: ErrorCode.TOKEN_EXPIRED });
        socket.disconnect(true);
      },
      Math.max(0, expiresAt - Date.now()),
    );
    timer.unref();
    this.expiryTimers.set(socket.id, timer);
  }

  async handleDisconnect(socket: AuthedSocket): Promise<void> {
    clearTimeout(this.expiryTimers.get(socket.id));
    this.expiryTimers.delete(socket.id);
    const { userId, views } = socket.data;
    await Promise.all(
      [...(views ?? [])].map((view) =>
        this.viewing.close(userId, view, socket.id),
      ),
    );
  }

  @SubscribeMessage('trip.subscribe')
  async subscribe(
    @ConnectedSocket() socket: AuthedSocket,
    @MessageBody() body: unknown,
  ): Promise<SubscribeAck> {
    const tripId = tripIdOf(body);
    if (!tripId) return this.fail(socket, ErrorCode.VALIDATION_FAILED);
    try {
      await this.access.assert(socket.data.userId, tripId, 'view');
    } catch (error) {
      return this.fail(socket, errorCode(error), tripId);
    }
    await socket.join(tripRoom(tripId));
    await this.openView(socket, `trip:${tripId}`);
    return { ok: true, tripId };
  }

  @SubscribeMessage('trip.unsubscribe')
  async unsubscribe(
    @ConnectedSocket() socket: AuthedSocket,
    @MessageBody() body: unknown,
  ): Promise<SubscribeAck> {
    const tripId = tripIdOf(body);
    if (!tripId) return this.fail(socket, ErrorCode.VALIDATION_FAILED);
    await socket.leave(tripRoom(tripId));
    await this.closeView(socket, `trip:${tripId}`);
    return { ok: true, tripId };
  }

  /** A stop's comments are open: no comment pushes about it (05-realtime-and-notifications.md, Open views). */
  @SubscribeMessage('comments.watch')
  async watchComments(
    @ConnectedSocket() socket: AuthedSocket,
    @MessageBody() body: unknown,
  ): Promise<SubscribeAck> {
    const markerId = markerIdOf(body);
    if (!markerId) return this.fail(socket, ErrorCode.VALIDATION_FAILED);
    try {
      await this.access.assertForMarker(socket.data.userId, markerId, 'view');
    } catch (error) {
      return { ok: false, markerId, error: { code: errorCode(error) } };
    }
    await this.openView(socket, `comments:${markerId}`);
    return { ok: true, markerId };
  }

  @SubscribeMessage('comments.unwatch')
  async unwatchComments(
    @ConnectedSocket() socket: AuthedSocket,
    @MessageBody() body: unknown,
  ): Promise<SubscribeAck> {
    const markerId = markerIdOf(body);
    if (!markerId) return this.fail(socket, ErrorCode.VALIDATION_FAILED);
    await this.closeView(socket, `comments:${markerId}`);
    return { ok: true, markerId };
  }

  /**
   * One place is open on screen (its card, details or comments): its social changes come live as place.changed until
   * place.unsubscribe, a disconnect or the app going to the background (Shahin, 2026-12-13). Only a place the user can
   * see; never a whole map.
   */
  @SubscribeMessage('place.subscribe')
  async subscribePlace(
    @ConnectedSocket() socket: AuthedSocket,
    @MessageBody() body: unknown,
  ): Promise<SubscribeAck> {
    const placeId = placeIdOf(body);
    if (!placeId) return this.fail(socket, ErrorCode.VALIDATION_FAILED);
    try {
      await this.places.assertVisible(this.prisma, socket.data.userId, placeId);
    } catch (error) {
      return { ok: false, placeId, error: { code: errorCode(error) } };
    }
    await socket.join(placeRoom(placeId));
    return { ok: true, placeId };
  }

  @SubscribeMessage('place.unsubscribe')
  async unsubscribePlace(
    @ConnectedSocket() socket: AuthedSocket,
    @MessageBody() body: unknown,
  ): Promise<SubscribeAck> {
    const placeId = placeIdOf(body);
    if (!placeId) return this.fail(socket, ErrorCode.VALIDATION_FAILED);
    await socket.leave(placeRoom(placeId));
    return { ok: true, placeId };
  }

  private async openView(socket: AuthedSocket, view: View): Promise<void> {
    (socket.data.views ??= new Set()).add(view);
    await this.viewing.open(socket.data.userId, view, socket.id);
  }

  private async closeView(socket: AuthedSocket, view: View): Promise<void> {
    socket.data.views?.delete(view);
    await this.viewing.close(socket.data.userId, view, socket.id);
  }

  private async authenticate(socket: AuthedSocket): Promise<void> {
    const auth = socket.handshake.auth as { token?: unknown } | undefined;
    if (typeof auth?.token !== 'string' || auth.token === '') {
      throw new AppException(
        ErrorCode.UNAUTHENTICATED,
        HttpStatus.UNAUTHORIZED,
      );
    }
    const claims = await this.accessTokens.verify(auth.token);
    const user = await this.prisma.user.findUnique({
      where: { id: claims.sub },
      select: { status: true, onboardedAt: true },
    });
    if (!user || user.status === 'deleting') {
      throw new AppException(
        ErrorCode.UNAUTHENTICATED,
        HttpStatus.UNAUTHORIZED,
      );
    }
    if (user.status === 'suspended') {
      throw new AppException(ErrorCode.ACCOUNT_SUSPENDED, HttpStatus.FORBIDDEN);
    }
    if (!user.onboardedAt) {
      throw new AppException(
        ErrorCode.ONBOARDING_INCOMPLETE,
        HttpStatus.FORBIDDEN,
      );
    }
    if (!(await this.consents.hasRequired(claims.sub))) {
      throw new AppException(ErrorCode.CONSENT_REQUIRED, HttpStatus.FORBIDDEN);
    }
    socket.data = { userId: claims.sub, expiresAt: claims.expiresAt.getTime() };
  }

  private fail(
    socket: AuthedSocket,
    code: string,
    tripId?: string,
  ): SubscribeAck {
    socket.emit('error', { code, tripId });
    return { ok: false, tripId, error: { code } };
  }
}

function tripIdOf(body: unknown): string | undefined {
  const tripId = (body as { tripId?: unknown } | null)?.tripId;
  return typeof tripId === 'string' && isUUID(tripId) ? tripId : undefined;
}

function markerIdOf(body: unknown): string | undefined {
  const markerId = (body as { markerId?: unknown } | null)?.markerId;
  return typeof markerId === 'string' && isUUID(markerId)
    ? markerId
    : undefined;
}

function placeIdOf(body: unknown): string | undefined {
  const placeId = (body as { placeId?: unknown } | null)?.placeId;
  return typeof placeId === 'string' && isUUID(placeId) ? placeId : undefined;
}

function errorCode(error: unknown): string {
  if (error instanceof AppException) return error.code;
  new Logger(RealtimeGateway.name).error(
    { err: error },
    'Realtime request failed',
  );
  return ErrorCode.INTERNAL_ERROR;
}
