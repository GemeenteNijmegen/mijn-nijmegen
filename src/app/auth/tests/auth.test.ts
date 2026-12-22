import { randomUUID } from 'crypto';
import { DynamoDBClient, GetItemCommand, GetItemCommandOutput, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { GetSecretValueCommand, GetSecretValueCommandOutput, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { Bsn } from '@gemeentenijmegen/utils';
import { mockClient } from 'aws-sdk-client-mock';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { ApiClient } from '../../../shared/ApiClient';
import { HaalCentraalApi } from '../../../shared/HaalCentraalApi';
import { LoginMethodName } from '../../../shared/LoginMethodName';
import { Provider } from '../../../shared/Provider';
import { AuthRequestHandler, AuthRequestHandlerProps } from '../AuthRequestHandler';

// Package import openid-client does not work to module stuff.
interface IDToken {
  aud: string;
  exp: number;
  iat: number;
  iss: string;
  sub: string;
  [key: string]: any;
}

const scopesAndAttributes = {
  digidScope: 'idp_scoping:digid',
  eherkenningScope: 'idp_scoping:eherkenning',
};

function mockedOidcClient(authorized = true) {
  const oidc: any = {};
  oidc.generateState = jest.fn().mockReturnValue(randomUUID());
  if (authorized) {
    oidc.authorize = jest.fn().mockResolvedValue({
      claims: { sub: '900222670' },
      scopes: ['openid', 'idp_scoping:digid'],
    });
  } else {
    oidc.authorize = jest.fn().mockRejectedValue(new Error('Mocked error'));
  }
  return oidc;
}

const axiosMock = new MockAdapter(axios);
beforeAll(() => {

  if (process.env.VERBOSETESTS != 'True') {
    // global.console.error = jest.fn();
    // global.console.time = jest.fn();
    // global.console.log = jest.fn();
  }

  // Set env variables
  process.env.SESSION_TABLE = 'mijnuitkering-sessions';
  process.env.AUTH_URL_BASE = 'https://authenticatie-accp.nijmegen.nl';
  process.env.APPLICATION_URL_BASE = 'https://testing.example.com/';
  process.env.CLIENT_SECRET_ARN = '123';
  process.env.OIDC_CLIENT_ID = '1234';
  process.env.OIDC_SCOPE = 'openid';
  process.env.BRP_API_URL = 'https://example.com/brpapi';

  const output: GetSecretValueCommandOutput = {
    $metadata: {},
    SecretString: 'ditiseennepgeheim',
  };
  secretsMock.on(GetSecretValueCommand).resolves(output);

});

const ddbMock = mockClient(DynamoDBClient);
const secretsMock = mockClient(SecretsManagerClient);
const apiClient = new ApiClient({});
const OIDC = mockedOidcClient(true);
const sessionId = '12345';

beforeEach(() => {
  ddbMock.reset();
  axiosMock.reset();
  axiosMock.onPost(process.env.BRP_API_URL).reply(200, {
    Persoon: {
      BSN: {
        BSN: '900222670',
      },
      Persoonsgegevens: {
        Voorletters: 'A.',
        Voornamen: 'Arnoud',
        Voorvoegsel: 'de',
        Geslachtsnaam: 'Smit',
        Achternaam: 'de Smit',
        Naam: 'A. de Smit',
      },
    },
  });
});

function setupSessionResponse(loggedin: boolean) {
  const getItemOutput: Partial<GetItemCommandOutput> = {
    Item: {
      data: {
        M: {
          loggedin: { BOOL: loggedin },
          bsn: { S: '12345678' },
          state: { S: '12345' },
        },
      },
    },
  };
  ddbMock.on(GetItemCommand).resolves(getItemOutput);
}

function setupSession(method: LoginMethodName, provider?: Provider) {
  ddbMock.on(GetItemCommand).resolves({
    Item: { data: { M: { loggedin: { BOOL: false }, state: { S: 'verid-state' }, method: { S: method }, ...(provider && { provider: { S: provider } }) } } },
  });
}

function handlerWith(verIdAuthenticator: any, oidc = mockedOidcClient(true)) {
  return new AuthRequestHandler({
    cookies: `session=${sessionId}`,
    fullUrl: new URL('https://localhost/auth?state=verid-state&code=abcdef'),
    dynamoDBClient: new DynamoDBClient({ region: 'eu-west-1' }),
    haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
    OpenIdConnect: oidc,
    verIdAuthenticator,
    ...scopesAndAttributes,
  });
}

describe('ID Wallet logins via VerID', () => {
  test('a session started with VerID is finished by VerID instead of Signicat and creates a person session', async () => {
    setupSession('IDWallet', 'verid');
    const oidc = mockedOidcClient(true);
    const verId = { finish: jest.fn().mockResolvedValue(new Bsn('900222670')) };
    const result = await handlerWith(verId, oidc).handleRequest();
    expect(verId.finish).toHaveBeenCalledWith(new URL('https://localhost/auth?state=verid-state&code=abcdef'), 'verid-state');
    expect(oidc.authorize).not.toHaveBeenCalled();
    expect(result.headers?.Location).toBe('/');
    const stored = JSON.stringify(ddbMock.commandCalls(PutItemCommand).map(call => call.args[0].input));
    expect(stored).toContain('900222670');
    expect(stored).toContain('person');
  });

  test('a failing VerID login redirects to login without creating a session', async () => {
    setupSession('IDWallet', 'verid');
    const verId = { finish: jest.fn().mockRejectedValue(new Error('state mismatch')) };
    const result = await handlerWith(verId).handleRequest();
    expect(result.headers?.Location).toBe('/login');
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  test('a session started with VerID is not sent to Signicat when VerID is not available in this lambda', async () => {
    setupSession('IDWallet', 'verid');
    const oidc = mockedOidcClient(true);
    const result = await handlerWith(undefined, oidc).handleRequest();
    expect(result.headers?.Location).toBe('/login');
    expect(oidc.authorize).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  test('a digid session started with Signicat stays with Signicat when VerID is configured', async () => {
    setupSession('digid');
    const oidc = mockedOidcClient(true);
    const verId = { finish: jest.fn() };
    await handlerWith(verId, oidc).handleRequest();
    expect(verId.finish).not.toHaveBeenCalled();
    expect(oidc.authorize).toHaveBeenCalled();
  });
});

describe('VerID embedded status endpoint', () => {
  function statusHandler(claim: jest.Mock | undefined) {
    return new AuthRequestHandler({
      cookies: `session=${sessionId}`,
      fullUrl: new URL('https://localhost/login/verid/status'),
      dynamoDBClient: new DynamoDBClient({ region: 'eu-west-1' }),
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: mockedOidcClient(true),
      verIdEmbeddedAuthenticator: claim ? { claim } as any : undefined,
      ...scopesAndAttributes,
    });
  }

  test('no session gives failed without claiming', async () => {
    const claim = jest.fn();
    const handler = statusHandler(claim);
    (handler as any).config.cookies = '';
    const result = await handler.handleVerIdEmbeddedStatus();
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body!)).toEqual({ status: 'failed' });
    expect(claim).not.toHaveBeenCalled();
  });

  test('a session of another provider gives failed without claiming', async () => {
    setupSession('IDWallet', 'verid');
    const claim = jest.fn();
    const result = await statusHandler(claim).handleVerIdEmbeddedStatus();
    expect(JSON.parse(result.body!)).toEqual({ status: 'failed' });
    expect(claim).not.toHaveBeenCalled();
  });

  test('pending gives pending and no session write', async () => {
    setupSession('IDWallet', 'verid-embedded');
    const claim = jest.fn().mockResolvedValue('pending');
    const result = await statusHandler(claim).handleVerIdEmbeddedStatus();
    expect(claim).toHaveBeenCalledWith('verid-state');
    expect(JSON.parse(result.body!)).toEqual({ status: 'pending' });
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  test('completed logs in and returns redirect with cookie', async () => {
    setupSession('IDWallet', 'verid-embedded');
    const claim = jest.fn().mockResolvedValue({ status: 'completed', bsn: '900222670' });
    const result = await statusHandler(claim).handleVerIdEmbeddedStatus();
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body!)).toEqual({ status: 'completed', redirect: '/' });
    expect(result.cookies).toContainEqual(expect.stringContaining('session='));
    const puts = ddbMock.commandCalls(PutItemCommand).map(c => c.args[0].input as any);
    const data = puts.map(p => p.Item?.data?.M).find(d => d?.loggedin);
    expect(data.loggedin.BOOL).toBe(true);
    expect(data.identifier.S).toBe('900222670');
  });

  test('an already logged-in session gives completed without claiming', async () => {
    setupSessionResponse(true);
    const claim = jest.fn();
    const result = await statusHandler(claim).handleVerIdEmbeddedStatus();
    expect(JSON.parse(result.body!)).toEqual({ status: 'completed', redirect: '/' });
    expect(claim).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  test('an already used result gives failed and no logged-in session', async () => {
    setupSession('IDWallet', 'verid-embedded');
    const claim = jest.fn().mockResolvedValue({ status: 'failed', reason: 'already_used' });
    const result = await statusHandler(claim).handleVerIdEmbeddedStatus();
    expect(JSON.parse(result.body!)).toEqual({ status: 'failed' });
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  test('a failing logIn gives 500 failed', async () => {
    setupSession('IDWallet', 'verid-embedded');
    ddbMock.on(PutItemCommand).rejects(new Error('ddb down'));
    const claim = jest.fn().mockResolvedValue({ status: 'completed', bsn: '900222670' });
    const result = await statusHandler(claim).handleVerIdEmbeddedStatus();
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body!)).toEqual({ status: 'failed' });
  });
});

describe('Auth handler', () => {
  test('Successful auth redirects to home', async () => {
    const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });

    setupSessionResponse(true);
    const handler = new AuthRequestHandler({
      cookies: `session=${sessionId}`,
      fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
      dynamoDBClient,
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: OIDC,
      ...scopesAndAttributes,
    });
    const result = await handler.handleRequest();
    expect(result.statusCode).toBe(302);
    expect(result?.headers?.Location).toBe('/');
  });

  test('Successful auth creates new session', async () => {
    const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });

    setupSessionResponse(false);

    const handler = new AuthRequestHandler({
      cookies: `session=${sessionId}`,
      fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
      dynamoDBClient,
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: OIDC,
      ...scopesAndAttributes,
    });
    const result = await handler.handleRequest();
    expect(result.statusCode).toBe(302);
    expect(result?.headers?.Location).toBe('/');
    expect(result.cookies).toContainEqual(expect.stringContaining('session='));
  });

  test('No session redirects to login', async () => {
    const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });
    const handler = new AuthRequestHandler({
      cookies: '',
      fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
      dynamoDBClient,
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: OIDC,
      ...scopesAndAttributes,
    });
    const result = await handler.handleRequest();
    expect(result.statusCode).toBe(302);
    expect(result?.headers?.Location).toBe('/login');
  });

  test('Successful auth with OpenKlant stores contact info in session', async () => {
    const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });
    setupSessionResponse(false);

    const mockOpenKlantApi = {
      getContactInfo: jest.fn().mockResolvedValue({
        email: 'test@example.com',
        phonenumber: '0612345678',
      }),
    } as any;

    const handler = new AuthRequestHandler({
      cookies: `session=${sessionId}`,
      fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
      dynamoDBClient,
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: OIDC,
      openKlantApi: mockOpenKlantApi,
      contactgegevensLive: true,
      ...scopesAndAttributes,
    });
    const result = await handler.handleRequest();
    expect(result.statusCode).toBe(302);
    expect(mockOpenKlantApi.getContactInfo).toHaveBeenCalledWith('900222670', 'person');
  });

  test('Successful auth without OpenKlant feature flag does not call API', async () => {
    const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });
    setupSessionResponse(false);

    const mockOpenKlantApi = {
      getContactInfo: jest.fn().mockResolvedValue({
        email: 'test@example.com',
        phonenumber: '0612345678',
      }),
    } as any;

    const handler = new AuthRequestHandler({
      cookies: `session=${sessionId}`,
      fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
      dynamoDBClient,
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: OIDC,
      openKlantApi: mockOpenKlantApi,
      contactgegevensLive: false,
      ...scopesAndAttributes,
    });
    const result = await handler.handleRequest();
    expect(result.statusCode).toBe(302);
    expect(mockOpenKlantApi.getContactInfo).not.toHaveBeenCalled();
  });

  test('OpenKlant API failure does not break authentication', async () => {
    const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });
    setupSessionResponse(false);

    const mockOpenKlantApi = {
      getContactInfo: jest.fn().mockRejectedValue(new Error('API error')),
    } as any;

    const handler = new AuthRequestHandler({
      cookies: `session=${sessionId}`,
      fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
      dynamoDBClient,
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: OIDC,
      openKlantApi: mockOpenKlantApi,
      contactgegevensLive: true,
      ...scopesAndAttributes,
    });
    const result = await handler.handleRequest();
    expect(result.statusCode).toBe(302);
    expect(result?.headers?.Location).toBe('/');
  });

  test('OpenKlant returns partial contact info', async () => {
    const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });
    setupSessionResponse(false);

    const mockOpenKlantApi = {
      getContactInfo: jest.fn().mockResolvedValue({
        email: 'test@example.com',
      }),
    } as any;

    const handler = new AuthRequestHandler({
      cookies: `session=${sessionId}`,
      fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
      dynamoDBClient,
      haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
      OpenIdConnect: OIDC,
      openKlantApi: mockOpenKlantApi,
      contactgegevensLive: true,
      ...scopesAndAttributes,
    });
    const result = await handler.handleRequest();
    expect(result.statusCode).toBe(302);
    expect(mockOpenKlantApi.getContactInfo).toHaveBeenCalled();
  });
});


describe('DigiD logins', () => {
  const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });
  const handlerAttributes: AuthRequestHandlerProps = {
    cookies: `session=${sessionId}`,
    fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
    dynamoDBClient,
    haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
    OpenIdConnect: OIDC,
    ...scopesAndAttributes,
  };
  const handler = new AuthRequestHandler(handlerAttributes);
  test('bsn in sub', async () => {
    const claims: IDToken = {
      aud: 'test',
      exp: 123,
      iat: 123,
      iss: 'test',
      sub: '900222670',
    };

    const bsn = handler.bsnFromDigidLogin({ claims: claims as any, scopes: ['idp_scoping:digid'] });
    expect(bsn).toBeInstanceOf(Bsn);
    expect(bsn).toBeTruthy();
    if (bsn) {
      expect(bsn.bsn).toBe('900222670');
    }
  });
  test('No bsn in sub claim throws', async () => {
    const claims: IDToken = {
      aud: 'test',
      exp: 123,
      iat: 123,
      iss: 'test',
      sub: 'test',
    };
    expect(() => {
      handler.bsnFromDigidLogin({ claims: claims as any, scopes: ['idp_scoping:digid'] });
    }).toThrow();
  });
});


test('a Signicat login with the yivi scope is refused', () => {
  const handler = handlerWith(undefined);
  expect(() => handler.userFromAuthResult({
    claims: { 'aud': 'test', 'exp': 123, 'iat': 123, 'iss': 'test', 'sub': 'test', 'pbdf.gemeente.personalData.bsn': '900070341' },
    scopes: ['openid', 'idp_scoping:yivi'],
  })).toThrow('Unsupported authentication method');
});

describe('eHerkenning logins', () => {
  const dynamoDBClient = new DynamoDBClient({ region: 'eu-west-1' });
  const handlerAttributes: AuthRequestHandlerProps = {
    cookies: `session=${sessionId}`,
    fullUrl: new URL('https://localhost/abc?state=12345&code=abcdef'),
    dynamoDBClient,
    haalCentraalApi: new HaalCentraalApi({ baseUrl: 'https://localhost', apiclient: apiClient }),
    OpenIdConnect: OIDC,
    ...scopesAndAttributes,
  };
  const claims: IDToken = {
    aud: 'test',
    exp: 123,
    iat: 123,
    iss: 'test',
    sub: 'PSEUDORANDOMSTRING',
    ['urn:etoegang:1.9:EntityConcernedID:KvKnr']: '12345678',
    ['urn:etoegang:1.11:attribute-represented:CompanyName']: 'My Company',
  };
  const result = {
    claims: claims,
    scopes: ['idp_scoping:eherkenning'],
  };

  test('urn:etoegang:1.9:EntityConcernedID:KvKnr in claims returns kvk', async () => {
    const handler = new AuthRequestHandler(handlerAttributes);
    const kvk = handler.kvkFromEherkenningLogin(result);
    expect(kvk).toBeTruthy();
    if (kvk) {
      expect(kvk.kvkNumber).toBe('12345678');
    }
  });

  test('kvk login sets username', async () => {
    const handler = new AuthRequestHandler(handlerAttributes);
    const kvk = handler.kvkFromEherkenningLogin(result);
    expect(kvk).toBeTruthy();
    if (kvk) {
      expect(kvk.kvkNumber).toBe('12345678');
      expect(kvk.organisationName).toBe('My Company');
    }
  });

  test('kvk login sets organisation type user', async () => {
    const handler = new AuthRequestHandler(handlerAttributes);
    const user = handler.userFromAuthResult(result);
    expect(user).toBeTruthy();
    if (user) {
      expect(await user.getUserName()).toBe('My Company');
      expect(user.type).toBe('organisation');
    }
  });
});
