import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { CloudfrontStack } from '../src/CloudfrontStack';
import { Configuration } from '../src/Configuration';
import { Statics } from '../src/statics';

const mockEnv = {
  account: '123456789012',
  region: 'eu-central-1',
};

const config: Configuration = {
  branch: 'test',
  buildEnvironment: mockEnv,
  deploymentEnvironment: mockEnv,
  cnameRecords: {},
  dsRecord: undefined,
  pipelineStackCdkName: 'mijnnijmegen-pipeline-stack-testing',
  pipelineName: 'mijnnijmegen-test',
  zakenUseSubmissions: false,
};

// The CSP before VerID embedded: must stay exactly this where the flag is off (acceptance, production)
const cspWithoutEmbedded = "default-src 'self'; frame-ancestors 'none'; frame-src 'self'; base-uri 'self'; form-action 'self'; connect-src 'self'; style-src 'self'; script-src 'self' https://siteimproveanalytics.com; font-src 'self'; img-src 'self' data: https://*.siteimproveanalytics.io; object-src 'none';";

function distributionOf(configuration?: Configuration) {
  const app = new App();
  const stack = new CloudfrontStack(app, 'teststack', {
    branch: 'acceptance',
    hostDomain: 'example.com',
    configuration: configuration as Configuration,
  });
  const template = Template.fromStack(stack);
  const distribution: any = Object.values(template.findResources('AWS::CloudFront::Distribution'))[0];
  const policy: any = Object.values(template.findResources('AWS::CloudFront::ResponseHeadersPolicy'))[0];
  return {
    behaviors: distribution.Properties.DistributionConfig.CacheBehaviors as any[],
    csp: policy.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy as string,
  };
}

const directive = (csp: string, name: string) => csp.split(';').map(part => part.trim()).find(part => part.startsWith(`${name} `)) ?? '';

test('Distribution cache behavior order', async() => {
  const app = new App();
  const stack = new CloudfrontStack(app, 'teststack', {
    branch: 'acceptance',
    hostDomain: 'example.com',
  });
  const template = Template.fromStack(stack);
  template.hasResource('AWS::CloudFront::Distribution', {});
});

test('Without VerID embedded the CSP and behaviors are unchanged', () => {
  for (const configuration of [undefined, config]) {
    const { behaviors, csp } = distributionOf(configuration);
    expect(csp).toEqual(cspWithoutEmbedded);
    expect(behaviors.filter(behavior => behavior.PathPattern === Statics.verIdWebhookPath)).toHaveLength(0);
  }
});

test('With VerID embedded the CSP allows the loader script and iframe', () => {
  const { csp } = distributionOf({ ...config, useVerIdEmbedded: true });
  expect(directive(csp, 'script-src')).toContain(Statics.verIdEmbeddedLoaderOrigin);
  expect(directive(csp, 'frame-src')).toContain(Statics.verIdEmbeddedLoaderOrigin);
  for (const other of ['default-src', 'connect-src', 'img-src', 'style-src']) {
    expect(directive(csp, other)).not.toContain(Statics.verIdEmbeddedLoaderOrigin);
  }
});

test('With VerID embedded the webhook passes CloudFront with all headers, uncached', () => {
  const { behaviors } = distributionOf({ ...config, useVerIdEmbedded: true });
  const webhook = behaviors.filter(behavior => behavior.PathPattern === '/verid/webhook');
  expect(webhook).toHaveLength(1);
  expect(webhook[0]).toMatchObject({
    AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
    OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac', // ALL_VIEWER_EXCEPT_HOST_HEADER
    CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // CACHING_DISABLED
    ViewerProtocolPolicy: 'https-only',
  });
  // Before the static resources, like the other behaviors on the API
  const paths = behaviors.map(behavior => behavior.PathPattern);
  expect(paths.indexOf('/verid/webhook')).toBeLessThan(paths.indexOf('/static/*'));
});
