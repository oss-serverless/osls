'use strict';

const getMskClusterNameToken = require('./get-msk-cluster-name-token');
const resolveLambdaTarget = require('../../../../utils/resolve-lambda-target');
const ServerlessError = require('../../../../../../serverless-error');

class AwsCompileMSKEvents {
  constructor(serverless) {
    this.serverless = serverless;
    this.provider = this.serverless.getProvider('aws');

    this.hooks = {
      'package:compileEvents': async () => this.compileMSKEvents(),
    };

    this.serverless.configSchemaHandler.defineFunctionEvent('aws', 'msk', {
      type: 'object',
      properties: {
        arn: {
          anyOf: [
            { $ref: '#/definitions/awsArnString' },
            { $ref: '#/definitions/awsCfImport' },
            { $ref: '#/definitions/awsCfRef' },
          ],
        },
        batchSize: {
          type: 'number',
          minimum: 1,
          maximum: 10000,
        },
        maximumBatchingWindow: {
          type: 'number',
          minimum: 0,
          maximum: 300,
        },
        enabled: {
          type: 'boolean',
        },
        startingPosition: {
          type: 'string',
          enum: ['LATEST', 'TRIM_HORIZON', 'AT_TIMESTAMP'],
        },
        startingPositionTimestamp: {
          type: 'number',
        },
        topic: {
          type: 'string',
        },
        onFailureDestination: {
          type: 'string',
        },
        saslScram512: { $ref: '#/definitions/awsSecretsManagerArnString' },
        consumerGroupId: {
          type: 'string',
          maxLength: 200,
          pattern: '[a-zA-Z0-9-/*:_+=.@-]*',
        },
        maximumRetryAttempts: {
          type: 'integer',
          minimum: -1,
          maximum: 10000,
        },
        bisectBatchOnFunctionError: {
          type: 'boolean',
        },
        maximumRecordAgeInSeconds: {
          type: 'integer',
          anyOf: [{ const: -1 }, { minimum: 60, maximum: 604800 }],
        },
        functionResponseType: { enum: ['ReportBatchItemFailures'] },
        filterPatterns: { $ref: '#/definitions/filterPatterns' },
        provisionedPollerConfig: { $ref: '#/definitions/mskProvisionedPollerConfig' },
      },
      additionalProperties: false,
      required: ['arn', 'topic'],
    });
  }

  compileMSKEvents() {
    this.serverless.service.getAllFunctions().forEach((functionName) => {
      const functionObj = this.serverless.service.getFunction(functionName);
      const cfTemplate = this.serverless.service.provider.compiledCloudFormationTemplate;

      // It is required to add the following statement in order to be able to connect to MSK cluster
      const ec2Statement = {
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
      };
      const scramStatement = {
        Effect: 'Allow',
        Action: ['kafka:ListScramSecrets'],
        Resource: [],
      };
      // kms:Decrypt is left out, since the key that encrypts the secret is not known
      const secretsManagerStatement = {
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: [],
      };
      const mskStatement = {
        Effect: 'Allow',
        Action: ['kafka:DescribeCluster', 'kafka:DescribeClusterV2', 'kafka:GetBootstrapBrokers'],
        Resource: [],
      };
      const onFailureS3Statement = {
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:ListBucket'],
        Resource: [],
      };
      const onFailureSnsStatement = {
        Effect: 'Allow',
        Action: ['sns:Publish'],
        Resource: [],
      };
      const onFailureSqsStatement = {
        Effect: 'Allow',
        Action: ['sqs:SendMessage'],
        Resource: [],
      };

      functionObj.events.forEach((event) => {
        if (event.msk) {
          const eventSourceArn = event.msk.arn;
          const topic = event.msk.topic;
          const batchSize = event.msk.batchSize;
          const maximumBatchingWindow = event.msk.maximumBatchingWindow;
          const enabled = event.msk.enabled;
          const startingPosition = event.msk.startingPosition || 'TRIM_HORIZON';
          const startingPositionTimestamp = event.msk.startingPositionTimestamp;
          if (startingPosition === 'AT_TIMESTAMP' && startingPositionTimestamp == null) {
            throw new ServerlessError(
              `You must specify startingPositionTimestamp for function: ${functionName} when startingPosition is AT_TIMESTAMP.`,
              'FUNCTION_MSK_STARTING_POSITION_TIMESTAMP_INVALID'
            );
          }
          const saslScram512 = event.msk.saslScram512;
          const consumerGroupId = event.msk.consumerGroupId;
          const maximumRetryAttempts = event.msk.maximumRetryAttempts;
          const bisectBatchOnFunctionError = event.msk.bisectBatchOnFunctionError;
          const maximumRecordAgeInSeconds = event.msk.maximumRecordAgeInSeconds;
          const functionResponseType = event.msk.functionResponseType;
          const filterPatterns = event.msk.filterPatterns;
          const onFailureDestination = event.msk.onFailureDestination;
          const provisionedPollerConfig = event.msk.provisionedPollerConfig;

          const mskClusterNameToken = getMskClusterNameToken(eventSourceArn);
          const mskEventLogicalId = this.provider.naming.getMSKEventLogicalId(
            functionName,
            mskClusterNameToken,
            topic
          );

          const dependsOn = [
            this.provider.resolveFunctionIamRoleResourceName(functionObj),
            functionObj.targetAlias && functionObj.targetAlias.logicalId,
          ].filter(Boolean);

          const mskResource = {
            Type: 'AWS::Lambda::EventSourceMapping',
            DependsOn: dependsOn,
            Properties: {
              EventSourceArn: eventSourceArn,
              FunctionName: resolveLambdaTarget(functionName, functionObj),
              StartingPosition: startingPosition,
              Topics: [topic],
            },
          };

          if (startingPositionTimestamp != null) {
            mskResource.Properties.StartingPositionTimestamp = startingPositionTimestamp;
          }

          if (batchSize) {
            mskResource.Properties.BatchSize = batchSize;
          }

          if (maximumBatchingWindow) {
            mskResource.Properties.MaximumBatchingWindowInSeconds = maximumBatchingWindow;
          }

          if (consumerGroupId) {
            mskResource.Properties.AmazonManagedKafkaEventSourceConfig = {
              ConsumerGroupId: consumerGroupId,
            };
          }

          if (enabled != null) {
            mskResource.Properties.Enabled = enabled;
          }

          if (saslScram512 != null) {
            const secureAccessConfigurations = [
              {
                Type: 'SASL_SCRAM_512_AUTH',
                URI: saslScram512,
              },
            ];
            mskResource.Properties.SourceAccessConfigurations = secureAccessConfigurations;
            scramStatement.Resource.push(eventSourceArn);
            secretsManagerStatement.Resource.push(saslScram512);
          }

          if (maximumRetryAttempts != null) {
            mskResource.Properties.MaximumRetryAttempts = maximumRetryAttempts;
          }

          if (bisectBatchOnFunctionError != null) {
            mskResource.Properties.BisectBatchOnFunctionError = bisectBatchOnFunctionError;
          }

          if (maximumRecordAgeInSeconds != null) {
            mskResource.Properties.MaximumRecordAgeInSeconds = maximumRecordAgeInSeconds;
          }

          if (functionResponseType) {
            mskResource.Properties.FunctionResponseTypes = [functionResponseType];
          }

          if (filterPatterns) {
            mskResource.Properties.FilterCriteria = {
              Filters: filterPatterns.map((pattern) => ({
                Pattern: JSON.stringify(pattern),
              })),
            };
          }

          if (onFailureDestination) {
            // A Kafka topic or an intrinsic function is not an ARN, so osls grants nothing for it
            const destinationType =
              typeof onFailureDestination === 'string' ? onFailureDestination.split(':')[2] : null;
            if (destinationType === 's3') {
              // s3:ListBucket applies to the bucket, s3:PutObject to the objects in it
              onFailureS3Statement.Resource.push(onFailureDestination, `${onFailureDestination}/*`);
            } else if (destinationType === 'sns') {
              onFailureSnsStatement.Resource.push(onFailureDestination);
            } else if (destinationType === 'sqs') {
              onFailureSqsStatement.Resource.push(onFailureDestination);
            }

            mskResource.Properties.DestinationConfig = {
              OnFailure: {
                Destination: onFailureDestination,
              },
            };
          }

          if (provisionedPollerConfig) {
            mskResource.Properties.ProvisionedPollerConfig = {};
            if (provisionedPollerConfig.minimumPollers != null) {
              mskResource.Properties.ProvisionedPollerConfig.MinimumPollers =
                provisionedPollerConfig.minimumPollers;
            }
            if (provisionedPollerConfig.maximumPollers != null) {
              mskResource.Properties.ProvisionedPollerConfig.MaximumPollers =
                provisionedPollerConfig.maximumPollers;
            }
          }

          mskStatement.Resource.push(eventSourceArn);

          cfTemplate.Resources[mskEventLogicalId] = mskResource;
        }
      });

      if (
        cfTemplate.Resources.IamRoleLambdaExecution &&
        this.provider.resolveFunctionIamRoleResourceName(functionObj) ===
          this.provider.naming.getRoleLogicalId()
      ) {
        const statement =
          cfTemplate.Resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument
            .Statement;
        if (scramStatement.Resource.length) {
          statement.push(scramStatement);
          statement.push(secretsManagerStatement);
        }
        if (mskStatement.Resource.length) {
          statement.push(mskStatement);
          statement.push(ec2Statement);
        }
        if (onFailureS3Statement.Resource.length) {
          statement.push(onFailureS3Statement);
        }
        if (onFailureSnsStatement.Resource.length) {
          statement.push(onFailureSnsStatement);
        }
        if (onFailureSqsStatement.Resource.length) {
          statement.push(onFailureSqsStatement);
        }
      }
    });
  }
}

module.exports = AwsCompileMSKEvents;
