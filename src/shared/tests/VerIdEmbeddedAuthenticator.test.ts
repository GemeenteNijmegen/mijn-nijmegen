import { logger } from '../Logger';
import { VerIdEmbeddedAuthenticator } from '../VerIdEmbeddedAuthenticator';

const VALID_BSN = '900222670';

function namedError(name: string, extra: object = {}) {
  return Object.assign(new Error(name), { name }, extra);
}

function setup(finishSession: jest.Mock, exists = false, scope?: string) {
  const client = {
    createSession: jest.fn().mockResolvedValue({ sessionContext: 'ctx', state: 'the-state' }),
    finishSession,
  } as any;
  const results = {
    save: jest.fn().mockResolvedValue(undefined),
    exists: jest.fn().mockResolvedValue(exists),
    claim: jest.fn().mockResolvedValue('pending'),
  } as any;
  return { client, results, authenticator: new VerIdEmbeddedAuthenticator({ client, results, scope }) };
}

const completed = (payload: object, format = 'openid') => jest.fn().mockResolvedValue({
  kind: 'completed', state: 's1', result: { format, payload, rawToken: 'jwt' },
});

describe('VerIdEmbeddedAuthenticator', () => {
  test('start requests the scope and returns sessionContext and state', async () => {
    const { client, authenticator } = setup(jest.fn());
    expect(await authenticator.start()).toEqual({ sessionContext: 'ctx', state: 'the-state' });
    expect(client.createSession).toHaveBeenCalledWith({ scope: 'openid nin' });
  });

  test('stores a completed result with the bsn', async () => {
    const { results, authenticator } = setup(completed({ nin: { identifier: VALID_BSN, identifier_type: 'NL_BSN' } }));
    expect(await authenticator.handleWebhook('body', { a: 'b' })).toEqual({ statusCode: 204 });
    expect(results.save).toHaveBeenCalledWith('s1', { status: 'completed', bsn: VALID_BSN });
  });

  test('reads testNin only when the scope asks for it', async () => {
    const payload = { testNin: { identifier: VALID_BSN, identifier_type: 'NL_BSN' } };
    const demo = setup(completed(payload), false, 'openid testNin');
    await demo.authenticator.handleWebhook('body', {});
    expect(demo.results.save).toHaveBeenCalledWith('s1', { status: 'completed', bsn: VALID_BSN });
    const prod = setup(completed(payload));
    await prod.authenticator.handleWebhook('body', {});
    expect(prod.results.save).toHaveBeenCalledWith('s1', { status: 'failed', reason: 'no_bsn' });
  });

  test('stores no_bsn for a wrong identifier type and answers 204', async () => {
    const { results, authenticator } = setup(completed({ nin: { identifier: VALID_BSN, identifier_type: 'OTHER' } }));
    expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 204 });
    expect(results.save).toHaveBeenCalledWith('s1', { status: 'failed', reason: 'no_bsn' });
  });

  test('stores wrong_format for a non openid token', async () => {
    const { results, authenticator } = setup(completed({}, 'unknown'));
    expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 204 });
    expect(results.save).toHaveBeenCalledWith('s1', { status: 'failed', reason: 'wrong_format' });
  });

  test('ignores unknown events', async () => {
    const { results, authenticator } = setup(jest.fn().mockResolvedValue({ kind: 'unknown', type: 'x', raw: {} }));
    expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 204 });
    expect(results.save).not.toHaveBeenCalled();
  });

  test.each(['InvalidAssertionError', 'AuthorizationResponseError'])('answers 401 on %s', async (name) => {
    const { results, authenticator } = setup(jest.fn().mockRejectedValue(namedError(name)));
    expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 401 });
    expect(results.save).not.toHaveBeenCalled();
  });

  test('answers 204 for a redelivery and keeps the stored result', async () => {
    const { results, authenticator } = setup(jest.fn().mockRejectedValue(namedError('SessionFinishError', { state: 's1' })), true);
    expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 204 });
    expect(results.exists).toHaveBeenCalledWith('s1');
    expect(results.save).not.toHaveBeenCalled();
  });

  test('answers 500 and stores nothing for an unknown state, so VerID retries', async () => {
    const { results, authenticator } = setup(jest.fn().mockRejectedValue(namedError('SessionFinishError', { state: 's2' })));
    expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 500 });
    expect(results.save).not.toHaveBeenCalled();
  });

  test('answers 500 and stores nothing when SessionFinishError has no state', async () => {
    const { results, authenticator } = setup(jest.fn().mockRejectedValue(namedError('SessionFinishError')));
    expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 500 });
    expect(results.exists).not.toHaveBeenCalled();
    expect(results.save).not.toHaveBeenCalled();
  });

  test('does not log the state from the cause message of a SessionFinishError', async () => {
    const cause = Object.assign(new Error('no code verifier found for state secret-state-123'), { name: 'NoVerifierError' });
    const { authenticator } = setup(jest.fn().mockRejectedValue(namedError('SessionFinishError', { state: 'secret-state-123', cause })));
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level => jest.spyOn(logger, level).mockImplementation(() => undefined));
    try {
      expect(await authenticator.handleWebhook('body', {})).toEqual({ statusCode: 500 });
      const logged = JSON.stringify(spies.flatMap(spy => spy.mock.calls));
      expect(logged).not.toContain('secret-state-123');
      expect(logged).toContain('NoVerifierError');
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  describe('logging', () => {
    const logged = (level: 'info' | 'warn' | 'error') => jest.spyOn(logger, level).mockImplementation(() => undefined);
    afterEach(() => jest.restoreAllMocks());

    test('a stored result is logged with its status, without bsn or state', async () => {
      const info = logged('info');
      const { authenticator } = setup(completed({ nin: { identifier: VALID_BSN, identifier_type: 'NL_BSN' } }));
      await authenticator.handleWebhook('body', {});
      expect(info.mock.calls).toEqual([['VerID webhook result stored', { provider: 'verid-embedded', status: 'completed' }]]);
    });

    test('an unusable BSN keeps the log text (no message field, it would overwrite it)', async () => {
      const info = logged('info');
      const warn = logged('warn');
      const { authenticator } = setup(completed({}));
      await authenticator.handleWebhook('body', {});
      expect(warn).toHaveBeenCalledWith('No usable BSN in VerID token', { provider: 'verid-embedded', reason: expect.stringContaining('No BSN') });
      expect(info).toHaveBeenCalledWith('VerID webhook result stored', { provider: 'verid-embedded', status: 'failed' });
    });

    test('a session that cannot be finished is an error, so the alarm counts it', async () => {
      const error = logged('error');
      const { authenticator } = setup(jest.fn().mockRejectedValue(namedError('SessionFinishError', { state: 's2', cause: namedError('TokenGrantError') })));
      await authenticator.handleWebhook('body', {});
      expect(error).toHaveBeenCalledWith(expect.any(String), { provider: 'verid-embedded', cause: 'TokenGrantError' });
    });
  });

  test('rethrows unexpected errors', async () => {
    const { authenticator } = setup(jest.fn().mockRejectedValue(new Error('boom')));
    await expect(authenticator.handleWebhook('body', {})).rejects.toThrow('boom');
  });

  test('claim delegates to the store', async () => {
    const { results, authenticator } = setup(jest.fn());
    expect(await authenticator.claim('s1')).toBe('pending');
    expect(results.claim).toHaveBeenCalledWith('s1');
  });
});
