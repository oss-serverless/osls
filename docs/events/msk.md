# MSK

[Amazon Managed Streaming for Apache Kafka (Amazon MSK)](https://aws.amazon.com/msk/) is a fully managed streaming service that uses Apache Kafka.
Amazon MSK can be used as event source for Lambda, which allows Lambda service to internally poll it for new messages and invoke corresponding Lambda functions.

## Simple event definition

In the following example, we specify that the `compute` function should be triggered whenever there are new messages available to consume from defined Kafka `topic`.

In order to configure `msk` event, you have to provide two required properties: `arn`, which represents an ARN of MSK cluster and `topic` to consume messages from.

The ARN for the MSK cluster can be specified as a string, the reference to the ARN resource by a logical ID, or the import of an ARN that was exported by a different service or CloudFormation stack.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      # These are all possible formats
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
      - msk:
          arn:
            Fn::ImportValue: MyExportedMSKClusterArn
          topic: mytopic
      - msk:
          arn: !Ref MyMSKCluster
          topic: mytopic
```

## Setting the BatchSize, MaximumBatchingWindow and StartingPosition

For the MSK event integration, you can set the `batchSize`, which effects how many messages can be processed in a single Lambda invocation. The default `batchSize` is 100, and the max `batchSize` is 10000.
Likewise `maximumBatchingWindow` can be set to determine the amount of time the Lambda spends gathering records before invoking the function. The default is 0, but **if you set `batchSize` to more than 10, you must set `maximumBatchingWindow` to at least 1**. The maximum is 300.
In addition, you can also configure `startingPosition`, which controls the position at which Lambda should start consuming messages from the topic. It supports three possible values, `TRIM_HORIZON`, `LATEST` and `AT_TIMESTAMP`, with `TRIM_HORIZON` being the default.
When `startingPosition` is configured as `AT_TIMESTAMP`, `startingPositionTimestamp` is also mandatory and is specified in Unix time seconds.

In the following example, we specify that the `compute` function should have an `msk` event configured with `batchSize` of 1000, `maximumBatchingWindow` to 30 seconds and `startingPosition` equal to `LATEST`.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          batchSize: 1000
          maximumBatchingWindow: 30
          startingPosition: LATEST
```

Optionally, you can provide the following properties:

- `consumerGroupId` - the consumer group id to use for consuming messages

For example:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          batchSize: 1000
          maximumBatchingWindow: 30
          startingPosition: LATEST
          consumerGroupId: MyConsumerGroupId
```

## Enabling and disabling MSK event

The `msk` event also supports `enabled` parameter, which is used to control if the event source mapping is active. Setting it to `false` will pause polling for and processing new messages.

In the following example, we specify that the `compute` function's `msk` event should be disabled.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          enabled: false
```

## Enabling authentication

In order to authenticate to the `msk` you can set the `saslScram512`, which sets the authentication protocol.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          saslScram512: arn:aws:secretsmanager:region:XXXXXX:secret:AmazonMSK_xxxxxx
```

osls grants the default role access to the secret, but it cannot know the KMS key that encrypts it, so the role also needs `kms:Decrypt` on that key:

```yaml
provider:
  iam:
    role:
      statements:
        - Effect: Allow
          Action: kms:Decrypt
          Resource: arn:aws:kms:region:XXXXXX:key/xxxx-xxxxx-xxxx
```

## Setting filter patterns

This configuration allows customers to filter event before lambda invocation. It accepts up to 5 filter criterion by default and up to 10 with quota extension. If one event matches at least 1 pattern, lambda will process it.

For more details and examples of filter patterns, please see the [AWS event filtering documentation](https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventfiltering.html)

Note: osls only sets this property if you explicitly add it to the `msk` configuration (see an example below). The following example will only process records that are published in the MSK cluster where field `a` is equal to 1 or 2.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          filterPatterns:
            - value:
                a: [1]
```

## Failure destinations

A failure destination receives a record of each batch that Lambda discards, such as one that has failed all of its retry attempts. Set `onFailureDestination` to the ARN of an SNS topic, SQS queue or S3 bucket. A Kafka topic is written as `kafka://my-topic` and requires [provisioned mode](#provisioned-poller-configuration).

osls grants the default role the permission to write to an SNS topic, SQS queue or S3 bucket. It grants nothing for a Kafka topic, so on a cluster with IAM authentication the role needs `kafka-cluster:WriteData` on that topic.

For more information, see [capturing discarded batches for Amazon MSK and self-managed Apache Kafka event sources](https://docs.aws.amazon.com/lambda/latest/dg/kafka-on-failure.html).

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          onFailureDestination: arn:aws:sqs:region:XXXXXX:my-queue
```

## Provisioned Poller Configuration

AWS recently added support for directly controlling the polling configuration for MSK ESMs. See the official [AWS documentation](https://docs.aws.amazon.com/lambda/latest/dg/msk-scaling-modes.html) for more information. To use that feature, add the following section to your `serverless.yml` function config:

Note: at least one of `minimumPollers` (from 1 to 200) or `maximumPollers` (from 1 to 2000) must be provided.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          provisionedPollerConfig:
            minimumPollers: 2
            maximumPollers: 5
```

## Error handling

You can control what Lambda does with a batch that your function fails to process. AWS only supports these settings in provisioned mode, so `provisionedPollerConfig` must be set as well.

- `maximumRetryAttempts` - the maximum number of times Lambda retries a failed batch before discarding it, from `0` to `10000`. The default is `-1`, which retries until the records expire.
- `bisectBatchOnFunctionError` - set to `true` to split a failed batch in two and retry each half separately. AWS only allows this with a finite `maximumRetryAttempts`.
- `maximumRecordAgeInSeconds` - the maximum age of a record that Lambda sends to your function, from `60` to `604800`. Older records are discarded. The default is `-1`, which sets no limit.
- `functionResponseType` - set to `ReportBatchItemFailures` to let your function return a partial success result if one or more records in the batch have failed, so that Lambda retries only those records.

A [failure destination](#failure-destinations) receives a record of each discarded batch. When one is set, Lambda retries a batch at most 10 times if `maximumRetryAttempts` is `-1`.

Check [AWS documentation](https://docs.aws.amazon.com/lambda/latest/dg/kafka-retry-configurations.html) for more details, including the response your function has to return for `ReportBatchItemFailures`.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:region:XXXXXX:cluster/MyCluster/xxxx-xxxxx-xxxx
          topic: mytopic
          provisionedPollerConfig:
            minimumPollers: 2
            maximumPollers: 5
          maximumRetryAttempts: 5
          bisectBatchOnFunctionError: true
          maximumRecordAgeInSeconds: 3600
          functionResponseType: ReportBatchItemFailures
```

CloudFormation does not clear these settings when they are removed from an event that is already deployed. They stay on the event source mapping, and a deploy that removes `provisionedPollerConfig` then fails with an error such as `MaximumRetryAttempts is only available for provisioned mode`. To reset them, set `maximumRetryAttempts: -1`, `bisectBatchOnFunctionError: false` and `maximumRecordAgeInSeconds: -1`. `functionResponseType` has no such value, so set an empty list with [`resources.extensions`](../guides/resources.md#override-aws-cloudformation-resource), using the logical ID of the event source mapping from the template that `osls package` generates:

```yaml
resources:
  extensions:
    ComputeEventSourceMappingMSKMyClusterMytopic:
      Properties:
        FunctionResponseTypes: []
```

Lambda then ignores the response the function returns, so the function has to throw to fail a batch. Remove the extension again once it has been deployed, because it overrides `functionResponseType`.

## IAM Permissions

osls will automatically configure the minimum set of IAM permissions for you. However, you can still add additional permissions if you need to. Read the official [AWS documentation](https://docs.aws.amazon.com/lambda/latest/dg/with-msk.html) for more information about IAM permissions for MSK events.

---

[← All Events](./README.md) · [Docs Home](../README.md)
