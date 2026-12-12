'use strict';

const chai = require('chai');
const runServerless = require('../../../../../../utils/run-serverless');

const expect = chai.expect;

describe('lib/plugins/aws/package/lib/mergeIamTemplates.test.js', () => {
  describe('No default role', () => {
    it('should not create role resource if there are no functions', async () => {
      const { cfTemplate, awsNaming } = await runServerless({
        fixture: 'aws',
        command: 'package',
      });
      const iamRoleLambdaExecution = awsNaming.getRoleLogicalId();
      expect(cfTemplate.Resources).to.not.have.property(iamRoleLambdaExecution);
    });

    it('should not create role resource with deprecated `provider.role`', async () => {
      const { cfTemplate, awsNaming } = await runServerless({
        fixture: 'function',
        command: 'package',
        configExt: {
          disabledDeprecations: ['PROVIDER_IAM_SETTINGS_V3'],
          provider: {
            name: 'aws',
            role: 'arn:aws:iam::YourAccountNumber:role/YourIamRole',
          },
        },
      });

      const IamRoleLambdaExecution = awsNaming.getRoleLogicalId();
      expect(cfTemplate.Resources).to.not.have.property(IamRoleLambdaExecution);
    });

    it('should not create role resource with `provider.iam.role`', async () => {
      const { cfTemplate, awsNaming } = await runServerless({
        fixture: 'function',
        command: 'package',
        configExt: {
          provider: {
            name: 'aws',
            iam: {
              role: 'arn:aws:iam::YourAccountNumber:role/YourIamRole',
            },
          },
        },
      });

      const IamRoleLambdaExecution = awsNaming.getRoleLogicalId();
      expect(cfTemplate.Resources).to.not.have.property(IamRoleLambdaExecution);
    });

    it('should not create role resource with all functions having `functions[].role`', async () => {
      const { cfTemplate, awsNaming } = await runServerless({
        fixture: 'function',
        command: 'package',
        configExt: {
          functions: {
            basic: {
              role: 'some:aws:arn:xx1:*:*',
            },
            other: {
              role: 'some:aws:arn:xx1:*:*',
            },
          },
        },
      });

      const IamRoleLambdaExecution = awsNaming.getRoleLogicalId();
      expect(cfTemplate.Resources).to.not.have.property(IamRoleLambdaExecution);
    });

    it('should not create role resource with all web functions having `webFunctions[].role`', async () => {
      const { cfTemplate, awsNaming } = await runServerless({
        fixture: 'web-function',
        command: 'package',
        configExt: {
          webFunctions: {
            basic: {
              role: 'arn:aws:iam::123456789012:role/web',
            },
          },
        },
      });

      const IamRoleLambdaExecution = awsNaming.getRoleLogicalId();
      expect(cfTemplate.Resources).to.not.have.property(IamRoleLambdaExecution);
    });

    it('should configure LogGroup resources with `provider.iam.role`', async () => {
      const { cfTemplate, awsNaming } = await runServerless({
        fixture: 'web-function',
        command: 'package',
        configExt: {
          provider: { iam: { role: 'arn:aws:iam::123456789012:role/web' } },
        },
      });

      expect(cfTemplate.Resources).to.not.have.property(awsNaming.getRoleLogicalId());
      expect(cfTemplate.Resources).to.have.property(
        awsNaming.getWebFunctionLogGroupLogicalId('basic')
      );
      expect(cfTemplate.Resources).to.have.property(
        awsNaming.getWebFunctionLocalLogGroupLogicalId('basic')
      );
    });
  });

  describe('Default role', () => {
    describe('Defaults', () => {
      let naming;
      let cfResources;
      let service;
      const arnLogPrefix = 'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}';

      before(async () => {
        const test = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            functions: {
              myFunction: {
                handler: 'index.handler',
              },
              myFunctionWithRole: {
                name: 'myCustomName',
                handler: 'index.handler',
                role: 'myCustRole0',
              },
              fnCondition: {
                handler: 'index.handler',
                condition: 'CreateFunctionCondition',
              },
            },
            resources: {
              Conditions: {
                CreateFunctionCondition: {
                  'Fn::Equals': ['true', 'true'],
                },
              },
            },
          },
        });
        const { cfTemplate, awsNaming, fixtureData } = test;
        cfResources = cfTemplate.Resources;
        naming = awsNaming;
        service = fixtureData.serviceConfig.service;
      });

      it('should not configure ManagedPolicyArns by default', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const { Properties } = cfResources[IamRoleLambdaExecution];
        expect(Properties).to.not.have.property('ManagedPolicyArns');
      });

      it('should add logGroup access policies if there are functions', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const { Properties } = cfResources[IamRoleLambdaExecution];

        const createLogStatement = Properties.Policies[0].PolicyDocument.Statement[0];
        expect(createLogStatement.Effect).to.be.equal('Allow');
        expect(createLogStatement.Action).to.be.deep.equal([
          'logs:CreateLogStream',
          'logs:CreateLogGroup',
          'logs:TagResource',
        ]);
        expect(createLogStatement.Resource).to.deep.includes({
          'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/${service}-dev*`,
        });
        expect(createLogStatement.Resource).to.deep.includes({
          'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/${service}-dev*:*`,
        });

        const putLogStatement = Properties.Policies[0].PolicyDocument.Statement[1];
        expect(putLogStatement.Effect).to.be.equal('Allow');
        expect(putLogStatement.Action).to.be.deep.equal(['logs:PutLogEvents']);
        expect(putLogStatement.Resource).to.deep.includes({
          'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/${service}-dev*:*:*`,
        });
      });

      it('should add logGroup access policies for custom named functions', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const { Properties } = cfResources[IamRoleLambdaExecution];

        const createLogStatement = Properties.Policies[0].PolicyDocument.Statement[0];
        expect(createLogStatement.Effect).to.be.equal('Allow');
        expect(createLogStatement.Action).to.be.deep.equal([
          'logs:CreateLogStream',
          'logs:CreateLogGroup',
          'logs:TagResource',
        ]);
        expect(createLogStatement.Resource).to.deep.includes({
          'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/myCustomName`,
        });
        expect(createLogStatement.Resource).to.deep.includes({
          'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/myCustomName:*`,
        });

        const putLogStatement = Properties.Policies[0].PolicyDocument.Statement[1];
        expect(putLogStatement.Effect).to.be.equal('Allow');
        expect(putLogStatement.Action).to.be.deep.equal(['logs:PutLogEvents']);
        expect(putLogStatement.Resource).to.deep.includes({
          'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/myCustomName:*:*`,
        });
      });

      it('should configure LogGroup resources for functions', () => {
        const myFunctionWithRole = naming.getLogGroupLogicalId('myFunctionWithRole');
        const myCustomName = cfResources[myFunctionWithRole];

        expect(myCustomName.Type).to.be.equal('AWS::Logs::LogGroup');
        expect(myCustomName.Properties.LogGroupName).to.be.equal('/aws/lambda/myCustomName');

        const myFunctionName = naming.getLogGroupLogicalId('myFunction');
        const myFunctionResource = cfResources[myFunctionName];

        expect(myFunctionResource.Type).to.be.equal('AWS::Logs::LogGroup');
        expect(myFunctionResource.Properties.LogGroupName).to.be.equal(
          `/aws/lambda/${service}-dev-myFunction`
        );

        const conditionFunctionName = naming.getLogGroupLogicalId('fnCondition');
        const conditionFunctionResource = cfResources[conditionFunctionName];

        expect(conditionFunctionResource.Type).to.be.equal('AWS::Logs::LogGroup');
        expect(conditionFunctionResource.Condition).to.be.equal('CreateFunctionCondition');
        expect(conditionFunctionResource).to.not.have.property('DeletionPolicy');
        expect(conditionFunctionResource).to.not.have.property('UpdateReplacePolicy');
      });
    });

    describe('Provider properties - deprecated properties', () => {
      let cfResources;
      let naming;

      before(async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            disabledDeprecations: ['PROVIDER_IAM_SETTINGS_V3'],
            provider: {
              iamRoleStatements: [
                {
                  Effect: 'Allow',
                  Resource: '*',
                  NotAction: 'iam:DeleteUser',
                },
              ],
              vpc: {
                securityGroupIds: ['xxx'],
                subnetIds: ['xxx'],
              },
              logRetentionInDays: 5,
              iamManagedPolicies: [
                'arn:aws:iam::123456789012:user/*',
                'arn:aws:s3:::my_corporate_bucket/Development/*',
                'arn:aws:iam::123456789012:u*',
              ],
              rolePermissionsBoundary: ['arn:aws:iam::123456789012:policy/XCompanyBoundaries'],
            },
          },
        });

        cfResources = cfTemplate.Resources;
        naming = awsNaming;
      });

      it('should support `provider.iamRoleStatements`', async () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const iamResource = cfResources[IamRoleLambdaExecution];
        const { Statement } = iamResource.Properties.Policies[0].PolicyDocument;

        expect(Statement).to.deep.includes({
          Effect: 'Allow',
          Resource: '*',
          NotAction: ['iam:DeleteUser'],
        });
      });
      it('should support `provider.iamManagedPolicies`', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const {
          Properties: { ManagedPolicyArns },
        } = cfResources[IamRoleLambdaExecution];

        expect(ManagedPolicyArns).to.deep.includes('arn:aws:iam::123456789012:user/*');
        expect(ManagedPolicyArns).to.deep.includes(
          'arn:aws:s3:::my_corporate_bucket/Development/*'
        );
        expect(ManagedPolicyArns).to.deep.includes('arn:aws:iam::123456789012:u*');
      });

      it('should support `provider.rolePermissionsBoundary`', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const {
          Properties: { PermissionsBoundary },
        } = cfResources[IamRoleLambdaExecution];
        expect(PermissionsBoundary).to.be.equal(
          'arn:aws:iam::123456789012:policy/XCompanyBoundaries'
        );
      });

      it('should support `provider.iam.role.permissionBoundary`', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            disabledDeprecations: ['PROVIDER_IAM_SETTINGS_V3'],
            provider: {
              iam: {
                role: {
                  permissionBoundary: ['arn:aws:iam::123456789012:policy/XCompanyBoundaries'],
                },
              },
            },
          },
        });

        const IamRoleLambdaExecution = awsNaming.getRoleLogicalId();
        const {
          Properties: { PermissionsBoundary },
        } = cfTemplate.Resources[IamRoleLambdaExecution];
        expect(PermissionsBoundary).to.be.equal(
          'arn:aws:iam::123456789012:policy/XCompanyBoundaries'
        );
      });
    });

    describe('Provider properties', () => {
      let cfResources;
      let naming;
      let service;

      before(async () => {
        const { cfTemplate, awsNaming, fixtureData } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            provider: {
              iam: {
                role: {
                  name: 'custom-default-role',
                  path: '/custom-role-path/',
                  statements: [
                    {
                      Effect: 'Allow',
                      Resource: '*',
                      NotAction: 'iam:DeleteUser',
                    },
                  ],
                  managedPolicies: [
                    'arn:aws:iam::123456789012:user/*',
                    'arn:aws:s3:::my_corporate_bucket/Development/*',
                    'arn:aws:iam::123456789012:u*',
                  ],
                  permissionsBoundary: ['arn:aws:iam::123456789012:policy/XCompanyBoundaries'],
                  tags: {
                    sweet: 'potato',
                  },
                },
              },
              vpc: {
                securityGroupIds: ['xxx'],
                subnetIds: ['xxx'],
              },
              logRetentionInDays: 5,
              logDataProtectionPolicy: {
                Name: 'data-protection-policy',
                Version: '2021-06-01',
                Statement: [],
              },
            },
          },
        });

        cfResources = cfTemplate.Resources;
        naming = awsNaming;
        service = fixtureData.serviceConfig.service;
      });

      it('should support `provider.iam.role.name`', async () => {
        const iamRoleLambdaResource = cfResources[naming.getRoleLogicalId()];
        expect(iamRoleLambdaResource.Properties.RoleName).to.be.eq('custom-default-role');
      });

      it('should support `provider.iam.role.path`', async () => {
        const iamRoleLambdaResource = cfResources[naming.getRoleLogicalId()];
        expect(iamRoleLambdaResource.Properties.Path).to.be.eq('/custom-role-path/');
      });

      it('should reject an invalid `provider.iam.role.path`', async () => {
        const customRolePath = '/invalid';
        await expect(
          runServerless({
            fixture: 'function',
            command: 'package',
            configExt: {
              provider: {
                iam: {
                  role: {
                    path: customRolePath,
                  },
                },
              },
            },
          })
        ).to.be.eventually.rejectedWith(/'provider.iam.role.path': must match pattern/);
      });

      it('should support `provider.iam.role.statements`', async () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const iamResource = cfResources[IamRoleLambdaExecution];
        const { Statement } = iamResource.Properties.Policies[0].PolicyDocument;

        expect(Statement).to.deep.includes({
          Effect: 'Allow',
          Resource: '*',
          NotAction: ['iam:DeleteUser'],
        });
      });

      it('should support `provider.iam.role.managedPolicies`', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const {
          Properties: { ManagedPolicyArns },
        } = cfResources[IamRoleLambdaExecution];

        expect(ManagedPolicyArns).to.deep.includes('arn:aws:iam::123456789012:user/*');
        expect(ManagedPolicyArns).to.deep.includes(
          'arn:aws:s3:::my_corporate_bucket/Development/*'
        );
        expect(ManagedPolicyArns).to.deep.includes('arn:aws:iam::123456789012:u*');
      });

      it('should support `provider.iam.role.permissionsBoundary`', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const {
          Properties: { PermissionsBoundary },
        } = cfResources[IamRoleLambdaExecution];
        expect(PermissionsBoundary).to.be.equal(
          'arn:aws:iam::123456789012:policy/XCompanyBoundaries'
        );
      });

      it('should support `provider.iam.role.permissionsBoundary` defined with CF intrinsic functions', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            provider: {
              iam: {
                role: {
                  permissionsBoundary: {
                    'Fn::Sub': 'arn:aws:iam::${AWS::AccountId}:policy/XCompanyBoundaries',
                  },
                },
              },
            },
          },
        });

        const IamRoleLambdaExecution = awsNaming.getRoleLogicalId();
        const {
          Properties: { PermissionsBoundary },
        } = cfTemplate.Resources[IamRoleLambdaExecution];
        expect(PermissionsBoundary).to.deep.includes({
          'Fn::Sub': 'arn:aws:iam::${AWS::AccountId}:policy/XCompanyBoundaries',
        });
      });

      it('should ensure needed IAM configuration when `provider.vpc` is configured', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const iamResource = cfResources[IamRoleLambdaExecution];

        expect(iamResource.Properties.ManagedPolicyArns).to.deep.includes({
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole',
            ],
          ],
        });
      });

      it('should support `provider.logRetentionInDays`', () => {
        const normalizedName = naming.getLogGroupLogicalId('basic');
        const iamResource = cfResources[normalizedName];
        expect(iamResource.Type).to.be.equal('AWS::Logs::LogGroup');
        expect(iamResource.Properties.RetentionInDays).to.be.equal(5);
        expect(iamResource.Properties.LogGroupName).to.be.equal(`/aws/lambda/${service}-dev-basic`);
      });

      it('should support `provider.logDataProtectionPolicy`', () => {
        const normalizedName = naming.getLogGroupLogicalId('basic');
        const iamResource = cfResources[normalizedName];
        expect(iamResource.Properties.DataProtectionPolicy.Name).to.equal('data-protection-policy');
      });

      it('should support `provider.logs.lambda.logGroupClass`', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            provider: {
              logs: {
                lambda: {
                  logGroupClass: 'infrequent_access',
                },
              },
            },
            functions: {
              fnStandardLogs: {
                handler: 'index.handler',
                logs: {
                  logGroupClass: 'standard',
                },
              },
              fnDisableLogs: {
                handler: 'index.handler',
                disableLogs: true,
              },
              fnLogFormat: {
                handler: 'index.handler',
                logs: {
                  logFormat: 'JSON',
                },
              },
            },
          },
        });

        expect(cfTemplate.Resources).to.have.property(
          awsNaming.getInfrequentAccessLogGroupLogicalId('basic')
        );
        expect(cfTemplate.Resources).to.not.have.property(
          awsNaming.getInfrequentAccessLogGroupLogicalId('fnStandardLogs')
        );
        expect(cfTemplate.Resources).to.not.have.property(
          awsNaming.getInfrequentAccessLogGroupLogicalId('fnDisableLogs')
        );
        expect(cfTemplate.Resources).to.not.have.property(
          awsNaming.getInfrequentAccessLogGroupLogicalId('fnLogFormat')
        );
      });

      it('should support `provider.iam.role.tags`', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const iamResource = cfResources[IamRoleLambdaExecution];
        expect(iamResource.Properties.Tags).to.eql([{ Key: 'sweet', Value: 'potato' }]);
      });

      it('should not create default role when `provider.iam.role` defined with CF intrinsic functions', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            provider: {
              iam: {
                role: {
                  'Fn::Sub': 'arn:aws:iam::${AWS::AccountId}:role/someRole',
                },
              },
            },
          },
        });

        expect(cfTemplate.Resources[awsNaming.getRoleLogicalId()]).to.be.undefined;
      });
    });

    describe('Function properties', () => {
      let cfResources;
      let naming;
      let serverless;
      const customFunctionName = 'foo-bar';
      before(async () => {
        const {
          awsNaming,
          cfTemplate,
          serverless: serverlessInstance,
        } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            functions: {
              fnDisableLogs: {
                handler: 'index.handler',
                disableLogs: true,
              },
              fnLogRetentionInDays: {
                handler: 'index.handler',
                logRetentionInDays: 5,
              },
              fnLogDataProtectionPolicy: {
                handler: 'index.handler',
                logDataProtectionPolicy: {
                  Name: 'data-protection-policy',
                  Version: '2021-06-01',
                  Statement: [],
                },
              },
              fnInfrequentAccessLogs: {
                handler: 'index.handler',
                condition: 'CreateFunctionCondition',
                logRetentionInDays: 5,
                logDataProtectionPolicy: {
                  Name: 'data-protection-policy',
                  Version: '2021-06-01',
                  Statement: [],
                },
                logs: {
                  logGroupClass: 'infrequent_access',
                },
              },
              fnInfrequentAccessLogsCustomName: {
                name: 'infrequent-access-logs',
                handler: 'index.handler',
                logs: {
                  logGroupClass: 'infrequent_access',
                },
              },
              fnWithVpc: {
                handler: 'index.handler',
                vpc: {
                  securityGroupIds: ['xxx'],
                  subnetIds: ['xxx'],
                },
              },
              fnHaveCustomName: {
                name: customFunctionName,
                handler: 'index.handler',
                disableLogs: true,
              },
            },
            resources: {
              Conditions: {
                CreateFunctionCondition: {
                  'Fn::Equals': ['true', 'true'],
                },
              },
            },
          },
        });
        cfResources = cfTemplate.Resources;
        naming = awsNaming;
        serverless = serverlessInstance;
      });

      it('should ensure needed IAM configuration when `functions[].vpc` is configured', () => {
        const IamRoleLambdaExecution = naming.getRoleLogicalId();
        const { Properties } = cfResources[IamRoleLambdaExecution];
        expect(Properties.ManagedPolicyArns).to.deep.includes({
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole',
            ],
          ],
        });
      });

      it('should not update the default role for a function with its own role', async () => {
        const { awsNaming, cfTemplate } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            provider: {
              vpc: {
                subnetIds: ['subnet-01010101'],
                securityGroupIds: ['sg-0a0a0a0a'],
              },
            },
            functions: {
              basic: {
                role: 'arn:aws:iam::123456789012:role/functionRole',
                tracing: 'Active',
              },
              other: {
                vpc: null,
              },
            },
          },
        });

        const { Properties } = cfTemplate.Resources[awsNaming.getRoleLogicalId()];
        expect(Properties.ManagedPolicyArns).to.equal(undefined);
        expect(
          Properties.Policies[0].PolicyDocument.Statement.flatMap((statement) => statement.Action)
        ).not.to.include('xray:PutTraceSegments');
      });

      it('should support `functions[].disableLogs`', async () => {
        const functionName = serverless.service.getFunction('fnDisableLogs').name;
        const functionLogGroupName = naming.getLogGroupName(functionName);

        expect(cfResources).to.not.have.property(functionLogGroupName);
      });

      it('should support `functions[].logRetentionInDays`', async () => {
        const functionName = serverless.service.getFunction('fnLogRetentionInDays').name;
        const normalizedName = naming.getLogGroupLogicalId('fnLogRetentionInDays');
        const logResource = cfResources[normalizedName];

        expect(logResource.Type).to.be.equal('AWS::Logs::LogGroup');
        expect(logResource.Properties.RetentionInDays).to.be.equal(5);
        expect(logResource.Properties.LogGroupName).to.be.equal(
          naming.getLogGroupName(functionName)
        );
      });

      it('should support `functions[].logDataProtectionPolicy`', async () => {
        const functionName = serverless.service.getFunction('fnLogDataProtectionPolicy').name;
        const normalizedName = naming.getLogGroupLogicalId('fnLogDataProtectionPolicy');
        const logResource = cfResources[normalizedName];

        expect(logResource.Type).to.be.equal('AWS::Logs::LogGroup');
        expect(logResource.Properties.DataProtectionPolicy.Name).to.equal('data-protection-policy');
        expect(logResource.Properties.LogGroupName).to.be.equal(
          naming.getLogGroupName(functionName)
        );
      });

      it('should support `functions[].logs.logGroupClass`', () => {
        const functionName = serverless.service.getFunction('fnInfrequentAccessLogs').name;

        expect(
          cfResources[naming.getInfrequentAccessLogGroupLogicalId('fnInfrequentAccessLogs')]
        ).to.deep.equal({
          Type: 'AWS::Logs::LogGroup',
          Condition: 'CreateFunctionCondition',
          Properties: {
            LogGroupName: naming.getInfrequentAccessLogGroupName(functionName),
            RetentionInDays: 5,
            DataProtectionPolicy: {
              Name: 'data-protection-policy',
              Version: '2021-06-01',
              Statement: [],
            },
            LogGroupClass: 'INFREQUENT_ACCESS',
          },
        });
        expect(cfResources[naming.getLogGroupLogicalId('fnInfrequentAccessLogs')]).to.deep.equal({
          Type: 'AWS::Logs::LogGroup',
          Condition: 'CreateFunctionCondition',
          Properties: {
            LogGroupName: naming.getLogGroupName(functionName),
            RetentionInDays: 5,
            DataProtectionPolicy: {
              Name: 'data-protection-policy',
              Version: '2021-06-01',
              Statement: [],
            },
          },
        });
      });

      it('should grant access to both log groups of custom named functions with Infrequent Access logs', () => {
        const [createLogStatement, putLogStatement] =
          cfResources[naming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument.Statement;
        const logGroupArnPrefix =
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/';

        expect(createLogStatement.Resource).to.deep.include({
          'Fn::Sub': `${logGroupArnPrefix}infrequent-access-logs-ia`,
        });
        expect(createLogStatement.Resource).to.deep.include({
          'Fn::Sub': `${logGroupArnPrefix}infrequent-access-logs-ia:*`,
        });
        expect(createLogStatement.Resource).to.deep.include({
          'Fn::Sub': `${logGroupArnPrefix}infrequent-access-logs`,
        });
        expect(createLogStatement.Resource).to.deep.include({
          'Fn::Sub': `${logGroupArnPrefix}infrequent-access-logs:*`,
        });
        expect(putLogStatement.Resource).to.deep.include({
          'Fn::Sub': `${logGroupArnPrefix}infrequent-access-logs-ia:*:*`,
        });
        expect(putLogStatement.Resource).to.deep.include({
          'Fn::Sub': `${logGroupArnPrefix}infrequent-access-logs:*:*`,
        });
      });

      it('should reject an Infrequent Access log group named like the log group of another function', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            command: 'package',
            configExt: {
              functions: {
                'basic': {
                  logs: {
                    logGroupClass: 'infrequent_access',
                  },
                },
                'basic-ia': {
                  handler: 'index.handler',
                },
              },
            },
          })
        ).to.be.eventually.rejected.and.have.property(
          'code',
          'FUNCTION_INFREQUENT_ACCESS_LOG_GROUP_NAME_ALREADY_IN_USE'
        );
      });

      it('should reject an Infrequent Access log group named like the log group of a function with disabled logs', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            command: 'package',
            configExt: {
              functions: {
                'basic': {
                  logs: {
                    logGroupClass: 'infrequent_access',
                  },
                },
                'basic-ia': {
                  handler: 'index.handler',
                  disableLogs: true,
                },
              },
            },
          })
        ).to.be.eventually.rejected.and.have.property(
          'code',
          'FUNCTION_INFREQUENT_ACCESS_LOG_GROUP_NAME_ALREADY_IN_USE'
        );
      });

      it('should not have allow rights to put logs for custom named function when disableLogs option is enabled', async () => {
        expect(
          cfResources[naming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument.Statement[0]
            .Resource
        ).to.not.deep.include({
          'Fn::Sub':
            'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:' +
            `log-group:/aws/lambda/${customFunctionName}:*`,
        });
        expect(
          cfResources[naming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument.Statement[0]
            .Resource
        ).to.not.deep.include({
          'Fn::Sub':
            'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:' +
            `log-group:/aws/lambda/${customFunctionName}`,
        });
        expect(
          cfResources[naming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument.Statement[1]
            .Resource
        ).to.not.deep.include({
          'Fn::Sub':
            'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:' +
            `log-group:/aws/lambda/${customFunctionName}:*`,
        });
      });

      it('should have deny policy when disableLogs option is enabled`', async () => {
        const functionName = serverless.service.getFunction('fnDisableLogs').name;
        const functionLogGroupName = naming.getLogGroupName(functionName);

        expect(
          cfResources[naming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument.Statement
        ).to.deep.include({
          Effect: 'Deny',
          Action: 'logs:PutLogEvents',
          Resource: [
            {
              'Fn::Sub':
                'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
                `:log-group:${functionLogGroupName}:*`,
            },
          ],
        });
      });

      it('should add durable execution permissions when durableConfig is configured', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            functions: {
              basic: {
                runtime: 'nodejs24.x',
                durableConfig: {
                  executionTimeout: 3600,
                },
              },
            },
          },
        });

        const { Properties } = cfTemplate.Resources[awsNaming.getRoleLogicalId()];
        const functionName =
          cfTemplate.Resources[awsNaming.getLambdaLogicalId('basic')].Properties.FunctionName;

        expect(Properties.ManagedPolicyArns || []).to.not.deep.include({
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':iam::aws:policy/service-role/AWSLambdaBasicDurableExecutionRolePolicy',
            ],
          ],
        });
        expect(Properties.Policies[0].PolicyDocument.Statement).to.deep.include({
          Effect: 'Allow',
          Action: ['lambda:CheckpointDurableExecution', 'lambda:GetDurableExecutionState'],
          Resource: [
            {
              'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${functionName}:*/durable-execution/*/*`,
            },
          ],
        });
      });

      it('should add durable execution permissions when durableConfig references the generated role', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            functions: {
              basic: {
                runtime: 'nodejs24.x',
                role: {
                  'Fn::GetAtt': ['IamRoleLambdaExecution', 'Arn'],
                },
                durableConfig: {
                  executionTimeout: 3600,
                },
              },
            },
          },
        });

        const { Properties } = cfTemplate.Resources[awsNaming.getRoleLogicalId()];
        const functionName =
          cfTemplate.Resources[awsNaming.getLambdaLogicalId('basic')].Properties.FunctionName;

        expect(Properties.Policies[0].PolicyDocument.Statement).to.deep.include({
          Effect: 'Allow',
          Action: ['lambda:CheckpointDurableExecution', 'lambda:GetDurableExecutionState'],
          Resource: [
            {
              'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${functionName}:*/durable-execution/*/*`,
            },
          ],
        });
      });

      it('should include all generated-role durable functions in durable execution permissions', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            functions: {
              first: {
                handler: 'first.handler',
                runtime: 'nodejs24.x',
                durableConfig: {
                  executionTimeout: 3600,
                },
              },
              second: {
                handler: 'second.handler',
                runtime: 'python3.13',
                durableConfig: {
                  executionTimeout: 3600,
                },
              },
            },
          },
        });

        const { Properties } = cfTemplate.Resources[awsNaming.getRoleLogicalId()];
        const durableStatement = Properties.Policies[0].PolicyDocument.Statement.find(
          ({ Action }) => JSON.stringify(Action).includes('CheckpointDurableExecution')
        );
        expect(durableStatement.Resource).to.have.deep.members(
          ['first', 'second'].map((functionName) => {
            const resolvedName =
              cfTemplate.Resources[awsNaming.getLambdaLogicalId(functionName)].Properties
                .FunctionName;
            return {
              'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${resolvedName}:*/durable-execution/*/*`,
            };
          })
        );
      });

      it('should not add durable execution permissions when only custom-role functions use durableConfig', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'function',
          command: 'package',
          configExt: {
            resources: {
              Resources: {
                CustomDurableRole: {
                  Type: 'AWS::IAM::Role',
                  Properties: {
                    AssumeRolePolicyDocument: {},
                  },
                },
              },
            },
            functions: {
              basic: {
                runtime: 'nodejs24.x',
                role: {
                  'Fn::GetAtt': ['CustomDurableRole', 'Arn'],
                },
                durableConfig: {
                  executionTimeout: 3600,
                },
              },
              other: {},
            },
          },
        });

        const { Properties } = cfTemplate.Resources[awsNaming.getRoleLogicalId()];
        expect(Properties.ManagedPolicyArns || []).to.not.deep.include({
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':iam::aws:policy/service-role/AWSLambdaBasicDurableExecutionRolePolicy',
            ],
          ],
        });
        expect(
          Properties.Policies[0].PolicyDocument.Statement.some(({ Action }) => {
            return JSON.stringify(Action).includes('CheckpointDurableExecution');
          })
        ).to.equal(false);
      });
    });

    describe('Web function properties', () => {
      let naming;
      let cfResources;
      let service;
      const arnLogPrefix = 'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}';

      before(async () => {
        const { cfTemplate, awsNaming, fixtureData } = await runServerless({
          fixture: 'web-function',
          command: 'package',
          configExt: {
            provider: {
              logRetentionInDays: 14,
              logDataProtectionPolicy: {
                Name: 'provider-data-protection-policy',
                Version: '2021-06-01',
                Statement: [],
              },
            },
            functions: {
              myFunction: {
                handler: 'index.handler',
              },
            },
            webFunctions: {
              webCustomName: {
                name: 'myCustomWebName',
              },
              webLogs: {
                logRetentionInDays: 5,
                logDataProtectionPolicy: {
                  Name: 'data-protection-policy',
                  Version: '2021-06-01',
                  Statement: [],
                },
              },
            },
          },
        });
        cfResources = cfTemplate.Resources;
        naming = awsNaming;
        service = fixtureData.serviceConfig.service;
      });

      it('should add logGroup access policies for functions and web functions', () => {
        const { Statement } =
          cfResources[naming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument;
        const allRegionsArnLogPrefix = 'arn:${AWS::Partition}:logs:*:${AWS::AccountId}';

        expect(Statement[0].Action).to.be.deep.equal([
          'logs:CreateLogStream',
          'logs:CreateLogGroup',
          'logs:TagResource',
        ]);
        expect(Statement[0].Resource).to.deep.equal([
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/${service}-dev*` },
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/${service}-dev*:*` },
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/myCustomWebName` },
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/myCustomWebName:*` },
          {
            'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/myCustomWebName.local`,
          },
          {
            'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/myCustomWebName.local:*`,
          },
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/${service}-dev*` },
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/${service}-dev*:*` },
          {
            'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/${service}-dev*.local`,
          },
          {
            'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/${service}-dev*.local:*`,
          },
        ]);

        expect(Statement[1].Action).to.be.deep.equal(['logs:PutLogEvents']);
        expect(Statement[1].Resource).to.deep.equal([
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/${service}-dev*:*:*` },
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/myCustomWebName:*:*` },
          {
            'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/myCustomWebName.local:*:*`,
          },
          { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/${service}-dev*:*:*` },
          {
            'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/${service}-dev*.local:*:*`,
          },
        ]);
      });

      it('should configure LogGroup resources for web functions', () => {
        expect(cfResources[naming.getWebFunctionLogGroupLogicalId('basic')]).to.deep.equal({
          Type: 'AWS::Logs::LogGroup',
          Properties: {
            LogGroupName: `/aws/lambda/web/${service}-dev-basic`,
            RetentionInDays: 14,
            DataProtectionPolicy: {
              Name: 'provider-data-protection-policy',
              Version: '2021-06-01',
              Statement: [],
            },
          },
        });
        expect(cfResources[naming.getWebFunctionLocalLogGroupLogicalId('basic')]).to.deep.equal({
          Type: 'AWS::Logs::LogGroup',
          Properties: {
            LogGroupName: `/aws/lambda/web/${service}-dev-basic.local`,
            RetentionInDays: 14,
            DataProtectionPolicy: {
              Name: 'provider-data-protection-policy',
              Version: '2021-06-01',
              Statement: [],
            },
          },
        });
        expect(
          cfResources[naming.getWebFunctionLogGroupLogicalId('webCustomName')].Properties
            .LogGroupName
        ).to.equal('/aws/lambda/web/myCustomWebName');
      });

      it('should support `webFunctions[].logRetentionInDays` and `webFunctions[].logDataProtectionPolicy`', () => {
        for (const logGroupLogicalId of [
          naming.getWebFunctionLogGroupLogicalId('webLogs'),
          naming.getWebFunctionLocalLogGroupLogicalId('webLogs'),
        ]) {
          const { Properties } = cfResources[logGroupLogicalId];

          expect(Properties.RetentionInDays).to.equal(5);
          expect(Properties.DataProtectionPolicy.Name).to.equal('data-protection-policy');
        }
      });

      it('should create role resource if a web function has no `webFunctions[].role`', async () => {
        const { cfTemplate, awsNaming } = await runServerless({
          fixture: 'web-function',
          command: 'package',
          configExt: {
            functions: {
              withRole: {
                handler: 'index.handler',
                role: 'arn:aws:iam::123456789012:role/function',
              },
            },
          },
        });

        expect(cfTemplate.Resources).to.have.property(awsNaming.getRoleLogicalId());
      });

      describe('without functions', () => {
        let roleProperties;
        let webService;

        before(async () => {
          const { cfTemplate, awsNaming, fixtureData } = await runServerless({
            fixture: 'web-function',
            command: 'package',
            configExt: {
              provider: {
                vpc: { securityGroupIds: ['sg-0a0a0a0a'], subnetIds: ['subnet-01010101'] },
              },
              webFunctions: {
                basic: {
                  kmsKeyArn:
                    'arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab',
                },
              },
            },
          });
          roleProperties = cfTemplate.Resources[awsNaming.getRoleLogicalId()].Properties;
          webService = fixtureData.serviceConfig.service;
        });

        it('should add logGroup access policies for the web functions only', () => {
          const { Statement } = roleProperties.Policies[0].PolicyDocument;
          const allRegionsArnLogPrefix = 'arn:${AWS::Partition}:logs:*:${AWS::AccountId}';

          expect(Statement[0].Resource).to.deep.equal([
            { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/${webService}-dev*` },
            { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/${webService}-dev*:*` },
            {
              'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/${webService}-dev*.local`,
            },
            {
              'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/${webService}-dev*.local:*`,
            },
          ]);
          expect(Statement[1].Resource).to.deep.equal([
            { 'Fn::Sub': `${arnLogPrefix}:log-group:/aws/lambda/web/${webService}-dev*:*:*` },
            {
              'Fn::Sub': `${allRegionsArnLogPrefix}:log-group:/aws/lambda/web/${webService}-dev*.local:*:*`,
            },
          ]);
        });

        it('should not add a statement for `webFunctions[].kmsKeyArn`, which Lambda uses through the key policy', () => {
          expect(
            JSON.stringify(roleProperties.Policies[0].PolicyDocument.Statement)
          ).to.not.include('kms:');
        });

        it('should not attach the VPC policy for `provider.vpc`, which does not apply to web functions', () => {
          expect(roleProperties).to.not.have.property('ManagedPolicyArns');
        });
      });
    });
  });
});
