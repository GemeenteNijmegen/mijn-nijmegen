import { RemoteParameters } from '@gemeentenijmegen/cross-region-parameters';
import {
  aws_s3_deployment,
  aws_certificatemanager as CertificateManager,
  Duration,
  aws_iam as IAM,
  aws_route53 as Route53,
  aws_route53_targets as Route53Targets,
  aws_s3 as S3,
  aws_ssm as SSM,
  Stack,
  StackProps,
} from 'aws-cdk-lib';
import {
  AllowedMethods,
  CacheCookieBehavior,
  CacheHeaderBehavior,
  CachePolicy,
  CacheQueryStringBehavior,
  Distribution,
  ErrorResponse,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  OriginAccessIdentity,
  OriginRequestHeaderBehavior,
  OriginRequestPolicy,
  PriceClass,
  ResponseHeadersPolicy,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin, S3BucketOrigin, S3Origin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { Construct } from 'constructs';
import { Configurable } from './Configuration';
import { Statics } from './statics';

export interface CloudFrontStackProps extends StackProps, Configurable {
  /**
     * Domain for the default origin (HTTPorigin)
     */
  hostDomain: string;
  /**
     * current branch: Determines subdomain of csp-nijmegen.nl
     */
  branch: string;
}

/**
 * Create a Cloudfront distribution, which can be accessed on the custom domain.
 * This uses the static resources bucket, the API Gateway, and the certificate
 * from us-east-1.
 *
 * Cloudfront is also responsible for setting security headers, the TLS version
 * used and must be linked to the [web application firewall](https://aws.amazon.com/waf/).
 */
export class CloudfrontStack extends Stack {
  constructor(scope: Construct, id: string, private props: CloudFrontStackProps) {
    super(scope, id);

    const subdomain = Statics.subDomain(props.branch);
    const cspSubdomain = Statics.cspSubDomain(props.branch);
    const cspDomain = `${cspSubdomain}.csp-nijmegen.nl`;
    const mainDomain = `${subdomain}.nijmegen.nl`;
    const domains = [cspDomain, mainDomain];

    const certificateArn = this.certificateArn();

    const cloudfrontDistribution = this.setCloudfrontStack(props.hostDomain, domains, certificateArn);
    this.publishCloudFrontParameters(cloudfrontDistribution);

    /**
     * The order of adding behaviors to a distribution impacts behavior. For now the security redirect should be added before the
     * static resources.
     */
    this.addSecurityRedirect(cloudfrontDistribution);
    if (props.configuration?.gemachtigdePortaalGatewayHost) {
      this.addGemachtigdStaticResources(cloudfrontDistribution);
      this.addGemachtigdPortaal(cloudfrontDistribution);
    }
    if (props.configuration?.useVerIdEmbedded) {
      this.addVerIdWebhook(cloudfrontDistribution);
    }
    this.addStaticResources(cloudfrontDistribution);
    this.addDnsRecords(cloudfrontDistribution);
  }

  addSecurityRedirect(cloudfrontDistribution: Distribution) {
    cloudfrontDistribution.addBehavior(
      '/.well-known/security.txt',
      new HttpOrigin('nijmegen.nl'),
    );
  }

  addGemachtigdPortaal(cloudfrontDistribution: Distribution) {
    cloudfrontDistribution.addBehavior(
      '/gemachtigd/*',
      new HttpOrigin(this.props.configuration.gemachtigdePortaalGatewayHost!),
      {
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_ALL,
      },
    );
  }

  /**
   * VerID posts the embedded flow results here. Forward all headers (the default behavior
   * only forwards an allow-list, which drops the HMAC signature header) and never cache.
   * HTTPS only: a server posting a webhook must not be redirected.
   */
  addVerIdWebhook(cloudfrontDistribution: Distribution) {
    cloudfrontDistribution.addBehavior(
      Statics.verIdWebhookPath,
      new HttpOrigin(this.props.hostDomain),
      {
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
      },
    );
  }

  /**
   * Get the certificate ARN from parameter store in us-east-1
   * @returns string Certificate ARN
   */
  private certificateArn() {
    const parameters = new RemoteParameters(this, 'params', {
      path: `${Statics.certificatePath}/`,
      region: 'us-east-1',
      timeout: Duration.seconds(10),
    });
    const certificateArn = parameters.get(Statics.certificateArn);
    return certificateArn;
  }

  /**
   * Get the certificate ARN from parameter store in us-east-1
   * @returns string Certificate ARN
   */
  private wafAclId() {
    const parameters = new RemoteParameters(this, 'waf-params', {
      path: `${Statics.wafPath}/`,
      region: 'us-east-1',
      timeout: Duration.seconds(10),
    });
    const wafAclId = parameters.get(Statics.ssmWafAclArn);
    return wafAclId;
  }

  /**
   * Add static contents to cloudfront
   *
   * Creates a bucket, deploys contents from a folder and adds it to
   * the cloudfront distribution. This bucket contains CSS and such.
   *
   * @param cloudfrontDistribution the distribution for these resources
   */
  private addStaticResources(cloudfrontDistribution: Distribution) {
    const staticResourcesBucket = this.staticResourcesBucket();
    const originAccessIdentity = new OriginAccessIdentity(this, 'publicresourcesbucket-oia');
    this.allowOriginAccessIdentityAccessToBucket(originAccessIdentity, staticResourcesBucket);
    const origin = new S3Origin(staticResourcesBucket, {
      originAccessIdentity: originAccessIdentity,
    });
    cloudfrontDistribution.addBehavior(
      '/static/*',
      origin,
      {
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    );
    cloudfrontDistribution.addBehavior(
      '/.well-known/*',
      origin,
      {
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    );
    this.deployBucket(staticResourcesBucket, cloudfrontDistribution);
  }

  /**
   * Create a cloudfront distribution for the application
   *
   * Do not forward the Host header to API Gateway. This results in
   * an HTTP 403 because API Gateway won't be able to find an endpoint
   * on the cloudfront domain.
   *
   * @param {string} apiGatewayDomain the domain the api gateway can be reached at
   * @returns {Distribution} the cloudfront distribution
   */
  setCloudfrontStack(apiGatewayDomain: string, domainNames?: string[], certificateArn?: string): Distribution {
    const certificate = (certificateArn) ? CertificateManager.Certificate.fromCertificateArn(this, 'certificate', certificateArn) : undefined;
    const webAclId = this.wafAclId();
    if (!certificate) { domainNames = undefined; };

    const distribution = new Distribution(this, 'cf-distribution', {
      priceClass: PriceClass.PRICE_CLASS_100,
      domainNames,
      certificate,
      webAclId,
      defaultBehavior: {
        origin: new HttpOrigin(apiGatewayDomain),
        originRequestPolicy: new OriginRequestPolicy(this, 'cf-originrequestpolicy', {
          originRequestPolicyName: 'cfOriginRequestPolicyMijnUitkering',
          headerBehavior: OriginRequestHeaderBehavior.allowList(
            'Accept-Charset',
            'Origin',
            'Accept',
            'Referer',
            'Accept-Language',
            'Accept-Datetime',
            'x-api-key',
            'xsrftoken',
          ),
        }),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: new CachePolicy(this, 'cf-caching', {
          cachePolicyName: 'cfCachingSessionsMijnUitkering',
          cookieBehavior: CacheCookieBehavior.all(),
          headerBehavior: CacheHeaderBehavior.allowList('Authorization'),
          queryStringBehavior: CacheQueryStringBehavior.all(),
          defaultTtl: Duration.seconds(0),
          minTtl: Duration.seconds(0),
          maxTtl: Duration.seconds(1),
        }),
        responseHeadersPolicy: this.responseHeadersPolicy(),
      },
      errorResponses: this.errorResponses(),
      logBucket: this.logBucket(),
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      defaultRootObject: 'home',
    });
    return distribution;
  }

  private errorResponses() {
    const errorCodes = [403, 404, 500, 503];
    return errorCodes.map(code => {
      return {
        httpStatus: code,
        responseHttpStatus: code,
        responsePagePath: `/static/http-errors/${code}.html`,
        ttl: Duration.seconds(0),
      } as ErrorResponse;
    });
  }

  /**
   * Add DNS records for cloudfront to the Route53 Zone
   *
   * Requests to the custom domain will correctly use cloudfront.
   *
   * @param distribution the cloudfront distribution
   */
  addDnsRecords(distribution: Distribution) {
    const zoneId = SSM.StringParameter.valueForStringParameter(this, Statics.ssmZoneId);
    const zoneName = SSM.StringParameter.valueForStringParameter(this, Statics.ssmZoneName);
    const zone = Route53.HostedZone.fromHostedZoneAttributes(this, 'zone', {
      hostedZoneId: zoneId,
      zoneName: zoneName,
    });

    new Route53.ARecord(this, 'a-record', {
      zone: zone,
      target: Route53.RecordTarget.fromAlias(new Route53Targets.CloudFrontTarget(distribution)),
    });

    new Route53.AaaaRecord(this, 'aaaa-record', {
      zone: zone,
      target: Route53.RecordTarget.fromAlias(new Route53Targets.CloudFrontTarget(distribution)),
    });
  }

  /**
   * Create a bucket to hold cloudfront logs
   * @returns s3.Bucket
   */
  logBucket() {
    const cfLogBucket = new S3.Bucket(this, 'CloudfrontLogs', {
      blockPublicAccess: S3.BlockPublicAccess.BLOCK_ALL,
      eventBridgeEnabled: true,
      enforceSSL: true,
      encryption: S3.BucketEncryption.S3_MANAGED,
      objectOwnership: S3.ObjectOwnership.OBJECT_WRITER,
      lifecycleRules: [
        {
          id: 'delete objects after 180 days',
          enabled: true,
          expiration: Duration.days(180),
        },
      ],
    });
    return cfLogBucket;
  }


  /**
   * Get a set of (security) response headers to inject into the response
   * @returns {ResponseHeadersPolicy} cloudfront responseHeadersPolicy
   */
  responseHeadersPolicy(): ResponseHeadersPolicy {

    const responseHeadersPolicy = new ResponseHeadersPolicy(this, 'headers', {
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: this.cspHeaderValue(), override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.NO_REFERRER, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(366), includeSubdomains: true, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [
          {
            header: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
            override: true,
          },
          {
            header: 'Cross-Origin-Opener-Policy',
            value: 'same-origin',
            override: true,
          },
          {
            header: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate',
            override: false,
          },
          {
            header: 'Pragma',
            value: 'no-cache',
            override: false,
          },
          {
            header: 'Expires',
            value: '0',
            override: false,
          },
        ],
      },
    });
    return responseHeadersPolicy;
  }

  /**
   * Get the cleaned, trimmed header values for the csp header
   *
   * @returns string csp header values
   */
  cspHeaderValue() {
    // VerID embedded: the loader script and the iframe with the card come from VerID
    const verIdEmbedded = this.props.configuration?.useVerIdEmbedded ? ` ${Statics.verIdEmbeddedLoaderOrigin}` : '';
    const cspValues = `default-src 'self';
frame-ancestors 'none';
frame-src 'self'${verIdEmbedded};
base-uri 'self';
form-action 'self';
connect-src 'self';
style-src 'self';
script-src 'self' https://siteimproveanalytics.com${verIdEmbedded};
font-src 'self';
img-src 'self' data: https://*.siteimproveanalytics.io;
object-src 'none';
`;
    return cspValues.split('\n').join(' ').replace(/[ ]+/g, ' ').trim();
  }

  /**
   * Create an s3 bucket to hold static resources.
   * Must be unencrypted to allow cloudfront to serve
   * these resources.
   *
   * @returns S3.Bucket
   */
  staticResourcesBucket() {
    const bucket = new S3.Bucket(this, 'resources-bucket', {
      blockPublicAccess: S3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
    });

    return bucket;
  }

  /**
   * Allow listBucket to the origin access identity
   *
   * Necessary so cloudfront receives 404's as 404 instead of 403. This also allows
   * a listing of the bucket if no /index.html is present in the bucket.
   *
   * @param originAccessIdentity
   * @param bucket
   */
  allowOriginAccessIdentityAccessToBucket(originAccessIdentity: OriginAccessIdentity, bucket: S3.Bucket) {
    bucket.addToResourcePolicy(new IAM.PolicyStatement({
      resources: [
        `${bucket.bucketArn}`,
        `${bucket.bucketArn}/*`,
      ],
      actions: [
        's3:GetObject',
        's3:ListBucket',
      ],
      effect: IAM.Effect.ALLOW,
      principals: [originAccessIdentity.grantPrincipal],
    }),
    );
  }

  /**
   * Deploy contents of folder to the s3 bucket
   *
   * Invalidates the correct cloudfront path
   * @param bucket s3.Bucket
   * @param distribution Distribution
   */
  deployBucket(bucket: S3.Bucket, distribution: Distribution) {
    //Deploy static resources to s3
    new aws_s3_deployment.BucketDeployment(this, 'staticResources', {
      sources: [aws_s3_deployment.Source.asset('./src/app/static-resources/')],
      destinationBucket: bucket,
      distribution: distribution,
      distributionPaths: ['/static/*', '/.well-known/'],
    });
  }

  private addGemachtigdStaticResources(distribution: Distribution) {
    const bucketArn = SSM.StringParameter.valueForStringParameter(this, Statics.ssmGemachtigdStaticResourcesBucketArn);
    const bucket = S3.Bucket.fromBucketArn(this, 'gemachtigd-static-resources-bucket', bucketArn);
    const origin = S3BucketOrigin.withOriginAccessControl(bucket);

    distribution.addBehavior('/gemachtigd/static/*', origin, {
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: CachePolicy.CACHING_OPTIMIZED,
      compress: true,
    });
  }
  private publishCloudFrontParameters(distribution: Distribution) {
    new SSM.StringParameter(this, 'cloudfront-distribution-arn', {
      parameterName: Statics.ssmCloudFrontDistributionArn,
      stringValue: distribution.distributionArn,
      description: 'Mijn Nijmegen CloudFront distribution ARN - for gemachtigd static bucket connection',
    });

    new SSM.StringParameter(this, 'cloudfront-distribution-id', {
      parameterName: Statics.ssmCloudFrontDistributionId,
      stringValue: distribution.distributionId,
      description: 'Mijn Nijmegen CloudFront distribution ID - for gemachtigd static bucket connection',
    });

    new SSM.StringParameter(this, 'cloudfront-domain-name', {
      parameterName: Statics.ssmCloudFrontDomainName,
      stringValue: distribution.distributionDomainName,
      description: 'Mijn Nijmegen CloudFront distribution domain name - for gemachtigd static bucket connection',
    });
  }
}
