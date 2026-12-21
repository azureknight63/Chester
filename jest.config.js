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
    'engagementConfig.js',
    'engagementIntents.js',
    'engagementRecords.js',
    'engagementPersistence.js',
    'engagementStore.js',
    'engagementPolicy.js',
    'engagementJudge.js',
    'replySafety.js',
    'engagementRunner.js',
    'engagementGreeter.js',
    'engagementLog.js',
    'memoryStore.js',
    'memoryNotice.js',
    'memoryView.js',
    'commandReply.js',
    'commands/engage.js',
    'commands/quiet.js',
    'commands/memory.js',
    'commands/mymemory.js',
    'commands/forgetme.js',
    'tools/check-engagement.js',
    'commandSet.js',
    'deploy-commands.js',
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
