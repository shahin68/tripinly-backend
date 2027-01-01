import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { FcmPushProvider } from './fcm.push-provider';
import type { PushMessage } from './push.provider';

const sendEach = jest.fn();
jest.mock('firebase-admin/app', () => ({
  cert: jest.fn(),
  deleteApp: jest.fn(),
  initializeApp: jest.fn(() => ({})),
}));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({ sendEach }),
}));

const message = (token: string, isInstallationId: boolean): PushMessage => ({
  token,
  isInstallationId,
  title: 'Anna',
  body: 'liked your photo',
  data: {},
  channel: 'likes',
  replaceKey: 'likes:1',
});

describe('FcmPushProvider', () => {
  const account = JSON.stringify({
    project_id: 'p',
    client_email: 'c',
    private_key: 'k',
  });
  const provider = new FcmPushProvider({
    get: () => account,
  } as unknown as ConfigService<Env, true>);

  it('sends to an installation ID as fid, to an old push token as token', async () => {
    sendEach.mockResolvedValue({
      responses: [{ success: true }, { success: true }],
    });
    await provider.send([message('new-id', true), message('old-token', false)]);

    const [[sent]] = sendEach.mock.calls;
    expect(sent[0]).toMatchObject({ fid: 'new-id' });
    expect(sent[0]).not.toHaveProperty('token');
    expect(sent[1]).toMatchObject({ token: 'old-token' });
    expect(sent[1]).not.toHaveProperty('fid');
  });

  it.each([
    'messaging/installation-id-not-registered',
    'messaging/registration-token-not-registered',
  ])('reports a device as gone on %s', async (code) => {
    sendEach.mockResolvedValue({
      responses: [{ success: false, error: { code } }],
    });
    expect(await provider.send([message('gone', true)])).toEqual([
      { token: 'gone', ok: false, unregistered: true },
    ]);
  });
});
