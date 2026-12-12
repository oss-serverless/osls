'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { isDeepStrictEqual } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const isObject = require('type/object/is');
const ServerlessError = require('../../../../serverless-error');
const deepSortObjectByKey = require('../../../../utils/deep-sort-object-by-key');
const { hasOwn, safeShallowAssign } = require('../../../../utils/safe-object');
const getHashForFilePath = require('../../../../utils/get-hash-for-file-path');
const resolveLambdaTarget = require('../../utils/resolve-lambda-target');
const parseS3URI = require('../../utils/parse-s3-uri');
const { log } = require('../../../../utils/serverless-utils/log');

const defaultCors = {
  allowedOrigins: ['*'],
  allowedHeaders: [
    'Content-Type',
    'X-Amz-Date',
    'Authorization',
    'X-Api-Key',
    'X-Amz-Security-Token',
    'X-Amzn-Trace-Id',
  ],
  allowedMethods: ['*'],
};
const runtimeManagementMap = new Map([
  ['auto', 'Auto'],
  ['onFunctionUpdate', 'FunctionUpdate'],
  ['manual', 'Manual'],
]);

// Customer-managed runtimes are referenced by their alias ARN:
// arn:aws:lambda:<region>:<account>:runtime/<name>/alias/<alias>
const parseRuntimeAliasArn = (runtime) => {
  const match = /^(arn:[a-z-]+:lambda:[a-z0-9-]+:\d{12}:runtime\/[^/]+)\/alias\/([^/]+)$/.exec(
    runtime
  );
  if (!match) return null;
  return { RuntimeArn: match[1], RuntimeAlias: match[2] };
};

const appendIfMissing = (items, item) => {
  if (!items.some((existingItem) => isDeepStrictEqual(existingItem, item))) {
    items.push(item);
  }
};

const uniq = (items) => Array.from(new Set(items));

const normalizeDependsOn = (items) => {
  const dependencies = uniq(items.filter(Boolean));
  if (!dependencies.length) return undefined;
  return dependencies.length === 1 ? dependencies[0] : dependencies;
};

const applyFunctionCondition = (resource, functionObject) => {
  if (functionObject.condition) {
    resource.Condition = functionObject.condition;
  }
  return resource;
};

const getTargetAliasLogicalId = (functionObject) =>
  functionObject.targetAlias && functionObject.targetAlias.logicalId;

const isS3Destination = (destinationsProperty) =>
  typeof destinationsProperty === 'object'
    ? destinationsProperty.type === 's3'
    : /^arn:[^:]+:s3:::/.test(destinationsProperty);

// INVARIANT: this set must list every function event key that compiles to an
// AWS::Lambda::EventSourceMapping (poll-based; invokes durable functions synchronously).
// If a new ESM-backed event type is added (e.g. DocumentDB change streams), add its key
// here so the 1800s synchronous-ESM durable executionTimeout cap keeps applying.
const durableEventSourceMappingEventKeys = new Set([
  'sqs',
  'stream',
  'msk',
  'kafka',
  'activemq',
  'rabbitmq',
]);

const durableEventSourceMappingMaxExecutionTimeout = 1800;

// https://docs.aws.amazon.com/lambda/latest/dg/durable-supported-runtimes.html
const durableSupportedManagedRuntimes = new Set([
  'nodejs22.x',
  'nodejs24.x',
  'nodejs26.x',
  'python3.13',
  'python3.14',
  'python3.15',
  'java17',
  'java21',
  'java25',
  'dotnet10',
]);

const durableSnapStartSupportedManagedRuntimes = new Set([
  'python3.13',
  'python3.14',
  'python3.15',
  'java17',
  'java21',
  'java25',
  'dotnet10',
]);

class AwsCompileFunctions {
  constructor(serverless, options) {
    this.serverless = serverless;
    this.options = options;
    const serviceDir = this.serverless.serviceDir || '';
    this.packagePath =
      this.serverless.service.package.path || path.join(serviceDir || '.', '.serverless');

    this.provider = this.serverless.getProvider('aws');

    this.seenTargetExecutionPermissionKeys = new Set();
    this.seenTargetExecutionPermissionObjects = new WeakSet();
    this.targetAliasesInitialized = false;
    if (
      this.serverless.service.provider.name === 'aws' &&
      this.serverless.service.provider.versionFunctions == null
    ) {
      this.serverless.service.provider.versionFunctions = true;
    }

    this.hooks = {
      'package:compileFunctions': async () =>
        this.downloadPackageArtifacts().then(this.compileFunctions.bind(this)),
    };
  }

  async getS3Client(region) {
    if (!this.s3ClientPromisesByRegion) this.s3ClientPromisesByRegion = new Map();

    const cacheKey = JSON.stringify({
      region: region === undefined ? ['provider-default'] : ['explicit', region],
    });

    if (!this.s3ClientPromisesByRegion.has(cacheKey)) {
      // Artifacts may be hosted in a bucket outside the provider region
      const configPromise =
        region === undefined
          ? this.provider.getAwsSdkV3Config({ followRegionRedirects: true })
          : this.provider.getAwsSdkV3Config({ region, followRegionRedirects: true });
      this.s3ClientPromisesByRegion.set(
        cacheKey,
        configPromise.then((config) => new S3Client(config))
      );
    }

    return this.s3ClientPromisesByRegion.get(cacheKey);
  }

  compileRole(newFunction, role) {
    const compiledFunction = newFunction;
    if (typeof role === 'string') {
      if (role.startsWith('arn:')) {
        // role is a statically defined iam arn
        compiledFunction.Properties.Role = role;
      } else if (role === 'IamRoleLambdaExecution') {
        // role is the default role generated by osls
        compiledFunction.Properties.Role = { 'Fn::GetAtt': [role, 'Arn'] };
      } else {
        // role is a Logical Role Name
        compiledFunction.Properties.Role = { 'Fn::GetAtt': [role, 'Arn'] };
        compiledFunction.DependsOn = (compiledFunction.DependsOn || []).concat(role);
      }
    } else if (hasOwn(role, 'Fn::GetAtt')) {
      // role is an "Fn::GetAtt" object
      compiledFunction.Properties.Role = role;
      compiledFunction.DependsOn = (compiledFunction.DependsOn || []).concat(role['Fn::GetAtt'][0]);
    } else {
      // role is an "Fn::ImportValue" or "Fn::Sub" object
      compiledFunction.Properties.Role = role;
    }
  }

  async downloadPackageArtifact(functionName) {
    const functionObject = this.serverless.service.getFunction(functionName);
    if (functionObject.image) return;

    const artifactFilePath =
      (functionObject.package && functionObject.package.artifact) ||
      this.serverless.service.package.artifact;

    const s3Object = parseS3URI(artifactFilePath);
    if (!s3Object) return;
    log.info(`Downloading ${s3Object.Key} from bucket ${s3Object.Bucket}`);
    const tmpDir = this.serverless.utils.getTmpDirPath();
    const filePath = path.join(tmpDir, path.basename(s3Object.Key));
    const { region } = this.options;
    const s3 = await this.getS3Client(region);
    const response = await s3.send(new GetObjectCommand(s3Object));

    try {
      await pipeline(response.Body, fs.createWriteStream(filePath));
    } catch (error) {
      await fsp.unlink(filePath).catch(() => {});
      throw error;
    }
    if (functionObject.package && functionObject.package.artifact) {
      functionObject.package.artifact = filePath;
    } else {
      this.serverless.service.package.artifact = filePath;
    }
  }

  async addFileToHash(filePath, hash) {
    const filePathHash = await getHashForFilePath(filePath);
    hash.write(filePathHash);
  }

  async compileFunction(functionName) {
    const cfTemplate = this.serverless.service.provider.compiledCloudFormationTemplate;
    const functionResource = this.cfLambdaFunctionTemplate();
    const functionObject = this.serverless.service.getFunction(functionName);
    const usesDefaultRole =
      this.provider.resolveFunctionIamRoleResourceName(functionObject) ===
      this.provider.naming.getRoleLogicalId();
    this.ensureTargetAliasesInitialized();
    functionObject.package = functionObject.package || {};

    if (!functionObject.handler && !functionObject.image) {
      throw new ServerlessError(
        `Either "handler" or "image" property needs to be set on function "${functionName}"`,
        'FUNCTION_NEITHER_HANDLER_NOR_IMAGE_DEFINED_ERROR'
      );
    }
    if (functionObject.handler && functionObject.image) {
      throw new ServerlessError(
        `Either "handler" or "image" property (not both) needs to be set on function "${functionName}".`,
        'FUNCTION_BOTH_HANDLER_AND_IMAGE_DEFINED_ERROR'
      );
    }

    if (functionObject.durableConfig) {
      this.validateDurableFunctionConfig(functionName, functionObject);
    }

    let functionImageUri;
    let functionImageSha;

    if (functionObject.image) {
      ({ functionImageUri, functionImageSha } =
        await this.provider.resolveImageUriAndSha(functionName));
      if (isObject(functionObject.image)) {
        const imageConfig = {};
        if (functionObject.image.command) {
          imageConfig.Command = functionObject.image.command;
        }

        if (functionObject.image.entryPoint) {
          imageConfig.EntryPoint = functionObject.image.entryPoint;
        }

        if (functionObject.image.workingDirectory) {
          imageConfig.WorkingDirectory = functionObject.image.workingDirectory;
        }

        if (Object.keys(imageConfig).length) {
          functionResource.Properties.ImageConfig = imageConfig;
        }
      }
    }

    // publish these properties to the platform
    functionObject.memory =
      functionObject.memorySize || this.serverless.service.provider.memorySize || 1024;
    if (!functionObject.timeout) {
      functionObject.timeout = this.serverless.service.provider.timeout || 6;
    }

    let artifactFilePath;

    if (functionObject.handler) {
      const serviceArtifactFileName = this.provider.naming.getServiceArtifactName();
      const functionArtifactFileName = this.provider.naming.getFunctionArtifactName(functionName);

      artifactFilePath =
        functionObject.package.artifact || this.serverless.service.package.artifact;

      if (
        !artifactFilePath ||
        (this.serverless.service.artifact && !functionObject.package.artifact)
      ) {
        let artifactFileName = serviceArtifactFileName;
        if (this.serverless.service.package.individually || functionObject.package.individually) {
          artifactFileName = functionArtifactFileName;
        }

        artifactFilePath = path.join(this.serverless.serviceDir, '.serverless', artifactFileName);
      }

      const runtimeManagement = this.provider.resolveFunctionRuntimeManagement(
        functionObject.runtimeManagement
      );
      if (runtimeManagement.mode !== 'auto') {
        functionResource.Properties.RuntimeManagementConfig = {
          UpdateRuntimeOn: runtimeManagementMap.get(runtimeManagement.mode),
        };

        if (runtimeManagement.mode === 'manual') {
          functionResource.Properties.RuntimeManagementConfig.RuntimeVersionArn =
            runtimeManagement.arn;
        }
      }

      functionObject.runtime = this.provider.getRuntime(functionObject.runtime);
      functionResource.Properties.Handler = functionObject.handler;
      functionResource.Properties.Code.S3Bucket = this.serverless.service.package.deploymentBucket
        ? this.serverless.service.package.deploymentBucket
        : { Ref: 'ServerlessDeploymentBucket' };

      functionResource.Properties.Code.S3Key = `${
        this.serverless.service.package.artifactDirectoryName
      }/${artifactFilePath.split(path.sep).pop()}`;
      const customerManagedRuntime = parseRuntimeAliasArn(functionObject.runtime);
      if (customerManagedRuntime) {
        functionResource.Properties.Runtime = 'custom';
        functionResource.Properties.RuntimeConfig = customerManagedRuntime;
      } else {
        functionResource.Properties.Runtime = functionObject.runtime;
      }
    } else {
      functionResource.Properties.Code.ImageUri = functionImageUri;
      functionResource.Properties.PackageType = 'Image';
    }
    functionResource.Properties.FunctionName = functionObject.name;
    functionResource.Properties.MemorySize = functionObject.memory;
    functionResource.Properties.Timeout = functionObject.timeout;

    const functionArchitecture =
      functionObject.architecture || this.serverless.service.provider.architecture;
    if (functionArchitecture) functionResource.Properties.Architectures = [functionArchitecture];

    if (functionObject.description) {
      functionResource.Properties.Description = functionObject.description;
    }

    if (functionObject.snapStart) {
      functionResource.Properties.SnapStart = {
        ApplyOn: 'PublishedVersions',
      };
    }

    applyFunctionCondition(functionResource, functionObject);

    if (functionObject.dependsOn) {
      functionResource.DependsOn = (functionResource.DependsOn || []).concat(
        functionObject.dependsOn
      );
    }

    if (functionObject.tags || this.serverless.service.provider.tags) {
      const tags = safeShallowAssign(
        {},
        this.serverless.service.provider.tags,
        functionObject.tags
      );
      functionResource.Properties.Tags = [];
      Object.entries(tags).forEach(([Key, Value]) => {
        functionResource.Properties.Tags.push({ Key, Value });
      });
    }

    if (functionObject.ephemeralStorageSize) {
      functionResource.Properties.EphemeralStorage = {
        Size: functionObject.ephemeralStorageSize,
      };
    }

    if (functionObject.recursiveLoop) {
      functionResource.Properties.RecursiveLoop = functionObject.recursiveLoop;
    }

    if (functionObject.onError) {
      const arn = functionObject.onError;

      if (typeof arn === 'string') {
        const iamRoleLambdaExecution = cfTemplate.Resources.IamRoleLambdaExecution;
        functionResource.Properties.DeadLetterConfig = {
          TargetArn: arn,
        };

        // update the PolicyDocument statements (if default policy is used)
        if (iamRoleLambdaExecution && usesDefaultRole) {
          iamRoleLambdaExecution.Properties.Policies[0].PolicyDocument.Statement.push({
            Effect: 'Allow',
            Action: ['sns:Publish'],
            Resource: [arn],
          });
        }
      } else {
        functionResource.Properties.DeadLetterConfig = {
          TargetArn: arn,
        };
      }
    }

    let kmsKeyArn;
    if (this.serverless.service.provider.kmsKeyArn) {
      kmsKeyArn = this.serverless.service.provider.kmsKeyArn;
    }
    if (functionObject.kmsKeyArn) kmsKeyArn = functionObject.kmsKeyArn;

    if (kmsKeyArn) {
      if (typeof kmsKeyArn === 'string') {
        functionResource.Properties.KmsKeyArn = kmsKeyArn;

        // update the PolicyDocument statements (if default policy is used)
        const iamRoleLambdaExecution = cfTemplate.Resources.IamRoleLambdaExecution;
        if (iamRoleLambdaExecution && usesDefaultRole) {
          appendIfMissing(iamRoleLambdaExecution.Properties.Policies[0].PolicyDocument.Statement, {
            Effect: 'Allow',
            Action: ['kms:Decrypt'],
            Resource: [kmsKeyArn],
          });
        }
      } else {
        functionResource.Properties.KmsKeyArn = kmsKeyArn;
      }
    }

    const tracing =
      functionObject.tracing ||
      (this.serverless.service.provider.tracing && this.serverless.service.provider.tracing.lambda);

    if (tracing) {
      let mode = tracing;

      if (typeof tracing === 'boolean') {
        mode = 'Active';
      }

      const iamRoleLambdaExecution = cfTemplate.Resources.IamRoleLambdaExecution;

      functionResource.Properties.TracingConfig = {
        Mode: mode,
      };

      const stmt = {
        Effect: 'Allow',
        Action: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'],
        Resource: ['*'],
      };

      // update the PolicyDocument statements (if default policy is used)
      if (iamRoleLambdaExecution && usesDefaultRole) {
        appendIfMissing(
          iamRoleLambdaExecution.Properties.Policies[0].PolicyDocument.Statement,
          stmt
        );
      }
    }

    if (functionObject.environment || this.serverless.service.provider.environment) {
      functionResource.Properties.Environment = {};
      functionResource.Properties.Environment.Variables = safeShallowAssign(
        {},
        this.serverless.service.provider.environment,
        functionObject.environment
      );
    }

    const role = this.provider.getCustomExecutionRole(functionObject);
    this.compileRole(functionResource, role || 'IamRoleLambdaExecution');

    // ensure provider VPC is not used if function VPC explicitly unset
    if (functionObject.vpc !== null && functionObject.vpc !== false) {
      if (!functionObject.vpc) functionObject.vpc = {};
      if (!this.serverless.service.provider.vpc) this.serverless.service.provider.vpc = {};

      functionResource.Properties.VpcConfig = {
        Ipv6AllowedForDualStack:
          functionObject.vpc.ipv6AllowedForDualStack ||
          this.serverless.service.provider.vpc.ipv6AllowedForDualStack,
        SecurityGroupIds:
          functionObject.vpc.securityGroupIds ||
          this.serverless.service.provider.vpc.securityGroupIds,
        SubnetIds: functionObject.vpc.subnetIds || this.serverless.service.provider.vpc.subnetIds,
      };

      if (
        !functionResource.Properties.VpcConfig.SecurityGroupIds ||
        !functionResource.Properties.VpcConfig.SubnetIds
      ) {
        delete functionResource.Properties.VpcConfig;
      }
    }

    const fileSystemConfig = functionObject.fileSystemConfig;

    if (fileSystemConfig) {
      if (!functionResource.Properties.VpcConfig) {
        const errorMessage = [
          `Function "${functionName}": when using fileSystemConfig, `,
          'ensure that function has vpc configured ',
          'on function or provider level',
        ].join('');
        throw new ServerlessError(errorMessage, 'LAMBDA_FILE_SYSTEM_CONFIG_MISSING_VPC');
      }

      const iamRoleLambdaExecution = cfTemplate.Resources.IamRoleLambdaExecution;

      const stmt = {
        Effect: 'Allow',
        Action: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        Resource: [fileSystemConfig.arn],
      };

      // update the PolicyDocument statements (if default policy is used)
      if (iamRoleLambdaExecution && usesDefaultRole) {
        iamRoleLambdaExecution.Properties.Policies[0].PolicyDocument.Statement.push(stmt);
      }

      const cfFileSystemConfig = {
        Arn: fileSystemConfig.arn,
        LocalMountPath: fileSystemConfig.localMountPath,
      };

      functionResource.Properties.FileSystemConfigs = [cfFileSystemConfig];
    }

    if (functionObject.reservedConcurrency || functionObject.reservedConcurrency === 0) {
      functionResource.Properties.ReservedConcurrentExecutions = functionObject.reservedConcurrency;
    }

    if (!functionObject.disableLogs) {
      const logGroupLogicalIds = [this.provider.naming.getLogGroupLogicalId(functionName)];
      if (this.provider.isFunctionLogGroupInfrequentAccess(functionObject)) {
        logGroupLogicalIds.push(
          this.provider.naming.getInfrequentAccessLogGroupLogicalId(functionName)
        );
      }
      functionResource.DependsOn = logGroupLogicalIds.concat(functionResource.DependsOn || []);
    }

    if (functionObject.layers) {
      functionResource.Properties.Layers = functionObject.layers;
    } else if (this.serverless.service.provider.layers) {
      // To avoid unwanted side effects ensure to not reference same array instance on each function
      functionResource.Properties.Layers = Array.from(this.serverless.service.provider.layers);
    }

    const functionLogicalId = this.provider.naming.getLambdaLogicalId(functionName);
    const newFunctionObject = {
      [functionLogicalId]: functionResource,
    };

    Object.assign(cfTemplate.Resources, newFunctionObject);

    if (functionObject.durableConfig) {
      functionResource.Properties.DurableConfig = {
        ExecutionTimeout: functionObject.durableConfig.executionTimeout,
      };

      if (functionObject.durableConfig.retentionPeriodInDays !== undefined) {
        functionResource.Properties.DurableConfig.RetentionPeriodInDays =
          functionObject.durableConfig.retentionPeriodInDays;
      }
    }

    const shouldVersionFunction =
      Boolean(functionObject.durableConfig) ||
      (functionObject.versionFunction != null
        ? functionObject.versionFunction
        : this.serverless.service.provider.versionFunctions);

    if (
      shouldVersionFunction ||
      functionObject.provisionedConcurrency ||
      functionObject.snapStart
    ) {
      // Create hashes for the artifact and the logical id of the version resource
      // The one for the version resource must include the function configuration
      // to make sure that a new version is created on configuration changes and
      // not only on source changes.

      const versionHash = crypto.createHash('sha256');
      versionHash.setEncoding('base64');
      const layerConfigurations = structuredClone(
        extractLayerConfigurationsFromFunction(functionResource.Properties, cfTemplate)
      );

      const versionResource = applyFunctionCondition(
        this.cfLambdaVersionTemplate(),
        functionObject
      );

      if (functionImageSha) {
        versionResource.Properties.CodeSha256 = functionImageSha;
      } else {
        const fileHash = await getHashForFilePath(artifactFilePath);
        versionResource.Properties.CodeSha256 = fileHash;

        await this.addFileToHash(artifactFilePath, versionHash);
      }
      // Include all referenced layer code in the version id hash
      const layerArtifactPaths = [];
      layerConfigurations.forEach((layer) => {
        const layerArtifactPath = this.provider.resolveLayerArtifactName(layer.name);
        layerArtifactPaths.push(layerArtifactPath);
      });

      for (const layerArtifactPath of layerArtifactPaths.sort()) {
        await this.addFileToHash(layerArtifactPath, versionHash);
      }

      // Include function and layer configuration details in the version id hash
      for (const layerConfig of layerConfigurations) {
        delete layerConfig.properties.Content.S3Key;
      }

      const functionProperties = structuredClone(functionResource.Properties);
      // In `image` case, we assume it's path to ECR image digest
      if (!functionObject.image) delete functionProperties.Code;
      // Properties applied to function globally (not specific to version or alias)
      delete functionProperties.ReservedConcurrentExecutions;
      delete functionProperties.Tags;

      functionProperties.layerConfigurations = layerConfigurations;
      // Routing to the Infrequent Access log group must publish a new version, but hashing all of
      // LoggingConfig would also change the version of existing functions that have it
      if (this.provider.isFunctionLogGroupInfrequentAccess(functionObject)) {
        functionProperties.infrequentAccessLogGroup = true;
      }
      versionHash.write(JSON.stringify(deepSortObjectByKey(functionProperties)));

      versionHash.end();
      const versionDigest = versionHash.read();

      versionResource.Properties.FunctionName = { Ref: functionLogicalId };
      if (functionObject.description) {
        versionResource.Properties.Description = functionObject.description;
      }

      // use the version SHA in the logical resource ID of the version because
      // AWS::Lambda::Version resource will not support updates
      const versionLogicalId = this.provider.naming.getLambdaVersionLogicalId(
        functionName,
        versionDigest
      );
      functionObject.versionLogicalId = versionLogicalId;
      const newVersionObject = {
        [versionLogicalId]: versionResource,
      };

      Object.assign(cfTemplate.Resources, newVersionObject);

      // Add function versions to Outputs section
      const functionVersionOutputLogicalId =
        this.provider.naming.getLambdaVersionOutputLogicalId(functionName);
      const newVersionOutput = this.cfOutputLatestVersionTemplate();

      newVersionOutput.Value = { Ref: versionLogicalId };
      applyFunctionCondition(newVersionOutput, functionObject);

      Object.assign(cfTemplate.Outputs, {
        [functionVersionOutputLogicalId]: newVersionOutput,
      });

      if (functionObject.provisionedConcurrency && functionObject.snapStart) {
        throw new ServerlessError(
          `Functions with enabled SnapStart does not support provisioned concurrency. Please remove at least one of the settings on function "${functionName}".`,
          'FUNCTION_BOTH_PROVISIONED_CONCURRENCY_AND_SNAPSTART_ENABLED_ERROR'
        );
      }

      if (functionObject.durableConfig) {
        const aliasLogicalId = functionObject.targetAlias.logicalId;
        const aliasName = functionObject.targetAlias.name;

        const aliasResource = applyFunctionCondition(
          {
            Type: 'AWS::Lambda::Alias',
            Properties: {
              FunctionName: { Ref: functionLogicalId },
              FunctionVersion: { 'Fn::GetAtt': [versionLogicalId, 'Version'] },
              Name: aliasName,
            },
            DependsOn: functionLogicalId,
          },
          functionObject
        );

        if (functionObject.provisionedConcurrency) {
          aliasResource.Properties.ProvisionedConcurrencyConfig = {
            ProvisionedConcurrentExecutions: functionObject.provisionedConcurrency,
          };
        }

        cfTemplate.Resources[aliasLogicalId] = aliasResource;
      } else if (functionObject.provisionedConcurrency) {
        if (!shouldVersionFunction) delete versionResource.DeletionPolicy;

        const aliasLogicalId = functionObject.targetAlias.logicalId;
        const aliasName = functionObject.targetAlias.name;

        const aliasResource = applyFunctionCondition(
          {
            Type: 'AWS::Lambda::Alias',
            Properties: {
              FunctionName: { Ref: functionLogicalId },
              FunctionVersion: { 'Fn::GetAtt': [versionLogicalId, 'Version'] },
              Name: aliasName,
              ProvisionedConcurrencyConfig: {
                ProvisionedConcurrentExecutions: functionObject.provisionedConcurrency,
              },
            },
            DependsOn: functionLogicalId,
          },
          functionObject
        );

        cfTemplate.Resources[aliasLogicalId] = aliasResource;
      } else if (functionObject.snapStart) {
        if (!shouldVersionFunction) delete versionResource.DeletionPolicy;

        const aliasLogicalId = functionObject.targetAlias.logicalId;
        const aliasName = functionObject.targetAlias.name;

        const aliasResource = applyFunctionCondition(
          {
            Type: 'AWS::Lambda::Alias',
            Properties: {
              FunctionName: { Ref: functionLogicalId },
              FunctionVersion: { 'Fn::GetAtt': [versionLogicalId, 'Version'] },
              Name: aliasName,
            },
            DependsOn: functionLogicalId,
          },
          functionObject
        );

        cfTemplate.Resources[aliasLogicalId] = aliasResource;
      }
    }

    const logs =
      functionObject.logs ||
      (this.serverless.service.provider.logs && this.serverless.service.provider.logs.lambda);

    if (logs) {
      if (logs.logGroup && logs.logGroupClass) {
        throw new ServerlessError(
          `Function "${functionName}" cannot configure both "logs.logGroup" and "logs.logGroupClass". osls sets the log group class only on log groups it creates.`,
          'FUNCTION_BOTH_LOG_GROUP_AND_LOG_GROUP_CLASS_DEFINED_ERROR'
        );
      }

      const loggingConfig = {};

      if (logs.applicationLogLevel) {
        loggingConfig.ApplicationLogLevel = logs.applicationLogLevel;
      }

      if (logs.logFormat) {
        loggingConfig.LogFormat = logs.logFormat;
      }

      if (logs.logGroup) {
        loggingConfig.LogGroup = logs.logGroup;
      } else if (this.provider.isFunctionLogGroupInfrequentAccess(functionObject)) {
        loggingConfig.LogGroup = this.provider.naming.getInfrequentAccessLogGroupName(
          functionObject.name
        );
      }

      if (logs.systemLogLevel) {
        loggingConfig.SystemLogLevel = logs.systemLogLevel;
      }

      if (Object.keys(loggingConfig).length) {
        functionResource.Properties.LoggingConfig = loggingConfig;
      }
    }

    this.compileFunctionUrl(functionName);
    this.compileFunctionEventInvokeConfig(functionName);
  }

  compileFunctionUrl(functionName) {
    const functionObject = this.serverless.service.getFunction(functionName);
    const cfTemplate = this.serverless.service.provider.compiledCloudFormationTemplate;
    const { url } = functionObject;

    if (!url) return;

    let auth = 'NONE';
    let cors = null;
    if (url.authorizer === 'aws_iam') {
      auth = 'AWS_IAM';
    }

    if (url.cors) {
      cors = Object.assign({}, defaultCors);

      if (url.cors.allowedOrigins) {
        cors.allowedOrigins = uniq(url.cors.allowedOrigins);
      } else if (url.cors.allowedOrigins === null) {
        delete cors.allowedOrigins;
      }

      if (url.cors.allowedHeaders) {
        cors.allowedHeaders = uniq(url.cors.allowedHeaders);
      } else if (url.cors.allowedHeaders === null) {
        delete cors.allowedHeaders;
      }

      if (url.cors.allowedMethods) {
        cors.allowedMethods = uniq(url.cors.allowedMethods);
      } else if (url.cors.allowedMethods === null) {
        delete cors.allowedMethods;
      }

      if (url.cors.allowCredentials) cors.allowCredentials = true;

      if (url.cors.exposedResponseHeaders) {
        cors.exposedResponseHeaders = uniq(url.cors.exposedResponseHeaders);
      }

      cors.maxAge = url.cors.maxAge;
    }

    const urlResource = applyFunctionCondition(
      {
        Type: 'AWS::Lambda::Url',
        Properties: {
          AuthType: auth,
          TargetFunctionArn: resolveLambdaTarget(functionName, functionObject),
        },
        DependsOn: getTargetAliasLogicalId(functionObject),
      },
      functionObject
    );

    if (cors) {
      urlResource.Properties.Cors = {
        AllowCredentials: cors.allowCredentials,
        AllowHeaders: cors.allowedHeaders && Array.from(cors.allowedHeaders),
        AllowMethods: cors.allowedMethods && Array.from(cors.allowedMethods),
        AllowOrigins: cors.allowedOrigins && Array.from(cors.allowedOrigins),
        ExposeHeaders: cors.exposedResponseHeaders && Array.from(cors.exposedResponseHeaders),
        MaxAge: cors.maxAge,
      };
    }

    if (url.invokeMode === 'RESPONSE_STREAM') {
      urlResource.Properties.InvokeMode = url.invokeMode;
    }

    const logicalId = this.provider.naming.getLambdaFunctionUrlLogicalId(functionName);
    cfTemplate.Resources[logicalId] = urlResource;
    const urlOutput = applyFunctionCondition(
      {
        Description: 'Lambda Function URL',
        Value: {
          'Fn::GetAtt': [logicalId, 'FunctionUrl'],
        },
      },
      functionObject
    );
    cfTemplate.Outputs[this.provider.naming.getLambdaFunctionUrlOutputLogicalId(functionName)] =
      urlOutput;

    if (auth === 'NONE') {
      const urlPermissionResource = applyFunctionCondition(
        {
          Type: 'AWS::Lambda::Permission',
          Properties: {
            FunctionName: resolveLambdaTarget(functionName, functionObject),
            Action: 'lambda:InvokeFunctionUrl',
            Principal: '*',
            FunctionUrlAuthType: auth,
          },
          DependsOn: getTargetAliasLogicalId(functionObject),
        },
        functionObject
      );
      cfTemplate.Resources[this.provider.naming.getLambdaFnUrlPermissionLogicalId(functionName)] =
        urlPermissionResource;

      const invokePermissionResource = applyFunctionCondition(
        {
          Type: 'AWS::Lambda::Permission',
          Properties: {
            FunctionName: resolveLambdaTarget(functionName, functionObject),
            Action: 'lambda:InvokeFunction',
            Principal: '*',
            InvokedViaFunctionUrl: true,
          },
          DependsOn: getTargetAliasLogicalId(functionObject),
        },
        functionObject
      );
      cfTemplate.Resources[this.provider.naming.getLambdaFnPermissionLogicalId(functionName)] =
        invokePermissionResource;
    }
  }

  validateDurableFunctionConfig(functionName, functionObject) {
    let runtime;

    if (!functionObject.image) {
      runtime = this.provider.getRuntime(functionObject.runtime);
      if (!durableSupportedManagedRuntimes.has(runtime) && !parseRuntimeAliasArn(runtime)) {
        throw new ServerlessError(
          `Function "${functionName}" cannot configure "durableConfig" with unsupported runtime "${runtime}". AWS Lambda Durable Functions support nodejs22.x, nodejs24.x, nodejs26.x, python3.13, python3.14, python3.15, java17, java21, java25, and dotnet10 managed runtimes, or compatible customer-managed runtimes and container images.`,
          'DURABLE_FUNCTION_UNSUPPORTED_RUNTIME'
        );
      }
    }

    if (functionObject.snapStart) {
      this.validateDurableSnapStartConfig(functionName, functionObject, runtime);
    }

    if (functionObject.destinations) {
      throw new ServerlessError(
        `Function "${functionName}" cannot configure "destinations" with "durableConfig". AWS Lambda Durable Functions do not support Lambda destinations.`,
        'DURABLE_FUNCTION_DESTINATIONS_UNSUPPORTED'
      );
    }

    const functionEvents = (functionObject.events || []).filter(isObject);

    const hasEventSourceMapping = functionEvents.some((event) =>
      Object.keys(event).some((eventKey) => durableEventSourceMappingEventKeys.has(eventKey))
    );

    if (
      hasEventSourceMapping &&
      functionObject.durableConfig.executionTimeout > durableEventSourceMappingMaxExecutionTimeout
    ) {
      throw new ServerlessError(
        `Function "${functionName}" uses an event source mapping with "durableConfig.executionTimeout" greater than 1800 seconds. AWS Lambda event source mappings invoke durable functions synchronously and require durable execution timeout to be 30 minutes or less.`,
        'DURABLE_FUNCTION_ESM_TIMEOUT_UNSUPPORTED'
      );
    }

    if (functionEvents.some((event) => event.cloudFront)) {
      throw new ServerlessError(
        `Function "${functionName}" cannot configure "durableConfig" with a "cloudFront" event. AWS Lambda@Edge does not support durable functions.`,
        'DURABLE_FUNCTION_LAMBDA_EDGE_UNSUPPORTED'
      );
    }

    if (functionObject.maximumRetryAttempts != null) {
      throw new ServerlessError(
        `Function "${functionName}" cannot configure "maximumRetryAttempts" with "durableConfig". AWS Lambda asynchronous retry attempts do not apply to durable executions.`,
        'DURABLE_FUNCTION_MAXIMUM_RETRY_ATTEMPTS_UNSUPPORTED'
      );
    }
  }

  validateDurableSnapStartConfig(functionName, functionObject, runtime) {
    if (functionObject.image) {
      throw new ServerlessError(
        `Function "${functionName}" cannot configure both "durableConfig" and "snapStart" when packaged as a container image. AWS Lambda SnapStart does not support container images.`,
        'DURABLE_FUNCTION_SNAPSTART_UNSUPPORTED'
      );
    }

    if (!durableSnapStartSupportedManagedRuntimes.has(runtime)) {
      throw new ServerlessError(
        `Function "${functionName}" cannot configure both "durableConfig" and "snapStart" with runtime "${runtime}". Supported durable SnapStart runtimes are python3.13, python3.14, python3.15, java17, java21, java25, and dotnet10.`,
        'DURABLE_FUNCTION_SNAPSTART_UNSUPPORTED'
      );
    }

    if (functionObject.fileSystemConfig) {
      throw new ServerlessError(
        `Function "${functionName}" cannot configure both "durableConfig" and "snapStart" with "fileSystemConfig". AWS Lambda SnapStart does not support EFS.`,
        'DURABLE_FUNCTION_SNAPSTART_UNSUPPORTED'
      );
    }

    if (functionObject.ephemeralStorageSize > 512) {
      throw new ServerlessError(
        `Function "${functionName}" cannot configure both "durableConfig" and "snapStart" with ephemeralStorageSize greater than 512 MB.`,
        'DURABLE_FUNCTION_SNAPSTART_UNSUPPORTED'
      );
    }
  }

  compileFunctionEventInvokeConfig(functionName) {
    const functionObject = this.serverless.service.getFunction(functionName);
    const { destinations, maximumEventAge, maximumRetryAttempts } = functionObject;

    if (!destinations && !maximumEventAge && maximumRetryAttempts == null) {
      return;
    }

    const destinationConfig = {};

    if (destinations) {
      const executionRole = this.provider.getCustomExecutionRole(functionObject);
      const hasAccessPoliciesHandledExternally = Boolean(executionRole);

      if (destinations.onSuccess) {
        this.validateDestinationCondition(functionName, functionObject, destinations.onSuccess);
        if (isS3Destination(destinations.onSuccess)) {
          throw new ServerlessError(
            `Function "${functionName}" cannot configure an S3 bucket as "destinations.onSuccess". AWS Lambda supports S3 bucket destinations only for "destinations.onFailure".`,
            'UNSUPPORTED_DESTINATION_TARGET'
          );
        }

        destinationConfig.OnSuccess = {
          Destination: this.getDestinationsArn(destinations.onSuccess),
        };

        if (!hasAccessPoliciesHandledExternally) {
          this.ensureTargetExecutionPermission(destinations.onSuccess);
        }
      }

      if (destinations.onFailure) {
        this.validateDestinationCondition(functionName, functionObject, destinations.onFailure);

        destinationConfig.OnFailure = {
          Destination: this.getDestinationsArn(destinations.onFailure),
        };

        if (!hasAccessPoliciesHandledExternally) {
          this.ensureTargetExecutionPermission(destinations.onFailure);
        }
      }
    }

    const cfResources = this.serverless.service.provider.compiledCloudFormationTemplate.Resources;
    const functionLogicalId = this.provider.naming.getLambdaLogicalId(functionName);

    const resource = applyFunctionCondition(
      {
        Type: 'AWS::Lambda::EventInvokeConfig',
        Properties: {
          FunctionName: { Ref: functionLogicalId },
          DestinationConfig: destinationConfig,
          Qualifier: functionObject.targetAlias ? functionObject.targetAlias.name : '$LATEST',
        },
        DependsOn: normalizeDependsOn([
          getTargetAliasLogicalId(functionObject),
          ...(destinations
            ? [
                this.getDestinationTargetAliasLogicalId(destinations.onSuccess),
                this.getDestinationTargetAliasLogicalId(destinations.onFailure),
              ]
            : []),
        ]),
      },
      functionObject
    );

    if (maximumEventAge) {
      resource.Properties.MaximumEventAgeInSeconds = maximumEventAge;
    }

    if (maximumRetryAttempts != null) {
      resource.Properties.MaximumRetryAttempts = maximumRetryAttempts;
    }

    cfResources[this.provider.naming.getLambdaEventConfigLogicalId(functionName)] = resource;
  }

  validateDestinationCondition(functionName, functionObject, destinationsProperty) {
    if (typeof destinationsProperty !== 'string' || destinationsProperty.startsWith('arn:')) {
      return;
    }

    let targetFunctionObject;
    try {
      targetFunctionObject = this.serverless.service.getFunction(destinationsProperty);
    } catch {
      return;
    }

    if (
      targetFunctionObject.condition &&
      targetFunctionObject.condition !== functionObject.condition
    ) {
      throw new ServerlessError(
        `Function "${functionName}" routes async destinations to conditional function ` +
          `"${destinationsProperty}". Apply condition "${targetFunctionObject.condition}" ` +
          `to "${functionName}" or remove the destination.`,
        'EVENT_INVOKE_CONFIG_CONDITIONAL_DESTINATION'
      );
    }
  }

  getDestinationsArn(destinationsProperty) {
    if (typeof destinationsProperty === 'object') {
      return destinationsProperty.arn;
    }
    return destinationsProperty.startsWith('arn:')
      ? destinationsProperty
      : this.provider.resolveFunctionArn(destinationsProperty);
  }

  getDestinationTargetAliasLogicalId(destinationsProperty) {
    if (typeof destinationsProperty !== 'string' || destinationsProperty.startsWith('arn:')) {
      return undefined;
    }

    return getTargetAliasLogicalId(this.serverless.service.getFunction(destinationsProperty));
  }

  // Memoized in a constructor
  ensureTargetExecutionPermission(destinationsProperty) {
    if (typeof destinationsProperty === 'string') {
      if (this.seenTargetExecutionPermissionKeys.has(destinationsProperty)) return;
      this.seenTargetExecutionPermissionKeys.add(destinationsProperty);
    } else if (isObject(destinationsProperty)) {
      if (this.seenTargetExecutionPermissionObjects.has(destinationsProperty)) return;
      this.seenTargetExecutionPermissionObjects.add(destinationsProperty);
    }

    const iamPolicyStatements =
      this.serverless.service.provider.compiledCloudFormationTemplate.Resources
        .IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument.Statement;

    if (isS3Destination(destinationsProperty)) {
      const bucketArn = this.getDestinationsArn(destinationsProperty);
      // s3:ListBucket applies to the bucket, s3:PutObject to the objects in it
      iamPolicyStatements.push({
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:ListBucket'],
        Resource: [
          bucketArn,
          typeof bucketArn === 'string'
            ? `${bucketArn}/*`
            : { 'Fn::Join': ['', [bucketArn, '/*']] },
        ],
      });
      return;
    }

    const action = (() => {
      if (typeof destinationsProperty === 'object') {
        if (destinationsProperty.type === 'function') return 'lambda:InvokeFunction';
        if (destinationsProperty.type === 'sqs') return 'sqs:SendMessage';
        if (destinationsProperty.type === 'sns') return 'sns:Publish';
        if (destinationsProperty.type === 'eventBus') return 'events:PutEvents';
      }

      if (typeof destinationsProperty === 'string') {
        if (
          !destinationsProperty.startsWith('arn:') ||
          destinationsProperty.includes(':function:')
        ) {
          return 'lambda:InvokeFunction';
        }
        if (destinationsProperty.includes(':sqs:')) return 'sqs:SendMessage';
        if (destinationsProperty.includes(':sns:')) return 'sns:Publish';
        if (destinationsProperty.includes(':event-bus/')) return 'events:PutEvents';
      }

      throw new ServerlessError(
        `Unsupported destination target ${destinationsProperty}`,
        'UNSUPPORTED_DESTINATION_TARGET'
      );
    })();

    let ResourceArn;
    if (typeof destinationsProperty === 'object') {
      ResourceArn = destinationsProperty.arn;
    } else {
      // Note: Cannot address function via { 'Fn::GetAtt': [targetLogicalId, 'Arn'] }
      // as same IAM settings are used for target function and that will introduce
      // circular dependency error. Relying on Fn::Sub as a workaround
      if (destinationsProperty.startsWith('arn:')) {
        ResourceArn = destinationsProperty;
      } else {
        const targetFunctionObject = this.serverless.service.getFunction(destinationsProperty);
        const targetAliasName =
          targetFunctionObject.targetAlias && targetFunctionObject.targetAlias.name;
        ResourceArn = {
          'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${
            targetFunctionObject.name
          }${targetAliasName ? `:${targetAliasName}` : ''}`,
        };
      }
    }
    iamPolicyStatements.push({ Effect: 'Allow', Action: action, Resource: ResourceArn });
  }

  async downloadPackageArtifacts() {
    const allFunctions = this.serverless.service.getAllFunctions();
    // download package artifact sequentially one after another
    for (const functionName of allFunctions) {
      await this.downloadPackageArtifact(functionName);
    }
  }

  initializeTargetAlias(functionName, functionObject) {
    if (functionObject.durableConfig) {
      functionObject.targetAlias = {
        name: this.provider.naming.getLambdaDurableAliasName(),
        logicalId: this.provider.naming.getLambdaDurableAliasLogicalId(functionName),
      };
    } else if (functionObject.provisionedConcurrency) {
      functionObject.targetAlias = {
        name: this.provider.naming.getLambdaProvisionedConcurrencyAliasName(),
        logicalId: this.provider.naming.getLambdaProvisionedConcurrencyAliasLogicalId(functionName),
      };
    } else if (functionObject.snapStart) {
      functionObject.targetAlias = {
        name: this.provider.naming.getLambdaSnapStartEnabledAliasName(),
        logicalId: this.provider.naming.getLambdaSnapStartAliasLogicalId(functionName),
      };
    }
  }

  initializeTargetAliases() {
    for (const functionName of this.serverless.service.getAllFunctions()) {
      this.initializeTargetAlias(functionName, this.serverless.service.getFunction(functionName));
    }
  }

  ensureTargetAliasesInitialized() {
    if (this.targetAliasesInitialized) return;
    this.initializeTargetAliases();
    this.targetAliasesInitialized = true;
  }

  async compileFunctions() {
    const allFunctions = this.serverless.service.getAllFunctions();
    this.ensureTargetAliasesInitialized();
    return Promise.all(allFunctions.map((functionName) => this.compileFunction(functionName)));
  }

  cfLambdaFunctionTemplate() {
    return {
      Type: 'AWS::Lambda::Function',
      Properties: {
        Code: {},
      },
    };
  }

  cfLambdaVersionTemplate() {
    return {
      Type: 'AWS::Lambda::Version',
      // Retain old versions even though they will not be in future
      // CloudFormation stacks. On stack delete, these will be removed when
      // their associated function is removed.
      DeletionPolicy: 'Retain',
      Properties: {
        FunctionName: 'FunctionName',
        CodeSha256: 'CodeSha256',
      },
    };
  }

  cfOutputLatestVersionTemplate() {
    return {
      Description: 'Current Lambda function version',
      Value: 'Value',
    };
  }
}

function extractLayerConfigurationsFromFunction(functionProperties, cfTemplate) {
  const layerConfigurations = [];
  if (!functionProperties.Layers) return layerConfigurations;
  functionProperties.Layers.forEach((potentialLocalLayerObject) => {
    if (potentialLocalLayerObject.Ref) {
      const configuration = cfTemplate.Resources[potentialLocalLayerObject.Ref];

      if (!configuration) {
        log.info(`Could not find reference to layer: ${potentialLocalLayerObject.Ref}.`);
        return;
      }

      layerConfigurations.push({
        name: configuration._serverlessLayerName,
        ref: potentialLocalLayerObject.Ref,
        properties: configuration.Properties,
      });
    }
  });
  return layerConfigurations;
}

module.exports = AwsCompileFunctions;
