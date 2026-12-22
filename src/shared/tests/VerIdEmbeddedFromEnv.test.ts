import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { jest } from '@jest/globals';
import { mockClient } from 'aws-sdk-client-mock';

// The SDK is loaded with a native dynamic import(), which jest only intercepts through
// unstable_mockModule (needs NODE_OPTIONS=--experimental-vm-modules, as in `npx projen test`).
const mockedClient = jest.fn();
const mockedCache = jest.fn();
const sdkLoaded = jest.fn();
jest.unstable_mockModule('@ver-id/embedded-node-client', () => {
  sdkLoaded();
  return {
    VeridEmbeddedAuthenticationClient: function (config: any) {
      mockedClient(config);
      return { createSession: jest.fn(), finishSession: jest.fn() };
    },
    DynamoDBCacheManager: function (config: any) {
      mockedCache(config);
      return {};
    },
  };
});

import { VerIdEmbeddedAuthenticator } from '../VerIdEmbeddedAuthenticator';
import { verIdEmbeddedAuthenticatorFromEnv } from '../VerIdEmbeddedFromEnv';

const secretsMock = mockClient(SecretsManagerClient);
const ORIGINAL_ENV = process.env;

beforeEach(() => {
  secretsMock.reset();
  secretsMock.on(GetSecretValueCommand).resolves({ SecretString: 'the-secret' });
  mockedClient.mockReset();
  mockedCache.mockReset();
  sdkLoaded.mockClear();
  jest.spyOn(console, 'error').mockImplementation(() => { });
  process.env = {
    ...ORIGINAL_ENV,
    USE_VERID_EMBEDDED: 'true',
    VERID_ISSUER_URI: 'https://verid.example.com',
    VERID_EMBEDDED_CLIENT_ID: 'flow-id',
    VERID_EMBEDDED_CLIENT_SECRET_ARN: 'arn:client-secret',
    VERID_EMBEDDED_WEBHOOK_SECRET_ARN: 'arn:webhook-secret',
    VERID_EMBEDDED_WEBHOOK_URL: 'https://mijn.example.com/verid/webhook',
    VERID_CACHE_TABLE: 'verid-cache',
    AWS_REGION: 'eu-west-1',
  };
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  jest.restoreAllMocks();
});

describe('verIdEmbeddedAuthenticatorFromEnv', () => {
  test.each(['false', undefined, 'True', ''])('returns nothing and reads no secret when USE_VERID_EMBEDDED is %s', async (flag) => {
    if (flag === undefined) {
      delete process.env.USE_VERID_EMBEDDED;
    } else {
      process.env.USE_VERID_EMBEDDED = flag;
    }
    expect(await verIdEmbeddedAuthenticatorFromEnv()).toBeUndefined();
    expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);
    expect(mockedClient).not.toHaveBeenCalled();
  });

  test('creates the authenticator from the environment and secrets', async () => {
    expect(await verIdEmbeddedAuthenticatorFromEnv()).toBeInstanceOf(VerIdEmbeddedAuthenticator);
    const config = mockedClient.mock.calls[0][0];
    expect(config).toMatchObject({
      issuerUri: 'https://verid.example.com',
      clientId: 'flow-id',
      clientSecret: 'the-secret',
      webhookUri: 'https://mijn.example.com/verid/webhook',
      webhookSecret: 'the-secret',
    });
    expect(config).not.toHaveProperty('redirectUri');
    expect(mockedCache.mock.calls[0][0]).toMatchObject({ tableName: 'verid-cache', options: { ttlSeconds: 600 } });
  });

  test('returns nothing when the scope has testNin and it is not allowed', async () => {
    process.env.VERID_SCOPE = 'openid testNin';
    expect(await verIdEmbeddedAuthenticatorFromEnv()).toBeUndefined();
    expect(mockedClient).not.toHaveBeenCalled();
  });

  test('allows testNin when VERID_ALLOW_TEST_NIN is true', async () => {
    process.env.VERID_SCOPE = 'openid testNin';
    process.env.VERID_ALLOW_TEST_NIN = 'true';
    expect(await verIdEmbeddedAuthenticatorFromEnv()).toBeInstanceOf(VerIdEmbeddedAuthenticator);
  });

  test('returns nothing when a secret lookup throws', async () => {
    secretsMock.on(GetSecretValueCommand).rejects(new Error('no access'));
    expect(await verIdEmbeddedAuthenticatorFromEnv()).toBeUndefined();
  });
});

describe('lazy import of the SDK', () => {
  // A fresh module registry per test, because the SDK factory only runs on the first load
  async function run() {
    jest.resetModules();
    const { verIdEmbeddedAuthenticatorFromEnv: fromEnv } = await import('../VerIdEmbeddedFromEnv');
    await fromEnv();
  }

  test('does not load the SDK when the flag is off', async () => {
    process.env.USE_VERID_EMBEDDED = 'false';
    await run();
    expect(sdkLoaded).not.toHaveBeenCalled();
  });

  test('does not load the SDK when testNin is not allowed', async () => {
    process.env.VERID_SCOPE = 'openid testNin';
    await run();
    expect(sdkLoaded).not.toHaveBeenCalled();
  });

  test('loads the SDK when the flag is on', async () => {
    await run();
    expect(sdkLoaded).toHaveBeenCalledTimes(1);
  });
});
