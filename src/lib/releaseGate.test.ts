import { describe, it, expect } from 'vitest'

import { evaluateReleaseGate, releaseGateError, releaseGateOf, type ReleaseGateInput, type ReleaseGateLeg } from './releaseGate'

const own = (over: Partial<ReleaseGateLeg> = {}): ReleaseGateLeg =>
  ({ kind: 'OWN_ASSET', status: 'ACTIVE', driverId: 'drv-1', deliveryDriverId: 'drv-1', ...over })
const outside = (over: Partial<ReleaseGateLeg> = {}): ReleaseGateLeg =>
  ({ kind: 'CARRIER', status: 'ACTIVE', driverId: null, deliveryDriverId: null, ...over })

/** A delivered brokered shipment with everything in hand, which every test bends. */
function input(overrides: Partial<ReleaseGateInput> = {}): ReleaseGateInput {
  return {
    shipment: { status: 'DELIVERED', voidedAt: null, deletedAt: null },
    order: { arStatus: 'DOCS_NEEDED', references: [{ code: 'PO', value: '44821' }], invoiceId: null },
    requiredDocTypes: [],
    requiredReferenceCodes: ['PO'],
    referenceLabels: { PO: 'PO number' },
    documents: [
      { type: 'BOL', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
      { type: 'POD', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
      { type: 'RATE_CON', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
    ],
    legs: [own()],
    openIncidentCount: 0,
    ...overrides,
  }
}

const messages = (gate: ReleaseGateInput): string[] => evaluateReleaseGate(gate).missing.map((m) => m.message)

describe('evaluateReleaseGate — several carriers', () => {
  const settled = '2026-11-01T00:00:00.000Z'
  const A = (over: Partial<ReleaseGateLeg> = {}) =>
    outside({ carrierName: 'Alpha', chargesFinalizedAt: settled, rateConStatus: 'SIGNED', carrierRateCents: 60_000, ...over })
  const B = (over: Partial<ReleaseGateLeg> = {}) =>
    outside({ carrierName: 'Beta', chargesFinalizedAt: settled, rateConStatus: 'SIGNED', carrierRateCents: 20_000, ...over })

  it('releases when every carrier is signed, billed and priced', () => {
    expect(evaluateReleaseGate(input({ legs: [A(), B()] }))).toEqual({ ok: true, missing: [] })
  })

  it('names the carrier without a rate', () => {
    expect(messages(input({ legs: [A(), B({ chargesFinalizedAt: settled, carrierRateCents: 0 })] }))).toEqual([])
    expect(messages(input({ legs: [A(), B({ chargesFinalizedAt: null, carrierRateCents: 0 })] }))).toEqual([
      'Carrier rate missing: Beta — enter the carrier rate first',
    ])
  })

  it('does not hold the release for a carrier whose bill is not recorded yet: the move creates the AP record', () => {
    expect(evaluateReleaseGate(input({ legs: [A(), B({ chargesFinalizedAt: null })] }))).toEqual({ ok: true, missing: [] })
  })

  it('does not let A\'s signature, or a filed RATE_CON, waive B', () => {
    const expected = ['Missing document: RATE_CON — Beta']
    expect(messages(input({ legs: [A(), B({ rateConStatus: 'SENT' })] }))).toEqual(expected)
    expect(messages(input({
      legs: [A(), B({ rateConStatus: 'SENT' })],
      documents: [
        { type: 'BOL', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
        { type: 'POD', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
        { type: 'RATE_CON', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
      ],
    }))).toEqual(expected)
  })

  it('ignores bounced legs and keeps the one-carrier sentence unchanged', () => {
    expect(evaluateReleaseGate(input({ legs: [A(), B({ status: 'BOUNCED', rateConStatus: 'SENT', chargesFinalizedAt: null })] })).ok).toBe(true)
    expect(messages(input({ legs: [A({ rateConStatus: 'SENT' })], documents: input().documents.filter((d) => d.type !== 'RATE_CON') }))).toEqual(['Missing document: RATE_CON'])
  })

  it('says nothing about a rate when the leg does not supply one', () => {
    expect(messages(input({ legs: [outside({ carrierName: 'Zed', rateConStatus: 'SIGNED' })] }))).toEqual([])
  })
})

describe('evaluateReleaseGate', () => {
  it('releases a delivered shipment with its paperwork, references and an own truck', () => {
    expect(evaluateReleaseGate(input())).toEqual({ ok: true, missing: [] })
  })

  it('refuses a voided shipment and says nothing else, because nothing else matters', () => {
    const gate = evaluateReleaseGate(
      input({
        shipment: { status: 'DELIVERED', voidedAt: '2026-10-21T00:00:00.000Z' },
        documents: [],
        legs: [],
        openIncidentCount: 4,
      }),
    )
    expect(gate.ok).toBe(false)
    expect(gate.missing).toEqual([{ code: 'VOIDED', detail: null, message: 'Voided shipment' }])
  })

  it('treats a pre-R soft delete as a void', () => {
    expect(messages(input({ shipment: { status: 'DELIVERED', deletedAt: '2026-10-21T00:00:00.000Z' } })))
      .toEqual(['Voided shipment'])
  })

  it('refuses a canceled shipment on its own', () => {
    expect(messages(input({ shipment: { status: 'CANCELED' }, documents: [], legs: [] })))
      .toEqual(['Canceled shipment'])
  })

  it('names the status a shipment is stuck on when it has not delivered', () => {
    const gate = evaluateReleaseGate(input({ shipment: { status: 'BOOKED' } }))
    expect(gate.missing[0]).toEqual({
      code: 'NOT_DELIVERED',
      detail: 'BOOKED',
      message: 'Not delivered yet (status BOOKED)',
    })
  })

  it('requires the POD even when the customer asks for nothing; a BOL is optional', () => {
    expect(messages(input({ documents: [] }))).toEqual(['Missing document: POD', 'Missing document: RATE_CON'])
  })

  it('never blocks on a missing BOL, even when the customer list names it', () => {
    expect(messages(input({ requiredDocTypes: ['BOL', 'POD'], documents: [{ type: 'RATE_CON', status: 'ACTIVE', reviewStatus: 'ACCEPTED' }] }))).toEqual(['Missing document: POD'])
  })

  it('asks for every type the customer bills on, in their order', () => {
    expect(messages(input({ requiredDocTypes: ['LUMPER_RECEIPT', 'POD'], documents: [{ type: 'RATE_CON', status: 'ACTIVE', reviewStatus: 'ACCEPTED' }] }))).toEqual([
      'Missing document: LUMPER_RECEIPT',
      'Missing document: POD',
    ])
  })

  it('counts a POD with no review step, but not another carrier upload nobody has accepted', () => {
    expect(
      messages(
        input({
          documents: [
            { type: 'BOL', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
            { type: 'POD', status: 'ACTIVE', reviewStatus: 'PENDING', audience: 'ALL' },
            { type: 'RATE_CON', status: 'ACTIVE', reviewStatus: 'ACCEPTED' },
          ],
        }),
      ),
    ).toEqual([])
  })

  it('does not count a refused, voided or superseded document', () => {
    for (const doc of [
      { type: 'POD', status: 'ACTIVE', reviewStatus: 'REJECTED' },
      { type: 'POD', status: 'ACTIVE', voidedAt: '2026-10-22T00:00:00.000Z' },
      { type: 'POD', status: 'VOID', reviewStatus: 'ACCEPTED' },
      { type: 'POD', status: 'SUPERSEDED', reviewStatus: 'ACCEPTED' },
    ]) {
      expect(messages(input({ documents: [{ type: 'BOL', status: 'ACTIVE' }, { type: 'RATE_CON', status: 'ACTIVE', reviewStatus: 'ACCEPTED' }, doc] })))
        .toEqual(['Missing document: POD'])
    }
  })

  it('wants a rate confirmation once somebody else’s truck is on the load; a signature counts', () => {
    const carrierLeg = outside({ carrierName: 'Wheeler', chargesFinalizedAt: 'x' })
    const noRateCon = input().documents.filter((d) => d.type !== 'RATE_CON')
    expect(messages(input({ legs: [carrierLeg], documents: noRateCon }))).toEqual(['Missing document: RATE_CON'])
    expect(messages(input({ legs: [{ ...carrierLeg, rateConStatus: 'SIGNED' }], documents: noRateCon }))).toEqual([])
  })

  it('wants a rate confirmation on an own-fleet load too: the office files it (Ryne, 2026-11-12)', () => {
    const noRateCon = input().documents.filter((d) => d.type !== 'RATE_CON')
    expect(messages(input({ legs: [own()], documents: noRateCon }))).toEqual(['Missing document: RATE_CON'])
    expect(evaluateReleaseGate(input({ legs: [own()] }))).toEqual({ ok: true, missing: [] })
  })

  it('asks no rate confirmation of a car-shipping load', () => {
    const noRateCon = input().documents.filter((d) => d.type !== 'RATE_CON')
    const carShipping = { status: 'DELIVERED', voidedAt: null, deletedAt: null, revDivision: 'CAR_SHIPPING' }
    expect(evaluateReleaseGate(input({ shipment: carShipping, legs: [own()], documents: noRateCon }))).toEqual({ ok: true, missing: [] })
    expect(messages(input({ shipment: carShipping, legs: [outside({ carrierName: 'Wheeler', chargesFinalizedAt: 'x' })], documents: noRateCon }))).toEqual([])
  })

  it('names a missing reference by the label the customer configured', () => {
    const gate = evaluateReleaseGate(input({ order: { arStatus: 'DOCS_NEEDED', references: [] } }))
    expect(gate.missing).toEqual([
      { code: 'REFERENCE_MISSING', detail: 'PO', message: 'Missing reference: PO number' },
    ])
  })

  it('falls back to the code when nothing labelled it, and blank is not a value', () => {
    expect(
      messages(
        input({
          referenceLabels: null,
          order: { arStatus: 'DOCS_NEEDED', references: [{ code: 'PO', value: '   ' }] },
        }),
      ),
    ).toEqual(['Missing reference: PO'])
  })

  it('refuses a shipment nobody is hauling', () => {
    expect(messages(input({ legs: [] }))).toEqual(['No carrier or driver assigned'])
  })

  it('releases an outside carrier whose bill has not been recorded: the move to billing creates it', () => {
    const gate = evaluateReleaseGate(
      input({
        documents: [
          { type: 'BOL', status: 'ACTIVE' },
          { type: 'POD', status: 'ACTIVE' },
          { type: 'RATE_CON', status: 'ACTIVE' },
        ],
        legs: [outside({ carrierName: 'Wheeler Trucking', chargesFinalizedAt: null })],
      }),
    )
    expect(gate).toEqual({ ok: true, missing: [] })
  })

  it('ignores a bounced leg entirely: it is neither assigned nor owed', () => {
    expect(messages(input({ legs: [outside({ status: 'BOUNCED', carrierName: 'Wheeler' })] })))
      .toEqual(['No carrier or driver assigned'])
  })

  it('counts open exceptions, singular and plural', () => {
    expect(messages(input({ openIncidentCount: 1 }))).toEqual(['1 open exception'])
    const gate = evaluateReleaseGate(input({ openIncidentCount: 2 }))
    expect(gate.missing).toEqual([{ code: 'OPEN_EXCEPTIONS', detail: '2', message: '2 open exceptions' }])
  })

  it('holds a load with a raised detention or TONU flag until it is cleared (Ryne 2026-11-16)', () => {
    expect(evaluateReleaseGate(input({ accessorialFlags: [] }))).toEqual({ ok: true, missing: [] })
    expect(evaluateReleaseGate(input({ accessorialFlags: ['detention'] })).missing).toEqual([
      { code: 'ACCESSORIAL_FLAG_OPEN', detail: 'detention', message: 'Waiting for detention: clear the flag or add the charge' },
    ])
    expect(messages(input({ accessorialFlags: ['tonu'] }))).toEqual(['Waiting for TONU: clear the flag or add the charge'])
    expect(messages(input({ accessorialFlags: ['detention', 'tonu'] }))).toEqual(['Waiting for detention and TONU: clear the flag or add the charge'])
  })

  it('holds imported history and car shipping on a raised flag too', () => {
    expect(evaluateReleaseGate(input({ shipment: { status: 'DELIVERED', legacyImported: true }, accessorialFlags: ['tonu'] })).ok).toBe(false)
    const car = evaluateReleaseGate(input({ shipment: { status: 'DELIVERED', revDivision: 'CAR_SHIPPING' }, accessorialFlags: ['detention'] }))
    expect(car.missing.map((m) => m.code)).toEqual(['ACCESSORIAL_FLAG_OPEN'])
  })

  it('never lets an invoice-early order out before the truck has delivered', () => {
    // `invoiceEarly` is not an input here, and that is the point: step R removed
    // every flag that admitted an undelivered order.
    expect(messages(input({ shipment: { status: 'IN_TRANSIT' } }))).toEqual([
      'Not delivered yet (status IN_TRANSIT)',
    ])
  })

  it('lists every reason at once, in contract order', () => {
    const gate = evaluateReleaseGate(
      input({
        shipment: { status: 'IN_TRANSIT' },
        order: { arStatus: 'DOCS_NEEDED', references: [] },
        documents: [],
        legs: [own({ driverId: null }), outside({ carrierName: 'Wheeler' })],
        openIncidentCount: 2,
      }),
    )
    expect(gate.missing.map((m) => m.code)).toEqual([
      'NOT_DELIVERED',
      'DOC_MISSING',
      'DOC_MISSING',
      'REFERENCE_MISSING',
      'DRIVER_MISSING',
      'OPEN_EXCEPTIONS',
    ])
  })
})

describe('evaluateReleaseGate: Ivan Cartage driver', () => {
  it('refuses an own-fleet leg with no driver, with the exact sentence and no detail', () => {
    const gate = evaluateReleaseGate(input({ legs: [own({ driverId: null })] }))
    expect(gate.ok).toBe(false)
    expect(gate.missing).toEqual([
      { code: 'DRIVER_MISSING', detail: null, message: 'Missing driver: this Ivan Cartage load has no driver (Carrier/Driver tab → Assign driver)' },
    ])
  })

  it('refuses a driver on the leg but nobody on the delivery stop (no settlement would pick it up)', () => {
    expect(messages(input({ legs: [own({ deliveryDriverId: null })] })))
      .toEqual(['Missing driver on the delivery stop: re-assign the driver on the Carrier/Driver tab'])
  })

  it('lets a legacy relay through: leg driver and delivery driver may differ', () => {
    expect(evaluateReleaseGate(input({ legs: [own({ driverId: 'drv-1', deliveryDriverId: 'drv-2' })] })))
      .toEqual({ ok: true, missing: [] })
  })

  it('ignores a bounced own-fleet leg and does not ask an outside carrier for a driver', () => {
    const legs = [own({ status: 'BOUNCED', driverId: null }), outside({ chargesFinalizedAt: 'x', carrierName: 'W', rateConStatus: 'SIGNED' })]
    expect(messages(input({ legs }))).toEqual([])
  })

  it('says nothing more about a voided shipment', () => {
    const shipment = { status: 'DELIVERED', voidedAt: '2026-10-21T00:00:00.000Z' }
    expect(messages(input({ shipment, legs: [own({ driverId: null })] }))).toEqual(['Voided shipment'])
  })
})

describe('releaseGateError', () => {
  it('joins the sentences into one message the client can parse, and carries the list', () => {
    const { missing } = evaluateReleaseGate(input({ shipment: { status: 'BOOKED' }, documents: [] }))
    const err = releaseGateError(missing)
    expect(err.message).toBe(
      'Not ready for accounting: Not delivered yet (status BOOKED); Missing document: POD; Missing document: RATE_CON',
    )
    expect(releaseGateOf(err)?.missing.map((m) => m.code)).toEqual(['NOT_DELIVERED', 'DOC_MISSING', 'DOC_MISSING'])
  })

  it('reads nothing structured off an ordinary error', () => {
    expect(releaseGateOf(new Error('boom'))).toBeNull()
    expect(releaseGateOf(null)).toBeNull()
  })
})

describe('evaluateReleaseGate — imported Aljex history (legacyImported)', () => {
  const legacyShipment = { status: 'DELIVERED', voidedAt: null, deletedAt: null, legacyImported: true }
  const bare = (over: Partial<ReleaseGateInput> = {}) =>
    input({ documents: [], order: { arStatus: 'DOCS_NEEDED', references: [], invoiceId: null }, ...over })

  it('waives documents, references and the own-fleet driver, and only those', () => {
    const history = bare({ shipment: legacyShipment, legs: [own({ driverId: null, deliveryDriverId: null })] })
    expect(evaluateReleaseGate(history)).toEqual({ ok: true, missing: [] })
    // the same shipment without the flag fails on all three kinds of check
    const live = bare({ legs: [own({ driverId: null, deliveryDriverId: null })] })
    expect(evaluateReleaseGate(live).missing.map((m) => m.code).sort())
      .toEqual(['DOC_MISSING', 'DOC_MISSING', 'DRIVER_MISSING', 'REFERENCE_MISSING'])
  })

  it('does not waive voided, canceled, undelivered, unassigned or excepted', () => {
    expect(messages(bare({ shipment: { ...legacyShipment, voidedAt: '2026-10-01T00:00:00Z' } }))).toEqual(['Voided shipment'])
    expect(messages(bare({ shipment: { ...legacyShipment, status: 'CANCELED' } }))).toEqual(['Canceled shipment'])
    expect(messages(bare({ shipment: { ...legacyShipment, status: 'BOOKED' } }))).toEqual(['Not delivered yet (status BOOKED)'])
    expect(messages(bare({ shipment: legacyShipment, legs: [] }))).toEqual(['No carrier or driver assigned'])
    expect(messages(bare({ shipment: legacyShipment, openIncidentCount: 2 }))).toEqual(['2 open exceptions'])
  })
})

describe('evaluateReleaseGate — an admin waived the documents', () => {
  const noDocs = { documents: [] as ReleaseGateInput['documents'] }

  it('stops asking for the POD and rate confirmation, and only for those', () => {
    expect(messages(input({ ...noDocs }))).toEqual(['Missing document: POD', 'Missing document: RATE_CON'])
    expect(evaluateReleaseGate(input({ ...noDocs, documentsWaived: true }))).toEqual({ ok: true, missing: [] })
  })

  it('still holds a load that has not delivered, has no carrier, or has an open exception', () => {
    const gate = evaluateReleaseGate(input({ ...noDocs, documentsWaived: true, shipment: { status: 'IN_TRANSIT' }, legs: [], openIncidentCount: 1 }))
    expect(gate.missing.map((m) => m.code)).toEqual(['NOT_DELIVERED', 'CARRIER_NOT_ASSIGNED', 'OPEN_EXCEPTIONS'])
  })

  it('still asks for the references', () => {
    const gate = evaluateReleaseGate(input({ ...noDocs, documentsWaived: true, order: { arStatus: 'DOCS_NEEDED', references: [] } }))
    expect(gate.missing.map((m) => m.code)).toEqual(['REFERENCE_MISSING'])
  })
})
