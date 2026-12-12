'use strict';

const ServerlessError = require('../../../../../serverless-error');
const resolveLambdaTarget = require('../../../utils/resolve-lambda-target');

class AwsCompileKafkaEvents {
  constructor(serverless) {
    this.serverless = serverless;
    this.provider = this.serverless.getProvider('aws');

    this.hooks = {
      'package:compileEvents': async () => this.compileKafkaEvents(),
    };

    this.serverless.configSchemaHandler.defineFunctionEvent('aws', 'kafka', {
      type: 'object',
      properties: {
        accessConfigurations: {
          type: 'object',
          minProperties: 1,
          properties: {
            vpcSubnet: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'string',
                pattern: 'subnet-[a-z0-9]+',
              },
            },
            vpcSecurityGroup: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'string',
                pattern: 'sg-[a-z0-9]+',
              },
            },
            saslPlainAuth: {
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            saslScram256Auth: {
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            saslScram512Auth: {
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            clientCertificateTlsAuth: {
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            serverRootCaCertificate: {
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
          },
          additionalProperties: false,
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
        bootstrapServers: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'string',
          },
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
        provisionedPollerConfig: {
          type: 'object',
          minProperties: 1,
          properties: {
            minimumPollers: {
              type: 'number',
              minimum: 1,
              maximum: 200,
            },
            maximumPollers: {
              type: 'number',
              minimum: 1,
              maximum: 2000,
            },
          },
        },
      },
      additionalProperties: false,
      required: ['accessConfigurations', 'bootstrapServers', 'topic'],
    });
  }

  compileKafkaEvents() {
    this.serverless.service.getAllFunctions().forEach((functionName) => {
      const functionObj = this.serverless.service.getFunction(functionName);
      const cfTemplate = this.serverless.service.provider.compiledCloudFormationTemplate;

      // It is required to add the following statement in order to be able to connect to Kafka cluster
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

      // The omission of kms:Decrypt is intentional, since we won't know
      // which resources should be valid to decrypt.  It's also probably
      // not best practice to allow '*' for this.
      const secretsManagerStatement = {
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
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

      let hasKafkaEvent = false;
      let needsEc2Permissions = false;

      functionObj.events.forEach((event) => {
        if (!event.kafka) return;

        const {
          accessConfigurations: { vpcSecurityGroup, vpcSubnet },
        } = event.kafka;

        if ((vpcSecurityGroup && !vpcSubnet) || (vpcSubnet && !vpcSecurityGroup)) {
          const missing = vpcSecurityGroup ? 'vpcSubnet' : 'vpcSecurityGroup';
          throw new ServerlessError(
            `You must specify at least one "${missing}" accessConfiguration for function: ${functionName}`,
            'FUNCTION_KAFKA_VPC_ACCESS_CONFIGURATION_INVALID'
          );
        }

        hasKafkaEvent = true;
        const { topic, batchSize, maximumBatchingWindow, enabled, consumerGroupId } = event.kafka;
        const startingPosition = event.kafka.startingPosition || 'TRIM_HORIZON';
        const startingPositionTimestamp = event.kafka.startingPositionTimestamp;

        if (startingPosition === 'AT_TIMESTAMP' && startingPositionTimestamp == null) {
          throw new ServerlessError(
            `You must specify startingPositionTimestamp for function: ${functionName} when startingPosition is AT_TIMESTAMP.`,
            'FUNCTION_KAFKA_STARTING_POSITION_TIMESTAMP_INVALID'
          );
        }

        const kafkaEventLogicalId = this.provider.naming.getKafkaEventLogicalId(
          functionName,
          topic
        );
        const dependsOn = [
          this.provider.resolveFunctionIamRoleResourceName(functionObj),
          functionObj.targetAlias && functionObj.targetAlias.logicalId,
        ].filter(Boolean);

        const kafkaResource = {
          Type: 'AWS::Lambda::EventSourceMapping',
          DependsOn: dependsOn,
          Properties: {
            FunctionName: resolveLambdaTarget(functionName, functionObj),
            StartingPosition: startingPosition,
            SelfManagedEventSource: {
              Endpoints: { KafkaBootstrapServers: event.kafka.bootstrapServers },
            },
            Topics: [topic],
          },
        };

        kafkaResource.Properties.SourceAccessConfigurations = [];
        Object.entries(event.kafka.accessConfigurations).forEach(
          ([accessConfigurationType, accessConfigurationValues]) => {
            let type;
            let prefix = '';
            let needsSecretsManagerPermissions = false;
            switch (accessConfigurationType) {
              case 'vpcSubnet':
                type = 'VPC_SUBNET';
                prefix = 'subnet:';
                needsEc2Permissions = true;
                break;
              case 'vpcSecurityGroup':
                type = 'VPC_SECURITY_GROUP';
                prefix = 'security_group:';
                needsEc2Permissions = true;
                break;
              case 'saslPlainAuth':
                type = 'BASIC_AUTH';
                needsSecretsManagerPermissions = true;
                break;
              case 'saslScram256Auth':
                type = 'SASL_SCRAM_256_AUTH';
                needsSecretsManagerPermissions = true;
                break;
              case 'saslScram512Auth':
                type = 'SASL_SCRAM_512_AUTH';
                needsSecretsManagerPermissions = true;
                break;
              case 'clientCertificateTlsAuth':
                type = 'CLIENT_CERTIFICATE_TLS_AUTH';
                needsSecretsManagerPermissions = true;
                break;
              case 'serverRootCaCertificate':
                type = 'SERVER_ROOT_CA_CERTIFICATE';
                needsSecretsManagerPermissions = true;
                break;
              default:
                type = accessConfigurationType;
            }

            accessConfigurationValues.forEach((accessConfigurationValue) => {
              if (needsSecretsManagerPermissions) {
                secretsManagerStatement.Resource.push(accessConfigurationValue);
              }
              kafkaResource.Properties.SourceAccessConfigurations.push({
                Type: type,
                URI: `${prefix}${accessConfigurationValue}`,
              });
            });
          }
        );

        if (batchSize) {
          kafkaResource.Properties.BatchSize = batchSize;
        }

        if (maximumBatchingWindow) {
          kafkaResource.Properties.MaximumBatchingWindowInSeconds = maximumBatchingWindow;
        }

        if (enabled != null) {
          kafkaResource.Properties.Enabled = enabled;
        }

        if (consumerGroupId) {
          kafkaResource.Properties.SelfManagedKafkaEventSourceConfig = {
            ConsumerGroupId: consumerGroupId,
          };
        }

        if (startingPositionTimestamp != null) {
          kafkaResource.Properties.StartingPositionTimestamp = startingPositionTimestamp;
        }

        const maximumRetryAttempts = event.kafka.maximumRetryAttempts;
        if (maximumRetryAttempts != null) {
          kafkaResource.Properties.MaximumRetryAttempts = maximumRetryAttempts;
        }

        const bisectBatchOnFunctionError = event.kafka.bisectBatchOnFunctionError;
        if (bisectBatchOnFunctionError != null) {
          kafkaResource.Properties.BisectBatchOnFunctionError = bisectBatchOnFunctionError;
        }

        const maximumRecordAgeInSeconds = event.kafka.maximumRecordAgeInSeconds;
        if (maximumRecordAgeInSeconds != null) {
          kafkaResource.Properties.MaximumRecordAgeInSeconds = maximumRecordAgeInSeconds;
        }

        const functionResponseType = event.kafka.functionResponseType;
        if (functionResponseType) {
          kafkaResource.Properties.FunctionResponseTypes = [functionResponseType];
        }

        const filterPatterns = event.kafka.filterPatterns;
        if (filterPatterns) {
          kafkaResource.Properties.FilterCriteria = {
            Filters: filterPatterns.map((pattern) => ({
              Pattern: JSON.stringify(pattern),
            })),
          };
        }

        const onFailureDestination = event.kafka.onFailureDestination;
        if (onFailureDestination) {
          // A Kafka topic or an intrinsic function is not an ARN, so there is nothing to grant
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

          kafkaResource.Properties.DestinationConfig = {
            OnFailure: {
              Destination: onFailureDestination,
            },
          };
        }

        const provisionedPollerConfig = event.kafka.provisionedPollerConfig;
        if (provisionedPollerConfig) {
          kafkaResource.Properties.ProvisionedPollerConfig = {
            MinimumPollers: provisionedPollerConfig.minimumPollers,
            MaximumPollers: provisionedPollerConfig.maximumPollers,
          };
        }

        cfTemplate.Resources[kafkaEventLogicalId] = kafkaResource;
      });

      // https://docs.aws.amazon.com/lambda/latest/dg/smaa-permissions.html
      if (
        cfTemplate.Resources.IamRoleLambdaExecution &&
        hasKafkaEvent &&
        this.provider.resolveFunctionIamRoleResourceName(functionObj) ===
          this.provider.naming.getRoleLogicalId()
      ) {
        const statement =
          cfTemplate.Resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument
            .Statement;
        if (secretsManagerStatement.Resource.length) {
          statement.push(secretsManagerStatement);
        }
        if (needsEc2Permissions) {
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

module.exports = AwsCompileKafkaEvents;
