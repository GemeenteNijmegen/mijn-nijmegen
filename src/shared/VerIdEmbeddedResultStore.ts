import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

/** What the webhook found out about an embedded login, kept until the browser polls for it */
export type VerIdEmbeddedResult = { status: 'completed'; bsn: string } | { status: 'failed'; reason: string };

export interface VerIdEmbeddedResultStoreProps {
  /** Document client for the table shared with the VerID cache (partition key `pk`) */
  client: DynamoDBDocumentClient;
  tableName: string;
  /** Results expire after this many seconds (DynamoDB TTL on `ttl`) @default 600 */
  ttlSeconds?: number;
}

/**
 * How long a claimed result can be claimed again. When the response to the poll is lost (e.g. switching
 * back from the wallet app) the browser polls again with its old cookie, and must still be logged in.
 */
const RECLAIM_SECONDS = 60;

/**
 * Keeps the outcome of an embedded login between the webhook lambda and the poll in the
 * auth lambda, keyed by the VerID state. A result is written once and can be claimed for a short time.
 */
export class VerIdEmbeddedResultStore {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;
  private readonly ttlSeconds: number;

  constructor(props: VerIdEmbeddedResultStoreProps) {
    this.client = props.client;
    this.tableName = props.tableName;
    this.ttlSeconds = props.ttlSeconds ?? 600;
  }

  private key(state: string) {
    return { pk: `embedded-result#${state}` };
  }

  /** Store a result, never overwriting an existing one (a webhook redelivery must not change it) */
  async save(state: string, result: VerIdEmbeddedResult): Promise<void> {
    try {
      await this.client.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          ...this.key(state),
          result,
          ttl: Math.floor(Date.now() / 1000) + this.ttlSeconds,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
    } catch (error) {
      if (!isConditionalCheckFailed(error)) {
        throw error;
      }
    }
  }

  async exists(state: string): Promise<boolean> {
    const response = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: this.key(state),
      ConsistentRead: true,
    }));
    return !isMissing(response.Item);
  }

  /**
   * Take the result for a state. A completed result can be claimed until {@link RECLAIM_SECONDS} after
   * the first claim. Only the browser with the session cookie of this login gets here, so a repeated claim
   * is the same browser. The record stays until its ttl so a webhook redelivery still sees it.
   */
  async claim(state: string): Promise<VerIdEmbeddedResult | 'pending'> {
    const response = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: this.key(state),
      ConsistentRead: true,
    }));
    const result = isMissing(response.Item) ? undefined : response.Item!.result as VerIdEmbeddedResult;
    if (!result) {
      return 'pending';
    }
    if (result.status === 'failed') {
      return result;
    }
    const now = Math.floor(Date.now() / 1000);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: this.key(state),
        // Keep the time of the first claim: claiming again does not extend the window
        UpdateExpression: 'SET claimedAt = if_not_exists(claimedAt, :now)',
        ConditionExpression: 'attribute_not_exists(claimedAt) OR claimedAt > :oldest',
        ExpressionAttributeValues: { ':now': now, ':oldest': now - RECLAIM_SECONDS },
      }));
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return { status: 'failed', reason: 'already_used' };
      }
      throw error;
    }
    return result;
  }
}

/** DynamoDB TTL deletion is lazy, so expiry is enforced on read */
function isMissing(item: Record<string, any> | undefined): boolean {
  return !item || (typeof item.ttl === 'number' && item.ttl <= Math.floor(Date.now() / 1000));
}

function isConditionalCheckFailed(error: unknown): boolean {
  return error instanceof ConditionalCheckFailedException || (error as Error)?.name === 'ConditionalCheckFailedException';
}
