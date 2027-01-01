import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { DevicePlatform } from '../../generated/prisma/client';

export interface DeviceRegistration {
  platform: DevicePlatform;
  locale: string;
  isInstallationId?: boolean;
}

/** Push devices. An installation ID (or an older build's FCM token) belongs to whoever registered it last. */
@Injectable()
export class DevicesService {
  constructor(private readonly prisma: PrismaService) {}

  async register(
    userId: string,
    fcmToken: string,
    { platform, locale, isInstallationId = false }: DeviceRegistration,
  ): Promise<void> {
    const device = {
      userId,
      platform,
      locale,
      isInstallationId,
      lastSeenAt: new Date(),
    };
    // Upserting by token also moves a shared phone's token to the new account,
    // so the previous user stops receiving pushes on it.
    await this.prisma.device.upsert({
      where: { fcmToken },
      create: { fcmToken, ...device },
      update: device,
    });
  }

  /** Removes the device only if it belongs to the user. Idempotent. */
  async remove(userId: string, fcmToken: string): Promise<void> {
    await this.prisma.device.deleteMany({ where: { userId, fcmToken } });
  }
}
