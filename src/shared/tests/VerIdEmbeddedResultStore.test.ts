import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { VerIdEmbeddedResultStore } from '../VerIdEmbeddedResultStore';

const ddbMock = mockClient(DynamoDBDocumentClient);
const conditionFailed = () => new ConditionalCheckFailedException({ message: 'exists', $metadata: {} });

function store() {
  return new VerIdEmbeddedResultStore({ client: DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'eu-west-1' })), tableName: 'cache' });
}

beforeEach(() => ddbMock.reset());

describe('VerIdEmbeddedResultStore', () => {
  test('save writes a conditional item with a ttl', async () => {
    ddbMock.on(PutCommand).resolves({});
    await store().save('s1', { status: 'completed', bsn: '900222670' });
    const input = ddbMock.commandCalls(PutCommand)[0].args[0].input;
    expect(input.TableName).toBe('cache');
    expect(input.Item).toMatchObject({ pk: 'embedded-result#s1', result: { status: 'completed', bsn: '900222670' } });
    expect(input.Item!.ttl).toBeGreaterThan(Date.now() / 1000);
    expect(input.ConditionExpression).toBe('attribute_not_exists(pk)');
  });

  test('save does not throw when a result already exists', async () => {
    ddbMock.on(PutCommand).rejects(conditionFailed());
    await expect(store().save('s1', { status: 'failed', reason: 'x' })).resolves.toBeUndefined();
  });

  test('save rethrows other errors', async () => {
    ddbMock.on(PutCommand).rejects(new Error('boom'));
    await expect(store().save('s1', { status: 'failed', reason: 'x' })).rejects.toThrow('boom');
  });

  test('exists reflects the item', async () => {
    ddbMock.on(GetCommand).resolvesOnce({}).resolvesOnce({ Item: { pk: 'embedded-result#s1' } });
    expect(await store().exists('s1')).toBe(false);
    expect(await store().exists('s1')).toBe(true);
  });

  test('claim is pending for a missing item', async () => {
    ddbMock.on(GetCommand).resolves({});
    expect(await store().claim('s1')).toBe('pending');
  });

  test('claim returns a failed result as is, without consuming it', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { result: { status: 'failed', reason: 'no_bsn' } } });
    expect(await store().claim('s1')).toEqual({ status: 'failed', reason: 'no_bsn' });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test('claim can be repeated shortly after the first one (lost response), not later', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { result: { status: 'completed', bsn: '900222670' } } });
    ddbMock.on(UpdateCommand).resolvesOnce({}).resolvesOnce({}).rejects(conditionFailed());
    expect(await store().claim('s1')).toEqual({ status: 'completed', bsn: '900222670' });
    expect(await store().claim('s1')).toEqual({ status: 'completed', bsn: '900222670' });
    expect(await store().claim('s1')).toEqual({ status: 'failed', reason: 'already_used' });
    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toBe('SET claimedAt = if_not_exists(claimedAt, :now)');
    expect(input.ConditionExpression).toBe('attribute_not_exists(claimedAt) OR claimedAt > :oldest');
    const values = input.ExpressionAttributeValues!;
    expect(values[':now'] - values[':oldest']).toBe(60);
  });

  test('an expired item counts as missing', async () => {
    const expired = { Item: { pk: 'embedded-result#s1', result: { status: 'completed', bsn: '900222670' }, ttl: Math.floor(Date.now() / 1000) - 1 } };
    ddbMock.on(GetCommand).resolves(expired);
    expect(await store().exists('s1')).toBe(false);
    expect(await store().claim('s1')).toBe('pending');
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});
