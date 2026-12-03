import { describe, it, expect, vi, beforeEach } from 'vitest'
import { marshall } from '@aws-sdk/util-dynamodb'

const send = vi.hoisted(() => vi.fn())
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-dynamodb')>()),
  DynamoDBClient: class { send = send },
}))

import { queryStalled } from './store'

const KEY = marshall({ id: 'run-200', agent: 'tender', runUpdatedAt: '2026-11-01T00:00:00.000Z' })

describe('queryStalled paging', () => {
  // Braces: a function returned from beforeEach is run as teardown, and mockReset returns the mock.
  beforeEach(() => { send.mockReset() })

  // A filtered query can return nothing and still have more pages. Each turn must ask for the NEXT one.
  it('walks forward through the pages and stops at the last', async () => {
    send
      .mockResolvedValueOnce({ Items: [], LastEvaluatedKey: KEY })
      .mockResolvedValueOnce({ Items: [marshall({ id: 'stuck', status: 'PENDING' })] })
      .mockRejectedValue(new Error('read past the last page'))

    const rows = await queryStalled('tender' as never, '2026-12-01T00:00:00.000Z')

    expect(rows.map((r) => r.id)).toEqual(['stuck'])
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0][0].input.ExclusiveStartKey).toBeUndefined()
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual(KEY)
  })
})
