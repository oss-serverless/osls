'use strict';

const chai = require('chai');
const runServerless = require('../../../../../../../../utils/run-serverless');

const { expect } = chai;

describe('AwsCompileMSKEvents', () => {
  const arn = 'arn:aws:kafka:us-east-1:111111111111:cluster/ClusterName/a1a1a1a1a1a1a1a1a';
  const topic = 'TestingTopic';
  const enabled = false;
  const startingPosition = 'AT_TIMESTAMP';
  const startingPositionTimestamp = 123;
  const batchSize = 5000;
  const maximumBatchingWindow = 10;
  const saslScram512 =
    'arn:aws:secretsmanager:us-east-1:111111111111:secret:AmazonMSK_a1a1a1a1a1a1a1a1';
  const consumerGroupId = 'TestConsumerGroupId';
  const maximumRetryAttempts = 0;
  const bisectBatchOnFunctionError = false;
  const maximumRecordAgeInSeconds = -1;
  const functionResponseType = 'ReportBatchItemFailures';
  const sourceAccessConfigurations = [
    {
      Type: 'SASL_SCRAM_512_AUTH',
      URI: saslScram512,
    },
  ];
  const filterPatterns = [{ value: { a: [1, 2] } }, { value: [3] }];
  const provisionedPollerConfig = {
    minimumPollers: 200,
    maximumPollers: 2000,
  };

  describe('when there are msk events defined', () => {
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
                  msk: {
                    topic,
                    arn,
                  },
                },
              ],
            },
            other: {
              events: [
                {
                  msk: {
                    topic,
                    arn,
                    batchSize,
                    maximumBatchingWindow,
                    enabled,
                    startingPosition,
                    startingPositionTimestamp,
                    saslScram512,
                    consumerGroupId,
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
        cfTemplate.Resources[naming.getMSKEventLogicalId('basic', 'ClusterName', 'TestingTopic')];
      allParamsEventSourceMappingResource =
        cfTemplate.Resources[naming.getMSKEventLogicalId('other', 'ClusterName', 'TestingTopic')];
      defaultIamRole = cfTemplate.Resources.IamRoleLambdaExecution;
    });

    it('should correctly compile EventSourceMapping resource properties with minimal configuration', () => {
      expect(minimalEventSourceMappingResource.Properties).to.deep.equal({
        EventSourceArn: arn,
        StartingPosition: 'TRIM_HORIZON',
        Topics: [topic],
        FunctionName: {
          'Fn::GetAtt': [naming.getLambdaLogicalId('basic'), 'Arn'],
        },
      });
    });

    it('should update default IAM role with MSK statement', () => {
      expect(defaultIamRole.Properties.Policies[0].PolicyDocument.Statement).to.deep.include({
        Effect: 'Allow',
        Action: ['kafka:DescribeCluster', 'kafka:DescribeClusterV2', 'kafka:GetBootstrapBrokers'],
        Resource: [arn],
      });
    });

    it('should update default IAM role with EC2 statement', () => {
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

    it('should update default IAM role with SASL/SCRAM statements', () => {
      const statements = defaultIamRole.Properties.Policies[0].PolicyDocument.Statement;
      expect(statements).to.deep.include({
        Effect: 'Allow',
        Action: ['kafka:ListScramSecrets'],
        Resource: [arn],
      });
      expect(statements).to.deep.include({
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: [saslScram512],
      });
      expect(
        statements.filter((statement) => statement.Action.includes('kafka:ListScramSecrets'))
      ).to.have.length(1);
    });

    it('should correctly compile EventSourceMapping resource DependsOn ', () => {
      expect(minimalEventSourceMappingResource.DependsOn).to.include('IamRoleLambdaExecution');
      expect(allParamsEventSourceMappingResource.DependsOn).to.include('IamRoleLambdaExecution');
    });

    it('should correctly compile EventSourceMapping resource with all parameters', () => {
      expect(allParamsEventSourceMappingResource.Properties).to.deep.equal({
        BatchSize: batchSize,
        MaximumBatchingWindowInSeconds: maximumBatchingWindow,
        Enabled: enabled,
        EventSourceArn: arn,
        StartingPosition: startingPosition,
        StartingPositionTimestamp: startingPositionTimestamp,
        SourceAccessConfigurations: sourceAccessConfigurations,
        Topics: [topic],
        FunctionName: {
          'Fn::GetAtt': [naming.getLambdaLogicalId('other'), 'Arn'],
        },
        AmazonManagedKafkaEventSourceConfig: {
          ConsumerGroupId: consumerGroupId,
        },
        MaximumRetryAttempts: maximumRetryAttempts,
        BisectBatchOnFunctionError: bisectBatchOnFunctionError,
        MaximumRecordAgeInSeconds: maximumRecordAgeInSeconds,
        FunctionResponseTypes: [functionResponseType],
        FilterCriteria: {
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
        },
        ProvisionedPollerConfig: {
          MinimumPollers: 200,
          MaximumPollers: 2000,
        },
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
                  msk: {
                    topic,
                    arn,
                    onFailureDestination: 'arn:aws:sqs:us-east-1:111111111111:some-queue',
                    saslScram512,
                  },
                },
              ],
            },
          },
        },
        command: 'package',
      });

      const eventSourceMappingResource =
        cfTemplate.Resources[
          awsNaming.getMSKEventLogicalId('basic', 'ClusterName', 'TestingTopic')
        ];
      expect(eventSourceMappingResource.DependsOn).to.deep.equal([]);

      const defaultIamRole = cfTemplate.Resources.IamRoleLambdaExecution;
      const actions = defaultIamRole.Properties.Policies[0].PolicyDocument.Statement.flatMap(
        (statement) => statement.Action
      );
      expect(actions).not.to.include('kafka:GetBootstrapBrokers');
      expect(actions).not.to.include('kafka:ListScramSecrets');
      expect(actions).not.to.include('secretsmanager:GetSecretValue');
      expect(actions).not.to.include('sqs:SendMessage');
    });

    describe('when startingPosition is AT_TIMESTAMP', () => {
      it('if startingPositionTimestamp is not provided, it should fail to compile EventSourceMapping resource properties', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            configExt: {
              functions: {
                other: {
                  events: [
                    {
                      msk: {
                        topic,
                        arn,
                        batchSize,
                        maximumBatchingWindow,
                        enabled,
                        startingPosition,
                        saslScram512,
                        consumerGroupId,
                        filterPatterns,
                      },
                    },
                  ],
                },
              },
            },
            command: 'package',
          })
        ).to.be.rejected.and.eventually.contain({
          code: 'FUNCTION_MSK_STARTING_POSITION_TIMESTAMP_INVALID',
        });
      });
    });

    describe('when saslScram512 is not the ARN of a secret', () => {
      it('should fail to compile EventSourceMapping resource properties', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            configExt: {
              functions: {
                other: {
                  events: [
                    {
                      msk: {
                        topic,
                        arn,
                        saslScram512: 'arn:aws:secretsmanager:*:*:secret:*',
                      },
                    },
                  ],
                },
              },
            },
            command: 'package',
          })
        ).to.be.rejected.and.eventually.contain({
          code: 'INVALID_NON_SCHEMA_COMPLIANT_CONFIGURATION',
        });
      });
    });

    describe('when minimumPollers is above 200', () => {
      it('should fail to compile EventSourceMapping resource properties', async () => {
        await expect(
          runServerless({
            fixture: 'function',
            configExt: {
              functions: {
                other: {
                  events: [
                    {
                      msk: {
                        topic,
                        arn,
                        provisionedPollerConfig: { minimumPollers: 201, maximumPollers: 300 },
                      },
                    },
                  ],
                },
              },
            },
            command: 'package',
          })
        ).to.be.rejected.and.eventually.contain({
          code: 'INVALID_NON_SCHEMA_COMPLIANT_CONFIGURATION',
        });
      });
    });
  });

  describe('when onFailureDestination is defined', () => {
    const s3DestinationArn = 'arn:aws:s3:::some-bucket';
    const snsDestinationArn = 'arn:aws:sns:us-east-1:111111111111:some-topic';
    const sqsDestinationArn = 'arn:aws:sqs:us-east-1:111111111111:some-queue';
    const kafkaDestination = 'kafka://some-topic';
    let resources;
    let naming;

    before(async () => {
      const mskEvent = (eventTopic, onFailureDestination) => ({
        msk: { topic: eventTopic, arn, onFailureDestination },
      });

      const { awsNaming, cfTemplate } = await runServerless({
        fixture: 'function',
        configExt: {
          functions: {
            basic: {
              events: [
                mskEvent('S3Topic', s3DestinationArn),
                mskEvent('SnsTopic', snsDestinationArn),
                mskEvent('SqsTopic', sqsDestinationArn),
                mskEvent('KafkaTopic', kafkaDestination),
              ],
            },
          },
        },
        command: 'package',
      });
      naming = awsNaming;
      resources = cfTemplate.Resources;
    });

    it('should correctly compile EventSourceMapping resource properties', () => {
      const destinationOf = (eventTopic) =>
        resources[naming.getMSKEventLogicalId('basic', 'ClusterName', eventTopic)].Properties
          .DestinationConfig.OnFailure.Destination;

      expect(destinationOf('SqsTopic')).to.equal(sqsDestinationArn);
      expect(destinationOf('KafkaTopic')).to.equal(kafkaDestination);
    });

    it('should update default IAM role with statements for the destinations', () => {
      const statements =
        resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument.Statement;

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

  describe('when no msk events are defined', () => {
    it('should not modify the default IAM role', async () => {
      const { cfTemplate } = await runServerless({
        fixture: 'function',
        command: 'package',
      });

      const defaultIamRole = cfTemplate.Resources.IamRoleLambdaExecution;
      expect(defaultIamRole.Properties.Policies[0].PolicyDocument.Statement).not.to.deep.include({
        Effect: 'Allow',
        Action: ['kafka:DescribeCluster', 'kafka:DescribeClusterV2', 'kafka:GetBootstrapBrokers'],
        Resource: [],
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
