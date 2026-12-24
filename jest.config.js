module.exports = {
  displayName: 'Chester Bot Tests',
  testEnvironment: 'node',
  // Globs, so that a new module counts against the thresholds without being listed here.
  collectCoverageFrom: [
    '*.js',
    'commands/*.js',
    'tools/*.js',
    '!jest.config.js'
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
