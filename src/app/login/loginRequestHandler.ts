import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  ApiGatewayV2Response,
  Response,
} from '@gemeentenijmegen/apigateway-http/lib/V2/Response';
import { Session } from '@gemeentenijmegen/session';
import { LoginMethod, loginMethods, LoginMethodsProps } from './loginMethods';
import * as loginTemplate from './templates/login.mustache';
import { logger } from '../../shared/Logger';
import { render } from '../../shared/render';

export interface RequestParams {
  cookies?: string;
  method?: string;
}

export class LoginRequestHandler {
  private readonly methods: LoginMethod[];

  constructor(props: LoginMethodsProps) {
    this.methods = loginMethods(props);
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
      return this.startLogin(session, params.method);
    }

    const authMethodGroups = this.authMethodGroups();
    const data = {
      title: 'Inloggen',
      authMethodGroups,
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
        .map((method) => ({ methodName: method.name, methodNiceName: method.label })),
    });

    return [
      group('Voor mezelf', 'self'),
      group('Namens iemand anders', 'onBehalf'),
    ].filter(({ authMethods }) => authMethods.length > 0);
  }

  private async startLogin(session: Session, name: string) {
    const method = this.methods.find((known) => known.name === name);
    if (!method) {
      // Switched off or renamed (e.g. yivi): the user may have an old link or a login page that is still open
      // The name is user input, so it is not logged: the error alarm counts every log line containing ERROR
      logger.warn('Unknown or disabled login method requested, back to login');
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
