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
 * Keeps the outcome of an embedded login between the webhook lambda and the poll in the
 * auth lambda, keyed by the VerID state. A result is written once and claimed once.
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
   * Take the result for a state. Completed results can be claimed once; the record stays
   * (marked consumed) so a webhook redelivery still sees it.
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
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: this.key(state),
        // The BSN is not needed any more once claimed: drop it from the record in the same write
        UpdateExpression: 'SET consumed = :true REMOVE #result.bsn',
        ConditionExpression: 'attribute_not_exists(consumed)',
        ExpressionAttributeNames: { '#result': 'result' },
        ExpressionAttributeValues: { ':true': true },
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
