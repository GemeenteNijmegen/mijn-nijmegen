import type { OpenIdJwtPayload, VeridEmbeddedAuthenticationClient } from '@ver-id/embedded-node-client';
import { logger } from './Logger';
import { Provider } from './Provider';
import { bsnFromVerIdPayload, hasTestNin } from './VerIdAuthenticator';
import { VerIdEmbeddedResult, VerIdEmbeddedResultStore } from './VerIdEmbeddedResultStore';

export interface VerIdEmbeddedAuthenticatorProps {
  /**
   * The VerID embedded authentication client. Injected so tests do not need the network.
   * Only types are imported from the SDK here; `VerIdEmbeddedFromEnv` loads it at runtime.
   */
  client: Pick<VeridEmbeddedAuthenticationClient, 'createSession' | 'finishSession'>;
  results: VerIdEmbeddedResultStore;
  /** @default 'openid nin' */
  scope?: string;
}

/** On every log line, so embedded logins can be found in the login, webhook and auth lambdas */
const provider = Provider.VerIdEmbedded;

/** What the webhook lambda answers: 204 done (no retry), 401 not from VerID, 500 retry */
export type WebhookOutcome = { statusCode: 204 | 401 | 500 };

/**
 * VerID embedded login: the browser mounts the `sessionContext`, VerID calls our webhook
 * with the result, and the browser polls for it. The poll finds the state through the session cookie.
 */
export class VerIdEmbeddedAuthenticator {
  private readonly client: VerIdEmbeddedAuthenticatorProps['client'];
  private readonly results: VerIdEmbeddedResultStore;
  private readonly scope: string;
  private readonly ninClaim: 'nin' | 'testNin';

  constructor(props: VerIdEmbeddedAuthenticatorProps) {
    this.client = props.client;
    this.results = props.results;
    this.scope = props.scope ?? 'openid nin';
    // Read testNin (demo wallets) only when we asked for it, so production never falls back to it
    this.ninClaim = hasTestNin(this.scope) ? 'testNin' : 'nin';
  }

  /** Start a session. The sessionContext is for the browser and contains the state, so the state is not a secret. */
  async start(): Promise<{ sessionContext: unknown; state: string }> {
    logger.debug('Starting VerID embedded login', { provider });
    const { sessionContext, state } = await this.client.createSession({ scope: this.scope });
    return { sessionContext, state };
  }

  /** Verify a VerID webhook and store the outcome for the poll. */
  async handleWebhook(rawBody: string, headers: Record<string, string | undefined>): Promise<WebhookOutcome> {
    try {
      const outcome = await this.client.finishSession({ rawBody, headers });
      if (outcome.kind !== 'completed') {
        logger.info('Ignoring unknown VerID webhook event', { provider, type: outcome.type });
        return { statusCode: 204 };
      }
      const result = this.resultFrom(outcome.result);
      await this.results.save(outcome.state, result);
      logger.info('VerID webhook result stored', { provider, status: result.status });
      return { statusCode: 204 };
    } catch (error) {
      // Recognised by name so this file needs no runtime import of the SDK (lazy-import rule)
      const name = (error as Error)?.name;
      if (name === 'InvalidAssertionError' || name === 'AuthorizationResponseError') {
        logger.warn('VerID webhook rejected', { provider, reason: name });
        return { statusCode: 401 };
      }
      if (name === 'SessionFinishError') {
        const state = (error as { state?: string }).state;
        if (state && await this.results.exists(state)) {
          logger.info('VerID webhook redelivered, result already stored', { provider });
          return { statusCode: 204 };
        }
        // Only the cause's name: its message can contain the state
        // Store nothing: a transient failure must stay retryable (the SDK keeps the verifier cached)
        // Error, so the alarm goes off when every login fails (e.g. a wrong client secret)
        logger.error('VerID session could not be finished, asking VerID to retry', { provider, cause: (error as { cause?: Error }).cause?.name });
        return { statusCode: 500 };
      }
      throw error;
    }
  }

  /** Take the result for a state (see {@link VerIdEmbeddedResultStore.claim}). */
  claim(state: string): Promise<VerIdEmbeddedResult | 'pending'> {
    return this.results.claim(state);
  }

  private resultFrom(result: { format: string; payload: unknown }): VerIdEmbeddedResult {
    if (result.format !== 'openid') {
      logger.warn('Unexpected VerID token format', { provider, format: result.format });
      return { status: 'failed', reason: 'wrong_format' };
    }
    try {
      const bsn = bsnFromVerIdPayload(result.payload as OpenIdJwtPayload, this.ninClaim);
      return { status: 'completed', bsn: bsn.bsn };
    } catch (error) {
      logger.warn('No usable BSN in VerID token', { provider, reason: (error as Error).message });
      return { status: 'failed', reason: 'no_bsn' };
    }
  }
}
