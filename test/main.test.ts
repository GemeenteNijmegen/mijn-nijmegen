import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as Dotenv from 'dotenv';
import { ApiStack } from '../src/ApiStack';
import { Configuration, getEnvironmentConfiguration } from '../src/Configuration';
import { DNSStack } from '../src/DNSStack';
import { KeyStack } from '../src/keystack';
import { ParameterStack } from '../src/ParameterStage';
import { PipelineStack } from '../src/PipelineStack';
import { SessionsStack } from '../src/SessionsStack';
import { Statics } from '../src/statics';
import { WafStack } from '../src/WafStack';

const mockEnv = {
  account: '123456789012',
  region: 'eu-central-1',
};

const config: Configuration = {
  branch: 'test',
  buildEnvironment: mockEnv,
  deploymentEnvironment: mockEnv,
  cnameRecords: {
    _1241251: '120421305.csp-nijmegen.nl',
  },
  dsRecord: undefined,
  pipelineStackCdkName: 'mijnnijmegen-pipeline-stack-testing',
  pipelineName: 'mijnnijmegen-test',
  zakenUseSubmissions: false,
};

beforeAll(() => {
  Dotenv.config();
});

test('Snapshot', () => {
  const app = new App();
  const stack = new PipelineStack(app, 'test', { env: mockEnv, configuration: config });
  const template = Template.fromStack(stack);
  expect(template.toJSON()).toMatchSnapshot();
});

test('MainPipelineExists', () => {
  const app = new App();
  const stack = new PipelineStack(app, 'test', { env: mockEnv, configuration: config });
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::CodePipeline::Pipeline', 1);
});

test('StackHasSessionsTable', () => {
  const app = new App();
  const keyStack = new KeyStack(app, 'keystack');
  const stack = new SessionsStack(app, 'test', { key: keyStack.key });
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::DynamoDB::Table', 1);
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    AttributeDefinitions: [
      {
        AttributeName: 'sessionid',
        AttributeType: 'S',
      },
    ],
  });
});

test('StackHasApiGateway', () => {
  const app = new App();
  const keyStack = new KeyStack(app, 'keystack');
  const sessionsStack = new SessionsStack(app, 'test', { key: keyStack.key });
  new DNSStack(app, 'dns', { env: mockEnv, configuration: config });
  // const zone = dnsStack.zone;
  const stack = new ApiStack(app, 'api', { sessionsTable: sessionsStack.sessionsTable, branch: 'test', configuration: config });
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
});


test('StackHasLambdas', () => {
  const app = new App();
  const keyStack = new KeyStack(app, 'keystack');
  const sessionsStack = new SessionsStack(app, 'test', { key: keyStack.key });
  new DNSStack(app, 'dns', { env: mockEnv, configuration: config });
  // const zone = dnsStack.zone;
  const stack = new ApiStack(app, 'api', { sessionsTable: sessionsStack.sessionsTable, branch: 'test', configuration: config });
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::Lambda::Function', 9);
});

test('The VerID feature flag comes from the configuration, nothing is left of Yivi via Signicat', () => {
  const environmentsOf = (configuration: Configuration) => {
    const app = new App();
    const keyStack = new KeyStack(app, 'keystack');
    const sessionsStack = new SessionsStack(app, 'test', { key: keyStack.key });
    const stack = new ApiStack(app, 'api', { sessionsTable: sessionsStack.sessionsTable, branch: 'test', configuration });
    return Object.values(Template.fromStack(stack).findResources('AWS::Lambda::Function'))
      .map((resource: any) => resource.Properties.Environment?.Variables ?? {});
  };
  const flagsOf = (environments: any[]) => environments.map(env => env.USE_YIVI_VERID).filter(flag => flag !== undefined);

  expect(flagsOf(environmentsOf(config))).toEqual(['false', 'false']);
  const environments = environmentsOf({ ...config, useYiviVerId: true });
  expect(flagsOf(environments)).toEqual(['true', 'true']);
  const yiviVariables = environments.flatMap(env => Object.keys(env)).filter(name => name.includes('YIVI'));
  expect(new Set(yiviVariables)).toEqual(new Set(['USE_YIVI_VERID']));
});


test('VerIdParametersExist', () => {
  const app = new App();
  const stack = new ParameterStack(app, 'test', { configuration: config });
  const template = Template.fromStack(stack);
  for (const name of ['issuer-uri', 'client-id', 'redirect-url']) {
    template.hasResourceProperties('AWS::SSM::Parameter', { Name: `/cdk/mijn-nijmegen/verid/${name}` });
  }
  template.hasResourceProperties('AWS::SSM::Parameter', { Name: '/cdk/mijn-nijmegen/verid/scope', Value: 'openid nin' });
});

test('VerIdWiredIntoLoginAndAuthLambdas', () => {
  const app = new App();
  const keyStack = new KeyStack(app, 'keystack');
  const sessionsStack = new SessionsStack(app, 'test', { key: keyStack.key });
  new DNSStack(app, 'dns', { env: mockEnv, configuration: config });
  const stack = new ApiStack(app, 'api', { sessionsTable: sessionsStack.sessionsTable, branch: 'test', configuration: config });
  const template = Template.fromStack(stack);

  // Verifier store: partition key pk, TTL on ttl
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    BillingMode: 'PAY_PER_REQUEST',
    // Holds tokens with the BSN: encrypted with the customer managed key, like the sessions table
    SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
  });

  const verIdEnv = ['USE_YIVI_VERID', 'VERID_ISSUER_URI', 'VERID_CLIENT_ID', 'VERID_REDIRECT_URL', 'VERID_SCOPE', 'VERID_ALLOW_TEST_NIN', 'VERID_CLIENT_SECRET_ARN', 'VERID_CACHE_TABLE'];
  for (const description of ['Login-pagina voor de Mijn Nijmegen-applicatie.', 'Authenticatie-lambda voor de Mijn Nijmegen-applicatie.']) {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Description: description,
      // Cold start (secrets) plus the VerID calls (discovery, intent, token exchange) do not fit the 3 second default
      Timeout: 10,
      Environment: { Variables: Match.objectLike(Object.fromEntries(verIdEnv.map(name => [name, Match.anyValue()]))) },
    });
  }
});

const apiTemplateOf = (configuration: Configuration) => {
  const app = new App();
  const keyStack = new KeyStack(app, 'keystack');
  const sessionsStack = new SessionsStack(app, 'test', { key: keyStack.key });
  const stack = new ApiStack(app, 'api', { sessionsTable: sessionsStack.sessionsTable, branch: 'test', configuration });
  return Template.fromStack(stack);
};

test('The VerID embedded feature flag reaches the login, auth and webhook lambdas', () => {
  const flagsOf = (template: Template) => Object.values(template.findResources('AWS::Lambda::Function'))
    .map((resource: any) => resource.Properties.Environment?.Variables?.USE_VERID_EMBEDDED)
    .filter(flag => flag !== undefined);
  expect(flagsOf(apiTemplateOf(config))).toEqual([]);
  expect(flagsOf(apiTemplateOf({ ...config, useVerIdEmbedded: true }))).toEqual(['true', 'true', 'true']);
});

test('Without the flag the login and auth lambdas get no embedded environment and no access to its secrets', () => {
  const off = apiTemplateOf(config);
  const variables = Object.values(off.findResources('AWS::Lambda::Function'))
    .flatMap((resource: any) => Object.keys(resource.Properties.Environment?.Variables ?? {}));
  expect(variables.filter(name => name.startsWith('VERID_EMBEDDED_') || name === 'USE_VERID_EMBEDDED')).toEqual([]);
  const secretActions = Object.values(off.findResources('AWS::IAM::Policy'))
    .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement)
    .filter((statement: any) => JSON.stringify(statement.Action).includes('secretsmanager:GetSecretValue'));
  expect(JSON.stringify(secretActions)).not.toContain('/cdk/mijn-nijmegen/verid-embedded/');
  expect(JSON.stringify(off.toJSON())).not.toContain('VERID_EMBEDDED_ALLOWED_ORIGINS');

  const on = apiTemplateOf({ ...config, useVerIdEmbedded: true });
  expect(JSON.stringify(Object.values(on.findResources('AWS::IAM::Policy')))).toContain('/cdk/mijn-nijmegen/verid-embedded/');
  on.hasResourceProperties('AWS::Lambda::Function', {
    Environment: { Variables: Match.objectLike({
      VERID_EMBEDDED_ALLOWED_ORIGINS: `https://${Statics.subDomain('test')}.nijmegen.nl,https://${Statics.cspSubDomain('test')}.csp-nijmegen.nl`,
    }) },
  });
});

test('The VerID embedded routes only exist with the flag', () => {
  const routeKeys = ['POST /verid/webhook', 'POST /login/verid/session', 'GET /login/verid/status'];
  const off = apiTemplateOf(config);
  const on = apiTemplateOf({ ...config, useVerIdEmbedded: true });
  for (const routeKey of routeKeys) {
    off.resourcePropertiesCountIs('AWS::ApiGatewayV2::Route', { RouteKey: routeKey }, 0);
    on.resourcePropertiesCountIs('AWS::ApiGatewayV2::Route', { RouteKey: routeKey }, 1);
  }
  expect(Statics.verIdWebhookPath).toEqual('/verid/webhook');
  on.hasOutput('VerIdEmbeddedWebhookUrl', {});
  expect(Object.keys(off.findOutputs('VerIdEmbeddedWebhookUrl'))).toHaveLength(0);

  const embeddedEnv = ['USE_VERID_EMBEDDED', 'VERID_ISSUER_URI', 'VERID_SCOPE', 'VERID_ALLOW_TEST_NIN', 'VERID_CACHE_TABLE',
    'VERID_EMBEDDED_CLIENT_ID', 'VERID_EMBEDDED_CLIENT_SECRET_ARN', 'VERID_EMBEDDED_WEBHOOK_SECRET_ARN'];
  on.hasResourceProperties('AWS::Lambda::Function', {
    Timeout: 10,
    Environment: {
      Variables: Match.objectLike({
        ...Object.fromEntries(embeddedEnv.map(name => [name, Match.anyValue()])),
        VERID_EMBEDDED_WEBHOOK_URL: 'https://mijn.test.nijmegen.nl/verid/webhook',
      }),
    },
  });
});

test('The VerID webhook lambda has no access to the sessions table', () => {
  const template = apiTemplateOf({ ...config, useVerIdEmbedded: true });
  const [[webhookId, webhook]] = Object.entries(template.findResources('AWS::Lambda::Function', {
    Properties: { Description: 'VerID embedded webhook-lambda voor de Mijn Nijmegen-applicatie.' },
  })) as [string, any][];
  expect(webhook.Properties.Environment.Variables.SESSION_TABLE).toBeUndefined();

  const roleId = webhook.Properties.Role['Fn::GetAtt'][0];
  const statements = Object.values(template.findResources('AWS::IAM::Policy'))
    .filter((policy: any) => JSON.stringify(policy.Properties.Roles).includes(roleId))
    .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement);
  const dynamoResources = statements
    .filter((statement: any) => JSON.stringify(statement.Action).includes('dynamodb:'))
    .map((statement: any) => JSON.stringify(statement.Resource));
  expect(webhookId).toBeDefined();
  expect(dynamoResources.length).toBeGreaterThan(0);
  // Only the VerID cache table (verifiers and results), never the sessions table
  dynamoResources.forEach(resource => expect(resource).toMatch(/veridcachetable/));
});

test('Repeated invalid webhook signatures trigger an alarm, only with the flag', () => {
  const off = apiTemplateOf(config);
  const on = apiTemplateOf({ ...config, useVerIdEmbedded: true });
  const metric = { MetricName: 'InvalidSignatures' };
  off.resourcePropertiesCountIs('AWS::CloudWatch::Alarm', metric, 0);
  on.hasResourceProperties('AWS::CloudWatch::Alarm', { ...metric, Threshold: 5, Period: 900, TreatMissingData: 'notBreaching' });
  // The name the webhook lambda logs as reason (see VerIdEmbeddedAuthenticator)
  on.hasResourceProperties('AWS::Logs::MetricFilter', {
    FilterPattern: '"AuthorizationResponseError"',
    MetricTransformations: [Match.objectLike(metric)],
  });
});

test('VerIdEmbeddedParametersExist', () => {
  const app = new App();
  const stack = new ParameterStack(app, 'test', { configuration: config });
  const template = Template.fromStack(stack);
  template.hasResourceProperties('AWS::SSM::Parameter', { Name: '/cdk/mijn-nijmegen/verid-embedded/client-id' });
  template.hasResourceProperties('AWS::SecretsManager::Secret', { Name: '/cdk/mijn-nijmegen/verid-embedded/clientsecret' });
  template.hasResourceProperties('AWS::SecretsManager::Secret', { Name: '/cdk/mijn-nijmegen/verid-embedded/webhook-secret' });
});

test('VerID embedded is only enabled on development', () => {
  expect(getEnvironmentConfiguration('development').useVerIdEmbedded).toBe(true);
  expect(getEnvironmentConfiguration('acceptance').useVerIdEmbedded).toBeFalsy();
  expect(getEnvironmentConfiguration('production').useVerIdEmbedded).toBeFalsy();
});

describe('WAF and the VerID webhook', () => {
  const rulesOf = (verIdWebhookPath?: string) => {
    const app = new App();
    const stack = new WafStack(app, 'waf', { env: { region: 'us-east-1' }, branch: 'test', verIdWebhookPath });
    const acl: any = Object.values(Template.fromStack(stack).findResources('AWS::WAFv2::WebACL'))[0];
    return acl.Properties.Rules as any[];
  };
  const managedStatement = (rule: any) => rule.Statement.ManagedRuleGroupStatement;

  test('Bot control skips POST /verid/webhook when the path is set', () => {
    const rules = rulesOf('/verid/webhook');
    const botControl = rules.find(rule => rule.Name === 'AWS-ManagedRulesBotControlRuleSet');
    expect(managedStatement(botControl).ScopeDownStatement).toEqual({
      NotStatement: {
        Statement: {
          AndStatement: {
            Statements: [
              {
                ByteMatchStatement: {
                  FieldToMatch: { UriPath: {} },
                  PositionalConstraint: 'EXACTLY',
                  SearchString: '/verid/webhook',
                  TextTransformations: [{ Priority: 0, Type: 'NONE' }],
                },
              },
              {
                ByteMatchStatement: {
                  FieldToMatch: { Method: {} },
                  PositionalConstraint: 'EXACTLY',
                  SearchString: 'POST',
                  TextTransformations: [{ Priority: 0, Type: 'NONE' }],
                },
              },
            ],
          },
        },
      },
    });
  });

  test('No scope-down without the path, other rules never scoped down', () => {
    const without = rulesOf(undefined);
    for (const rule of without) {
      expect(JSON.stringify(rule)).not.toContain('ScopeDownStatement');
    }
    for (const rule of rulesOf('/verid/webhook').filter(r => r.Name !== 'AWS-ManagedRulesBotControlRuleSet')) {
      expect(JSON.stringify(rule)).not.toContain('ScopeDownStatement');
    }
  });
});

test('Log level follows the configuration, INFO by default', () => {
  const levelOf = (configuration: Configuration) => {
    const app = new App();
    const keyStack = new KeyStack(app, 'keystack');
    const sessionsStack = new SessionsStack(app, 'test', { key: keyStack.key });
    const stack = new ApiStack(app, 'api', { sessionsTable: sessionsStack.sessionsTable, branch: 'test', configuration });
    const apiFunctions = Object.values(Template.fromStack(stack).findResources('AWS::Lambda::Function'))
      .filter((resource: any) => resource.Properties.Environment?.Variables?.SESSION_TABLE);
    expect(apiFunctions.length).toBeGreaterThan(0);
    return new Set(apiFunctions.map((resource: any) => resource.Properties.Environment.Variables.POWERTOOLS_LOG_LEVEL));
  };
  expect(levelOf(config)).toEqual(new Set(['INFO']));
  expect(levelOf({ ...config, logLevel: 'DEBUG' })).toEqual(new Set(['DEBUG']));
});

test('StackHasParameters', () => {
  const app = new App();
  const stack = new ParameterStack(app, 'test', { configuration: config });
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::SSM::Parameter', 27);
  expect(JSON.stringify(template.toJSON())).not.toMatch(/yivi/i);
});


test('StackHasSecrets', () => {
  const app = new App();
  const stack = new ParameterStack(app, 'test', { configuration: config });
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::SecretsManager::Secret', 13);
  template.hasResourceProperties('AWS::SecretsManager::Secret', { Name: '/cdk/mijn-nijmegen/verid/clientsecret' });
});


// test('StackHasCFDistribution', () => {
//   const app = new App();
//   const sessionsStack = new SessionsStack(app, 'sessions');
//   const stack = new ApiStack(app, 'api', { sessionsTable: sessionsStack.sessionsTable });
//   const template = Template.fromStack(stack);
//   console.log(JSON.stringify(template));
//   template.resourceCountIs('AWS::CloudFront::Distribution', 1);
// });
