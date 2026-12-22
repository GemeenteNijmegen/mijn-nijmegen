import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  ApiGatewayV2Response,
  Response,
} from '@gemeentenijmegen/apigateway-http/lib/V2/Response';
import { Session } from '@gemeentenijmegen/session';
import { LoginMethod, loginMethods, LoginMethodsProps } from './loginMethods';
import * as loginTemplate from './templates/login.mustache';
import { logger } from '../../shared/Logger';
import { LoginMethodName } from '../../shared/LoginMethodName';
import { Provider } from '../../shared/Provider';
import { render } from '../../shared/render';
import { VerIdEmbeddedAuthenticator } from '../../shared/VerIdEmbeddedAuthenticator';

export interface RequestParams {
  cookies?: string;
  method?: string;
  /** 'page' (default) is the login page, 'veridSession' starts an embedded VerID session */
  route?: 'page' | 'veridSession';
  /** Origin header of the request, checked for the veridSession route (CSRF) */
  origin?: string;
}

export interface LoginRequestHandlerProps extends LoginMethodsProps {
  /** Origins that may start an embedded VerID session (the portal domains) */
  verIdEmbeddedAllowedOrigins?: string[];
}

export class LoginRequestHandler {
  private readonly methods: LoginMethod[];
  private readonly verIdEmbeddedAuthenticator?: VerIdEmbeddedAuthenticator;

  private readonly allowedOrigins: string[];

  constructor(props: LoginRequestHandlerProps) {
    this.allowedOrigins = props.verIdEmbeddedAllowedOrigins ?? [];
    this.verIdEmbeddedAuthenticator = props.verIdEmbeddedAuthenticator;
    this.methods = loginMethods(props);
  }

  async handleRequest(
    params: RequestParams,
    dynamoDBClient: DynamoDBClient,
  ): Promise<ApiGatewayV2Response> {
    if (params.route === 'veridSession' && this.verIdEmbeddedAuthenticator && !this.originAllowed(params.origin)) {
      // A POST that changes state (it sets a session cookie): only the portal itself may do this
      logger.warn('Embedded VerID session requested from a disallowed origin', { provider: Provider.VerIdEmbedded });
      return Response.json({ error: 'forbidden' }, 403);
    }

    let session = new Session(params.cookies!, dynamoDBClient);
    await session.init();
    if (session.isLoggedIn() === true) {
      logger.debug('Already logged in, redirect to home');
      return params.route === 'veridSession' ? Response.json({ redirect: '/' }) : Response.redirect('/');
    }

    if (params.route === 'veridSession') {
      return this.startEmbeddedSession(session);
    }

    if (params.method) {
      return this.startLogin(session, params.method);
    }

    const authMethodGroups = this.authMethodGroups();
    const data = {
      title: 'Inloggen',
      authMethodGroups,
      embedded: this.methods.some((method) => method.embedded),
      showGroupNames: authMethodGroups.length > 1, // When there is only one group, the group name is not shown on the login page
    };

    let template = loginTemplate.default;
    const html = await render(data, template);
    return Response.html(html);
  }

  /**
   * Splits the login methods into audience columns for the login page: one for logging in as
   * yourself, one for logging in on behalf of someone else. Empty groups are omitted.
   */
  private authMethodGroups() {
    const group = (groupName: string, name: LoginMethod['group']) => ({
      groupName,
      authMethods: this.methods
        .filter((method) => method.group === name)
        .map((method) => ({ methodName: method.name, methodNiceName: method.label, embedded: method.embedded })),
    });

    return [
      group('Voor mezelf', 'self'),
      group('Namens iemand anders', 'onBehalf'),
    ].filter(({ authMethods }) => authMethods.length > 0);
  }

  private originAllowed(origin?: string) {
    return !!origin && this.allowedOrigins.includes(origin);
  }

  /**
   * Starts an embedded VerID session on click. The state is stored in the session; the browser
   * gets the sessionContext for the VerID loader (the SDK encodes the state inside it, so it is
   * not secret: the poll keys on the session cookie and the webhook is HMAC-signed).
   */
  private async startEmbeddedSession(session: Session) {
    if (!this.verIdEmbeddedAuthenticator) {
      return Response.json({ error: 'not_found' }, 404);
    }
    let started;
    try {
      started = await this.verIdEmbeddedAuthenticator.start();
    } catch (error) {
      logger.error('Starting an embedded VerID session failed', { provider: Provider.VerIdEmbedded, error });
      return Response.json({ error: 'unavailable' }, 503);
    }
    await session.createSession({
      loggedin: { BOOL: false },
      state: { S: started.state },
      method: { S: LoginMethodName.IDWallet },
      provider: { S: Provider.VerIdEmbedded },
    });
    return Response.json({ sessionContext: started.sessionContext }, 200, session.getCookie({ sameSite: 'lax' }));
  }

  private async startLogin(session: Session, name: string) {
    const method = this.methods.find((known) => known.name === name);
    if (!method) {
      // Switched off or renamed (e.g. yivi): the user may have an old link or a login page that is still open
      // The name is user input, so it is not logged: the error alarm counts every log line containing ERROR
      logger.warn('Unknown or disabled login method requested, back to login');
      return Response.redirect('/login');
    }
    if (!method.start && method.embedded) {
      // Embedded only: the redirect flow is not available, the login runs in the embedded card
      logger.warn('Redirect login requested for an embedded-only method, back to login');
      return Response.redirect('/login');
    }
    if (!method.start) {
      throw Error('Unsupported auth method.');
    }

    let login;
    try {
      login = await method.start();
    } catch (error) {
      // Show the service unavailable error page: the other methods may still work
      logger.error('Starting a login failed', { method: method.name, error });
      return Response.error(503);
    }

    await session.createSession({
      loggedin: { BOOL: false },
      state: { S: login.state },
      method: { S: method.name },
      ...(login.provider && { provider: { S: login.provider } }),
    });
    return Response.redirect(login.url, 302, session.getCookie({ sameSite: 'lax' }));
  }
}
