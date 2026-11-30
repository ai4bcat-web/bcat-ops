import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { PostConfirmationTriggerEvent } from 'aws-lambda'

const { sesSend, ddbSend } = vi.hoisted(() => {
  process.env.DRIVER_TABLE_NAME = 'Driver-test'
  return { sesSend: vi.fn(), ddbSend: vi.fn() }
})

vi.mock('@aws-sdk/client-sesv2', () => {
  class SESv2Client { send = sesSend }
  class SendEmailCommand { input: unknown; constructor(input: unknown) { this.input = input } }
  return { SESv2Client, SendEmailCommand }
})
vi.mock('@aws-sdk/client-dynamodb', () => {
  class DynamoDBClient {}
  return { DynamoDBClient }
})
vi.mock('@aws-sdk/lib-dynamodb', () => {
  class ScanCommand { input: unknown; constructor(input: unknown) { this.input = input } }
  const DynamoDBDocumentClient = { from: () => ({ send: ddbSend }) }
  return { DynamoDBDocumentClient, ScanCommand }
})

import { handler } from './handler'

const event = {
  triggerSource: 'PostConfirmation_ConfirmSignUp',
  request: { userAttributes: { email: 'dan@example.test' } },
} as unknown as PostConfirmationTriggerEvent

beforeEach(() => {
  vi.clearAllMocks()
  sesSend.mockResolvedValue({})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('driver-welcome driver lookup', () => {
  it('defines every name its projection and filter use, so DynamoDB accepts the scan', async () => {
    // A projection of '#n' with no '#n' in ExpressionAttributeNames made DynamoDB reject the
    // scan, and the welcome email silently never went out.
    ddbSend.mockResolvedValue({ Items: [{ name: 'Dan Palmer' }] })
    await handler(event)
    const scan: { input: { ProjectionExpression: string; FilterExpression: string; ExpressionAttributeNames: Record<string, string> } } =
      ddbSend.mock.calls[0][0]
    const used = `${scan.input.ProjectionExpression} ${scan.input.FilterExpression}`.match(/#\w+/g) ?? []
    for (const name of used) expect(scan.input.ExpressionAttributeNames).toHaveProperty(name)
  })

  it('greets the driver by first name from the roster and sends the email', async () => {
    ddbSend.mockResolvedValue({ Items: [{ name: 'Dan Palmer' }] })
    await handler(event)
    expect(sesSend).toHaveBeenCalledTimes(1)
    const body: string = sesSend.mock.calls[0][0].input.Content.Simple.Body.Text.Data
    expect(body).toContain('Hi Dan,')
  })
})
