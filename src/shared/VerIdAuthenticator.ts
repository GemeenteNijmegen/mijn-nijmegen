import { Bsn } from '@gemeentenijmegen/utils';
import type { OpenIdJwtPayload, VeridAuthenticationClient } from '@ver-id/node-client';
import { logger } from './Logger';

export interface VerIdAuthenticatorProps {
  /**
   * The VerID authentication client (see `@ver-id/node-client`). Injected so tests
   * do not need the network. The client needs a cache store shared between lambdas,
   * because the login and the callback are handled by different invocations.
   */
  client: Pick<VeridAuthenticationClient, 'createSession' | 'finishSession'>;

  /**
   * Scopes requested from VerID, per environment (dev uses test wallets).
   * `nin` makes the wallet disclose the national identification number (BSN) as `nin.identifier`,
   * `testNin` (demo wallets) discloses it as `testNin.identifier` instead.
   * @default 'openid nin'
   */
  scope?: string;
}

/** True when the scope asks for the demo identifier (testNin) demo wallets */
export function hasTestNin(scope: string): boolean {
  return scope.split(/\s+/).includes('testNin');
}

/**
 * True when the configured scope asks for demo wallets where they are not allowed (production).
 * Demo wallets let anyone pick a BSN, so both VerID flows must refuse to start then.
 */
export function testNinBlocked(): boolean {
  return hasTestNin(process.env.VERID_SCOPE ?? '') && process.env.VERID_ALLOW_TEST_NIN !== 'true';
}

/** The SDK payload type does not know the testNin claim (same shape as nin) */
type VerIdPayload = OpenIdJwtPayload & { testNin?: OpenIdJwtPayload['nin'] };

/**
 * Read the BSN from a verified VerID token payload (shared by the redirect and embedded login).
 * Throws when the token has no usable BSN in the given claim.
 */
export function bsnFromVerIdPayload(payload: OpenIdJwtPayload, ninClaim: 'nin' | 'testNin'): Bsn {
  const nin = (payload as VerIdPayload)[ninClaim];
  if (nin?.identifier_type !== 'NL_BSN' || !nin.identifier) {
    throw Error(`No BSN (${ninClaim} of type NL_BSN) in VerID token`);
  }
  return new Bsn(nin.identifier);
}

/**
 * Thin wrapper around the VerID OAuth (code + PKCE) client for the login and
 * callback steps of Mijn Nijmegen. Persons (BSN) only.
 */
export class VerIdAuthenticator {
  private readonly client: VerIdAuthenticatorProps['client'];
  private readonly scope: string;
  private readonly ninClaim: 'nin' | 'testNin';

  constructor(props: VerIdAuthenticatorProps) {
    this.client = props.client;
    this.scope = props.scope ?? 'openid nin';
    // Read testNin (demo wallets) only when we asked for it, so production never falls back to it
    this.ninClaim = hasTestNin(this.scope) ? 'testNin' : 'nin';
  }

  /**
   * Start a login. The returned state must be stored in the user's session and
   * compared on the callback.
   */
  async start(): Promise<{ url: string; state: string }> {
    logger.debug('Starting VerID login');
    const { url, state } = await this.client.createSession({ scope: this.scope });
    return { url, state };
  }

  /**
   * Finish a login: verify the callback belongs to this browser session, exchange the
   * code and return the BSN the wallet disclosed.
   *
   * @param callbackUrl the full callback url (with code and state)
   * @param expectedState the state stored in the session when the login was started
   */
  async finish(callbackUrl: URL, expectedState: string | undefined): Promise<Bsn> {
    logger.debug('Finishing VerID login');
    if (!expectedState || callbackUrl.searchParams.get('state') !== expectedState) {
      throw Error('VerID callback state does not match the state of this session');
    }

    const result = await this.client.finishSession({ callbackUrl });
    if (result.format !== 'openid') {
      throw Error(`Unexpected VerID token format: ${result.format}`);
    }

    return bsnFromVerIdPayload(result.payload, this.ninClaim);
  }
}
