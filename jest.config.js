module.exports = {
  displayName: 'Chester Bot Tests',
  testEnvironment: 'node',
  collectCoverageFrom: [
    'utils.js',
    'llm.js',
    'providers.js',
    'chatContext.js',
    'tools/check-providers.js',
    'engagement.js',
    'engagementPolicy.js',
    'engagementJudge.js',
    'engagementRunner.js',
    'engagementGreeter.js',
    'engagementLog.js',
    'commands/engage.js',
    'commands/quiet.js',
    'tools/check-engagement.js',
    'modelManager.js',
    'analytics.js',
    'analyticsReport.js',
    '!node_modules/**',
    '!__tests__/**'
  ],
  coverageThreshold: {
    global: {
      branches: 70,
      functions: 70,
      lines: 70,
      statements: 70
    }
  },
  testMatch: [
    '**/__tests__/**/*.test.js'
  ],
  verbose: true
};
