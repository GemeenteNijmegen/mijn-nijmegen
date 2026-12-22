import { ArnFormat, aws_ssm as SSM, aws_wafv2, Stack, StackProps } from 'aws-cdk-lib';
import { LogGroup } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { Statics } from './statics';

export interface WafStackProps extends StackProps {
  branch: string;
  /**
   * Path of the VerID embedded webhook. When set, Bot Control does not evaluate
   * POST requests to it (VerID's server is not a browser).
   * @default - Bot Control evaluates every request
   */
  verIdWebhookPath?: string;
}

/** Setup the Web Application Firewall (https://aws.amazon.com/waf/)
 * We block non-browsers, setup rate limiting, and allowlist internet.nl
 * so we can test our configuration.
 */
export class WafStack extends Stack {
  constructor(scope: Construct, id: string, props: WafStackProps) {
    super(scope, id, props);

    let rateBasedStatementAction: object = { block: {} };
    if (props.branch == 'acceptance') {
      rateBasedStatementAction = { count: {} };
    }

    const acl = new aws_wafv2.CfnWebACL(this, 'waf-mijnNijmegen', {
      defaultAction: { allow: {} },
      description: 'used for the mijnNijmegen apps',
      name: 'mijnNijmegenWaf',
      visibilityConfig: {
        sampledRequestsEnabled: true,
        cloudWatchMetricsEnabled: true,
        metricName: 'mijnNijmegen-web-acl',
      },
      rules: [
        {
          priority: 0,
          overrideAction: { none: {} },
          visibilityConfig: {
            sampledRequestsEnabled: true,
            cloudWatchMetricsEnabled: true,
            metricName: 'AWS-ManagedRulesBotControlRuleSet',
          },
          name: 'AWS-ManagedRulesBotControlRuleSet',
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesBotControlRuleSet',
              // We want to be able to allow certain UA's access (internet.nl), count them here and block most later on
              excludedRules: [
                {
                  name: 'SignalNonBrowserUserAgent',
                },
              ],
              // Without the Bot Control label, BlockMostNonBrowserUserAgents does not match the webhook either
              ...(props.verIdWebhookPath ? { scopeDownStatement: this.notVerIdWebhook(props.verIdWebhookPath) } : {}),
            },
          },
        },
        // After counting the SignalNonBrowserUserAgent matches, block all except the excluded ua
        {
          priority: 1,
          name: 'BlockMostNonBrowserUserAgents',
          statement: {
            andStatement: {
              statements: [
                {
                  labelMatchStatement: {
                    scope: 'LABEL',
                    key: 'awswaf:managed:aws:bot-control:signal:non_browser_user_agent',
                  },
                },
                {
                  notStatement: {
                    statement: {
                      orStatement: {
                        statements: [{
                          byteMatchStatement: {
                            fieldToMatch: {
                              singleHeader: {
                                Name: 'user-agent',
                              },
                            },
                            positionalConstraint: 'EXACTLY',
                            searchString: 'internetnl/1.0',
                            textTransformations: [
                              {
                                priority: 0,
                                type: 'NONE',
                              },
                            ],
                          },
                        }, {
                          byteMatchStatement: {
                            fieldToMatch: {
                              singleHeader: {
                                Name: 'user-agent',
                              },
                            },
                            positionalConstraint: 'CONTAINS',
                            searchString: 'Siteimprove.com',
                            textTransformations: [
                              {
                                priority: 0,
                                type: 'NONE',
                              },
                            ],
                          },
                        }],
                      },
                    },
                  },
                },
              ],
            },
          },
          ruleLabels: [],
          action: {
            block: {},
          },
          visibilityConfig: {
            sampledRequestsEnabled: true,
            cloudWatchMetricsEnabled: true,
            metricName: 'AWS-ManagedRulesBotControlRuleSet',
          },
        },
        {
          priority: 10,
          action: rateBasedStatementAction,
          visibilityConfig: {
            sampledRequestsEnabled: true,
            cloudWatchMetricsEnabled: true,
            metricName: 'AWS-RateBasedStatement',
          },
          name: 'RateBasedStatement',
          statement: {
            rateBasedStatement: {
              aggregateKeyType: 'IP',
              //Valid Range: Minimum value of 100. Maximum value of 2000000000.
              limit: 500,
            },
          },
        },
        {
          priority: 20,
          overrideAction: { none: {} },
          visibilityConfig: {
            sampledRequestsEnabled: true,
            cloudWatchMetricsEnabled: true,
            metricName: 'AWS-AmazonIpReputationList',
          },
          name: 'AWS-AmazonIpReputationList',
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesAmazonIpReputationList',
            },
          },
        },
        {
          priority: 30,
          overrideAction: { none: {} },
          visibilityConfig: {
            sampledRequestsEnabled: true,
            cloudWatchMetricsEnabled: true,
            metricName: 'AWS-AWSManagedRulesCommonRuleSet',
          },
          name: 'AWS-AWSManagedRulesCommonRuleSet',
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesCommonRuleSet',
            },
          },
        },
      ],

      scope: 'CLOUDFRONT',
    });

    new SSM.StringParameter(this, 'mijn-acl-id', {
      stringValue: acl.attrArn,
      parameterName: Statics.ssmWafAclArn,
    });

    this.setupWafLogging(acl);
  }

  /**
   * Matches every request except POST to the VerID webhook path
   */
  private notVerIdWebhook(path: string): aws_wafv2.CfnWebACL.StatementProperty {
    const exactly = (fieldToMatch: aws_wafv2.CfnWebACL.FieldToMatchProperty, searchString: string) => ({
      byteMatchStatement: {
        fieldToMatch,
        positionalConstraint: 'EXACTLY',
        searchString,
        textTransformations: [{ priority: 0, type: 'NONE' }],
      },
    });
    return {
      notStatement: {
        statement: {
          andStatement: {
            statements: [
              exactly({ uriPath: {} }, path),
              exactly({ method: {} }, 'POST'),
            ],
          },
        },
      },
    };
  }

  private setupWafLogging(acl: aws_wafv2.CfnWebACL) {
    const logGroupArn = this.logGroupArn();

    new aws_wafv2.CfnLoggingConfiguration(this, 'waf-logging', {
      logDestinationConfigs: [logGroupArn],
      resourceArn: acl.attrArn,
    });

  }

  /** WafV2 doesn't return the correct form for its ARN.
   * workaround to format correctly
   * https://github.com/aws/aws-cdk/issues/18253
   */
  private logGroupArn() {
    const logGroup = new LogGroup(this, 'waf-logs', {
      logGroupName: 'aws-waf-logs-mijn-nijmegen',
    });

    const logGroupArn = this.formatArn({
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      service: 'logs',
      resource: 'log-group',
      resourceName: logGroup.logGroupName,
    });
    return logGroupArn;
  }
}
