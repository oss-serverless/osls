'use strict';

const chai = require('chai');
const runServerless = require('../../../../../../../utils/run-serverless');

const { expect } = chai;

describe('test/unit/lib/plugins/aws/package/compile/events/kafka.test.js', () => {
  const saslScram256AuthArn =
    'arn:aws:secretsmanager:us-east-1:01234567890:secret:SaslScram256Auth';
  const clientCertificateTlsAuthArn =
    'arn:aws:secretsmanager:us-east-1:01234567890:secret:clientCertificateTlsAuth';
  const serverRootCaCertificateArn =
    'arn:aws:secretsmanager:us-east-1:01234567890:secret:ServerRootCaCertificate';

  const topic = 'TestingTopic';
  const enabled = false;
  const startingPosition = 'LATEST';
  const batchSize = 5000;
  const maximumBatchingWindow = 20;
  const maximumRetryAttempts = 0;
  const bisectBatchOnFunctionError = false;
  const maximumRecordAgeInSeconds = -1;
  const functionResponseType = 'ReportBatchItemFailures';
  const filterPatterns = [{ eventName: 'INSERT' }];
  const provisionedPollerConfig = { minimumPollers: 1, maximumPollers: 10 };

  describe('when there are kafka events defined', () => {
    let minimalEventSourceMappingResource;
    let allParamsEventSourceMappingResource;
    let defaultIamRole;
    let naming;

    before(async () => {
      const { awsNaming, cfTemplate } = await runServerless({
        fixture: 'function',
        configExt: {
          functions: {
            basic: {
              events: [
                {
                  kafka: {
                    topic,
                    bootstrapServers: ['abc.xyz:9092'],
                    accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                  },
                },
              ],
            },
            other: {
              events: [
                {
                  kafka: {
                    topic,
                    bootstrapServers: ['abc.xyz:9092'],
                    accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                    batchSize,
                    maximumBatchingWindow,
                    enabled,
                    startingPosition,
                    maximumRetryAttempts,
                    bisectBatchOnFunctionError,
                    // A string, as a variable such as ${env:...} resolves to
                    maximumRecordAgeInSeconds: String(maximumRecordAgeInSeconds),
                    functionResponseType,
                    filterPatterns,
                    provisionedPollerConfig,
                  },
                },
              ],
            },
          },
        },
        command: 'package',
      });
      naming = awsNaming;
      minimalEventSourceMappingResource =
        cfTemplate.Resources[naming.getKafkaEventLogicalId('basic', 'TestingTopic')];
      allParamsEventSourceMappingResource =
        cfTemplate.Resources[naming.getKafkaEventLogicalId('other', 'TestingTopic')];
      defaultIamRole = cfTemplate.Resources.IamRoleLambdaExecution;
    });

    it('should correctly compile EventSourceMapping resource properties with minimal configuration', () => {
      expect(minimalEventSourceMappingResource.Properties).to.deep.equal({
        SelfManagedEventSource: {
          Endpoints: {
            KafkaBootstrapServers: ['abc.xyz:9092'],
          },
        },
        SourceAccessConfigurations: [
          {
            Type: 'SASL_SCRAM_256_AUTH',
            URI: saslScram256AuthArn,
          },
        ],
        StartingPosition: 'TRIM_HORIZON',
        Topics: [topic],
        FunctionName: {
          'Fn::GetAtt': [naming.getLambdaLogicalId('basic'), 'Arn'],
        },
      });
    });

    it('should update default IAM role with SecretsManager statement', () => {
      expect(defaultIamRole.Properties.Policies[0].PolicyDocument.Statement).to.deep.include({
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: [saslScram256AuthArn],
      });
    });

    it('should correctly compile EventSourceMapping resource DependsOn ', () => {
      expect(minimalEventSourceMappingResource.DependsOn).to.contain('IamRoleLambdaExecution');
      expect(allParamsEventSourceMappingResource.DependsOn).to.contain('IamRoleLambdaExecution');
    });

    it('should correctly compile EventSourceMapping resource with all parameters', () => {
      expect(allParamsEventSourceMappingResource.Properties).to.deep.equal({
        BatchSize: batchSize,
        MaximumBatchingWindowInSeconds: maximumBatchingWindow,
        Enabled: enabled,
        SelfManagedEventSource: {
          Endpoints: {
            KafkaBootstrapServers: ['abc.xyz:9092'],
          },
        },
        SourceAccessConfigurations: [
          {
            Type: 'SASL_SCRAM_256_AUTH',
            URI: saslScram256AuthArn,
          },
        ],
        StartingPosition: startingPosition,
        Topics: [topic],
        FunctionName: {
          'Fn::GetAtt': [naming.getLambdaLogicalId('other'), 'Arn'],
        },
        MaximumRetryAttempts: maximumRetryAttempts,
        BisectBatchOnFunctionError: bisectBatchOnFunctionError,
        MaximumRecordAgeInSeconds: maximumRecordAgeInSeconds,
        FunctionResponseTypes: [functionResponseType],
        FilterCriteria: {
          Filters: [
            {
              Pattern: JSON.stringify({
                eventName: 'INSERT',
              }),
            },
          ],
        },
        ProvisionedPollerConfig: {
          MinimumPollers: 1,
          MaximumPollers: 10,
        },
      });
    });
  });

  describe('configuring kafka events', () => {
    const runCompileEventSourceMappingTest = async (eventConfig) => {
      const { awsNaming, cfTemplate } = await runServerless({
        fixture: 'function',
        configExt: {
          functions: {
            basic: {
              events: [
                {
                  kafka: eventConfig.event,
                },
              ],
            },
          },
        },
        command: 'package',
      });

      const eventSourceMappingResource =
        cfTemplate.Resources[awsNaming.getKafkaEventLogicalId('basic', 'TestingTopic')];
      expect(eventSourceMappingResource.Properties).to.deep.equal(eventConfig.resource(awsNaming));
    };

    describe('accessConfigurations', () => {
      it('should correctly compile EventSourceMapping resource properties for VPC_SECURITY_GROUP and VPC_SUBNET', async () => {
        const vpcSecurityGroup = 'sg-abc4567890';
        const vpcSubnet = 'subnet-abc4567890';

        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: { vpcSecurityGroup, vpcSubnet },
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'VPC_SECURITY_GROUP',
                  URI: `security_group:${vpcSecurityGroup}`,
                },
                {
                  Type: 'VPC_SUBNET',
                  URI: `subnet:${vpcSubnet}`,
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should correctly compile EventSourceMapping resource properties for multiple VPC_SUBNETS', async () => {
        const vpcSecurityGroup = 'sg-abc4567890';

        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: {
              vpcSubnet: ['subnet-0011001100', 'subnet-0022002200'],
              vpcSecurityGroup,
            },
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'VPC_SUBNET',
                  URI: 'subnet:subnet-0011001100',
                },
                {
                  Type: 'VPC_SUBNET',
                  URI: 'subnet:subnet-0022002200',
                },
                {
                  Type: 'VPC_SECURITY_GROUP',
                  URI: `security_group:${vpcSecurityGroup}`,
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should fail to compile EventSourceMapping resource properties for VPC_SUBNET with no VPC_SECURITY GROUP', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            configExt: {
              functions: {
                basic: {
                  events: [
                    {
                      kafka: {
                        topic,
                        bootstrapServers: ['abc.xyz:9092'],
                        accessConfigurations: { vpcSubnet: 'subnet-abc4567890' },
                      },
                    },
                  ],
                },
              },
            },
            command: 'package',
          })
        ).to.be.rejected.and.eventually.contain({
          code: 'FUNCTION_KAFKA_VPC_ACCESS_CONFIGURATION_INVALID',
        });
      });

      it('should fail to compile EventSourceMapping resource properties for VPC_SECURITY GROUP with no VPC_SUBNET', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            configExt: {
              functions: {
                basic: {
                  events: [
                    {
                      kafka: {
                        topic,
                        bootstrapServers: ['abc.xyz:9092'],
                        accessConfigurations: { vpcSecurityGroup: 'sg-abc4567890' },
                      },
                    },
                  ],
                },
              },
            },
            command: 'package',
          })
        ).to.be.rejected.and.eventually.contain({
          code: 'FUNCTION_KAFKA_VPC_ACCESS_CONFIGURATION_INVALID',
        });
      });

      it('should correctly compile EventSourceMapping resource properties for SASL_PLAIN_AUTH', async () => {
        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: {
              saslPlainAuth:
                'arn:aws:secretsmanager:us-east-1:01234567890:secret:SaslPlainSecretName',
            },
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'BASIC_AUTH',
                  URI: 'arn:aws:secretsmanager:us-east-1:01234567890:secret:SaslPlainSecretName',
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should correctly compile EventSourceMapping resource properties for SASL_SCRAM_256_AUTH', async () => {
        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'SASL_SCRAM_256_AUTH',
                  URI: saslScram256AuthArn,
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should correctly compile EventSourceMapping resource properties for SASL_SCRAM_512_AUTH', async () => {
        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: {
              saslScram512Auth:
                'arn:aws:secretsmanager:us-east-1:01234567890:secret:SaslScram512SecretName',
            },
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'SASL_SCRAM_512_AUTH',
                  URI: 'arn:aws:secretsmanager:us-east-1:01234567890:secret:SaslScram512SecretName',
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should correctly compile EventSourceMapping resource properties for CLIENT_CERTIFICATE_TLS_AUTH', async () => {
        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: {
              clientCertificateTlsAuth: clientCertificateTlsAuthArn,
            },
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'CLIENT_CERTIFICATE_TLS_AUTH',
                  URI: clientCertificateTlsAuthArn,
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should correctly compile EventSourceMapping resource properties for SERVER_ROOT_CA_CERTIFICATE', async () => {
        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: {
              clientCertificateTlsAuth: clientCertificateTlsAuthArn,
              serverRootCaCertificate: serverRootCaCertificateArn,
            },
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'CLIENT_CERTIFICATE_TLS_AUTH',
                  URI: clientCertificateTlsAuthArn,
                },
                {
                  Type: 'SERVER_ROOT_CA_CERTIFICATE',
                  URI: serverRootCaCertificateArn,
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should correctly compile EventSourceMapping resource properties for ConsumerGroupId', async () => {
        const eventConfig = {
          event: {
            topic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: {
              clientCertificateTlsAuth: clientCertificateTlsAuthArn,
            },
            consumerGroupId: 'my-consumer-group-id',
          },
          resource: (awsNaming) => {
            return {
              SelfManagedEventSource: {
                Endpoints: {
                  KafkaBootstrapServers: ['abc.xyz:9092'],
                },
              },
              SourceAccessConfigurations: [
                {
                  Type: 'CLIENT_CERTIFICATE_TLS_AUTH',
                  URI: clientCertificateTlsAuthArn,
                },
              ],
              StartingPosition: 'TRIM_HORIZON',
              Topics: [topic],
              FunctionName: {
                'Fn::GetAtt': [awsNaming.getLambdaLogicalId('basic'), 'Arn'],
              },
              SelfManagedKafkaEventSourceConfig: {
                ConsumerGroupId: 'my-consumer-group-id',
              },
            };
          },
        };
        await runCompileEventSourceMappingTest(eventConfig);
      });

      it('should update default IAM role with EC2 statement when VPC accessConfiguration is provided', async () => {
        const { cfTemplate } = await runServerless({
          fixture: 'function',
          configExt: {
            functions: {
              basic: {
                events: [
                  {
                    kafka: {
                      topic,
                      bootstrapServers: ['abc.xyz:9092'],
                      accessConfigurations: {
                        vpcSecurityGroup: 'sg-abc4567890',
                        vpcSubnet: 'subnet-abc4567890',
                      },
                    },
                  },
                ],
              },
            },
          },
          command: 'package',
        });
        const defaultIamRole = cfTemplate.Resources.IamRoleLambdaExecution;
        expect(defaultIamRole.Properties.Policies[0].PolicyDocument.Statement).to.deep.include({
          Effect: 'Allow',
          Action: [
            'ec2:CreateNetworkInterface',
            'ec2:DescribeNetworkInterfaces',
            'ec2:DescribeVpcs',
            'ec2:DeleteNetworkInterface',
            'ec2:DescribeSubnets',
            'ec2:DescribeSecurityGroups',
          ],
          Resource: '*',
        });
      });
    });

    describe('onFailureDestination', () => {
      it('should correctly compile EventSourceMapping resource properties for onFailureDestination', async () => {
        const { awsNaming, cfTemplate } = await runServerless({
          fixture: 'function',
          configExt: {
            functions: {
              basic: {
                role: { 'Fn::ImportValue': 'MyImportedRole' },
                events: [
                  {
                    kafka: {
                      topic,
                      bootstrapServers: ['abc.xyz:9092'],
                      accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                      onFailureDestination: 'arn:aws:sqs:eu-central-1:000000000000:some-queue',
                    },
                  },
                ],
              },
            },
          },
          command: 'package',
        });

        const eventSourceMappingResource =
          cfTemplate.Resources[awsNaming.getKafkaEventLogicalId('basic', 'TestingTopic')];
        expect(
          eventSourceMappingResource.Properties.DestinationConfig.OnFailure.Destination
        ).to.equal('arn:aws:sqs:eu-central-1:000000000000:some-queue');
      });

      it('should update default IAM role with statements for onFailureDestination', async () => {
        const s3DestinationArn = 'arn:aws:s3:::some-bucket';
        const snsDestinationArn = 'arn:aws:sns:eu-central-1:000000000000:some-topic';
        const sqsDestinationArn = 'arn:aws:sqs:eu-central-1:000000000000:some-queue';
        const kafkaEvent = (eventTopic, onFailureDestination) => ({
          kafka: {
            topic: eventTopic,
            bootstrapServers: ['abc.xyz:9092'],
            accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
            onFailureDestination,
          },
        });

        const { cfTemplate } = await runServerless({
          fixture: 'function',
          configExt: {
            functions: {
              basic: {
                events: [
                  kafkaEvent('S3Topic', s3DestinationArn),
                  kafkaEvent('SnsTopic', snsDestinationArn),
                  kafkaEvent('SqsTopic', sqsDestinationArn),
                  kafkaEvent('KafkaTopic', 'kafka://some-topic'),
                ],
              },
            },
          },
          command: 'package',
        });

        const statements =
          cfTemplate.Resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument
            .Statement;
        expect(statements).to.deep.include({
          Effect: 'Allow',
          Action: ['s3:PutObject', 's3:ListBucket'],
          Resource: [s3DestinationArn, `${s3DestinationArn}/*`],
        });
        expect(statements).to.deep.include({
          Effect: 'Allow',
          Action: ['sns:Publish'],
          Resource: [snsDestinationArn],
        });
        expect(statements).to.deep.include({
          Effect: 'Allow',
          Action: ['sqs:SendMessage'],
          Resource: [sqsDestinationArn],
        });
      });
    });

    describe('startingPositionTimestamp', () => {
      it('should fail to compile EventSourceMapping resource properties for startingPosition AT_TIMESTAMP with no startingPositionTimestamp', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            configExt: {
              functions: {
                basic: {
                  role: { 'Fn::ImportValue': 'MyImportedRole' },
                  events: [
                    {
                      kafka: {
                        topic,
                        bootstrapServers: ['abc.xyz:9092'],
                        accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                        startingPosition: 'AT_TIMESTAMP',
                      },
                    },
                  ],
                },
              },
            },
            command: 'package',
          })
        ).to.be.rejected.and.eventually.contain({
          code: 'FUNCTION_KAFKA_STARTING_POSITION_TIMESTAMP_INVALID',
        });
      });

      it('should correctly compile EventSourceMapping resource properties for startingPosition', async () => {
        const { awsNaming, cfTemplate } = await runServerless({
          fixture: 'function',
          configExt: {
            functions: {
              basic: {
                role: { 'Fn::ImportValue': 'MyImportedRole' },
                events: [
                  {
                    kafka: {
                      topic,
                      bootstrapServers: ['abc.xyz:9092'],
                      accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                      startingPosition: 'AT_TIMESTAMP',
                      startingPositionTimestamp: 123,
                    },
                  },
                ],
              },
            },
          },
          command: 'package',
        });

        const eventSourceMappingResource =
          cfTemplate.Resources[awsNaming.getKafkaEventLogicalId('basic', 'TestingTopic')];
        expect(eventSourceMappingResource.Properties.StartingPositionTimestamp).to.deep.equal(123);
      });
    });

    it('should not add dependsOn or update default IAM role for imported role', async () => {
      const { awsNaming, cfTemplate } = await runServerless({
        fixture: 'function',
        configExt: {
          functions: {
            basic: {
              role: { 'Fn::ImportValue': 'MyImportedRole' },
              events: [
                {
                  kafka: {
                    topic,
                    bootstrapServers: ['abc.xyz:9092'],
                    accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                  },
                },
              ],
            },
          },
        },
        command: 'package',
      });

      const eventSourceMappingResource =
        cfTemplate.Resources[awsNaming.getKafkaEventLogicalId('basic', 'TestingTopic')];
      expect(eventSourceMappingResource.DependsOn).to.deep.equal([]);

      const defaultIamRole = cfTemplate.Resources.IamRoleLambdaExecution;
      expect(
        defaultIamRole.Properties.Policies[0].PolicyDocument.Statement.flatMap(
          (statement) => statement.Action
        )
      ).not.to.include('secretsmanager:GetSecretValue');
    });

    it('should correctly compile EventSourceMapping resource properties for filterPatterns', async () => {
      const { awsNaming, cfTemplate } = await runServerless({
        fixture: 'function',
        configExt: {
          functions: {
            basic: {
              role: { 'Fn::ImportValue': 'MyImportedRole' },
              events: [
                {
                  kafka: {
                    topic,
                    bootstrapServers: ['abc.xyz:9092'],
                    accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                    filterPatterns: [{ value: { a: [1, 2] } }, { value: [3] }],
                  },
                },
              ],
            },
          },
        },
        command: 'package',
      });

      const eventSourceMappingResource =
        cfTemplate.Resources[awsNaming.getKafkaEventLogicalId('basic', 'TestingTopic')];

      expect(eventSourceMappingResource.Properties.FilterCriteria).to.deep.equal({
        Filters: [
          {
            Pattern: JSON.stringify({
              value: { a: [1, 2] },
            }),
          },
          {
            Pattern: JSON.stringify({
              value: [3],
            }),
          },
        ],
      });
    });
  });

  it('should correctly compile EventSourceMapping resource properties for ProvisionedPollerConfig', async () => {
    const { awsNaming, cfTemplate } = await runServerless({
      fixture: 'function',
      configExt: {
        functions: {
          basic: {
            role: { 'Fn::ImportValue': 'MyImportedRole' },
            events: [
              {
                kafka: {
                  topic,
                  bootstrapServers: ['abc.xyz:9092'],
                  accessConfigurations: { saslScram256Auth: saslScram256AuthArn },
                  provisionedPollerConfig: { minimumPollers: 2, maximumPollers: 10 },
                },
              },
            ],
          },
        },
      },
      command: 'package',
    });

    const eventSourceMappingResource =
      cfTemplate.Resources[awsNaming.getKafkaEventLogicalId('basic', 'TestingTopic')];

    expect(eventSourceMappingResource.Properties.ProvisionedPollerConfig).to.deep.equal({
      MinimumPollers: 2,
      MaximumPollers: 10,
    });
  });

  describe('when no kafka events are defined', () => {
    it('should not modify the default IAM role', async () => {
      const { cfTemplate } = await runServerless({
        fixture: 'function',
        command: 'package',
      });

      const defaultIamRole = cfTemplate.Resources.IamRoleLambdaExecution;
      expect(defaultIamRole.Properties.Policies[0].PolicyDocument.Statement).not.to.deep.include({
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: [saslScram256AuthArn],
      });

      expect(defaultIamRole.Properties.Policies[0].PolicyDocument.Statement).not.to.deep.include({
        Effect: 'Allow',
        Action: [
          'ec2:CreateNetworkInterface',
          'ec2:DescribeNetworkInterfaces',
          'ec2:DescribeVpcs',
          'ec2:DeleteNetworkInterface',
          'ec2:DescribeSubnets',
          'ec2:DescribeSecurityGroups',
        ],
        Resource: '*',
      });
    });
  });
});
