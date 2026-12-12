'use strict';

const path = require('path');
const ServerlessError = require('../../../../serverless-error');

module.exports = {
  mergeIamTemplates() {
    // resolve early if no functions or web functions are provided
    if (
      !this.serverless.service.getAllFunctions().length &&
      !this.serverless.service.getAllWebFunctions().length
    ) {
      return;
    }

    // create log group resources
    const functionNamesByLogGroupName = new Map(
      this.serverless.service
        .getAllFunctions()
        .map((functionName) => [
          this.provider.naming.getLogGroupName(
            this.serverless.service.getFunction(functionName).name
          ),
          functionName,
        ])
    );
    this.serverless.service
      .getAllFunctions()
      .filter((functionName) => !this.serverless.service.getFunction(functionName).disableLogs)
      .forEach((functionName) => {
        const functionObject = this.serverless.service.getFunction(functionName);
        const logGroupLogicalId = this.provider.naming.getLogGroupLogicalId(functionName);
        const newLogGroup = {
          [logGroupLogicalId]: {
            Type: 'AWS::Logs::LogGroup',
            Properties: {
              LogGroupName: this.provider.naming.getLogGroupName(functionObject.name),
            },
          },
        };

        if (functionObject.condition) {
          newLogGroup[logGroupLogicalId].Condition = functionObject.condition;
        }

        const logRetentionInDays =
          functionObject.logRetentionInDays || this.provider.getLogRetentionInDays();
        if (logRetentionInDays) {
          newLogGroup[logGroupLogicalId].Properties.RetentionInDays = logRetentionInDays;
        }

        const logDataProtectionPolicy =
          functionObject.logDataProtectionPolicy || this.provider.getLogDataProtectionPolicy();
        if (logDataProtectionPolicy) {
          newLogGroup[logGroupLogicalId].Properties.DataProtectionPolicy = logDataProtectionPolicy;
        }

        if (this.provider.isFunctionLogGroupInfrequentAccess(functionObject)) {
          const infrequentAccessLogGroupName = this.provider.naming.getInfrequentAccessLogGroupName(
            functionObject.name
          );
          if (functionNamesByLogGroupName.has(infrequentAccessLogGroupName)) {
            throw new ServerlessError(
              `Function "${functionName}" cannot use an Infrequent Access log group, because its log group name "${infrequentAccessLogGroupName}" is already used by function "${functionNamesByLogGroupName.get(infrequentAccessLogGroupName)}".`,
              'FUNCTION_INFREQUENT_ACCESS_LOG_GROUP_NAME_ALREADY_IN_USE'
            );
          }

          // The class of an existing log group can't be changed, so logs move to a new log group
          const logGroup = newLogGroup[logGroupLogicalId];
          newLogGroup[this.provider.naming.getInfrequentAccessLogGroupLogicalId(functionName)] = {
            ...logGroup,
            Properties: {
              ...logGroup.Properties,
              LogGroupName: infrequentAccessLogGroupName,
              LogGroupClass: 'INFREQUENT_ACCESS',
            },
          };
        }

        Object.assign(
          this.serverless.service.provider.compiledCloudFormationTemplate.Resources,
          newLogGroup
        );
      });

    this.serverless.service.getAllWebFunctions().forEach((webFunctionName) => {
      const webFunctionObject = this.serverless.service.getWebFunction(webFunctionName);
      const logGroup = {
        Type: 'AWS::Logs::LogGroup',
        Properties: {
          LogGroupName: this.provider.naming.getWebFunctionLogGroupName(webFunctionObject.name),
        },
      };

      const logRetentionInDays =
        webFunctionObject.logRetentionInDays || this.provider.getLogRetentionInDays();
      if (logRetentionInDays) {
        logGroup.Properties.RetentionInDays = logRetentionInDays;
      }

      const logDataProtectionPolicy =
        webFunctionObject.logDataProtectionPolicy || this.provider.getLogDataProtectionPolicy();
      if (logDataProtectionPolicy) {
        logGroup.Properties.DataProtectionPolicy = logDataProtectionPolicy;
      }

      // Lambda writes each line to the ".local" log group first, then copies it to the other one
      Object.assign(this.serverless.service.provider.compiledCloudFormationTemplate.Resources, {
        [this.provider.naming.getWebFunctionLogGroupLogicalId(webFunctionName)]: logGroup,
        [this.provider.naming.getWebFunctionLocalLogGroupLogicalId(webFunctionName)]: {
          ...logGroup,
          Properties: {
            ...logGroup.Properties,
            LogGroupName: this.provider.naming.getWebFunctionLocalLogGroupName(
              webFunctionObject.name
            ),
          },
        },
      });
    });

    const iamRole =
      (this.serverless.service.provider.iam && this.serverless.service.provider.iam.role) || {};

    // resolve early if provider level role is provided as a reference to existing role
    if (this.provider.isExistingRoleProvided(iamRole)) {
      return;
    }

    if ('role' in this.serverless.service.provider) {
      return;
    }

    // resolve early if all functions and web functions contain a custom role
    const customRoleProvided =
      this.serverless.service.getAllFunctions().every((functionName) => {
        const functionObject = this.serverless.service.getFunction(functionName);
        return 'role' in functionObject;
      }) &&
      this.serverless.service.getAllWebFunctions().every((webFunctionName) => {
        const webFunctionObject = this.serverless.service.getWebFunction(webFunctionName);
        return 'role' in webFunctionObject;
      });

    if (customRoleProvided) {
      return;
    }

    // merge in the iamRoleLambdaTemplate
    const iamRoleLambdaExecutionTemplate = this.serverless.utils.readFileSync(
      path.join(
        this.serverless.config.serverlessPath,
        'plugins',
        'aws',
        'package',
        'lib',
        'iam-role-lambda-execution-template.json'
      )
    );
    iamRoleLambdaExecutionTemplate.Properties.Path = this.provider.naming.getRolePath();
    iamRoleLambdaExecutionTemplate.Properties.RoleName = this.provider.naming.getRoleName();

    // set role tags
    if (iamRole.tags) {
      iamRoleLambdaExecutionTemplate.Properties.Tags = Object.keys(iamRole.tags).map((key) => ({
        Key: key,
        Value: iamRole.tags[key],
      }));
    }

    // set permission boundary
    if (iamRole.permissionsBoundary) {
      iamRoleLambdaExecutionTemplate.Properties.PermissionsBoundary = iamRole.permissionsBoundary;
    } else if (iamRole.permissionBoundary) {
      iamRoleLambdaExecutionTemplate.Properties.PermissionsBoundary = iamRole.permissionBoundary;
    } else if (this.serverless.service.provider.rolePermissionsBoundary) {
      iamRoleLambdaExecutionTemplate.Properties.PermissionsBoundary =
        this.serverless.service.provider.rolePermissionsBoundary;
    }

    iamRoleLambdaExecutionTemplate.Properties.Policies[0].PolicyName =
      this.provider.naming.getPolicyName();

    this.serverless.service.provider.compiledCloudFormationTemplate.Resources[
      this.provider.naming.getRoleLogicalId()
    ] = iamRoleLambdaExecutionTemplate;

    const canonicalFunctionNamePrefix = `${
      this.provider.serverless.service.service
    }-${this.provider.getStage()}`;
    const logGroupsPrefix = this.provider.naming.getLogGroupName(canonicalFunctionNamePrefix);

    const policyDocumentStatements =
      this.serverless.service.provider.compiledCloudFormationTemplate.Resources[
        this.provider.naming.getRoleLogicalId()
      ].Properties.Policies[0].PolicyDocument.Statement;

    let hasOneOrMoreCanonicallyNamedFunctions = false;
    const disableLogsCanonicallyNamedFunctions = [];

    // Ensure policies for functions with custom name resolution
    this.serverless.service.getAllFunctions().forEach((functionName) => {
      const functionObject = this.serverless.service.getFunction(functionName);
      const { name: resolvedFunctionName, disableLogs: areLogsDisabled } = functionObject;
      if (!resolvedFunctionName || resolvedFunctionName.startsWith(canonicalFunctionNamePrefix)) {
        if (areLogsDisabled) {
          disableLogsCanonicallyNamedFunctions.push(resolvedFunctionName);
        } else {
          hasOneOrMoreCanonicallyNamedFunctions = true;
        }
        return;
      }

      if (!areLogsDisabled) {
        const customFunctionNamelogGroupsPrefixes = [
          this.provider.naming.getLogGroupName(resolvedFunctionName),
        ];
        if (this.provider.isFunctionLogGroupInfrequentAccess(functionObject)) {
          customFunctionNamelogGroupsPrefixes.push(
            this.provider.naming.getInfrequentAccessLogGroupName(resolvedFunctionName)
          );
        }

        customFunctionNamelogGroupsPrefixes.forEach((customFunctionNamelogGroupsPrefix) => {
          policyDocumentStatements[0].Resource.push(
            {
              'Fn::Sub':
                'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
                `:log-group:${customFunctionNamelogGroupsPrefix}`,
            },
            {
              'Fn::Sub':
                'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
                `:log-group:${customFunctionNamelogGroupsPrefix}:*`,
            }
          );

          policyDocumentStatements[1].Resource.push({
            'Fn::Sub':
              'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
              `:log-group:${customFunctionNamelogGroupsPrefix}:*:*`,
          });
        });
      }
    });

    if (hasOneOrMoreCanonicallyNamedFunctions) {
      // Ensure general policies for functions with default name resolution
      policyDocumentStatements[0].Resource.push(
        {
          'Fn::Sub':
            'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
            `:log-group:${logGroupsPrefix}*`,
        },
        {
          'Fn::Sub':
            'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
            `:log-group:${logGroupsPrefix}*:*`,
        }
      );

      policyDocumentStatements[1].Resource.push({
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
          `:log-group:${logGroupsPrefix}*:*:*`,
      });
      if (disableLogsCanonicallyNamedFunctions.length > 0) {
        // add deny rule for disabled logs function
        const arnOfDisableLogGroups = disableLogsCanonicallyNamedFunctions.map((functionName) => {
          return {
            'Fn::Sub':
              'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
              `:log-group:${this.provider.naming.getLogGroupName(functionName)}:*`,
          };
        });
        this.mergeStatements([
          {
            Effect: 'Deny',
            Action: 'logs:PutLogEvents',
            Resource: arnOfDisableLogGroups,
          },
        ]);
      }
    }

    // Lambda writes to the ".local" log group in every region an endpoint serves
    const addWebFunctionLogGroup = (logGroupName, region) => {
      const arnPrefix = `arn:\${AWS::Partition}:logs:${region}:\${AWS::AccountId}:log-group:`;
      policyDocumentStatements[0].Resource.push(
        { 'Fn::Sub': `${arnPrefix}${logGroupName}` },
        { 'Fn::Sub': `${arnPrefix}${logGroupName}:*` }
      );
      policyDocumentStatements[1].Resource.push({ 'Fn::Sub': `${arnPrefix}${logGroupName}:*:*` });
    };
    let hasOneOrMoreCanonicallyNamedWebFunctions = false;

    // Ensure policies for web functions with custom name resolution
    this.serverless.service.getAllWebFunctions().forEach((webFunctionName) => {
      const { name: resolvedWebFunctionName } =
        this.serverless.service.getWebFunction(webFunctionName);
      if (resolvedWebFunctionName.startsWith(canonicalFunctionNamePrefix)) {
        hasOneOrMoreCanonicallyNamedWebFunctions = true;
        return;
      }

      addWebFunctionLogGroup(
        this.provider.naming.getWebFunctionLogGroupName(resolvedWebFunctionName),
        '${AWS::Region}'
      );
      addWebFunctionLogGroup(
        this.provider.naming.getWebFunctionLocalLogGroupName(resolvedWebFunctionName),
        '*'
      );
    });

    if (hasOneOrMoreCanonicallyNamedWebFunctions) {
      // Ensure general policies for web functions with default name resolution
      const canonicalWebFunctionNames = `${canonicalFunctionNamePrefix}*`;
      addWebFunctionLogGroup(
        this.provider.naming.getWebFunctionLogGroupName(canonicalWebFunctionNames),
        '${AWS::Region}'
      );
      addWebFunctionLogGroup(
        this.provider.naming.getWebFunctionLocalLogGroupName(canonicalWebFunctionNames),
        '*'
      );
    }

    // add custom iam role statements
    if (iamRole.statements) {
      this.mergeStatements(iamRole.statements);
    } else if (this.serverless.service.provider.iamRoleStatements) {
      this.mergeStatements(this.serverless.service.provider.iamRoleStatements);
    }

    // add iam managed policies
    if (iamRole.managedPolicies) {
      this.mergeManagedPolicies(iamRole.managedPolicies);
    } else if (this.serverless.service.provider.iamManagedPolicies) {
      this.mergeManagedPolicies(this.serverless.service.provider.iamManagedPolicies);
    }

    // check if one of the functions contains vpc configuration
    const vpcConfigProvided = this.serverless.service.getAllFunctions().some((functionName) => {
      const functionObject = this.serverless.service.getFunction(functionName);
      // provider.vpc does not apply to web functions, nor to functions that set `vpc`
      const { vpc = this.serverless.service.provider.vpc } = functionObject;
      return (
        vpc &&
        this.provider.resolveFunctionIamRoleResourceName(functionObject) ===
          this.provider.naming.getRoleLogicalId()
      );
    });

    if (vpcConfigProvided) {
      // add managed iam policy to allow ENI management
      this.mergeManagedPolicies([
        {
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole',
            ],
          ],
        },
      ]);
    }

    // NOTE: this Allow is merged into the shared role's single inline PolicyDocument,
    // which cannot carry a per-statement CloudFormation Condition. A durable function
    // excluded by a `condition` therefore still contributes a harmless, tightly-scoped
    // resource entry for an ARN that will not exist unless the condition is true.
    const durableExecutionResources = this.serverless.service
      .getAllFunctions()
      .map((functionName) => this.serverless.service.getFunction(functionName))
      .filter((functionObject) => {
        return (
          functionObject.durableConfig &&
          this.provider.resolveFunctionIamRoleResourceName(functionObject) ===
            this.provider.naming.getRoleLogicalId()
        );
      })
      .map((functionObject) => ({
        'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${functionObject.name}:*/durable-execution/*/*`,
      }));

    if (durableExecutionResources.length) {
      this.mergeStatements([
        {
          Effect: 'Allow',
          Action: ['lambda:CheckpointDurableExecution', 'lambda:GetDurableExecutionState'],
          Resource: durableExecutionResources,
        },
      ]);
    }

    return;
  },

  mergeManagedPolicies(managedPolicies) {
    if (!managedPolicies.length) return;
    const resource =
      this.serverless.service.provider.compiledCloudFormationTemplate.Resources[
        this.provider.naming.getRoleLogicalId()
      ].Properties;
    if (!Array.isArray(resource.ManagedPolicyArns)) {
      resource.ManagedPolicyArns = [];
    }

    resource.ManagedPolicyArns.push(...managedPolicies);
  },

  mergeStatements(statements) {
    this.serverless.service.provider.compiledCloudFormationTemplate.Resources[
      this.provider.naming.getRoleLogicalId()
    ].Properties.Policies[0].PolicyDocument.Statement.push(...statements);
  },
};
