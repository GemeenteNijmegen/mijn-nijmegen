import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  ApiGatewayV2Response,
  Response,
} from '@gemeentenijmegen/apigateway-http/lib/V2/Response';
import { Session } from '@gemeentenijmegen/session';
import * as loginTemplate from './templates/login.mustache';
import { logger } from '../../shared/Logger';
import { OpenIDConnect } from '../../shared/OpenIDConnect';
import { render } from '../../shared/render';
import { VerIdAuthenticator } from '../../shared/VerIdAuthenticator';

interface LoginRequestHandlerProps {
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

export interface RequestParams {
  cookies?: string;
  method?: string;
}

interface AuthMethod {
  methodName: string;
  methodNiceName: string;
}

interface AuthMethodGroup {
  groupName: string;
  authMethods: AuthMethod[];
}

export class LoginRequestHandler {
  private config: LoginRequestHandlerProps;

  constructor(props: LoginRequestHandlerProps) {
    this.config = props;
  }

  async handleRequest(
    params: RequestParams,
    dynamoDBClient: DynamoDBClient,
  ): Promise<ApiGatewayV2Response> {
    let session = new Session(params.cookies!, dynamoDBClient);
    await session.init();
    if (session.isLoggedIn() === true) {
      logger.debug('Already logged in, redirect to home');
      return Response.redirect('/');
    }

    if (params.method) {
      return this.setupAuthenticationRedirect(session, params.method);
    }

    const data = {
      title: 'Inloggen',
      authMethodGroups: this.authMethodGroups(),
    };

    let template = loginTemplate.default;
    const html = await render(data, template);
    return Response.html(html);
  }

  private idWalletEnabled() {
    return !!this.config.verIdAuthenticator;
  }

  private addAuthMethods(): AuthMethod[] {
    const authMethods = [];
    if (this.config?.digidScope) {
      authMethods.push(this.authMethodData('digid', 'DigiD'));
    }
    if (this.idWalletEnabled()) {
      authMethods.push(this.authMethodData('IDWallet', 'ID Wallet'));
    }
    if (this.config?.eHerkenningScope) {
      authMethods.push(this.authMethodData('eherkenning', 'eHerkenning'));
    }
    if (this.config?.useGemachtigd) {
      authMethods.push(this.authMethodData('walletGemachtigd', 'ID Wallet'));
      authMethods.push(this.authMethodData('digidMachtigen', 'DigiD machtigen'));
    }
    return authMethods;
  }

  /**
   * Splits the configured auth methods into audience columns for the login page:
   * one for logging in as yourself (DigiD, ID Wallet, eHerkenning), one for logging in on behalf of
   * someone else (to be implemented). Groups without any configured method are omitted.
   *
   * Later can be extended for fieldlab experiment for gemachtigde.
   */
  private authMethodGroups(): AuthMethodGroup[] {
    const methods = this.addAuthMethods();
    const methodsNamed = (names: string[]) =>
      methods.filter((method) => names.includes(method.methodName));
    const groups: AuthMethodGroup[] = [];
    const selfMethodNames = ['digid', 'IDWallet', 'eherkenning'];

    if (this.config?.useGemachtigd) {
      groups.push(
        { groupName: 'Voor mezelf', authMethods: methodsNamed(selfMethodNames) },
        { groupName: 'Namens iemand anders', authMethods: methodsNamed(['walletGemachtigd', 'digidMachtigen']) },
      );
    } else {
      groups.push({
        groupName: '', // No name for now
        authMethods: methodsNamed(selfMethodNames),
      });
    }

    return groups.filter((group) => group.authMethods.length > 0);
  }

  private authMethodData(name: string, niceName: string) {
    return {
      methodName: name,
      methodNiceName: niceName,
    };
  }

  private async setupAuthenticationRedirect(session: Session, method: string) {
    if (method === 'yivi') {
      // Former name of the IDWallet method: old links and login pages that are still open
      return Response.redirect('/login');
    }

    if (method === 'IDWallet' && !this.idWalletEnabled()) {
      // ID Wallet is switched off or VerID could not be set up, the user may still have the login page open: show the page again without it
      logger.warn('ID Wallet login requested but ID Wallet is disabled, back to login');
      return Response.redirect('/login');
    }

    const supportedMethod = this.addAuthMethods().find(
      (known) => known.methodName == method,
    );
    if (!supportedMethod) {
      throw Error('Authentication method is not suported!');
    }

    if (method === 'IDWallet' && this.config.verIdAuthenticator) {
      return this.setupVerIdRedirect(session, this.config.verIdAuthenticator);
    }

    const baseOidcScope = this.config.oidcScope;

    const state = this.config.oidc.generateState();
    await session.createSession({
      loggedin: { BOOL: false },
      state: { S: state },
      method: { S: method },
    });

    let loginUrl = undefined;
    switch (method) {
      case 'digid':
        loginUrl = await this.config.oidc.getLoginUrl(
          state,
          `${baseOidcScope} ${this.config.digidScope}`,
        );
        break;
      case 'eherkenning':
        loginUrl = await this.config.oidc.getLoginUrl(
          state,
          `${baseOidcScope} ${this.config.eHerkenningScope}`,
        );
        break;
      case 'walletGemachtigd':
        loginUrl = '/gemachtigd/login?method=IDWallet';
        break;
    }

    if (!loginUrl) {
      throw Error('Unsupported auth method.');
    }

    return Response.redirect(loginUrl.toString(), 302, session.getCookie({ sameSite: 'lax' }));
  }

  /**
   * ID Wallet via VerID: VerID generates the state itself (the PKCE verifier is stored under it).
   * If VerID cannot start a login, show the service unavailable error page: the other methods are not affected.
   */
  private async setupVerIdRedirect(session: Session, verId: VerIdAuthenticator) {
    let login;
    try {
      login = await verId.start();
    } catch (error) {
      logger.error('Starting a VerID login failed', { error });
      return Response.error(503);
    }
    await session.createSession({
      loggedin: { BOOL: false },
      state: { S: login.state },
      method: { S: 'IDWallet' },
      // The callback follows the provider that started the login, not its own configuration
      provider: { S: 'verid' },
    });
    return Response.redirect(login.url, 302, session.getCookie({ sameSite: 'lax' }));
  }
}
