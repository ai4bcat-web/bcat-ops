import { defineFunction, secret } from '@aws-amplify/backend'

/**
 * Every five minutes: check that the TMS is actually working and post to Slack (#tms-alerts) when it is not.
 * What it watches, and why, is in handler.ts. Wiring (IAM, env) lives in backend.ts.
 */
export const tmsHealthMonitor = defineFunction({
  name: 'tms-health-monitor',
  entry: './handler.ts',
  resourceGroupName: 'data',
  schedule: 'every 5m',
  timeoutSeconds: 120,
  memoryMB: 512,
  environment: {
    SLACK_BOT_TOKEN: secret('SLACK_BOT_TOKEN'),
  },
})
