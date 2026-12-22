import process from 'process';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ApiGatewayV2Response, Response } from '@gemeentenijmegen/apigateway-http/lib/V2/Response';
import { AWS, environmentVariables } from '@gemeentenijmegen/utils';
import { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { AuthRequestHandler } from './AuthRequestHandler';
import { ApiClient as ApiClientV2 } from '../../shared/ApiClient';
import { HaalCentraalApi } from '../../shared/HaalCentraalApi';
import { logger } from '../../shared/Logger';
import { OpenIDConnect } from '../../shared/OpenIDConnect';
import { OpenKlantApi } from '../../shared/OpenKlantApi';
import { VerIdAuthenticator } from '../../shared/VerIdAuthenticator';
import { VerIdEmbeddedAuthenticator } from '../../shared/VerIdEmbeddedAuthenticator';
import { verIdEmbeddedAuthenticatorFromEnv } from '../../shared/VerIdEmbeddedFromEnv';
import { verIdAuthenticatorFromEnv } from '../../shared/VerIdFromEnv';

const dynamoDBClient = new DynamoDBClient({ region: process.env.AWS_REGION });

let OIDC: OpenIDConnect | undefined = undefined;
let haalCentraalApi: HaalCentraalApi | undefined = undefined;
let openKlantApi: OpenKlantApi | undefined = undefined;
let verIdAuthenticator: VerIdAuthenticator | undefined = undefined;
let verIdEmbeddedAuthenticator: VerIdEmbeddedAuthenticator | undefined = undefined;

async function init() {
  const haalCentraalValues = environmentVariables([
    'HAAL_CENTRAAL_CERT_SSM',
    'HAAL_CENTRAAL_PRIVATE_KEY_ARN',
    'HAAL_CENTRAAL_API_KEY_ARN',
    'HAAL_CENTRAAL_BASE_URL',
  ]);
  const haalCentraalApiClient = new ApiClientV2({
    mtls: {
      cert: haalCentraalValues.HAAL_CENTRAAL_CERT_SSM,
      keyArn: haalCentraalValues.HAAL_CENTRAAL_PRIVATE_KEY_ARN,
    },
    apikey: {
      header: 'X-API-KEY',
      keyArn: haalCentraalValues.HAAL_CENTRAAL_API_KEY_ARN,
    },
  });
  haalCentraalApi = new HaalCentraalApi({
    apiclient: haalCentraalApiClient,
    baseUrl: haalCentraalValues.HAAL_CENTRAAL_BASE_URL,

  });

  if (process.env.CONTACTGEGEVENS_LIVE === 'True') {
    const openKlantValues = environmentVariables([
      'OPENKLANT_API_KEY_ARN',
      'OPENKLANT_API_ENDPOINT',
    ]);
    const openKlantApiClient = new ApiClientV2({
      apikey: {
        header: 'Authorization',
        prefix: 'Token',
        keyArn: openKlantValues.OPENKLANT_API_KEY_ARN,
      },
    });
    const openKlantEndpoint = await AWS.getParameter(openKlantValues.OPENKLANT_API_ENDPOINT);
    openKlantApi = new OpenKlantApi({
      apiclient: openKlantApiClient,
      baseUrl: openKlantEndpoint,
    });
  }

  OIDC = new OpenIDConnect({
    clientId: process.env.OIDC_CLIENT_ID!,
    redirectUrl: process.env.OIDC_REDIRECT_URL!,
    wellknown: process.env.OIDC_WELL_KNOWN!,
    clientSecret: await AWS.getSecret(process.env.OIDC_CLIENT_SECRET_ARN!),
  });

  // Undefined when VerID is disabled or not set up, never fails the other login methods
  verIdAuthenticator = await verIdAuthenticatorFromEnv();
  verIdEmbeddedAuthenticator = await verIdEmbeddedAuthenticatorFromEnv();
}

const initaliation = init();

function parseEvent(event: APIGatewayProxyEventV2) {
  const url = `${process.env.OIDC_REDIRECT_URL}${event.rawPath}?${event.rawQueryString}`;
  return {
    fullUrl: new URL(url),
    cookies: event?.cookies?.join(';') ?? '',
    error: event?.queryStringParameters?.error,
  };
}

export async function handler(event: APIGatewayProxyEventV2, context?: Context): Promise<ApiGatewayV2Response> {
  context && logger.addContext(context);
  await initaliation;

  if (!OIDC || !haalCentraalApi) {
    throw Error('Failed to initalize properly');
  }

  try {
    const params = parseEvent(event);
    const requestHandler = new AuthRequestHandler({
      cookies: params.cookies,
      fullUrl: params.fullUrl,
      queryStringParamError: params.error,
      dynamoDBClient,
      OpenIdConnect: OIDC!,
      digidScope: process.env.DIGID_SCOPE ?? '',
      eherkenningScope: process.env.EHERKENNING_SCOPE ?? '',
      haalCentraalApi: haalCentraalApi,
      openKlantApi: openKlantApi,
      verIdAuthenticator: verIdAuthenticator,
      verIdEmbeddedAuthenticator: verIdEmbeddedAuthenticator,
      contactgegevensLive: process.env.CONTACTGEGEVENS_LIVE === 'True',
    });
    if (event.routeKey === 'GET /login/verid/status') {
      return await requestHandler.handleVerIdEmbeddedStatus();
    }
    return await requestHandler.handleRequest();
  } catch (err) {
    logger.error('Error occurred while handling auth request', { error: err });
    return Response.error(500);
  }
}
