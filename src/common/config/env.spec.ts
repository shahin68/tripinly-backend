import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EnvValidationError, validateEnv } from './env';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'x'.repeat(32),
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
};

describe('validateEnv', () => {
  it('applies defaults', () => {
    expect(validateEnv(valid)).toMatchObject({
      NODE_ENV: 'development',
      PORT: 3000,
      LOG_LEVEL: 'info',
      CONSENT_PROOF_RETENTION_YEARS: 5,
      APP_PLACES_REFRESH_SECONDS: 300,
      APP_PHOTO_MAX_EDGE_PX: 2560,
      APP_PHOTO_JPEG_QUALITY: 85,
      APP_PHOTO_PARALLEL_UPLOADS: 2,
      APP_PLACE_RANK_MIN_HOT_COUNT: 5,
      APP_PHOTOS_PER_LOCATION: 5,
      APP_PHOTOS_PER_ACCOUNT: 200,
      APP_EXPLORE_NEARBY_RADIUS_KM: 50,
      APP_TRIP_MAX_MEMBERS: 50,
      APP_TRIP_MAX_DAYS: 20,
      APP_ALONG_THE_WAY_PLACES_PER_LEG: 20,
      APP_ALONG_THE_WAY_MIN_PLACES: 40,
      APP_ALONG_THE_WAY_MAX_PLACES: 40,
      APP_ALONG_THE_WAY_WALKING_METERS: 250,
      APP_ALONG_THE_WAY_CYCLING_METERS: 500,
      APP_ALONG_THE_WAY_DRIVING_METERS: 1500,
      APP_SEARCH_BIG_CITY_POPULATION: 500_000,
      APP_CITY_VIEW_TOWN_KM: 3,
      APP_CITY_VIEW_MAX_KM: 20,
      APP_NOTIFICATION_MILESTONES: [5, 25, 100, 500, 1000, 5000],
    });
  });

  it('takes a distance along the way per mode', () => {
    for (const [mode, max] of [
      ['WALKING', 2000],
      ['CYCLING', 3000],
      ['DRIVING', 5000],
    ] as const) {
      const key = `APP_ALONG_THE_WAY_${mode}_METERS` as const;
      expect(validateEnv({ ...valid, [key]: String(max) })[key]).toBe(max);
      for (const wrong of ['99', String(max + 1), '300.5']) {
        expect(() => validateEnv({ ...valid, [key]: wrong })).toThrow(
          new RegExp(key),
        );
      }
    }
  });

  it('takes 10 to 1000 places along the way, 1 to 200 per leg', () => {
    for (const key of [
      'APP_ALONG_THE_WAY_MIN_PLACES',
      'APP_ALONG_THE_WAY_MAX_PLACES',
    ] as const) {
      expect(validateEnv({ ...valid, [key]: '1000' })[key]).toBe(1000);
      for (const wrong of ['9', '1001', '2.5']) {
        expect(() => validateEnv({ ...valid, [key]: wrong })).toThrow(
          new RegExp(key),
        );
      }
    }
    const perLeg = 'APP_ALONG_THE_WAY_PLACES_PER_LEG';
    expect(validateEnv({ ...valid, [perLeg]: '1' })[perLeg]).toBe(1);
    for (const wrong of ['0', '201', '2.5']) {
      expect(() => validateEnv({ ...valid, [perLeg]: wrong })).toThrow(
        new RegExp(perLeg),
      );
    }
  });

  it('keeps a trip to 1 to 365 days, 20 by default', () => {
    expect(validateEnv(valid).APP_TRIP_MAX_DAYS).toBe(20);
    expect(
      validateEnv({ ...valid, APP_TRIP_MAX_DAYS: '365' }).APP_TRIP_MAX_DAYS,
    ).toBe(365);
    for (const wrong of ['0', '366', '2.5']) {
      expect(() => validateEnv({ ...valid, APP_TRIP_MAX_DAYS: wrong })).toThrow(
        /APP_TRIP_MAX_DAYS/,
      );
    }
  });

  it('lists 1 to 50 similar spots, 15 by default', () => {
    expect(validateEnv(valid).APP_SPOT_NEARBY_CHECK_MAX).toBe(15);
    expect(
      validateEnv({ ...valid, APP_SPOT_NEARBY_CHECK_MAX: '50' })
        .APP_SPOT_NEARBY_CHECK_MAX,
    ).toBe(50);
    for (const wrong of ['0', '51', '2.5']) {
      expect(() =>
        validateEnv({ ...valid, APP_SPOT_NEARBY_CHECK_MAX: wrong }),
      ).toThrow(/APP_SPOT_NEARBY_CHECK_MAX/);
    }
  });

  it('reads the push milestones as ascending whole numbers', () => {
    expect(
      validateEnv({ ...valid, APP_NOTIFICATION_MILESTONES: ' 10, 50 ,200' })
        .APP_NOTIFICATION_MILESTONES,
    ).toEqual([10, 50, 200]);
    for (const wrong of ['50,10', '5,x', '0,5', '5,,25', '2.5']) {
      expect(() =>
        validateEnv({ ...valid, APP_NOTIFICATION_MILESTONES: wrong }),
      ).toThrow(/APP_NOTIFICATION_MILESTONES/);
    }
  });

  it('treats empty optional values as unset and parses flags', () => {
    const env = validateEnv({
      ...valid,
      GOOGLE_CLIENT_IDS: ' ',
      DEV_AUTH_ENABLED: 'true',
      GOOGLE_MAP_IDS_ENABLED: 'false',
    });
    expect(env.GOOGLE_CLIENT_IDS).toBeUndefined();
    expect(env.GOOGLE_MAP_IDS_ENABLED).toBe(false);
    expect(env.DEV_AUTH_ENABLED).toBe(true);
  });

  it('falls back to defaults for every blank variable in .env.example', () => {
    const blank = Object.fromEntries(
      readFileSync(join(__dirname, '../../../.env.example'), 'utf8')
        .split('\n')
        .filter((line) => /^[A-Z][A-Z0-9_]*=$/.test(line))
        .map((line) => [line.slice(0, -1), '']),
    );
    expect(Object.keys(blank).length).toBeGreaterThan(30);
    expect(validateEnv({ ...blank, ...valid })).toMatchObject({
      NODE_ENV: 'development',
      DEPLOY_ENV: 'local',
      PORT: 3000,
      DEV_AUTH_ENABLED: false,
      GOOGLE_MAP_IDS_ENABLED: true,
    });
  });

  it('still requires secrets left blank', () => {
    expect(() => validateEnv({ ...valid, JWT_ACCESS_SECRET: '' })).toThrow(
      /JWT_ACCESS_SECRET/,
    );
  });

  it('requires Apple settings together', () => {
    expect(() => validateEnv({ ...valid, APPLE_TEAM_ID: 'TEAM' })).toThrow(
      /APPLE_BUNDLE_ID/,
    );
  });

  it('checks the Firebase service account and the email sender', () => {
    const account = {
      project_id: 'pindover',
      client_email: 'push@pindover.iam.gserviceaccount.com',
      private_key:
        '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n',
    };
    expect(
      validateEnv({
        ...valid,
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(account),
      }).FIREBASE_SERVICE_ACCOUNT_JSON,
    ).toBeDefined();
    expect(
      validateEnv({
        ...valid,
        FIREBASE_SERVICE_ACCOUNT_JSON: Buffer.from(
          JSON.stringify(account),
        ).toString('base64'),
      }).FIREBASE_SERVICE_ACCOUNT_JSON,
    ).toBeDefined();
    expect(() =>
      validateEnv({
        ...valid,
        FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"x"}',
      }),
    ).toThrow(/FIREBASE_SERVICE_ACCOUNT_JSON/);
    expect(() => validateEnv({ ...valid, RESEND_API_KEY: 're_123' })).toThrow(
      /EMAIL_FROM/,
    );
  });

  it('refuses dev auth in production', () => {
    expect(() =>
      validateEnv({
        ...valid,
        NODE_ENV: 'production',
        DEV_AUTH_ENABLED: 'true',
      }),
    ).toThrow(/DEV_AUTH_ENABLED/);
  });

  it('allows dev auth on staging only behind a secret, never on production', () => {
    const staging = {
      ...valid,
      NODE_ENV: 'production',
      DEPLOY_ENV: 'staging',
      DEV_AUTH_ENABLED: 'true',
    };
    expect(() => validateEnv(staging)).toThrow(/DEV_AUTH_SECRET/);
    expect(
      validateEnv({ ...staging, DEV_AUTH_SECRET: 's'.repeat(32) })
        .DEV_AUTH_ENABLED,
    ).toBe(true);
    expect(() =>
      validateEnv({
        ...valid,
        DEPLOY_ENV: 'production',
        DEV_AUTH_ENABLED: 'true',
        DEV_AUTH_SECRET: 's'.repeat(32),
      }),
    ).toThrow(/DEV_AUTH_ENABLED/);
  });

  it('rejects a short JWT secret and a wrong-size encryption key', () => {
    expect(() =>
      validateEnv({
        ...valid,
        JWT_ACCESS_SECRET: 'short',
        ENCRYPTION_KEY: 'AAAA',
      }),
    ).toThrow(/JWT_ACCESS_SECRET[\s\S]*ENCRYPTION_KEY/);
  });

  it('coerces numbers from strings', () => {
    expect(validateEnv({ ...valid, PORT: '8080' }).PORT).toBe(8080);
  });

  it('keeps our own openrouteservice off until it is switched on', () => {
    expect(validateEnv({ ...valid })).toMatchObject({
      OWN_ORS_ENABLED: false,
      OWN_ORS_BASE_URL: 'http://ors.railway.internal:8080',
      OWN_ORS_READY_MS: 500,
      OWN_ORS_TIMEOUT_MS: 4000,
      OWN_ORS_TOP_SPEED_KMH: 110,
    });
    expect(
      validateEnv({ ...valid, OWN_ORS_ENABLED: 'true' }).OWN_ORS_ENABLED,
    ).toBe(true);
    expect(() =>
      validateEnv({ ...valid, OWN_ORS_TOP_SPEED_KMH: '60' }),
    ).toThrow(/OWN_ORS_TOP_SPEED_KMH/);
  });
  it('needs at least one like for a place to rank by likes', () => {
    expect(
      validateEnv({ ...valid, APP_PLACE_RANK_MIN_HOT_COUNT: '3' })
        .APP_PLACE_RANK_MIN_HOT_COUNT,
    ).toBe(3);
    expect(() =>
      validateEnv({ ...valid, APP_PLACE_RANK_MIN_HOT_COUNT: '0' }),
    ).toThrow(EnvValidationError);
  });

  it('needs photo limits of at least one, defaulting to 5 and 200', () => {
    const env = validateEnv(valid);
    expect(env.APP_PHOTOS_PER_LOCATION).toBe(5);
    expect(env.APP_PRO_PHOTOS_PER_LOCATION).toBe(10);
    expect(env.APP_PHOTOS_PER_ACCOUNT).toBe(200);
    expect(env.APP_PRO_PHOTOS_PER_ACCOUNT).toBe(2000);
    expect(() =>
      validateEnv({ ...valid, APP_PHOTOS_PER_LOCATION: '0' }),
    ).toThrow(EnvValidationError);
  });

  it('rejects missing and malformed variables, naming them without values', () => {
    const secret = 'mysql://root:hunter2@db/prod';
    let error: unknown;
    try {
      validateEnv({ DATABASE_URL: secret, NODE_ENV: 'staging' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(EnvValidationError);
    const message = (error as Error).message;
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('REDIS_URL');
    expect(message).toContain('NODE_ENV');
    expect(message).not.toContain('hunter2');
  });
  it('requires photo storage settings together, with an account or endpoint', () => {
    expect(() => validateEnv({ ...valid, R2_BUCKET: 'photos' })).toThrow(
      EnvValidationError,
    );
    const storage = {
      R2_ACCESS_KEY_ID: 'key',
      R2_SECRET_ACCESS_KEY: 'secret',
      R2_BUCKET: 'photos',
    };
    expect(() => validateEnv({ ...valid, ...storage })).toThrow(
      /R2_ACCOUNT_ID/,
    );
    expect(
      validateEnv({
        ...valid,
        ...storage,
        R2_ENDPOINT: 'http://localhost:9000',
      }).R2_ENDPOINT,
    ).toBe('http://localhost:9000');
    expect(
      validateEnv({ ...valid, R2_ENDPOINT: '' }).R2_ENDPOINT,
    ).toBeUndefined();
  });
});
