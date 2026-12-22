import { ApiGatewayV2Response } from '@gemeentenijmegen/apigateway-http/lib/V2/Response';
import { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { logger } from '../../shared/Logger';
import { Provider } from '../../shared/Provider';
import { VerIdEmbeddedAuthenticator } from '../../shared/VerIdEmbeddedAuthenticator';
import { verIdEmbeddedAuthenticatorFromEnv } from '../../shared/VerIdEmbeddedFromEnv';

let verIdEmbeddedAuthenticator: VerIdEmbeddedAuthenticator | undefined = undefined;
async function initialize() {
  // Undefined when VerID embedded is disabled or not set up
  verIdEmbeddedAuthenticator = await verIdEmbeddedAuthenticatorFromEnv();
}

const init = initialize();

export async function handler(
  event: APIGatewayProxyEventV2,
  context?: Context,
): Promise<ApiGatewayV2Response> {
  context && logger.addContext(context);
  await init;

  if (!verIdEmbeddedAuthenticator) {
    return { statusCode: 404 };
  }

  try {
    // The HMAC is calculated over the raw body, so it must reach the SDK unchanged
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
      : event.body ?? '';
    const { statusCode } = await verIdEmbeddedAuthenticator.handleWebhook(rawBody, event.headers ?? {});
    return { statusCode };
  } catch (err) {
    // 500 makes VerID retry the webhook
    logger.error('Error occurred while handling VerID webhook', { provider: Provider.VerIdEmbedded, error: err });
    return { statusCode: 500 };
  }
}
