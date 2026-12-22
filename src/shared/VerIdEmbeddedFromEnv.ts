import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { AWS } from '@gemeentenijmegen/utils';
import { logger } from './Logger';
import { Provider } from './Provider';
import { testNinBlocked } from './VerIdAuthenticator';
import { VerIdEmbeddedAuthenticator } from './VerIdEmbeddedAuthenticator';
import { VerIdEmbeddedResultStore } from './VerIdEmbeddedResultStore';

/**
 * Build the VerID embedded authenticator from the environment of the login, auth and webhook lambdas.
 *
 * Returns undefined when the flag (`USE_VERID_EMBEDDED`) is off or when the setup fails. A broken
 * embedded setup must never take down the other login methods.
 *
 * This is the only place that loads `@ver-id/embedded-node-client` at runtime, and only after the
 * flag and testNin checks, so the SDK never runs in environments where the flag is off.
 */
export async function verIdEmbeddedAuthenticatorFromEnv(): Promise<VerIdEmbeddedAuthenticator | undefined> {
  if (process.env.USE_VERID_EMBEDDED !== 'true') {
    return undefined;
  }
  if (testNinBlocked()) {
    logger.error('VerID scope testNin (demo wallets) is not allowed in this environment, VerID embedded login is not available', { provider: Provider.VerIdEmbedded });
    return undefined;
  }
  try {
    const { VeridEmbeddedAuthenticationClient, DynamoDBCacheManager } = await import('@ver-id/embedded-node-client');
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const client = new VeridEmbeddedAuthenticationClient({
      issuerUri: process.env.VERID_ISSUER_URI!,
      clientId: process.env.VERID_EMBEDDED_CLIENT_ID!,
      clientSecret: await AWS.getSecret(process.env.VERID_EMBEDDED_CLIENT_SECRET_ARN!),
      webhookUri: process.env.VERID_EMBEDDED_WEBHOOK_URL!,
      webhookSecret: await AWS.getSecret(process.env.VERID_EMBEDDED_WEBHOOK_SECRET_ARN!),
      // Keeps the PKCE verifier between the login and webhook lambda, unfinished logins expire after 10 minutes
      cacheManager: new DynamoDBCacheManager({
        client: documentClient,
        tableName: process.env.VERID_CACHE_TABLE!,
        options: { ttlSeconds: 600 },
      }),
    });
    const results = new VerIdEmbeddedResultStore({ client: documentClient, tableName: process.env.VERID_CACHE_TABLE!, ttlSeconds: 600 });
    logger.debug('VerID embedded authenticator ready', { provider: Provider.VerIdEmbedded, scope: process.env.VERID_SCOPE, issuerUri: process.env.VERID_ISSUER_URI, clientId: process.env.VERID_EMBEDDED_CLIENT_ID, webhookUrl: process.env.VERID_EMBEDDED_WEBHOOK_URL });
    return new VerIdEmbeddedAuthenticator({ client, results, scope: process.env.VERID_SCOPE });
  } catch (error) {
    logger.error('VerID embedded is enabled but could not be set up, embedded login is not available', { provider: Provider.VerIdEmbedded, error });
    return undefined;
  }
}
