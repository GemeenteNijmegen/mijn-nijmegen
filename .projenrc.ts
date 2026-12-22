import { GemeenteNijmegenCdkApp } from '@gemeentenijmegen/projen-project-type';
import { Transform } from 'projen/lib/javascript';

const project = new GemeenteNijmegenCdkApp({
  cdkVersion: '2.22.0',
  defaultReleaseBranch: 'production',
  majorVersion: 1,
  name: 'mijnnijmegen',
  depsUpgradeOptions: {
    workflowOptions: {
      branches: ['development'],
    },
  },
  projenrcTs: true,
  deps: [
    // AWS
    '@aws-lambda-powertools/logger',
    '@aws-sdk/client-dynamodb',
    '@aws-sdk/client-secrets-manager',
    '@aws-sdk/lib-dynamodb',
    '@aws-solutions-constructs/aws-lambda-dynamodb',
    // Gemeente Nijmegen modules
    '@gemeentenijmegen/apiclient',
    '@gemeentenijmegen/apigateway-http',
    '@gemeentenijmegen/aws-constructs',
    '@gemeentenijmegen/cross-region-parameters',
    '@gemeentenijmegen/projen-project-type',
    '@gemeentenijmegen/session',
    '@gemeentenijmegen/utils',
    // Overig
    '@ver-id/embedded-node-client',
    '@ver-id/node-client',
    'axios',
    'chokidar',
    'content-disposition',
    'cookie',
    'dotenv',
    'jsonwebtoken',
    'mustache',
    'object-mapper',
    'openid-client',
    'validator',
    'xml2js',
    'zod',
  ], /* Runtime dependencies of this module. */
  devDeps: [
    // Types
    '@aws-sdk/types',
    '@types/aws-lambda',
    '@types/content-disposition',
    '@types/mustache',
    '@types/validator',
    // Test en build tooling
    '@aws-sdk/client-ssm',
    '@glen/jest-raw-loader',
    '@jest/globals@^30',
    '@playwright/test',
    '@ver-id/embedded-browser-client',
    'aws-sdk-client-mock',
    'axios-mock-adapter',
    'copyfiles',
    'esbuild',
    'jest-aws-client-mock',
    'jest-environment-jsdom',
    // Design system Gemeente Nijmegen
    '@gemeentenijmegen/components-css',
    '@gemeentenijmegen/design-tokens',
    '@gemeentenijmegen/font',
    '@gemeentenijmegen/layout-css',
    '@gemeentenijmegen/semantic-html',
    '@gemeentenijmegen/web-components',
    // Utrecht componenten (de meeste staan bewust op een exacte versie)
    '@utrecht/alert-css@4.0.2',
    '@utrecht/button-css@2.3.0',
    '@utrecht/button-group-css@1.4.0',
    '@utrecht/document-css@1.5.0',
    '@utrecht/form-field-css@3.0.1',
    '@utrecht/form-field-description-css@3.0.1',
    '@utrecht/form-field-error-message-css@3.0.1',
    '@utrecht/form-label-css@3.0.1',
    '@utrecht/heading-1-css@1.5.0',
    '@utrecht/heading-2-css@1.5.0',
    '@utrecht/heading-3-css@1.5.0',
    '@utrecht/heading-4-css@1.5.0',
    '@utrecht/heading-5-css@1.5.0',
    '@utrecht/heading-6-css@1.5.0',
    '@utrecht/link-css@1.6.0',
    '@utrecht/page-body-css',
    '@utrecht/paragraph-css@2.3.1',
    '@utrecht/pre-heading-css',
    '@utrecht/rich-text-css',
    '@utrecht/textbox-css@4.0.1',
  ], /* Build dependencies for this module. */
  jestOptions: {
    jestConfig: {
      setupFiles: ['dotenv/config'],
      moduleFileExtensions: [
        'js', 'json', 'jsx', 'ts', 'tsx', 'node', 'mustache',
      ],
      transform: {
        '\\.[jt]sx?$': new Transform('ts-jest', {
          isolatedModules: true,
        }),
        '^.+\\.mustache$': new Transform('@glen/jest-raw-loader'),
      },
      transformIgnorePatterns: [
        'node_modules/(?!(openid-client)/)',
      ],
      testPathIgnorePatterns: ['/node_modules/', '/cdk.out', '/test/playwright'],
      roots: ['src', 'test'],
      moduleNameMapper: {
        '^(\\.{1,2}/.*)\\.js$': '$1',
      },
    },
  },
  eslintOptions: {
    dirs: ['src'],
    devdirs: ['src/**/tests', '/test', '/build-tools'],
  },
  bundlerOptions: {
    loaders: {
      mustache: 'text',
    },
  },
  tsconfig: {
    compilerOptions: {
      isolatedModules: true,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
  },
  tsconfigDev: {
    compilerOptions: {
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
  },
  gitignore: [
    'src/app/**/tests/output',
    'test/playwright/report',
    'test/playwright/screenshots',
    'src/app/static-resources/static/styles/ds.*',
    'src/app/static-resources/static/styles/*.woff2',
    'src/app/static-resources/static/styles/*.woff',
    'src/app/static-resources/static/styles/*.ttf',
    'src/app/static-resources/static/js/web-components/',
    'src/app/static-resources/static/js/verid-embedded.js*',
    '/preview/',
  ],
});

// @gemeentenijmegen/apiclient pins an exact axios version, which stops npm from
// deduping it with our own axios dependency and breaks axios-mock-adapter in tests.
project.package.addPackageResolutions('axios@$axios');

const previewCmd = 'ts-node -P tsconfig.json --transpile-only -r ./src/preview/mustache-register.js';

project.addTask('preview', {
  exec: `${previewCmd} ./src/preview/render-previews.ts`,
  description: 'Render preview HTML for all pages once',
});

project.addTask('preview:watch', {
  exec: `${previewCmd} ./src/preview/watch.ts`,
  description: 'Watch templates and re-render preview HTML on changes',
});

const cssBundleTask = project.addTask('bundle:css-bundle', {
  exec: [
    'esbuild ./src/app/static-resources/static/styles/ds-input.js',
    '--bundle',
    '--target=node24',
    '--platform=node',
    '--outfile=./src/app/static-resources/static/styles/ds.js',
    '--loader:.css=css',
    '--loader:.mustache=text',
    '--loader:.woff2=file',
    '--loader:.woff=file',
    '--loader:.ttf=file',
    '--asset-names=[name]',
    '--sourcemap',
  ].join(' '),
  description: 'Bundle css from DS',
});
project.compileTask.spawn(cssBundleTask);

const veridEmbeddedTask = project.addTask('bundle:verid-embedded', {
  exec: [
    'esbuild ./src/app/static-resources/client/verid-embedded.ts',
    '--bundle',
    '--format=iife',
    '--target=es2020',
    '--platform=browser',
    '--minify',
    '--sourcemap',
    '--outfile=./src/app/static-resources/static/js/verid-embedded.js',
  ].join(' '),
  description: 'Bundle the Ver.iD embedded browser client',
});
project.compileTask.spawn(veridEmbeddedTask);

const copyWcTask = project.addTask('bundle:copy-web-components', {
  description: 'Copy NLDS web component IIFE bundles to static/js/web-components/, stripping CSS injection for CSP compliance',
  exec: 'node scripts/strip-web-component-css.mjs',
});
project.compileTask.spawn(copyWcTask);


project.synth();
