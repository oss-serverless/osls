'use strict';

const chai = require('chai');
const runServerless = require('../../../../../../utils/run-serverless');

const expect = chai.expect;

describe('test/unit/lib/plugins/aws/package/lib/remove-duplicate-iam-role-statements.test.js', () => {
  const clusterArn = 'arn:aws:kafka:us-east-1:111111111111:cluster/ClusterName/a1a1a1a1a1a1a1a1a';
  let statements;

  before(async () => {
    const { cfTemplate, awsNaming } = await runServerless({
      fixture: 'function',
      command: 'package',
      configExt: {
        provider: {
          iam: {
            role: {
              statements: [
                {
                  Effect: 'Allow',
                  Action: ['sqs:SendMessage'],
                  Resource: [
                    { 'Fn::GetAtt': ['Queue', 'Arn'] },
                    { 'Fn::GetAtt': ['Queue', 'Arn'] },
                  ],
                },
                {
                  Effect: 'Deny',
                  Action: ['sqs:SendMessage'],
                  Resource: [{ 'Fn::GetAtt': ['Queue', 'Arn'] }],
                },
                {
                  Effect: 'Allow',
                  Action: ['sqs:SendMessage'],
                  Resource: [{ 'Fn::GetAtt': ['OtherQueue', 'Arn'] }],
                },
              ],
            },
          },
        },
        functions: {
          basic: {
            events: [
              { msk: { arn: clusterArn, topic: 'first' } },
              { msk: { arn: clusterArn, topic: 'second' } },
            ],
          },
          other: {
            events: [{ msk: { arn: clusterArn, topic: 'first' } }],
          },
        },
      },
    });
    statements =
      cfTemplate.Resources[awsNaming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument
        .Statement;
  });

  it('should remove duplicate statements', () => {
    expect(
      statements.filter((statement) => statement.Action.includes('kafka:GetBootstrapBrokers'))
    ).to.deep.equal([
      {
        Effect: 'Allow',
        Action: ['kafka:DescribeCluster', 'kafka:DescribeClusterV2', 'kafka:GetBootstrapBrokers'],
        Resource: [clusterArn],
      },
    ]);
    expect(
      statements.filter((statement) => statement.Action.includes('ec2:CreateNetworkInterface'))
    ).to.have.lengthOf(1);
  });

  it('should remove duplicate resources and keep statements that differ', () => {
    expect(
      statements.filter((statement) => statement.Action.includes('sqs:SendMessage'))
    ).to.deep.equal([
      {
        Effect: 'Allow',
        Action: ['sqs:SendMessage'],
        Resource: [{ 'Fn::GetAtt': ['Queue', 'Arn'] }],
      },
      {
        Effect: 'Deny',
        Action: ['sqs:SendMessage'],
        Resource: [{ 'Fn::GetAtt': ['Queue', 'Arn'] }],
      },
      {
        Effect: 'Allow',
        Action: ['sqs:SendMessage'],
        Resource: [{ 'Fn::GetAtt': ['OtherQueue', 'Arn'] }],
      },
    ]);
  });

  it('should not change the statements that `resources` are merged into', async () => {
    const failuresTopicArn = 'arn:aws:sns:us-east-1:111111111111:failures';
    const alertsTopicArn = 'arn:aws:sns:us-east-1:111111111111:alerts';
    const { cfTemplate, awsNaming } = await runServerless({
      fixture: 'function',
      command: 'package',
      configExt: {
        functions: {
          basic: { onError: failuresTopicArn },
          other: { onError: failuresTopicArn },
        },
        resources: {
          Resources: {
            IamRoleLambdaExecution: {
              Type: 'AWS::IAM::Role',
              Properties: {
                Policies: [
                  {
                    PolicyDocument: {
                      Statement: [
                        {},
                        {},
                        { Effect: 'Allow', Action: ['sns:Publish'], Resource: [alertsTopicArn] },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
    });

    const { Statement } =
      cfTemplate.Resources[awsNaming.getRoleLogicalId()].Properties.Policies[0].PolicyDocument;
    expect(Statement.filter(({ Action }) => Action.includes('sns:Publish'))).to.deep.equal([
      { Effect: 'Allow', Action: ['sns:Publish'], Resource: [alertsTopicArn] },
      { Effect: 'Allow', Action: ['sns:Publish'], Resource: [failuresTopicArn] },
    ]);
  });
});
