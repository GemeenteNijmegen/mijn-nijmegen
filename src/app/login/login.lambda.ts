import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  ApiGatewayV2Response,
  Response,
} from '@gemeentenijmegen/apigateway-http/lib/V2/Response';
import { AWS } from '@gemeentenijmegen/utils';
import { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { LoginRequestHandler, RequestParams } from './loginRequestHandler';
import { logger } from '../../shared/Logger';
import { OpenIDConnect } from '../../shared/OpenIDConnect';
import { VerIdAuthenticator } from '../../shared/VerIdAuthenticator';
import { VerIdEmbeddedAuthenticator } from '../../shared/VerIdEmbeddedAuthenticator';
import { verIdEmbeddedAuthenticatorFromEnv } from '../../shared/VerIdEmbeddedFromEnv';
import { verIdAuthenticatorFromEnv } from '../../shared/VerIdFromEnv';

const dynamoDBClient = new DynamoDBClient({ region: process.env.AWS_REGION });

let OIDC: OpenIDConnect | undefined = undefined;
let verIdAuthenticator: VerIdAuthenticator | undefined = undefined;
let verIdEmbeddedAuthenticator: VerIdEmbeddedAuthenticator | undefined = undefined;
async function initialize() {
  // Setup ODIC client
  OIDC = new OpenIDConnect({
    clientId: process.env.OIDC_CLIENT_ID!,
    redirectUrl: process.env.OIDC_REDIRECT_URL!,
    wellknown: process.env.OIDC_WELL_KNOWN!,
    clientSecret: await AWS.getSecret(process.env.OIDC_CLIENT_SECRET_ARN!),
  });

  if (!process.env.OIDC_SCOPE || !process.env.DIGID_SCOPE) {
    throw Error('No OIDC_SCOPE or DIGID_SCOPE env. param provided');
  }

  // Undefined when VerID is disabled or not set up, never fails the other login methods
  verIdAuthenticator = await verIdAuthenticatorFromEnv();
  verIdEmbeddedAuthenticator = await verIdEmbeddedAuthenticatorFromEnv();
}

const init = initialize();

function parseEvent(event: APIGatewayProxyEventV2): RequestParams {
  return {
    cookies: event?.cookies?.join(';'),
    method: event?.queryStringParameters?.method,
    route: event?.routeKey === 'POST /login/verid/session' ? 'veridSession' : 'page',
    origin: event?.headers?.origin,
  };
}

export async function handler(
  event: APIGatewayProxyEventV2,
  context?: Context,
): Promise<ApiGatewayV2Response> {
  context && logger.addContext(context);
  await init;

  const loginRequestHandler = new LoginRequestHandler({
    oidcScope: process.env.OIDC_SCOPE ?? '',
    digidScope: process.env.DIGID_SCOPE ?? '',
    eHerkenningScope: process.env.EHERKENNING_SCOPE ?? '',
    useGemachtigd: process.env.USE_GEMACHTIGD == 'true',
    verIdAuthenticator: verIdAuthenticator,
    verIdEmbeddedAuthenticator: verIdEmbeddedAuthenticator,
    verIdEmbeddedAllowedOrigins: (process.env.VERID_EMBEDDED_ALLOWED_ORIGINS ?? '').split(',').filter(Boolean),
    oidc: OIDC!,
  });

  try {
    const params = parseEvent(event);
    const response = await loginRequestHandler.handleRequest(
      params,
      dynamoDBClient,
    );
    return response;
  } catch (err) {
    logger.error('Error occurred while handling login request', { error: err });
    return Response.error(500);
  }
}
