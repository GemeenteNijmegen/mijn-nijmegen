import { APIGatewayProxyEventV2 } from 'aws-lambda';

const handleWebhook = jest.fn();
const fromEnv = jest.fn();
jest.mock('../../../shared/VerIdEmbeddedFromEnv', () => ({
  verIdEmbeddedAuthenticatorFromEnv: fromEnv,
}));

function event(overrides: Partial<APIGatewayProxyEventV2> = {}): APIGatewayProxyEventV2 {
  return {
    headers: { 'x-signature': 'abc' },
    body: '{"a":1}',
    isBase64Encoded: false,
    ...overrides,
  } as unknown as APIGatewayProxyEventV2;
}

async function load() {
  jest.resetModules();
  return (await import('../veridWebhook.lambda')).handler;
}

describe('VerID webhook lambda', () => {
  beforeEach(() => {
    handleWebhook.mockReset().mockResolvedValue({ statusCode: 204 });
    fromEnv.mockReset().mockResolvedValue({ handleWebhook });
  });

  test('passes raw body and headers unchanged', async () => {
    const handler = await load();
    await handler(event());
    expect(handleWebhook).toHaveBeenCalledWith('{"a":1}', { 'x-signature': 'abc' });
  });

  test('decodes base64 body', async () => {
    const handler = await load();
    await handler(event({ body: Buffer.from('{"a":"é"}', 'utf8').toString('base64'), isBase64Encoded: true }));
    expect(handleWebhook).toHaveBeenCalledWith('{"a":"é"}', expect.anything());
  });

  test.each([204, 401, 500])('returns status %s from authenticator', async (statusCode) => {
    handleWebhook.mockResolvedValue({ statusCode });
    const handler = await load();
    const res = await handler(event());
    expect(res.statusCode).toBe(statusCode);
    expect(res.body).toBeUndefined();
  });

  test('returns 404 when authenticator is undefined', async () => {
    fromEnv.mockResolvedValue(undefined);
    const handler = await load();
    const res = await handler(event());
    expect(res.statusCode).toBe(404);
    expect(res.body).toBeFalsy();
  });

  test('returns 500 on unexpected error', async () => {
    handleWebhook.mockRejectedValue(new Error('boom'));
    const handler = await load();
    const res = await handler(event());
    expect(res.statusCode).toBe(500);
  });
});
