import { aws_secretsmanager, CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Alarm, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { AttributeType, BillingMode, Table, TableEncryption } from 'aws-cdk-lib/aws-dynamodb';
import { FilterPattern, MetricFilter } from 'aws-cdk-lib/aws-logs';
import { ISecret, Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { IStringParameter, StringParameter } from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { ApiFunction } from './ApiFunction';
import { AuthFunction } from './app/auth/auth-function';
import { HomeFunction } from './app/home/home-function';
import { LoginFunction } from './app/login/login-function';
import { LogoutFunction } from './app/logout/logout-function';
import { PersoonsgegevensFunction } from './app/persoonsgegevens/persoonsgegevens-function';
import { ProductenFunction } from './app/producten/producten-function';
import { TakenFunction } from './app/taken/taken-function';
import { UitkeringFunction } from './app/uitkeringen/uitkering-function';
import { VeridWebhookFunction } from './app/veridwebhook/veridWebhook-function';
import { ZakenFunction } from './app/zaken/zaken-function';
import { Configurable, Configuration } from './Configuration';
import { SessionsTable } from './SessionsTable';
import { Statics } from './statics';

interface TLSConfig {
  privateKey: ISecret;
  clientCert: IStringParameter;
  rootCert: IStringParameter;
}

interface HaalCentraalConfig {
  apiKey: ISecret;
  privateKey: ISecret;
  clientCert: IStringParameter;
}

interface OpenKlantConfig {
  apiKey: ISecret;
  endpoint: IStringParameter;
}

export interface ApiStackProps extends StackProps, Configurable {
  sessionsTable: SessionsTable;
  branch: string;
  // zone: HostedZone;
}

/**
 * The API Stack creates the API Gateway and related
 * lambda's. It requires supporting resources (such as the
 * DynamoDB sessions table to be provided and thus created first)
 */
export class ApiStack extends Stack implements Configurable {
  private sessionsTable: Table;
  private verIdCacheTable: Table;
  private verIdClientSecret: ISecret;
  private verIdEmbeddedClientSecret: ISecret;
  private verIdEmbeddedWebhookSecret: ISecret;
  private zakenApiKey?: ISecret;
  private baseUrl: string;
  configuration: Configuration;
  api: apigatewayv2.HttpApi;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id);
    this.configuration = props.configuration;
    this.sessionsTable = props.sessionsTable.table;
    this.api = new apigatewayv2.HttpApi(this, 'mijnuitkering-api', {
      description: 'Mijn Uitkering webapplicatie',
    });

    // Store apigateway ID to be used in other stacks
    new StringParameter(this, 'ssm_api_1', {
      stringValue: this.api.httpApiId,
      parameterName: Statics.ssmApiGatewayId,
    });

    const subdomain = Statics.subDomain(props.branch);
    this.baseUrl = `https://${subdomain}.nijmegen.nl`;

    // Short lived PKCE verifiers (and tokens of unfinished logins) of VerID: shared between the login and auth lambda
    this.verIdCacheTable = new Table(this, 'verid-cache-table', {
      partitionKey: { name: 'pk', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.DESTROY, // Short lived data only
      // May hold ID tokens with the BSN of unfinished logins: same key as the sessions table
      encryption: TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: this.sessionsTable.encryptionKey,
    });
    this.verIdClientSecret = aws_secretsmanager.Secret.fromSecretNameV2(this, 'verid-client-secret', Statics._VerIdClientSecret);
    this.verIdEmbeddedClientSecret = aws_secretsmanager.Secret.fromSecretNameV2(this, 'verid-embedded-client-secret', Statics._VerIdEmbeddedClientSecret);
    this.verIdEmbeddedWebhookSecret = aws_secretsmanager.Secret.fromSecretNameV2(this, 'verid-embedded-webhook-secret', Statics._VerIdEmbeddedWebhookSecret);

    this.setFunctions(props.configuration);

    // Level of the shared Powertools logger for every function (DEBUG only where configured: development)
    this.node.findAll()
      .filter((construct): construct is ApiFunction => construct instanceof ApiFunction)
      .forEach(apiFunction => apiFunction.lambda.addEnvironment('POWERTOOLS_LOG_LEVEL', props.configuration.logLevel ?? 'INFO'));
  }

  /**
   * Environment both VerID flows (redirect and embedded) need
   */
  private verIdSharedEnvironment() {
    return {
      VERID_ISSUER_URI: StringParameter.valueForStringParameter(this, Statics._VerIdIssuerUri),
      VERID_SCOPE: StringParameter.valueForStringParameter(this, Statics._VerIdScope),
      // Demo wallets let anyone pick a BSN: the testNin scope must never work on production
      VERID_ALLOW_TEST_NIN: this.configuration.branch !== 'production' ? 'true' : 'false',
      VERID_CACHE_TABLE: this.verIdCacheTable.tableName,
    };
  }

  /**
   * Environment for lambdas that start or finish a VerID login (login and auth)
   */
  private verIdEnvironment() {
    return {
      ...this.verIdSharedEnvironment(),
      USE_YIVI_VERID: this.configuration.useYiviVerId ? 'true' : 'false', // Feature flag for VerID login
      VERID_CLIENT_ID: StringParameter.valueForStringParameter(this, Statics._VerIdClientId),
      VERID_REDIRECT_URL: StringParameter.valueForStringParameter(this, Statics._VerIdRedirectUrl),
      VERID_CLIENT_SECRET_ARN: this.verIdClientSecret.secretArn,
    };
  }

  private grantVerIdAccess(lambda: ApiFunction['lambda']) {
    this.verIdClientSecret.grantRead(lambda);
    this.verIdCacheTable.grantReadWriteData(lambda);
  }

  /**
   * Environment for lambdas of the VerID embedded flow (login: start session, auth: status poll, webhook)
   */
  private verIdEmbeddedEnvironment() {
    return {
      ...this.verIdSharedEnvironment(),
      USE_VERID_EMBEDDED: this.configuration.useVerIdEmbedded ? 'true' : 'false', // Feature flag for VerID embedded login
      VERID_EMBEDDED_CLIENT_ID: StringParameter.valueForStringParameter(this, Statics._VerIdEmbeddedClientId),
      VERID_EMBEDDED_CLIENT_SECRET_ARN: this.verIdEmbeddedClientSecret.secretArn,
      VERID_EMBEDDED_WEBHOOK_SECRET_ARN: this.verIdEmbeddedWebhookSecret.secretArn,
      // Public domain: the webhook reaches API Gateway through CloudFront
      VERID_EMBEDDED_WEBHOOK_URL: `${this.baseUrl}${Statics.verIdWebhookPath}`,
    };
  }

  private grantVerIdEmbeddedAccess(lambda: ApiFunction['lambda']) {
    this.verIdEmbeddedClientSecret.grantRead(lambda);
    this.verIdEmbeddedWebhookSecret.grantRead(lambda);
    this.verIdCacheTable.grantReadWriteData(lambda);
  }

  /**
   * Create and configure lambda's for all api routes, and
   * add routes to the gateway.
   * @param {string} baseUrl the application url
   */
  setFunctions(configuration: Configuration) {
    const tlsConfig = this.mtlsConfig(); // Note also used for uitkeringen endpoint
    const haalCentraalConfig = this.haalCentraalConfig();
    const openKlantConfig = this.openKlantConfig();
    /**
     * The login function generates a login URL and renders the login page.
     */
    const loginFunction = this.loginFunction();

    /**
     * The logout-function sets logout, unsets the session object and renders the logged-out page.
     */
    const logoutFunction = this.logoutFunction();

    /**
     * The auth function receives the callback from the OIDC-provider, validates the received ID-Token, and sets the session to loggedin.
     */
    const authFunction = this.authFunction(haalCentraalConfig, openKlantConfig);

    /**
     * The Home function show the homepage.
     */
    const homeFunction = this.homeFunction();

    /**
     * The Persoonsgegevens function show the homepage.
     */
    const persoonsGegevensFunction = this.persoonsgegevensFunction(haalCentraalConfig, openKlantConfig);

    /**
     * The uitkeringenfunction show your current uitkering.
     */
    const uitkeringenFunction = this.uitkeringenFunction(tlsConfig);


    /**
     * The zaken function show your current zaken.
     */
    const zakenFunction = this.zakenFunction();

    /**
     * The taken function show your current taken.
     */
    const takenFunction = this.takenFunction();

    /**
     * The taken function show your current zaken.
     */
    // const takenFunction = this.takenFunction();

    //MARK: Routes
    this.api.addRoutes({
      integration: new HttpLambdaIntegration('login', loginFunction.lambda),
      path: '/login',
      methods: [apigatewayv2.HttpMethod.GET],
    });

    this.api.addRoutes({
      integration: new HttpLambdaIntegration('logout', logoutFunction.lambda),
      path: '/logout',
      methods: [apigatewayv2.HttpMethod.GET],
    });

    this.api.addRoutes({
      integration: new HttpLambdaIntegration('auth', authFunction.lambda),
      path: '/auth',
      methods: [apigatewayv2.HttpMethod.GET],
    });

    this.api.addRoutes({ // Also availabel at / due to CloudFront defaultRootObject
      integration: new HttpLambdaIntegration('home', homeFunction.lambda),
      path: '/home',
      methods: [apigatewayv2.HttpMethod.GET],
    });

    this.api.addRoutes({
      integration: new HttpLambdaIntegration('persoonsgegevens', persoonsGegevensFunction.lambda),
      path: '/persoonsgegevens',
      methods: [apigatewayv2.HttpMethod.GET],
    });

    if (configuration.mijnContactGegevensLive) {
      this.api.addRoutes({
        integration: new HttpLambdaIntegration('persoonsgegevens-edit', persoonsGegevensFunction.lambda),
        path: '/persoonsgegevens/edit',
        methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.POST],
      });
      this.api.addRoutes({
        integration: new HttpLambdaIntegration('persoonsgegevens-verify', persoonsGegevensFunction.lambda),
        path: '/persoonsgegevens/verify',
        methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.POST],
      });
    }

    this.api.addRoutes({
      integration: new HttpLambdaIntegration('uitkeringen', uitkeringenFunction.lambda),
      path: '/uitkeringen',
      methods: [apigatewayv2.HttpMethod.GET],
    });

    new apigatewayv2.HttpRoute(this, 'zaken-route', {
      httpApi: this.api,
      integration: new HttpLambdaIntegration('zaken', zakenFunction.lambda),
      routeKey: apigatewayv2.HttpRouteKey.with('/zaken', apigatewayv2.HttpMethod.GET),
    });

    new apigatewayv2.HttpRoute(this, 'taken-route', {
      httpApi: this.api,
      integration: new HttpLambdaIntegration('taken', takenFunction.lambda),
      routeKey: apigatewayv2.HttpRouteKey.with('/taken', apigatewayv2.HttpMethod.GET),
    });

    new apigatewayv2.HttpRoute(this, 'zaak-route', {
      httpApi: this.api,
      integration: new HttpLambdaIntegration('zaak', zakenFunction.lambda),
      routeKey: apigatewayv2.HttpRouteKey.with('/zaken/{zaaksource}/{zaakid}', apigatewayv2.HttpMethod.GET),
    });

    new apigatewayv2.HttpRoute(this, 'download-route', {
      httpApi: this.api,
      integration: new HttpLambdaIntegration('zaak', zakenFunction.lambda),
      routeKey: apigatewayv2.HttpRouteKey.with('/zaken/{zaaksource}/{zaakid}/download/{file+}', apigatewayv2.HttpMethod.GET),
    });

    new apigatewayv2.HttpRoute(this, 'download-taak-route', {
      httpApi: this.api,
      integration: new HttpLambdaIntegration('zaak', zakenFunction.lambda),
      routeKey: apigatewayv2.HttpRouteKey.with('/zaken/{zaaksource}/{zaakid}/taak/{taakid}/download/{file+}', apigatewayv2.HttpMethod.GET),
    });

    if (configuration.useVerIdEmbedded) {
      this.addVerIdEmbeddedRoutes(loginFunction, authFunction);
    }

    if (configuration.mijnProductenLive) {
      const productenFunction = this.productenFunction();
      this.api.addRoutes({
        integration: new HttpLambdaIntegration('producten', productenFunction.lambda),
        path: '/producten',
        methods: [apigatewayv2.HttpMethod.GET],
      });
      this.api.addRoutes({
        integration: new HttpLambdaIntegration('producten-id', productenFunction.lambda),
        path: '/producten/{productid}',
        methods: [apigatewayv2.HttpMethod.GET],
      });
      this.grantZakenApiAccess(productenFunction);
    }
  }

  /**
   * VerID embedded: start a session (login), poll its status (auth) and receive the result from VerID (webhook)
   */
  private addVerIdEmbeddedRoutes(loginFunction: ApiFunction, authFunction: ApiFunction) {
    this.api.addRoutes({
      integration: new HttpLambdaIntegration('login-verid-session', loginFunction.lambda),
      path: '/login/verid/session',
      methods: [apigatewayv2.HttpMethod.POST],
    });

    this.api.addRoutes({
      integration: new HttpLambdaIntegration('login-verid-status', authFunction.lambda),
      path: '/login/verid/status',
      methods: [apigatewayv2.HttpMethod.GET],
    });

    const webhookFunction = this.verIdWebhookFunction();
    this.api.addRoutes({
      integration: new HttpLambdaIntegration('verid-webhook', webhookFunction.lambda),
      path: Statics.verIdWebhookPath,
      methods: [apigatewayv2.HttpMethod.POST],
    });

    new CfnOutput(this, 'VerIdEmbeddedWebhookUrl', {
      value: `${this.baseUrl}${Statics.verIdWebhookPath}`,
      description: 'Webhook URL of the VerID embedded flow, to register in VerID Studio',
    });
  }

  private verIdWebhookFunction() {
    const webhookFunction = new ApiFunction(this, 'verid-webhook-function', {
      description: 'VerID embedded webhook-lambda voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/veridwebhook',
      // No sessions table: the webhook never touches a user session, the poll (auth lambda) logs the user in
      applicationUrlBase: this.baseUrl,
      apiFunction: VeridWebhookFunction,
      timeout: Duration.seconds(10), // Cold start (secrets) plus the token exchange with VerID
      environment: {
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
        ...this.verIdEmbeddedEnvironment(),
      },
    });
    this.grantVerIdEmbeddedAccess(webhookFunction.lambda);
    this.monitorVerIdWebhookSignature(webhookFunction);
    return webhookFunction;
  }

  /**
   * With a wrong webhook secret every embedded login fails, but the lambda only logs a warning: the endpoint
   * is public, so a single bad signature is no error. Alarm when it keeps happening. Requests without a
   * signature (scanners) are logged as InvalidAssertionError and do not count.
   */
  private monitorVerIdWebhookSignature(webhookFunction: ApiFunction) {
    const metricFilter = new MetricFilter(this, 'verid-webhook-signature-filter', {
      logGroup: webhookFunction.lambda.logGroup,
      metricNamespace: `${Statics.projectName}/${webhookFunction.node.id}`,
      metricName: 'InvalidSignatures',
      filterPattern: FilterPattern.anyTerm('AuthorizationResponseError'),
      metricValue: '1',
    });
    metricFilter.applyRemovalPolicy(RemovalPolicy.DESTROY);

    const alarm = new Alarm(this, 'verid-webhook-signature-alarm', {
      metric: metricFilter.metric({ statistic: 'sum', period: Duration.minutes(15) }),
      evaluationPeriods: 1,
      threshold: 5,
      treatMissingData: TreatMissingData.NOT_BREACHING,
      alarmName: 'VerID webhook invalid signatures',
      alarmDescription: 'VerID webhooks are rejected because of an invalid signature (5 or more in 15 minutes). Check that the webhook secret matches the one in VerID Studio.',
    });
    alarm.applyRemovalPolicy(RemovalPolicy.DESTROY);
  }

  private mtlsConfig() {
    const privateKey = aws_secretsmanager.Secret.fromSecretNameV2(this, 'tls-key-secret', Statics.secretMTLSPrivateKey);
    const clientCert = StringParameter.fromStringParameterName(this, 'tlskey', Statics.ssmMTLSClientCert);
    const rootCert = StringParameter.fromStringParameterName(this, 'tlsrootca', Statics.ssmMTLSRootCA);
    const tlsConfig = { privateKey, clientCert, rootCert };
    return tlsConfig;
  }

  private haalCentraalConfig(): HaalCentraalConfig {
    const brpHaalCentraalApiKeySecret = aws_secretsmanager.Secret.fromSecretNameV2(this, 'brp-haal-centraal-api-key-auth-secret', Statics.ssmHaalCentraalApiKey);
    const brpHaalCentraalPrivateKeySecret = aws_secretsmanager.Secret.fromSecretNameV2(this, 'brp-haal-centraal-private-key-secret', Statics.ssmHaalCentraalPrivateKey);
    const brpHaalCentraalCertParameter = StringParameter.fromStringParameterName(this, 'brp-haal-centraal-cert', Statics.ssmHaalCentraalCert);
    return {
      privateKey: brpHaalCentraalPrivateKeySecret,
      clientCert: brpHaalCentraalCertParameter,
      apiKey: brpHaalCentraalApiKeySecret,
    };
  }

  private openKlantConfig(): OpenKlantConfig {
    const openKlantApiKey = Secret.fromSecretNameV2(this, 'openklant-api-key', Statics.ssmOpenKlantSecret);
    const openKlantEndpoint = StringParameter.fromStringParameterName(this, 'openklant-endpoint', Statics.ssmOpenKlantEndpoint);
    return {
      apiKey: openKlantApiKey,
      endpoint: openKlantEndpoint,
    };
  }

  private logoutFunction() {
    return new ApiFunction(this, 'logout-function', {
      description: 'Uitlog-pagina voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/logout',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      environment: {
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
      },
      apiFunction: LogoutFunction,
    });
  }

  private loginFunction() {
    const oidcSecret = aws_secretsmanager.Secret.fromSecretNameV2(this, 'oidc-secret-login', Statics._OIDCClientSecret);

    const loginFunction = new ApiFunction(this, 'login-function', {
      description: 'Login-pagina voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/login',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      apiFunction: LoginFunction,
      timeout: Duration.seconds(10), // Cold start (secrets) plus the VerID calls maybe will exceed the 3 second default
      environment: {
        // OIDC connection
        OIDC_CLIENT_SECRET_ARN: oidcSecret.secretArn,
        OIDC_CLIENT_ID: StringParameter.valueForStringParameter(this, Statics._OIDCClientID),
        OIDC_WELL_KNOWN: StringParameter.valueForStringParameter(this, Statics._OIDCClientWellKnown),
        OIDC_REDIRECT_URL: StringParameter.valueForStringParameter(this, Statics._OIDCClientRedirectUrl),

        DIGID_SCOPE: StringParameter.valueForStringParameter(this, Statics.ssmDIGIDScope),
        EHERKENNING_SCOPE: StringParameter.valueForStringParameter(this, Statics.ssmEherkenningScope),
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
        USE_GEMACHTIGD: this.configuration.useGemachtigd ? 'true' : 'false',
        ...this.verIdEnvironment(),
        ...(this.configuration.useVerIdEmbedded && {
          ...this.verIdEmbeddedEnvironment(),
          // Only the portal itself may start an embedded session (CSRF), same domains as CloudfrontStack
          VERID_EMBEDDED_ALLOWED_ORIGINS: [
            `https://${Statics.subDomain(this.configuration.branch)}.nijmegen.nl`,
            `https://${Statics.cspSubDomain(this.configuration.branch)}.csp-nijmegen.nl`,
          ].join(','),
        }),
      },
    });
    oidcSecret.grantRead(loginFunction.lambda);
    this.grantVerIdAccess(loginFunction.lambda);
    if (this.configuration.useVerIdEmbedded) {
      this.grantVerIdEmbeddedAccess(loginFunction.lambda);
    }
    return loginFunction;
  }

  private homeFunction() {
    const homeFunction = new ApiFunction(this, 'home-function', {
      description: 'Home-lambda voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/home',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      apiFunction: HomeFunction,
      functionProps: {
        timeout: Duration.seconds(15), // frontend async calls can take a while
        memorySize: 1024,
      },
      environment: {
        CONTACTGEGEVENS_LIVE: this.configuration.mijnContactGegevensLive ? 'True' : 'False',
        SHOW_PRODUCTEN: this.configuration.mijnProductenLive ? 'True' : 'False',
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
      },
    });

    if (this.configuration.useZakenFromAggregatorAPI) {
      this.grantZakenApiAccess(homeFunction);
    }
    return homeFunction;
  }

  private authFunction(haalCentraalConfig: HaalCentraalConfig, openKlantConfig: OpenKlantConfig) {
    const oidcSecret = aws_secretsmanager.Secret.fromSecretNameV2(this, 'oidc-secret-auth', Statics._OIDCClientSecret);

    const authFunction = new ApiFunction(this, 'auth-function', {
      description: 'Authenticatie-lambda voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/auth',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      timeout: Duration.seconds(10), // VerID: discovery, token exchange and signature check, then the Haal Centraal lookup
      environment: {
        // OIDC connection
        OIDC_CLIENT_SECRET_ARN: oidcSecret.secretArn,
        OIDC_CLIENT_ID: StringParameter.valueForStringParameter(this, Statics._OIDCClientID),
        OIDC_WELL_KNOWN: StringParameter.valueForStringParameter(this, Statics._OIDCClientWellKnown),
        OIDC_REDIRECT_URL: StringParameter.valueForStringParameter(this, Statics._OIDCClientRedirectUrl),

        DIGID_SCOPE: StringParameter.valueForStringParameter(this, Statics.ssmDIGIDScope),
        EHERKENNING_SCOPE: StringParameter.valueForStringParameter(this, Statics.ssmEherkenningScope),
        ...this.verIdEnvironment(),
        ...(this.configuration.useVerIdEmbedded && this.verIdEmbeddedEnvironment()),

        // Haal Centraal
        HAAL_CENTRAAL_CERT_SSM: haalCentraalConfig.clientCert.parameterName,
        HAAL_CENTRAAL_PRIVATE_KEY_ARN: haalCentraalConfig.privateKey.secretArn,
        HAAL_CENTRAAL_API_KEY_ARN: haalCentraalConfig.apiKey.secretArn,
        HAAL_CENTRAAL_BASE_URL: StringParameter.valueForStringParameter(this, Statics.ssmHaalCentraalBaseUrl),

        // OpenKlant
        OPENKLANT_API_KEY_ARN: openKlantConfig.apiKey.secretArn,
        OPENKLANT_API_ENDPOINT: openKlantConfig.endpoint.parameterName,
        CONTACTGEGEVENS_LIVE: this.configuration.mijnContactGegevensLive ? 'True' : 'False',

        NODE_OPTIONS: this.configuration.nodeOptions ?? '',

      },
      apiFunction: AuthFunction,
    });
    haalCentraalConfig.apiKey.grantRead(authFunction.lambda);
    haalCentraalConfig.privateKey.grantRead(authFunction.lambda);
    haalCentraalConfig.clientCert.grantRead(authFunction.lambda);
    openKlantConfig.apiKey.grantRead(authFunction.lambda);
    openKlantConfig.endpoint.grantRead(authFunction.lambda);
    oidcSecret.grantRead(authFunction.lambda);
    this.grantVerIdAccess(authFunction.lambda);
    if (this.configuration.useVerIdEmbedded) {
      this.grantVerIdEmbeddedAccess(authFunction.lambda);
    }

    return authFunction;
  }

  private persoonsgegevensFunction(haalCentraalConfig: HaalCentraalConfig, openKlantConfig: OpenKlantConfig) {

    const notifySecret = Secret.fromSecretNameV2(this, 'notify-secret', Statics.ssmNotifySecret);
    const notifyServiceId = StringParameter.fromStringParameterName(this, 'notify-service-id', Statics.ssmNotifyServiceId);
    const notifyBaseUrl = StringParameter.fromStringParameterName(this, 'notify-base-url', Statics.ssmNotifyBaseUrl);
    const notifyEmailTemplateId = StringParameter.fromStringParameterName(this, 'notify-email-template-id', Statics.ssmNotifyEmailTemplateId);
    const notifySmsTemplateId = StringParameter.fromStringParameterName(this, 'notify-sms-template-id', Statics.ssmNotifySmsTemplateId);

    const persoonsGegevensFunction = new ApiFunction(this, 'persoonsgegevens-function', {
      description: 'Authenticatie-lambda voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/persoonsgegevens',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      environment: {
        CONTACTGEGEVENS_LIVE: this.configuration.mijnContactGegevensLive ? 'True' : 'False',

        // Haal Centraal
        HAAL_CENTRAAL_CERT_SSM: haalCentraalConfig.clientCert.parameterName,
        HAAL_CENTRAAL_PRIVATE_KEY_ARN: haalCentraalConfig.privateKey.secretArn,
        HAAL_CENTRAAL_API_KEY_ARN: haalCentraalConfig.apiKey.secretArn,
        HAAL_CENTRAAL_BASE_URL: StringParameter.valueForStringParameter(this, Statics.ssmHaalCentraalBaseUrl),

        // OpenKlant
        OPENKLANT_API_KEY_ARN: openKlantConfig.apiKey.secretArn,
        OPENKLANT_API_ENDPOINT: openKlantConfig.endpoint.parameterName,

        // NotifyNL
        NOTIFY_SECRET_ARN: notifySecret.secretArn,
        NOTIFY_SERVICE_ID: notifyServiceId.parameterName,
        NOTIFY_BASE_URL: notifyBaseUrl.parameterName,
        NOTIFY_EMAIL_TEMPLATE_ID: notifyEmailTemplateId.parameterName,
        NOTIFY_SMS_TEMPLATE_ID: notifySmsTemplateId.parameterName,

        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
      },
      apiFunction: PersoonsgegevensFunction,
    });

    haalCentraalConfig.apiKey.grantRead(persoonsGegevensFunction.lambda);
    haalCentraalConfig.privateKey.grantRead(persoonsGegevensFunction.lambda);
    haalCentraalConfig.clientCert.grantRead(persoonsGegevensFunction.lambda);
    openKlantConfig.apiKey.grantRead(persoonsGegevensFunction.lambda);
    openKlantConfig.endpoint.grantRead(persoonsGegevensFunction.lambda);
    notifySecret.grantRead(persoonsGegevensFunction.lambda);
    notifyServiceId.grantRead(persoonsGegevensFunction.lambda);
    notifyBaseUrl.grantRead(persoonsGegevensFunction.lambda);
    notifyEmailTemplateId.grantRead(persoonsGegevensFunction.lambda);
    notifySmsTemplateId.grantRead(persoonsGegevensFunction.lambda);
    return persoonsGegevensFunction;
  }

  private uitkeringenFunction(mtlsConfig: TLSConfig) {
    const uitkeringenFunction = new ApiFunction(this, 'uitkeringen-function', {
      description: 'Uitkeringen-lambda voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/uitkeringen',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      environment: {
        MTLS_PRIVATE_KEY_ARN: mtlsConfig.privateKey.secretArn,
        MTLS_CLIENT_CERT_NAME: mtlsConfig.clientCert.parameterName,
        MTLS_ROOT_CA_NAME: mtlsConfig.rootCert.parameterName,
        UITKERING_API_URL: StringParameter.valueForStringParameter(this, Statics.ssmUitkeringsApiEndpointUrl),
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
      },
      apiFunction: UitkeringFunction,
    });
    mtlsConfig.privateKey.grantRead(uitkeringenFunction.lambda);
    mtlsConfig.clientCert.grantRead(uitkeringenFunction.lambda);
    mtlsConfig.rootCert.grantRead(uitkeringenFunction.lambda);
    return uitkeringenFunction;
  }


  private zakenFunction() {
    const jwtSecret = Secret.fromSecretNameV2(this, 'jwt-token-secret', Statics.vipJwtSecret);
    const tokenSecret = Secret.fromSecretNameV2(this, 'taken-token-secret', Statics.vipTakenSecret);
    const submissionstorageKey = Secret.fromSecretNameV2(this, 'taken-submission-secret', Statics.submissionstorageKey);
    const zakenFunction = new ApiFunction(this, 'zaken-function', {
      description: 'Zaken-lambda voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/zaken',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      environment: {
        VIP_JWT_SECRET_ARN: jwtSecret.secretArn,
        VIP_TAKEN_SECRET_ARN: tokenSecret.secretArn,
        SUBMISSIONSTORAGE_SECRET_ARN: submissionstorageKey.secretArn,
        VIP_JWT_USER_ID: StringParameter.valueForStringParameter(this, Statics.ssmOpenZaakUserId),
        VIP_JWT_CLIENT_ID: StringParameter.valueForStringParameter(this, Statics.ssmOpenZaakClientId),
        VIP_BASE_URL: StringParameter.valueForStringParameter(this, Statics.ssmOpenZaakBaseUrl),
        VIP_TOKEN_BASE_URL: StringParameter.valueForStringParameter(this, Statics.ssmOpenZaakTakenBaseUrl),
        SUBMISSIONSTORAGE_BASE_URL: StringParameter.valueForStringParameter(this, Statics.ssmSubmissionstorageBaseUrl),
        SUBMISSIONS_LIVE: this.configuration.zakenUseSubmissions ? 'true' : 'false',
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
      },
      apiFunction: ZakenFunction,
      functionProps: {
        timeout: Duration.seconds(15),
        memorySize: 1024,
      },
    });

    if (this.configuration.useZakenFromAggregatorAPI) {
      this.grantZakenApiAccess(zakenFunction);
    }

    jwtSecret.grantRead(zakenFunction.lambda);
    tokenSecret.grantRead(zakenFunction.lambda);
    submissionstorageKey.grantRead(zakenFunction.lambda);
    return zakenFunction;
  }

  private grantZakenApiAccess(handlerFunction: ApiFunction) {
    if (!this.zakenApiKey) {
      this.zakenApiKey = Secret.fromSecretNameV2(this, 'zakenapikey', Statics.zaakAggregatorApiGatewayApiKey);
    }
    const apiKey = this.zakenApiKey;
    handlerFunction.lambda.addEnvironment('ZAKEN_APIGATEWAY_BASEURL', StringParameter.valueForStringParameter(this, Statics.ssmZaakAggregatorApiGatewayEndpointUrl));
    handlerFunction.lambda.addEnvironment('ZAKEN_APIGATEWAY_APIKEY', apiKey.secretArn);
    apiKey.grantRead(handlerFunction.lambda);
  }

  private takenFunction() {
    const takenFunction = new ApiFunction(this, 'taken-function', {
      description: 'Taken-lambda voor de Mijn Nijmegen-applicatie.',
      codePath: 'app/taken',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      apiFunction: TakenFunction,
      functionProps: {
        timeout: Duration.seconds(15), // frontend async calls can take a while
        memorySize: 1024,
      },
      environment: {
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
      },
    });

    if (this.configuration.useZakenFromAggregatorAPI) {
      this.grantZakenApiAccess(takenFunction);
    }
    return takenFunction;
  }


  private productenFunction() {
    //TODO open producten secrets
    const arc_key = aws_secretsmanager.Secret.fromSecretNameV2(this, 'arc-key', Statics.ssmProductenArcApiKey);
    const msaCredentials = aws_secretsmanager.Secret.fromSecretNameV2(this, 'msa-credentials', Statics.ssmMsaCredentials);
    const productenFunction = new ApiFunction(this, 'producten-function', {
      description: 'Producten lambda om producten op te halen en tonen',
      codePath: 'app/producten',
      table: this.sessionsTable,
      tablePermissions: 'ReadWrite',
      applicationUrlBase: this.baseUrl,
      environment: {
        SHOW_PRODUCTEN: this.configuration.mijnProductenLive ? 'True' : 'False',
        ARC_BASEURL: StringParameter.valueForStringParameter(this, Statics.ssmProductenArcBaseUrl),
        ARC_APIKEY_ARN: arc_key.secretArn,
        NODE_OPTIONS: this.configuration.nodeOptions ?? '',
        MSA_CREDENTIALS: msaCredentials.secretArn,
      },
      apiFunction: ProductenFunction,
      timeout: Duration.seconds(30),
    });
    arc_key.grantRead(productenFunction.lambda);
    msaCredentials.grantRead(productenFunction.lambda);
    return productenFunction;
  }

  /**
   * Clean and return the apigateway subdomain placeholder
   * https://${Token[TOKEN.246]}.execute-api.eu-west-1.${Token[AWS.URLSuffix.3]}/
   * which can't be parsed by the URL class.
   *
   * @returns a domain-like string cleaned of protocol and trailing slash
   */
  domain(): string {
    const url = this.api.url;
    if (!url) { return ''; }
    let cleanedUrl = url
      .replace(/^https?:\/\//, '') //protocol
      .replace(/\/$/, ''); //optional trailing slash
    return cleanedUrl;
  }
}
