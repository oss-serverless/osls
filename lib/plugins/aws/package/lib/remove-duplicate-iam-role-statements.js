'use strict';

const { isDeepStrictEqual } = require('node:util');

const unique = (items) => {
  const uniqueItems = [];
  for (const item of items) {
    if (uniqueItems.some((uniqueItem) => isDeepStrictEqual(uniqueItem, item))) continue;
    uniqueItems.push(item);
  }
  return uniqueItems;
};

module.exports = {
  removeDuplicateIamRoleStatements() {
    const role =
      this.serverless.service.provider.compiledCloudFormationTemplate.Resources[
        this.provider.naming.getRoleLogicalId()
      ];
    const policyDocument = role?.Properties?.Policies?.[0]?.PolicyDocument;
    if (!Array.isArray(policyDocument?.Statement)) return;

    policyDocument.Statement = unique(
      policyDocument.Statement.map((statement) =>
        statement && Array.isArray(statement.Resource)
          ? { ...statement, Resource: unique(statement.Resource) }
          : statement
      )
    );
  },
};
