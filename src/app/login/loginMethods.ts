import { OpenIDConnect } from '../../shared/OpenIDConnect';
import { VerIdAuthenticator } from '../../shared/VerIdAuthenticator';

export interface LoginStart {
  /** Where to send the user to log in */
  url: string;
  /** Stored in the session and compared on the callback */
  state: string;
  /** The callback follows the provider that started the login, not its own configuration */
  provider?: string;
}

export interface LoginMethod {
  /** Used in /login?method=<name> and as the name of the logo */
  name: string;
  /** Shown on the button */
  label: string;
  /** Log in as yourself or on behalf of someone else */
  group: 'self' | 'onBehalf';
  /** Starts a login. Without it the button is shown, but logging in is not supported yet */
  start?: () => Promise<LoginStart>;
}

export interface LoginMethodsProps {
  /**
   * General oidcScope. Will be concatenated with `digidScope` or `eHerkenningScope`
   */
  oidcScope: string;

  /**
   * Scope param for digid. Concatenated with `oidcScope`
   */
  digidScope?: string;

  /**
   * Scope param for eherkenning. Concatenated with `oidcScope`. Setting this implies eherkenning is active
   */
  eHerkenningScope?: string;

  /**
   * Feature flag to indicate if we need to enable the gemachtigde functionality
   */
  useGemachtigd?: boolean;

  /**
   * When set (the VerID feature flag is on), the ID Wallet button is shown and logs in via VerID
   */
  verIdAuthenticator?: VerIdAuthenticator;

  /**
   * OpenIDConnect client
   */
  oidc: OpenIDConnect;
}

/**
 * The available login methods, in the order they are shown on the login page.
 * To add a method: add it here and add its logo to the static images.
 */
export function loginMethods(props: LoginMethodsProps): LoginMethod[] {
  const { oidc, oidcScope, digidScope, eHerkenningScope, verIdAuthenticator } = props;
  const methods: LoginMethod[] = [];

  if (digidScope) {
    methods.push({
      name: 'digid',
      label: 'DigiD',
      group: 'self',
      start: () => startOidc(oidc, `${oidcScope} ${digidScope}`),
    });
  }
  if (verIdAuthenticator) {
    methods.push({
      name: 'IDWallet',
      label: 'ID Wallet',
      group: 'self',
      // VerID generates the state itself (the PKCE verifier is stored under it)
      start: async () => ({ ...(await verIdAuthenticator.start()), provider: 'verid' }),
    });
  }
  if (eHerkenningScope) {
    methods.push({
      name: 'eherkenning',
      label: 'eHerkenning',
      group: 'self',
      start: () => startOidc(oidc, `${oidcScope} ${eHerkenningScope}`),
    });
  }
  if (props.useGemachtigd) {
    methods.push(
      {
        name: 'walletGemachtigd',
        label: 'ID Wallet',
        group: 'onBehalf',
        start: async () => ({ url: '/gemachtigd/login?method=IDWallet', state: oidc.generateState() }),
      },
      { name: 'digidMachtigen', label: 'DigiD machtigen', group: 'onBehalf' },
    );
  }
  return methods;
}

async function startOidc(oidc: OpenIDConnect, scope: string): Promise<LoginStart> {
  const state = oidc.generateState();
  return { state, url: await oidc.getLoginUrl(state, scope) };
}
