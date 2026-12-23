import { type ClientSchema, a, defineData } from '@aws-amplify/backend'
import { userManagement } from '../functions/userManagement/resource'
import { slackStatusNotifier } from '../functions/slack-status-notifier/resource'
import { payCreditApproval } from '../functions/pay-credit-approval/resource'
import { onboardingEmailer } from '../functions/onboarding-emailer/resource'
import { driverPayEmailer } from '../functions/driver-pay-emailer/resource'
import { tripScreenshotParser } from '../functions/trip-screenshot-parser/resource'
import { rateconParser } from '../functions/ratecon-parser/resource'
import { apptRequestEmailer } from '../functions/appt-request-emailer/resource'
import { vehicleQuoteEmailer } from '../functions/vehicle-quote-emailer/resource'
import { googleReviews } from '../functions/google-reviews/resource'
import { apptNeedNotifier } from '../functions/appt-need-notifier/resource'
import { vendorApActions } from '../functions/vendor-ap-actions/resource'
import { tmsDirectoryActions } from '../functions/tms-directory-actions/resource'
import { tmsShipmentActions } from '../functions/tms-shipment-actions/resource'
import { tmsGeocode } from '../functions/tms-geocode/resource'
import { podActions } from '../functions/pod-actions/resource'
import { otrActions } from '../functions/otr-actions/resource'
import { dispatchActions } from '../functions/dispatch-actions/resource'
import { tmsCarrierActions } from '../functions/tms-carrier-actions/resource'
import { tmsTrackingActions } from '../functions/tms-tracking-actions/resource'
import { tmsFinanceActions } from '../functions/tms-finance-actions/resource'
import { workflowAgent } from '../functions/workflow-agent/resource'
import { tmsAljexImport } from '../functions/tms-aljex-import/resource'
import { tmsDataSafety } from '../functions/tms-data-safety/resource'
import { tmsSpotQuoter } from '../functions/tms-spot-quoter/resource'
import { tmsApInbox } from '../functions/tms-ap-inbox/resource'
import { tmsCrmActions } from '../functions/tms-crm-actions/resource'
import { FINAL_STAGE, currentSchemaStage, modelPresent } from './stages'

// ExpenseCategory and ExpenseEntryMethod enums are defined inline on each
// model field — Amplify Gen 2 does not require top-level enum declarations.

// Staged deploy (amplify/data/stages.ts): BCAT_SCHEMA_STAGE=k synthesizes only the models present at
// stage k. Unset (dev, every existing deploy) keeps everything. The authored object stays whole so
// `Schema` (and the frontend) are identical at every stage; only the runtime schema is filtered.
// Custom operations have no `fields` and always stay. No model relates to another by a.hasMany/
// a.belongsTo/a.ref, so dropping a model leaves no dangling reference.
function stageTypes<T extends Record<string, unknown>>(types: T): T {
  const stage = currentSchemaStage()
  if (stage >= FINAL_STAGE) return types
  const isModel = (def: unknown): boolean => Boolean((def as { data?: { fields?: unknown } }).data?.fields)
  return Object.fromEntries(
    Object.entries(types).filter(([name, def]) => !isModel(def) || modelPresent(name, stage)),
  ) as T
}

const schema = a.schema(stageTypes({
  Load: a
    .model({
      // Step R cutover. The PRO and the two identity columns beside it are read-only
      // to a signed-in client, the `voidedAt` precedent below. A PRO is permanent and
      // is claimed forever by a ProClaim row; left client-writable, `updateLoad` would
      // let any token rename an existing leg onto a voided or duplicate PRO, so the
      // rule would hold on create and nowhere else. CREATE_SHIPMENT writes them, and
      // SET_LOAD_PRO is the only way one ever changes.
      aljexId:         a.string().required().authorization((allow) => [allow.authenticated().to(['read'])]),
      tmsId:           a.string().required().authorization((allow) => [allow.authenticated().to(['read'])]),
      pickupNumber:    a.string().required().authorization((allow) => [allow.authenticated().to(['read'])]),
      originName:      a.string(),
      originCity:      a.string(),
      destinationName: a.string(),
      destinationCity: a.string(),
      pickupAppt:      a.string().required(),
      pickupApptEnd:   a.string(),
      pickupApptType:  a.string(),
      deliveryAppt:    a.string().required(),
      deliveryApptEnd: a.string(),
      deliveryApptType: a.string(),
      pickupDriverId:  a.string(),
      deliveryDriverId: a.string(),
      readyToInvoice:  a.boolean().required(),
      rateConfirmKey:  a.string(),

      truckId:         a.string(),
      rate:            a.integer(),
      // Cents of `rate` the driver was already paid directly (a lumper the broker handed them). Owner operator
      // settlements work the driver's share off rate minus this; the invoice and the factored amount stay at rate.
      // Read-only to a client: SET_LOAD_PAID_DIRECT is the only writer, and it audits the change.
      driverPaidDirectCents: a.integer().authorization((allow) => [allow.authenticated().to(['read'])]),
      miles:           a.integer(),
      customer:        a.string(),
      colorKey:        a.string(),   // load color swatch (driver-1…driver-12, broker)
      daySlot:         a.integer(),  // MANUAL number badge — independent label, no effect on order
      sortOrder:       a.float(),    // persisted drag-reorder position within a day (hidden; drives sort)
      notes:           a.string(),   // short free-text notes
      // Why this load's POD is what it is ("BOL is one page, no page 2"), written when the POD
      // is reviewed on the PODs page and shown with the load's paperwork.
      podNotes:        a.string(),
      // Documents this one load needs on top of the customer's / default list (POD, and
      // RATE_CON with an outside carrier): e.g. ['LUMPER_RECEIPT']. They block release like
      // any required document and the driver app lists them. Written by SET_LOAD_REQUIRED_DOCS.
      requiredDocTypes: a.string().array(),
      hot:             a.boolean(),  // urgent/"hot" load — flagged with 🔥 in schedule
      // ELD oversight: a run outside the 150 air-mile radius needs logs, and somebody has
      // to confirm they were kept. Set from the fleet manager dashboard. See src/lib/eldMonitor.ts.
      // What is on the truck, read off the rate confirmation when the load is built.
      commodity:       a.string(),
      weight:          a.integer(),            // pounds
      pieces:          a.integer(),            // count of piecesUnit
      piecesUnit:      a.string(),             // pallets | cases | pieces | skids | rolls | bundles
      // The trailer carrying the load, named by the driver as they leave the pickup.
      trailerNumber:   a.string(),
      // Where the pickup's paperwork went at end of day: { kind: TRUCK|SHED|TRAILER, unit, at, byDriverId, byName }
      paperworkLocation: a.json(),
      eldLogsReviewedAt: a.datetime(),
      eldLogsReviewedBy: a.string(),
      eldLogsNote:       a.string(),
      unscheduled:     a.boolean(),  // true = orphan (no firm date) → parked in the calendar's Unscheduled lane
      // Phase 1: link loads to the directory Customer. The `customer` string remains the
      // booked-name snapshot; customerId is the authoritative link. Backfill sets both.
      customerId:      a.string(),
      // Canonical multi-stop array: Stop[] (see src/lib/stops.ts). The legacy pickup*/
      // delivery*/origin*/destination*/*DriverId fields above are dual-written mirrors
      // derived from stops (first pickup → pickup*, last delivery → delivery*).
      stops:           a.json(),

      // ── Shipment / Order / Load (Step B) ─────────────────────────────────
      // Additive only. A Load with no `status` is a legacy own-fleet row: the
      // calendar, /loads, settlements, the driver app, PODs and factoring all keep
      // reading `rate`/`readyToInvoice`/`stops`/the driver fields above untouched.
      shipmentId:      a.string(),   // parent Shipment (movement)
      orderId:         a.string(),   // the Order this leg bills against
      loadNumber:      a.string(),   // `<shipment number>-<leg>`
      leg:             a.integer(),  // 1-based leg within the shipment
      status: a.enum([
        'SOURCING', 'BOOKED', 'PLANNED', 'DISPATCHED', 'LOADING', 'PICKED_UP',
        'IN_TRANSIT', 'RECOVERED', 'ARRIVED_AT_DELIVERY_TERMINAL', 'OUT_FOR_DELIVERY',
        'UNLOADING', 'DELIVERED', 'INVOICING', 'CANCELED',
      ]),
      statusChangedAt: a.datetime(),
      statusChangedBy: a.string(),
      // SYSTEM: a stop time stamped by something that is not a person and not the
      // driver app — the POD close, the dispatch MMS auto-POD — projected onto
      // status by load-tracking-projector (Step D).
      statusSource:    a.enum(['USER', 'DRIVER_APP', 'CHECK_CALL', 'BACKFILL', 'SYSTEM']),
      carrierRepId:    a.string(),   // Cognito username of the rep covering the load
      assignmentType:  a.enum(['OWN_ASSET', 'CARRIER', 'NEED_TO_COVER']),
      activeLoadCarrierId: a.string(),  // the ACTIVE LoadCarrier row, if any
      carrierName:     a.string(),   // snapshot of the active carrier's name
      // Step AM. Mirror of the active assignment's ladder rung (src/lib/carrierAssignment.ts); read-only to a client.
      carrierAssignmentStatus: a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      equipmentType:   a.string(),
      divisionKey:     a.string(),
      trackingProvider: a.enum(['NONE', 'MANUAL', 'LINK', 'DRIVER_APP', 'MOTIVE']),
      nextCheckCallAt: a.datetime(),
      nextCheckCallNote: a.string(),
      // Sparse marker: the literal 'OPEN' only while a check call is outstanding, so
      // the checkCallOpen index holds the worklist and nothing else.
      checkCallOpen:   a.string(),
      pickupMonth:     a.string(),   // 'YYYY-MM' of the first pickup, for month boards
      // What the freight is worth. Checked against the carrier's cargo policy
      // limit when a load is booked out — cents, like every other money field.
      cargoValueCents: a.integer(),

      // ── Tracking & check calls (Step D) ─────────────────────────────────
      // Denormalised "last update" strip for the board and the Tracking tab, so
      // neither has to read the LoadCheckCall log to say where the freight is.
      lastCheckCallAt:   a.datetime(),
      lastCheckCallType: a.string(),
      lastKnownAt:       a.datetime(),
      lastKnownCity:     a.string(),
      lastKnownState:    a.string(),
      lastKnownLat:      a.float(),
      lastKnownLng:      a.float(),
      // Step P8 — the prior ping so the board can prove movement (or a stop) from
      // two fixes without reading the whole check-call log. Additive: null when
      // only one ping has ever been recorded.
      lastKnownPreviousAt:    a.datetime(),
      lastKnownPreviousCity:  a.string(),
      lastKnownPreviousState: a.string(),
      lastKnownPreviousLat:   a.float(),
      lastKnownPreviousLng:   a.float(),
      lastKnownSource:   a.enum(['MANUAL', 'DRIVER_APP', 'LINK', 'MOTIVE', 'SYSTEM']),
      // Open INCIDENT rows on this load. F reads it; D only keeps it honest.
      openIncidentCount: a.integer(),
      deliveredAt:       a.datetime(),
      // Stamped by check-call-notifier so one schedule nags once per state.
      // Rescheduling moves nextCheckCallAt past them and re-arms both.
      checkCallDueNotifiedAt:     a.datetime(),
      checkCallOverdueNotifiedAt: a.datetime(),
      // ── The check-call plan this leg runs on (Step P8) ───────────────────
      // The customer's plan, copied onto the load when the carrier is assigned, so
      // a dispatcher may change the cadence for one load without touching the
      // customer. The tracking agent reads only this field.
      checkCallPlan:              a.json(),      // CheckCallPlan
      checkCallPlanStartedAt:     a.datetime(),  // when the agent took the leg
      // The reply clock behind the 30-minute escalation: set when a request goes
      // out, cleared by any inbound reply or ping.
      checkCallAwaitingSince:     a.datetime(),
      checkCallEscalatedAt:       a.datetime(),
      checkCallFlaggedAt:         a.datetime(),  // the Tracking-page flag
      checkCallFlagReason:        a.string(),

      // ── Revenue ownership (Step R) ───────────────────────────────────────
      // Mirrored from the Shipment so everything that already reads Load —
      // settlements, the fleet dashboards, the driver app — can be grouped by
      // business without joining. Codes, not enums: divisions are data an admin
      // edits (OwnershipDivision), so a new subsidiary needs no deploy.
      revDivision:     a.string(),   // top-level OwnershipDivision code
      revSubdivision:  a.string(),   // the matched descendant, when deeper
      revTagSource:    a.string(),   // 'HAND' | 'RULE' — a hand tag beats the rules
      revRuleId:       a.string(),   // the OwnershipRule that resolved it
      salesRepId:      a.string(),   // Cognito username of the rep who sold it

      // ── Void snapshot (Step R) ──────────────────────────────────────────
      // What the void changed, recorded on the load so UNVOID_SHIPMENT can put
      // it back exactly. A load the void did not cancel carries no status snapshot
      // and is left completely alone. Read-only to clients: the Lambda writes these
      // through the schema's resource grant, same as `voidedAt`.
      previousStatus:        a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      previousReadyToInvoice: a.boolean().authorization((allow) => [allow.authenticated().to(['read'])]),

      // ── Void, mirrored (Step R) ─────────────────────────────────────────
      // Void lives on the Shipment, but the fleet reads the Load table: the
      // calendar, dispatch, appointments, settlements and the pay hooks never
      // join a shipment. Stamping the void here is what takes voided freight
      // out of the live working set everywhere at once; the row, its PRO and
      // its history stay, so the Voided tab and the History tab still read it.
      //
      // Read-only to a signed-in client. Every other Load field is client-writable
      // and always has been, but this one carries the void: left open, any token
      // could take a load out of every working set with no owner/ADMIN check, no
      // reason and no audit row, or clear the mirror and put voided freight back on
      // the calendar and in the settlements. VOID_SHIPMENT writes it through the
      // schema's `allow.resource(tmsShipmentActions)` grant.
      voidedAt:        a.datetime().authorization((allow) => [allow.authenticated().to(['read'])]),
      // Aljex-exit Phase 0. Imported history: waives the paperwork and Step W driver
      // gates. Read-only to a client (the `voidedAt` pattern) so nobody can flag a live
      // load to dodge a gate; only the import engine writes them, over IAM.
      legacyImported:  a.boolean().authorization((allow) => [allow.authenticated().to(['read'])]),
      legacySource:    a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
    })
    .secondaryIndexes((index) => [
      index('customerId'),
      // Step B board queries: one shipment's legs, the status tabs, and the
      // outstanding check-call worklist (sparse — only rows with checkCallOpen set).
      // Status is deliberately not sorted by pickupAppt: own-fleet saves often
      // write '' for undated stops, and DynamoDB GSI sort keys cannot be empty.
      index('shipmentId'),
      index('status'),
      index('checkCallOpen').sortKeys(['nextCheckCallAt']),
    ])
    // Ryne, 2026-10-28: a PRO number is permanent. No delete mutation and no
    // onDelete subscription exist on Load, so no token can erase a load and its
    // PRO; the only exit is Void on the shipment. onCreate/onUpdate stay — the
    // calendar subscribes to them.
    .disableOperations(['delete', 'onDelete'])
    .authorization((allow) => [
      // Step R cutover. A Load is born only inside tmsShipmentActions, beneath the
      // Shipment it belongs to, with its PRO claimed in the same transaction. Dropping
      // `create` here closes the last client door: there is no longer any way for a
      // browser token to mint freight that belongs to no record. The Lambda still
      // creates legs through the schema-level `allow.resource(tmsShipmentActions)`
      // grant, and onCreate — which the calendar subscribes to — still fires.
      allow.authenticated().to(['read', 'update']),
    ]),

  /**
   * Step R cutover. One row per PRO number ever issued, and the rule that a PRO is
   * never reused.
   *
   * `id` is the NORMALIZED PRO — trimmed, inner whitespace collapsed, upper-cased.
   * Normalization is the point: the live Load table stores PROs padded ('14547  ')
   * and every resolver trims before comparing, so a raw equality check would miss
   * them and hand the number out twice.
   *
   * The claim is written with a conditional `attribute_not_exists(id)` put inside
   * the same transaction that writes the Shipment, so two dispatchers creating the
   * same PRO in the same second cannot both win — a read-then-write across two
   * Lambda invocations has no mutual exclusion and an index read is eventually
   * consistent besides.
   *
   * A claim is NEVER released: not when a create rolls back, not when the shipment
   * is voided. A voided PRO stays claimed forever, which is exactly Ryne's rule.
   * Hence no delete operation, and writes only through the schema-level
   * `allow.resource(tmsShipmentActions)` grant.
   */
  ProClaim: a
    .model({
      loadId:     a.string().required(),
      shipmentId: a.string(),
      claimedAt:  a.datetime().required(),
      claimedBy:  a.string().required(),
      origin:     a.enum(['CREATE', 'DUPLICATE', 'BACKFILL', 'SET_LOAD_PRO', 'LEGACY']),
    })
    .disableOperations(['delete', 'onDelete', 'subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  Driver: a
    .model({
      name:               a.string().required(),
      phone:              a.string().required(),
      active:             a.boolean().required(),
      type:               a.string(),
      colorKey:           a.string(),
      notes:              a.string(),
      photoKey:           a.string(),
      assignedTruckId:    a.string(),
      // Equipment.id of the trailer this driver pulls. Null = not yet assigned ("TBD"),
      // which is the normal state until trailers are handed out.
      assignedTrailerId:  a.string(),
      // True when the driver said they started the day bobtailing (no trailer). Set by the
      // driver app's POST /me/trailer with null; cleared when a trailer is picked.
      bobtail:            a.boolean(),
      // Which fleet this driver runs in. Mirrors DriverPaySetting.payGroup so the two
      // agree, and decides which documents their file requires (see src/lib/fileHub.ts).
      // OWNER_OPERATOR is a driver-only value: trucks stay LOCAL/AMAZON/BOX_TRUCK.
      fleetGroup:         a.enum(['LOCAL', 'AMAZON', 'BOX_TRUCK', 'OWNER_OPERATOR']),
      // Compliance & profile fields
      email:              a.string(),   // invite target; required for new drivers (enforced in Zod)
      cdl:                a.string(),   // CDL number e.g. "CDL-A IL-8823901"
      cdlExpiration:      a.string(),   // YYYY-MM-DD
      medCardExpiration:  a.string(),   // YYYY-MM-DD
      drugTestDate:       a.string(),   // YYYY-MM-DD — last test date
      hireDate:           a.string(),   // YYYY-MM-DD
      // DOT onboarding / compliance classification.
      // driverType was previously a free-form string ('company'|'owner_op'); it is now an
      // enum. Existing un-reclassified records read as null → shown as "Unclassified" in UI.
      driverType:         a.enum(['COMPANY', 'OWNER_OPERATOR']),
      // ARCHIVED = candidate set aside / not currently being considered (reversible).
      onboardingStatus:   a.enum(['NOT_STARTED', 'INVITED', 'IN_PROGRESS', 'PENDING_REVIEW', 'COMPLETE', 'ARCHIVED']),
      complianceStatus:   a.enum(['COMPLIANT', 'EXPIRING_SOON', 'NON_COMPLIANT', 'UNKNOWN']), // cached, updated by scanner
      // Phased onboarding template in effect for this driver (e.g. Amazon Relay). Optional:
      // legacy/Ivan/Local drivers read null and keep the flat (non-phased) checklist behavior.
      onboardingTemplateId: a.string(),
      /*
       * This driver's Motive user id, set by staff — never inferred.
       *
       * It decides whose hours-of-service log the driver app shows, and duty status is a
       * federal record, so a near-miss is not acceptable: Motive carries "Chuck Best" where
       * we carry "Charles Best", and TWO accounts called "Jason Smith". Name matching can
       * only suggest a link for a human to confirm — see src/lib/motiveDriverMatch.ts.
       */
      motiveDriverId:     a.integer(),
      /*
       * May this driver record PTO on their time card?
       *
       * A flag rather than a list of names in the code: who accrues PTO is an employment
       * decision that changes, and a name hardcoded in a component is the kind of thing
       * nobody finds when it does. Today only Jason Smith and Charles Best have it.
       */
      ptoEligible:        a.boolean(),
      /*
       * A hand-entered correction to this driver's PTO balance, for days taken before the days were
       * logged in the app: { year, carriedOverMinutes, allowanceDays, note, by, at }. It moves the
       * balance only. There is no time card row, so no pay changes. See src/lib/ptoAdjustment.ts.
       */
      ptoAdjustment:      a.json(),
      /*
       * The dispatcher who owns this driver's conversation, and who covers when they are
       * out. Staff emails. A new Dispatch conversation from the driver is assigned to the
       * primary automatically; both are invited to the driver's Slack channel by default.
       */
      dispatcherPrimary:  a.string(),
      dispatcherBackup:   a.string(),
      /*
       * Which app a driver gets is normally decided by fleet (see src/lib/driverProgram.ts).
       * ivanApp forces the Ivan paperwork app for someone outside that fleet; timeClock
       * turns the Hours tab on or off regardless of fleet.
       */
      ivanApp:            a.boolean(),
      timeClock:          a.boolean(),
      // What they pull: DRY_VAN | FLATBED | POWER_ONLY. Blank means by fleet (Ivan local = dry van).
      unitType:           a.string(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  /*
   * One stretch of an employee driver's day: a clock-in/out pair, a paid holiday, or PTO.
   *
   * Several rows per day is normal — a driver clocks out for lunch and back in — so the
   * day's hours are the SUM of its rows, never one row's span. Minutes are stored rather
   * than recomputed from the timestamps on every read, because a staff correction may set
   * hours that the raw times no longer explain (a missed clock-out, a forgotten break), and
   * the corrected figure is the one payroll uses.
   *
   * Ivan's own drivers only. Owner operators are settled on a percentage and do not clock.
   */
  TimeClockEntry: a
    .model({
      driverId:    a.id().required(),
      /** Chicago calendar day, YYYY-MM-DD. The day owns the row, not the timestamp. */
      workDate:    a.string().required(),
      kind:        a.enum(['WORK', 'HOLIDAY', 'PTO']),
      /** ISO. Null on HOLIDAY/PTO rows, which are a number of hours and no clock. */
      clockInAt:   a.string(),
      /** ISO. Null while the driver is still clocked in — that is an open shift. */
      clockOutAt:  a.string(),
      /** Paid minutes for this row. The figure payroll uses. */
      minutes:     a.integer(),
      note:        a.string(),
      /** Who entered it. A driver's own clock, or staff adding/fixing it for them. */
      source:      a.enum(['DRIVER', 'STAFF']),
      /** Truck on file at clock in, and its odometer at each punch — the yard legs of loaded-vs-empty miles. */
      truckId:         a.string(),
      clockInOdometer: a.float(),
      clockOutOdometer: a.float(),
      /*
       * Corrections are recorded, never silent. Staff are the only ones who may change a
       * row after the fact, and the original minutes are kept beside the new figure so a
       * disagreement about a paycheck can be settled by looking.
       */
      correctedBy:      a.string(),
      correctedAt:      a.string(),
      originalMinutes:  a.integer(),
    })
    .secondaryIndexes((index) => [
      index('driverId').sortKeys(['workDate']),
      index('workDate'),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Fleet (trucks & trailers) ──────────────────────────────────────────────
  // Enum-like fields are stored as plain strings to match the frontend types
  // verbatim (e.g. 'truck'|'trailer', 'owned'|'leased') — no case conversion.
  Equipment: a
    .model({
      type:                    a.string().required(),  // 'truck' | 'trailer'
      unitNumber:              a.string().required(),
      nickname:                a.string(),
      vin:                     a.string(),
      plate:                   a.string(),
      make:                    a.string(),
      model:                   a.string(),
      year:                    a.integer(),
      mileage:                 a.integer(),
      ownership:               a.string(),             // 'owned' | 'leased' | 'rented' | 'financed'
      insured:                 a.boolean(),
      active:                  a.boolean(),
      // The day the truck was parked (YYYY-MM-DD), set by Mark inactive on the Trucks page.
      // Its insurance stops counting; plates/ELD kept on it sit in the holding area.
      inactiveSince:           a.string(),
      // Motive "Share Live Location" link for this truck, pasted once; the dashboard copies it.
      trackingUrl:             a.string(),
      // Code behind this truck's permanent BCAT tracking link (/track/<code>); regenerate to revoke.
      trackingCode:            a.string(),
      dotInspectionDate:       a.string(),             // YYYY-MM-DD
      iftaExpirationDate:      a.string(),
      irpExpirationDate:       a.string(),
      insuranceExpirationDate: a.string(),
      bobtailInsuranceDate:    a.string(),
      assignedDriverId:        a.string(),
      fleetManagerAssignee:    a.string(),
      onTollwayAccount:        a.boolean(),
      fuelCardNumbers:         a.string().array(),     // EFS card # prefixes
      // ELD / telematics source: 'motive' = auto-synced by unit # (default);
      // 'manual' = own ELD, excluded from Motive mileage sync. null = treated as motive.
      eldSource:               a.string(),
      eldSerialNumber:         a.string(),             // own-ELD device serial (manual trucks)
      // Motive vehicle number when it differs from unitNumber — e.g. the ELD carried
      // over from a retired truck still reports under the old number. null = unitNumber.
      motiveVehicleNumber:     a.string(),
      // Fleet grouping for profitability — LOCAL (Ivan) vs AMAZON. Optional: legacy
      // records read null and are treated as "ungrouped" by the profitability view.
      // This is the SOURCE OF TRUTH for fleet membership (no hardcoded unit lists).
      fleetGroup:              a.enum(['LOCAL', 'AMAZON', 'BOX_TRUCK']),
      // Preventive-maintenance (PM) tracking — Ivan/LOCAL fleet runs a PM every 25k mi.
      // lastPmMileage is the odometer reading at the last PM service; the Fleet Manager
      // Dashboard counts down to the next PM (lastPmMileage + 25000) using live mileage.
      lastPmDate:              a.string(),   // YYYY-MM-DD of the last PM service
      lastPmMileage:           a.integer(),  // odometer at the last PM
      notes:                   a.string(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Driver pay periods (biweekly) ──────────────────────────────────────────
  // Manual gross-pay entry now; `source` is the Paychex integration seam. A driver's
  // pay is mapped to their truck via Driver.assignedTruckId and spread (prorated by
  // day) across the weeks of the requested range in the profitability calc layer.
  DriverPayPeriod: a
    .model({
      driverId:    a.string().required(),
      periodStart: a.string().required(),   // YYYY-MM-DD (inclusive)
      periodEnd:   a.string().required(),    // YYYY-MM-DD (inclusive)
      grossPay:    a.float().required(),     // dollars
      source:      a.enum(['MANUAL', 'PAYCHEX']),
      notes:       a.string(),
    })
    .secondaryIndexes((index) => [
      index('driverId').sortKeys(['periodStart']),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Amazon driver pay ──────────────────────────────────────────────────────
  // Weekly (7-day) trip-based pay for Amazon drivers. AmazonTrip = one freight load
  // line; DriverPaySetting = per-driver pay model (% + expense timing + fuel card +
  // fixed weekly deductions); DriverPayDeduction = per-week one-off charges;
  // DriverPayCredit = per-period extra pay (detention, bonus…) added to the check at
  // 100%. Fuel is pulled live from FuelTransaction by the driver's fuel card.
  // See src/lib/driverPay.ts.
  AmazonTrip: a
    .model({
      driverId:      a.string().required(),
      periodStart:   a.string().required(),  // YYYY-MM-DD — start of the 7-day pay week
      loadId:        a.string(),
      origin:        a.string(),
      destination:   a.string(),
      miles:         a.float(),
      equipment:     a.string(),
      freightAmount: a.float().required(),   // dollars (gross freight for this load)
      ratePerMile:   a.float(),
      dispatcher:    a.string(),
      status:        a.string(),             // 'Completed' | 'Active' | 'Cancelled' | …
      notes:         a.string(),
      sortOrder:     a.float(),              // manual drag order within a driver's week
    })
    .secondaryIndexes((index) => [index('periodStart').sortKeys(['driverId'])])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Amazon driver disputes ─────────────────────────────────────────────────
  // A driver-submitted claim that Amazon underpaid / owes money on a trip (detention,
  // TONU, cancellations, etc.). Rows originate from a Google Form → its linked Sheet →
  // an Apps Script that POSTs each submission to the amazon-dispute-intake Lambda, which
  // writes here (source GOOGLE_FORM). Staff can also add rows by hand (source MANUAL).
  // Workflow: PENDING (new) → POSTED (filed with Amazon) → PAID (recovered) | REJECTED.
  AmazonDispute: a
    .model({
      driverName:      a.string().required(),  // "Driver Name"
      tripNumber:      a.string(),             // "What is the Trip Number?"
      shipmentDate:    a.string(),             // "On what day was this shipment?" (YYYY-MM-DD or raw)
      payPeriod:       a.string(),             // "What 7 day period" e.g. "4/19 - 4/25"
      amountPaid:      a.float(),              // "How much was paid on this by Amazon?" (dollars)
      amountRequested: a.float(),              // "What amount should we request from Amazon?" (dollars)
      description:     a.string(),             // "Provide a short description of what happened"
      photoUrl:        a.string(),             // "Upload photos for proof" — Google Drive link
      status:          a.enum(['PENDING', 'POSTED', 'PAID', 'REJECTED']),
      resolvedAmount:  a.float(),              // dollars actually recovered when PAID
      submittedAt:     a.string(),             // ISO — the Google Form timestamp
      source:          a.enum(['GOOGLE_FORM', 'MANUAL', 'DRIVER_PORTAL']),
      externalId:      a.string(),             // dedup key from the form submission
      notes:           a.string(),             // internal staff notes
      // What Amazon came back with when staff worked the dispute (pasted from the
      // Amazon case/email) plus who recorded it and when.
      amazonResponse:   a.string(),
      amazonResponseAt: a.string(),            // ISO — when staff recorded the response
      amazonResponseBy: a.string(),            // staff email
      // AWSJSON array of proof objects: driver uploads from the public portal
      // ({ s3Key, fileName, contentType, size, kind: 'CONFIRMATION' | 'PHOTO' }) plus
      // staff-uploaded Amazon response screenshots (kind 'AMAZON_RESPONSE', stored
      // under dispute-responses/). Kept off the public board.
      evidence:        a.string(),
      // Settlement link — set when staff post a PAID dispute onto a driver's weekly
      // check as a DISPUTE shipment row. The trip id makes re-saving idempotent: the
      // same row is moved or re-priced instead of paying the recovery twice.
      settlementPeriodStart: a.string(),  // YYYY-MM-DD Sunday of the settlement week
      settlementTripId:      a.string(),  // AmazonTrip.id
      settlementDriverId:    a.string(),  // Driver.id whose check carries it
    })
    .secondaryIndexes((index) => [index('externalId')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Archive of uploaded master CSVs (the raw file lives in S3 at s3Key). One row per
  // upload so the source files are kept and downloadable.
  AmazonPayMaster: a
    .model({
      fileName:    a.string().required(),
      periodStart: a.string().required(),   // pay week the upload was filed to
      s3Key:       a.string().required(),
      uploadedAt:  a.string().required(),    // ISO timestamp
      uploadedBy:  a.string(),               // user email
      rowCount:    a.integer(),              // parsed rows in the file
      tripCount:   a.integer(),              // trips actually imported
      driverCount: a.integer(),              // distinct drivers imported
      sizeBytes:   a.integer(),
      notes:       a.string(),
    })
    .secondaryIndexes((index) => [index('periodStart')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Box-truck driver pay (Ivan Cartage) ─────────────────────────────────────
  // Biweekly (14-day Wed→Tue) shipment-based pay for box-truck drivers (e.g. Zak).
  // One row per shipment from the Ivan Cartage "Trips" spreadsheet. Pay reuses the
  // Chad model (% of gross − expenses); gross = Σ grossProfit. See src/lib/driverPay.ts.
  BoxTruckTrip: a
    .model({
      driverId:     a.string().required(),
      periodStart:  a.string().required(),   // YYYY-MM-DD — Wednesday start of the 14-day period
      loadId:       a.string(),              // source Load.id when pulled from the calendar (dedup key)
      date:         a.string(),              // YYYY-MM-DD — the shipment/delivery date
      aljexPro:     a.string(),              // our Aljex PRO # (Load.aljexId)
      proNumber:    a.string(),              // PU / TMS # (Load.pickupNumber / tmsId; or shipment_pro)
      customer:     a.string(),              // customer name
      salesRep:     a.string(),              // sales rep name
      loadDesc:     a.string(),              // shipment_load_des
      customerRate: a.float(),               // shipment_customer_total_rates
      carrierCost:  a.float(),               // shipment_carrier_total_rates
      grossProfit:  a.float().required(),    // gross profit — the pay basis (Load.rate/100 or shipment_gross_profit)
      status:       a.string(),              // 'Delivered' | 'RELEASED' | 'COVERED' | …
      notes:        a.string(),
      sortOrder:    a.float(),               // drag order within a driver's period
    })
    .secondaryIndexes((index) => [index('periodStart').sortKeys(['driverId'])])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  DriverPaySetting: a
    .model({
      driverId:              a.string().required(),
      // OWNER_OPERATOR settles off brokerage loads (rate x percent), not an uploaded
      // trip sheet — see useOwnerOperatorPay. AMAZON stays for the wound-down trip work.
      payGroup:              a.enum(['AMAZON', 'LOCAL', 'BOX_TRUCK', 'OWNER_OPERATOR']),
      payPercent:            a.float().required(),   // 0..1 (e.g. 0.42, 0.88)
      expensesBeforePercent: a.boolean().required(), // true = % applied AFTER expenses (Chad)
      email:                 a.string(),             // where the weekly report is sent
      fuelCardNumber:        a.string(),             // EFS card prefix → pulls weekly fuel
      // Dated card windows [{ from, until, cardNumber }] — pay weeks starting in
      // [from, until) match THAT card instead of fuelCardNumber, so swapping a driver's
      // card never rewrites the fuel on already-paid weeks. Same shape as rateHistory.
      fuelCardHistory:       a.json(),
      // Dated expense revisions [{ label, amount, from, until, revisionId, expenseId,
      // recordedAt/By, endedAt/By }] — prorated by calendar day per settlement; a change
      // ends the old revision and appends a new one, so history is never rewritten.
      fixedExpenses:         a.json(),
      // Pinned past rate windows [{ from, until, payPercent, expensesBeforePercent }] —
      // pay weeks starting in [from, until) use that model instead of the base fields,
      // so changing a driver's current rate never rewrites already-paid history.
      rateHistory:           a.json(),
      // Hourly pay for the Ivan drivers' time cards (src/lib/hoursPay.ts), dollars per hour.
      // STAFF ONLY: the driver API never reads these two fields and the driver app must never
      // show them. hourlyRateHistory is [{ from, until, hourlyRate, endedBy, endedAt }] like
      // rateHistory, so a raise never rewrites a paid period.
      hourlyRate:            a.float(),
      hourlyRateHistory:     a.json(),
      active:                a.boolean(),
      notes:                 a.string(),
    })
    .secondaryIndexes((index) => [index('driverId')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  DriverPayDeduction: a
    .model({
      driverId:    a.string().required(),
      periodStart: a.string().required(),  // YYYY-MM-DD — the 7-day pay week
      label:       a.string().required(),
      amount:      a.float().required(),    // dollars deducted (positive)
      date:        a.string(),              // YYYY-MM-DD when incurred (display only)
    })
    .secondaryIndexes((index) => [index('periodStart').sortKeys(['driverId'])])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Extra pay added to a settlement check that didn't come from a shipment's gross
  // profit — detention, layover, bonuses, reimbursements, prior-period corrections.
  // The full amount lands on the check; the driver's pay % is NOT applied to it.
  // reasonCode is a plain string (see src/lib/payCredits.ts) so the code list can grow
  // without a backend redeploy.
  DriverPayCredit: a
    .model({
      driverId:    a.string().required(),
      periodStart: a.string().required(),  // YYYY-MM-DD — start of the pay period it lands on
      // 'CREDIT' (default when null — every pre-existing row) adds to the check at 100%;
      // 'DEBIT' subtracts at 100% AFTER the % model (cash advance, damage, escrow…).
      kind:        a.string(),
      reasonCode:  a.string().required(),  // 'DETENTION' | 'LAYOVER' | 'BONUS' | …
      label:       a.string(),             // free-text note shown next to the reason
      amount:      a.float().required(),   // dollars ADDED to the check (positive)
      // Optional mileage basis for per-mile charges (e.g. LEASE_MILEAGE debits).
      // When present, amount should equal miles * costPerMile; both are nullable so
      // legacy amount-only rows and ordinary credits/debits are unaffected.
      miles:       a.float(),
      costPerMile: a.float(),
      date:        a.string(),             // YYYY-MM-DD when earned (display only)
      loadRef:     a.string(),             // optional Aljex PRO / PU # the credit relates to
      createdBy:   a.string(),             // user email who added it (audit trail)
      notes:       a.string(),
      // Approval gate (src/lib/payCreditApproval.ts): a credit added by anyone but the
      // owner/ADMIN starts PENDING and stays off the check until Ryne approves it through
      // `managePayCredit`; null = APPROVED so every pre-existing row keeps paying out.
      approvalStatus:  a.string(),         // 'PENDING' | 'APPROVED' | 'REJECTED' | null
      requestedBy:     a.string(),         // email of whoever asked (Ruben)
      requestedAt:     a.string(),         // ISO
      approvedBy:      a.string(),         // email of the decider
      approvedAt:      a.string(),         // ISO
      rejectionReason: a.string(),
    })
    .secondaryIndexes((index) => [index('periodStart').sortKeys(['driverId'])])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // What an owner operator owes the company, as a running ledger (src/lib/ownerOperatorDebt.ts). CHARGE adds to the balance, PAYMENT
  // is a contribution recorded by hand; contributions taken off a settlement check are 'Debt payment' DriverPayCredit debits and are
  // read from there, so nothing here touches a check.
  OwnerOperatorDebtEntry: a
    .model({
      driverId:    a.string().required(),
      periodStart: a.string().required(),  // Sunday of the week it lands on
      kind:        a.string().required(),  // 'CHARGE' | 'PAYMENT'
      amount:      a.float().required(),   // dollars, positive
      reason:      a.string(),
      notes:       a.string(),
      date:        a.string(),             // YYYY-MM-DD it happened
      createdBy:   a.string(),
    })
    .secondaryIndexes((index) => [index('driverId').sortKeys(['periodStart'])])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Driver PWA submissions ─────────────────────────────────────────────────
  // Rate confirmations and PODs uploaded by drivers from the mobile PWA. Drivers
  // never touch AppSync; the driver-app-api Lambda writes these rows on their behalf.
  //
  // source distinguishes PWA uploads from email-forwarded rate cons; absent means PWA
  // (historical rows). externalMessageId is the Gmail message id for email-sourced rows
  // and is the idempotency key for the loads inbox bridge.
  DriverSubmission: a
    .model({
      driverId:          a.string().required(), // resolved server-side, never client input
      driverName:        a.string().required(), // snapshot at creation, for email/Slack text
      status:            a.string(),            // 'NEW' | 'NOTIFIED' | 'LINKED' | 'ARCHIVED'
      source:            a.string(),            // 'PWA' | 'EMAIL' | 'STAFF'; absent means PWA (historical rows)
      submittedByEmail:  a.string(),            // staff member who uploaded on the driver's behalf, when source is STAFF
      externalMessageId: a.string(),            // Gmail message id for email-sourced rows; idempotency key
      loadId:            a.string(),            // null until staff links the built load
      referenceNumber:   a.string(),            // scanned or driver-entered load/VRID reference
      note:              a.string(),            // optional free text from the driver
      // Which stop a MISC submission (photos, other paperwork) was taken at, when the
      // driver sent it from a stop on their day sheet. Absent on PODs and rate cons.
      stopId:            a.string(),
      stopLabel:         a.string(),            // "Pickup — Batory Oakley", for the office
      // What an 'Additional document' (a MISC upload) is, when the driver picked a type: one of
      // LOAD_EXTRA_DOC_TYPES (LUMPER_RECEIPT, WEIGHT_TICKET, ...). Absent for photos and 'Other'.
      docType:           a.string(),
      slackChannelId:    a.string(),            // captured from the parent Slack post
      slackMessageTs:    a.string(),            // parent ts — POD replies use this as thread_ts
      emailMessageId:    a.string(),            // RFC-822 msg id of the parent email, with angle brackets
      emailSubject:      a.string(),            // exact parent subject; POD replies use 'Re: ' + this
      notifiedAt:        a.string(),            // ISO timestamp when the parent notify was sent
      // ── The finished document ────────────────────────────────────────────
      // Pages upload one per file so each can be cleaned up as an image. Once they are,
      // they are merged into ONE enhanced PDF and these point at it. That PDF is the
      // version everything downstream uses — the office, the driver, and OTR — because a
      // POD is one document rather than a pile of photos.
      combinedPodKey:     a.string(),
      combinedRateconKey: a.string(),
      combinedAt:         a.string(),
      // ── POD review (the PODs page) ───────────────────────────────────────
      // Every POD from the driver apps is checked by a person before it counts: the right
      // addresses, every page, readable. The automated read below is advice for that person.
      // 'PENDING' (or absent) | 'APPROVED' | 'NEEDS_REPLACEMENT'
      podReviewStatus:    a.string(),
      podReviewNote:      a.string(),
      podReviewedBy:      a.string(),
      podReviewedAt:      a.string(),
      // What the reviewer confirmed, as JSON: { addresses, allPages, legible } booleans.
      podReviewChecks:    a.string(),
      // When the driver was asked for a better POD, and what they were told.
      podReplacementRequestedAt: a.string(),
      podReplacementMessage:     a.string(),
      // The automated read (amplify/functions/pod-actions/podCheck.ts), as JSON.
      // 'RUNNING' | 'DONE' | 'FAILED' | 'SKIPPED'
      podCheckStatus:     a.string(),
      podCheck:           a.string(),
      podCheckedAt:       a.string(),
      podCheckError:      a.string(),
      createdAt:         a.string().required(),
      updatedAt:         a.string(),
    })
    .secondaryIndexes((index) => [
      index('driverId'),
      index('status'),
      index('externalMessageId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  /*
   * Detention times a driver enters for themselves.
   *
   * Ivan's drivers are not settled a percentage, so there is no pay line to hang
   * detention off the way the owner operators have. What they need is a place to record
   * that they sat at a dock, while they still remember the clock — the office bills it
   * later. Entered only when it is worth billing (the app asks past two hours), but the
   * row is kept whatever the gap turns out to be: the driver's account of when they
   * arrived and left is the record, and trimming it to a threshold would quietly discard
   * the evidence for the one load somebody disputes.
   *
   * One row per driver per load per leg. `leg` is PICKUP or DELIVERY — detention happens
   * at either end, and a multi-stop load's middle stops are not yet addressable here.
   */
  DriverLoadTime: a
    .model({
      loadId:    a.string().required(),
      driverId:  a.string().required(),
      leg:       a.string().required(),  // 'PICKUP' | 'DELIVERY' — the stop's type
      // The stop the flag belongs to (Stop.id inside Load.stops). One row per stop.
      stopId:    a.string(),
      // The driver flagged detention at this stop: two hours or more past the appointment.
      // The in/out times live on the BOL, where the customer signs for them.
      detention: a.boolean(),
      // Retired 2026-10-08: the app no longer collects the clock itself. Kept so old rows
      // still read; nothing writes them.
      timeIn:    a.string(),
      timeOut:   a.string(),
      notes:     a.string(),
      createdAt: a.string().required(),
      updatedAt: a.string(),
      updatedBy: a.string(),
    })
    .secondaryIndexes((index) => [index('driverId'), index('loadId')])
    .authorization((allow) => [allow.authenticated()]),

  DriverSubmissionDoc: a
    .model({
      submissionId:  a.string().required(),
      driverId:      a.string().required(),
      kind:          a.string().required(), // 'RATECON' | 'POD'
      s3Key:         a.string().required(),
      fileName:      a.string(),
      contentType:   a.string(),
      byteSize:      a.integer(),
      pageNumber:    a.integer(), // 1-based, for multi-page scans
      uploadedAt:    a.string().required(),
      notifiedAt:    a.string(),  // set once its Slack reply + email reply are sent
      // ── Scan enhancement ─────────────────────────────────────────────────
      // The same cleanup the PODs page applies to a texted POD: deskew, crop to the
      // page, flatten the lighting. A phone photo taken at a dock needs it just as
      // much as one sent by SMS, and this is the copy that should reach a broker.
      // The original is always kept — it is the record of what actually arrived.
      enhancedKey:      a.string(),
      // ── Legibility ───────────────────────────────────────────────────────
      // Whether the page can actually be READ, which enhancement cannot fix. A photo
      // taken in a dark cab, out of focus, or of a crumpled page comes back clean and
      // still unreadable, and nobody finds out until a broker rejects the invoice weeks
      // later. Scored on upload for every fleet — Ivan's drivers and the owner operators
      // both — so the driver is told while they are still standing at the dock.
      // 'OK' | 'LOW' | 'UNREADABLE' | 'UNKNOWN' (never scored, or not an image).
      legibility:       a.string(),
      legibilityScore:  a.integer(),  // 0-100; higher is more readable
      legibilityNotes:  a.string(),   // what was wrong, in words a driver can act on

      // 'PENDING' | 'READY' | 'ORIGINAL_ONLY' | 'FAILED'. ORIGINAL_ONLY means the file
      // was never an image we could enhance (a PDF from a scanner app, for instance),
      // which is a normal outcome and not a failure.
      scanStatus:       a.string(),
      scanError:        a.string(),
      scanVersion:      a.integer(),
    })
    .secondaryIndexes((index) => [
      index('submissionId'),
      index('driverId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  MaintenanceTask: a
    .model({
      equipmentId: a.string().required(),
      title:       a.string().required(),
      dueDate:      a.string(),                        // YYYY-MM-DD
      priority:     a.string(),                        // 'high' | 'med' | 'low'
      status:       a.string(),                        // 'upcoming' | 'complete'
      completedDate: a.string(),                       // YYYY-MM-DD — set when marked complete, cleared when reopened
      notes:        a.string(),
      autoDot:      a.boolean(),
      assignee:     a.string(),
    })
    .secondaryIndexes((index) => [index('equipmentId')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  MaintenanceInvoice: a
    .model({
      equipmentId:   a.string().required(),
      date:          a.string(),                       // YYYY-MM-DD
      vendor:        a.string(),
      description:   a.string(),
      amount:        a.integer(),                      // cents
      invoiceNumber: a.string(),
      paymentMethod: a.string(),
      paymentDate:   a.string(),
      assignee:      a.string(),
      source:        a.string(),                       // 'EMAIL' (repairs@ pipeline) | 'MANUAL'
      // Review queue: 'PENDING' (emailed, awaiting review) | 'POSTED' (on the list, counts
      // in the P&L) | 'ARCHIVED' (dismissed). Null/absent is treated as POSTED so legacy and
      // manually-added invoices are unaffected; only new emailed invoices enter the queue.
      status:        a.string(),
      reviewedBy:    a.string(),                       // who posted/archived it
      // Stable source identity: date+vendor+amount and invoice # (or source document ID
      // for unnumbered invoices), frozen at ingest. Excludes the editable equipmentId
      // so assigning a truck cannot make reviewed/archived invoices reappear.
      // See scripts/invoiceDedup.mjs.
      externalId:    a.string(),
      // The VendorPayable an invoice from a maintenance-tagged vendor already has on Vendors (Ryne 2026-12-08); Send to Vendor AP returns it instead of making a second.
      vendorPayableId: a.string(),
    })
    .secondaryIndexes((index) => [index('equipmentId'), index('externalId')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Intake queue ──────────────────────────────────────────────────────────
  // Records created by the slack-intake-webhook Lambda when Slack messages arrive.
  // ── Directory: customers & locations ───────────────────────────────────────
  // The reusable address book behind the Load form. A Customer carries ITS contact;
  // a Location carries the APPOINTMENT contact used to request/book appt times.
  // Writes are routed through tmsDirectoryActions so links and archives stay valid.
  Customer: a
    .model({
      agingStatementSentAt: a.datetime(),   // last aging statement e-mailed (AGING_STATEMENT)
      agingStatementSentTo: a.string(),
      // Step AW stage D: how this customer is billed (Docs/tms-build/AW-CDE-plan.md D.1). Unset = release to billing is refused.
      billingMethod:        a.enum(['FACTOR', 'MANUAL']),
      apEmail:              a.string(),
      // More To addresses for a manual invoice e-mail; apEmail stays the primary one.
      apEmailsExtra:        a.string().array(),
      // Notice-of-assignment address (where a factor's NOA goes). Never used for invoice routing.
      noaEmail:             a.string(),
      invoiceCopyEmails:    a.string().array(),
      billingNeedsReview:   a.string(),
      name:         a.string().required(),   // e.g. "BATORY FOODS" — matched against Load.customer
      aljexCode:    a.string(),              // Aljex `Customer Account #` (Phase 0 import); no index
      contactName:  a.string(),
      contactEmail: a.string(),
      contactPhone: a.string(),
      notes:        a.string(),
      // Phase 1: full customer record + credit / billing / workflow controls
      mcNumber:     a.string(),
      // Ryne 2026-11-14: only a broker we factor needs an MC. Null = nobody has said yet.
      customerType: a.enum(['BROKER', 'SHIPPER']),
      /*
       * True only when this record's NAME was looked up from its MC somewhere that knows
       * the answer. A name and an MC sitting on the same row is not that: the name comes
       * from whatever a load was booked under and the MC from whoever typed one, and the
       * factoring queue spent a day reporting that pairing as verified. MC 20313 landed on
       * a record called AMERIFREIGHT SYSTEMS LLC; the broker is Wayfinder Logistics.
       */
      mcNameVerified: a.boolean(),
      dotNumber:    a.string(),
      /*
       * Whether this customer's loads get factored.
       *
       * Factoring is what makes an MC and origin/destination ZIPs mandatory — OTR needs
       * them on the invoice. A customer we bill direct needs none of that, and demanding
       * it at booking would block work for paperwork nobody will ever send.
       *
       * Null means "not decided". Treated as NOT factored, so a customer nobody has
       * classified never blocks a booking; the factoring queue is where a missing MC
       * becomes visible, and it is visible there either way.
       */
      factored:     a.boolean(),
      billingEmail:      a.string(),
      billingContactName: a.string(),
      billingPhone:      a.string(),
      billingAddress:    a.json(),              // { street, city, state, zip, country }
      paymentTermsDays:  a.integer(),
      creditLimitCents:  a.integer(),          // non-negative integer cents
      creditHoldFlag:    a.boolean(),
      requiredDocsForInvoice: a.string().array(), // ['POD','BOL','LUMPER_RECEIPT']
      reviewRequirements: a.string().array(),    // Step AP: per-customer Load Review requirements; null = org default
      defaultDivisionKey:  a.string(),
      defaultSalesRepId:   a.string(),           // Cognito username
      aliases:        a.string().array(),        // ratecon names that resolve here
      normalizedName: a.string(),                // dedupe key (lower, strip punctuation)
      active:         a.boolean(),
      apptWorkflow:   a.enum(['NONE', 'BATORY']), // replaces /batory/i regex
      // Auto shipper: 'SQUARE' = shipments for this customer are invoiced through Square (one payer per shipment). Null = the standard invoice flow.
      invoiceChannel: a.string(),
      mergedIntoId:   a.string(),                // soft-merge pointer (customer merge future)

      // ── Customer v2 (Step A) ───────────────────────────────────────────────
      status: a.enum([
        'NEW', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NURTURING',
        'PENDING', 'ACTIVE', 'DORMANT', 'CLOSED', 'BLOCKED',
      ]),
      statusReason: a.string(),
      statusChangedAt: a.datetime(),
      statusChangedBy: a.string(),
      replacementCustomerId: a.string(),         // successor named on BLOCKED

      // Account / lead profile
      leadSource: a.string(),
      // Aljex-exit: imported from Aljex and not reviewed here. Written only by the import Lambda.
      legacyImported: a.boolean(),
      legacySource:   a.string(),
      industry: a.string(),
      serviceTier: a.string(),
      website: a.string(),

      // Credit policy (customer value ?? org default ?? null/false)
      freeCreditRequired: a.boolean(),           // null = use org default
      creditUsageWarningBps: a.integer(),        // 0..10000 basis points
      maxDaysLate: a.integer(),                  // ≥0

      // Directory JSON arrays (validated element-by-element in tmsDirectoryActions)
      contacts: a.json(),                        // CustomerContact[]
      billToParties: a.json(),                   // BillToParty[]
      requiredReferences: a.json(),              // RequiredReference[]
      chargeCodeOverrides: a.json(),             // ChargeCodeOverride[]
      defaultCharges: a.json(),                  // DefaultCharge[]
      aiMemory: a.json(),                        // PartyAiMemory — human-edited, agent-read

      // Pricing / quoting defaults
      pricingDefaults: a.json(),                 // PricingDefaults (mode MARGIN/MARKUP/PROFIT)
      quotingDefaults: a.json(),                 // QuotingDefaults
      invoiceFrequency: a.enum(['DAILY', 'TWICE_WEEKLY', 'WEEKLY', 'MONTHLY']),
      gpSplitBps: a.integer(),                 // 0..10000 basis points

      // Document / portal preferences
      rateConTerms: a.string(),                  // override of TmsSettings.rateConTerms
      visibilityPrefs: a.json(),                 // { milestoneEmails, sharedTrackingLink, shipperPortal }

      // Ownership
      teamKey: a.string(),
      operatedById: a.string(),                  // Cognito username
      accountOwnerIds: a.string().array(),       // [0] is primary owner

      // ── Integrations (Step J) ──────────────────────────────────────────────
      // External ids this customer is known by. Stored now; the outbound syncs that
      // read them are stubs until the providers are live.
      project44CustomerId: a.string(),
      hubspotId:           a.string(),
      haulpayDebtorId:     a.string(),
      ediSettings:         a.json(),           // { isaId, gsId, autoAccept, skip210, skip997 }

      // ── Flow defaults (Step P3) ───────────────────────────────────────────
      // What a new load for this customer inherits, and what the quoting and
      // tracking agents read before they act. Each is an override of the org
      // default in TmsSettings; null means "use the org's answer".
      defaultCarrierTeamKey: a.string(),       // Step I team key — new loads land in its queue
      defaultCarrierRepId:   a.string(),       // optional rep inside that team (Cognito username)
      marginTargetBps:       a.integer(),      // target margin, basis points (org default 2000)
      marginFloorBps:        a.integer(),      // refuse-below margin, basis points
      quoteAutoReply:        a.boolean(),      // true = the agent sends; false = a human presses Send
      requiredLoadFields:    a.string().array(), // adds to TmsSettings.defaultRequiredLoadFields
      checkCallPlan:         a.json(),         // CheckCallPlan — cadence + channels, overridable per load
      defaultTrackerId:      a.string(),       // Step V. UserProfile id copied onto new shipments as the tracker (blank = unassigned)
      trackingAutomation:    a.json(),         // Step V. AutomationPolicyPatch — auto check calls / POD / quiet hours / templates
      // Steps AJ/AK. null = legacy (Step V switches decide / plan channels as configured / WORK_THEN_PERSONAL).
      trackingMode:          a.enum(['AGENT', 'MANUAL']),
      trackingMethod:        a.enum(['EMAIL', 'SMS', 'BOTH']),
      driverSmsTarget:       a.enum(['WORK_THEN_PERSONAL', 'WORK_ONLY', 'PERSONAL']),
    })
    .secondaryIndexes((index) => [index('normalizedName')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  Location: a
    .model({
      name:             a.string().required(),  // facility, e.g. "BATORY'S OAKLEY CHICAGO"
      aljexCode:        a.string(),             // unused by the import for now (no location id in the export)
      city:             a.string(),             // "CHICAGO, IL"
      customerName:     a.string(),             // legacy mirror of first linked customer
      apptContactName:  a.string(),
      apptContactEmail: a.string(),             // where appointment requests are emailed
      apptContactPhone: a.string(),
      notes:            a.string(),
      // Phase 1: full address + geocode proof + facility metadata
      street:    a.string(),
      state:     a.string(),
      zip:       a.string(),
      country:   a.string().default('US'),
      lat:       a.float(),
      lng:       a.float(),
      timezone:  a.string(),
      geohash6:  a.string(),
      placeId:   a.string(),
      geocodedAt: a.datetime(),
      geocodeExpiresAt: a.datetime(),
      facilityType: a.enum(['SHIPPER', 'RECEIVER', 'BOTH', 'YARD', 'TRUCK_STOP', 'OTHER']),
      hours:     a.string(),
      apptRule:  a.enum(['FCFS', 'APPT', 'EITHER']),
      apptLeadTimeHours: a.integer(),
      dockNotes: a.string(),
      lumperNotes: a.string(),
      detentionNotes: a.string(),
      contacts:    a.json(),          // LocationContact[]
      // What drivers say about the place — gate, dock, who to ask for — written from the
      // driver app (list_append by driver-app-api); staff edits never touch this field.
      driverNotes: a.json(),          // LocationDriverNote[]
      customerIds: a.string().array(), // linked customers (many-to-many)
      aliases:     a.string().array(),
      normalizedName:    a.string(),   // dedupe by cleaned facility name
      normalizedAddress: a.string(),   // dedupe by cleaned address
      mergedIntoId: a.string(),        // reads follow the pointer
      mergeJobId:   a.string(),         // last merge that touched this row
      active:       a.boolean(),
    })
    .secondaryIndexes((index) => [
      index('normalizedName'),
      index('normalizedAddress'),
      index('mergedIntoId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Phase 1: revenue divisions replace hard-coded profit centers. Key (not id) is the PK
  // so Load.divisionKey and Customer.defaultDivisionKey reference a stable string.
  Division: a
    .model({
      id:        a.id(),
      key:       a.string().required(), // 'BCAT_LOGISTICS' | 'IVAN_CARTAGE' | 'AMAZON_DSP'
      name:      a.string().required(),
      legalName: a.string(),
      mcNumber:  a.string(),
      dotNumber: a.string(),
      scac:      a.string(),
      remitToName:    a.string(),
      remitToAddress: a.json(), // Address
      remitToEmail:   a.string(),
      invoicePrefix:  a.string(),
      fleetGroup:     a.enum(['LOCAL', 'AMAZON', 'BOX_TRUCK']),
      active:         a.boolean().required(),

      // ── My Brokerage billing entity fields (Step L) ───────────────────────
      taxId:             a.string(),   // EIN / tax id
      phone:             a.string(),
      physicalAddress:   a.json(),     // Address (distinct from remitTo)
      primaryContact:    a.json(),     // { name, title, email, phone }
      billingContact:    a.json(),     // { name, title, email, phone }
      payablesContact:   a.json(),     // { name, title, email, phone }
      termsUrl:          a.string(),   // T&C URL printed on every invoice
      paymentInstructions: a.json(),   // { US: {...}, CA: {...}, MX: {...} }
      invoiceVerbiage:   a.string(),   // printed under the instructions
      logoKey:           a.string(),   // S3 key under brand/
      isPrimary:         a.boolean(),  // exactly one Division should be primary
    })
    .identifier(['key'])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Singleton TMS configuration. id='default'. Admin write via tmsDirectoryActions.
  TmsSettings: a
    .model({
      // Step AW: company-wide always-copy on manual invoices, the Aljex snapshot cutoff, and sales rep by division.
      invoiceAlwaysCopyEmails: a.string().array(),
      aljexCutoffAt:         a.datetime(),
      divisionSalesReps:     a.json(),
      marginFloorBps:        a.integer(),
      // Chase ACH file origin: { companyName, companyId, odfiRouting, secCode, entryDescription, fileSeq: {date, n} }. Admin-written only.
      chaseAch:              a.json(),
      // Step AG: AP-inbox config and machine state. Read ONLY through tmsApInboxActions; written
      // only by tms-ap-inbox with UpdateItem SET (never touches updatedAt).
      apInbox:               a.json(),
      apInboxState:          a.json(),
      defaultPaymentTermsDays: a.integer(),
      accessorialCodes:      a.json(),          // accessorial code objects
      loadStatusRules:       a.json(),
      invoiceNumberFormat:   a.string(),
      /*
       * Drop past days off the appointment queue's working list automatically.
       *
       * Company-wide rather than per-person: the appointment queue is one shared worklist,
       * and a dispatcher whose page quietly disagrees with everyone else's about what is
       * still open is worse than either setting. Applied when the queue is split, so
       * turning it back off restores every row — nothing is written to the loads.
       */
      autoClearPastAppts:    a.boolean(),

      // ── Customer v2 org defaults (Step A) ──────────────────────────────────
      defaultCreditLimitCents: a.integer(),       // ≥0
      defaultFreeCreditRequired: a.boolean(),
      defaultCreditUsageWarningBps: a.integer(),  // 0..10000
      defaultMaxDaysLate: a.integer(),            // ≥0
      requireCustomerApproval: a.boolean(),       // non-admin creates land on PENDING
      defaultRequiredDocs: a.string().array(),    // e.g. ['POD','BOL']
      reviewRequirements: a.string().array(),     // Step AP: org default Load Review requirements (ReviewRequirement[])
      defaultRequiredReferences: a.json(),        // RequiredReference[]
      chargeCodes: a.json(),                      // ChargeCodeDef[]
      rateConTerms: a.string(),                   // default rate-con terms

      // ── Shipment / Order / Load org defaults (Step B) ──────────────────────
      shipmentPrefix: a.string(),                 // 'S' → S000001
      // Counter behind the shipment number. Incremented with an atomic ADD so two
      // dispatchers building loads at the same second cannot land on one number.
      nextShipmentNumber: a.integer(),
      // Aljex-exit Phase 0. DERIVED (default/absent) = `<prefix><n>-1`; NUMERIC = the plain
      // number. Flipped only by IMPORT_SEED_COUNTER / saveShipmentSettings.
      proScheme: a.enum(['DERIVED', 'NUMERIC']),
      // New invoice series (DECIDED-6). `nextInvoiceNumber` is set to start - 1 in the same
      // conditional write; `maxImportedInvoiceNumber` is written by the import's FINALIZE.
      invoiceSeriesStart: a.integer(),
      invoiceSeriesStartedAt: a.datetime(),
      maxImportedInvoiceNumber: a.integer(),
      cancelDeleteAdminOnly: a.boolean(),         // cancel/delete restricted to owner/ADMIN
      arUnbilledStage: a.string(),                // label for the UNBILLED AR stage
      apInReviewStage: a.string(),                // label for the IN_REVIEW AP stage
      defaultMode: a.enum([
        'FTL', 'PTL', 'BULK', 'DRAYAGE', 'INTERMODAL', 'RLTL', 'LTL', 'AIR', 'OCEAN', 'RAIL',
      ]),

      // ── Carrier booking org defaults (Step C) ─────────────────────────────
      allowedCarrierStatuses:  a.string().array(),  // defaults to ['ACTIVE']
      requireCarrierApproval:  a.boolean(),         // non-admin creates land on PENDING
      requiredCarrierDocs:     a.string().array(),  // ['COI_CARGO','COI_AUTO','W9','CARRIER_AGREEMENT']
      bookingRequiredFields:   a.string().array(),  // COMMODITY | DESCRIPTION | VALUE | WEIGHT
      defaultCarrierTermsDays: a.integer(),
      // QuickPayTier[] — [{ days, feeBps }], longest wait first and never more
      // expensive than a shorter one. Validated on save, not here.
      quickPayTiers:           a.json(),
      rateConExpiryHours:      a.integer(),         // how long a signing link lives (48)
      rateConRequiredFields:   a.string().array(),  // what the carrier must type to sign
      insuranceWarnDays:       a.integer(),         // expiring-soon window (30)

      // ── Tracking & check calls org defaults (Step D) ──────────────────────
      checkCallDefaultIntervalHours: a.integer(),   // 4
      checkCallGraceMinutes:         a.integer(),   // 15 — DUE becomes OVERDUE after this
      checkCallNotifyChannel:        a.enum(['IN_APP', 'SLACK', 'BOTH']),
      checkCallSlackChannelId:       a.string(),
      trackingLinkExpiryHours:       a.integer(),   // 72, counted from the last delivery appointment
      customerLinkExpiryDays:        a.integer(),   // 14
      customerLinkShowsCarrier:      a.boolean(),   // false
      customerLinkShowsPosition:     a.boolean(),   // true
      checkCallSkipWhenDriverActive: a.boolean(),   // false — no cadence text while the driver's link/app/ELD updates on time
      // Settings > Progress steps: { <revDivision code>: { CARRIER | LOCAL_DRIVER | OWNER_OPERATOR: [{ key, label, enabled }] } }. Null = built-in defaults. Validated by src/lib/progressSteps.ts.
      progressSteps:                 a.json(),
      // Dispatch > Empty trucks: what one idle truck-day is worth, cents. Null/unset = no dollar figure is shown (nothing is guessed).
      emptyTruckDailyValueCents:     a.integer(),
      // Settings > Cost to run: services with no billing API, as fixed monthly costs.
      // [{ id, label, category, monthlyCents, startMonth?, endMonth?, note? }]. Admin write via SAVE_SETTINGS.
      costManualEntries:             a.json(),
      // { mode: 'CUSTOMER_REP' | 'FIXED', name?, email?, phone? } — whose details
      // the public customer page prints as "who to call".
      trackingContact:               a.json(),
      trackingSmsTemplate:           a.string(),    // must contain {url}

      // ── Documents & delivery org defaults (Step E) ────────────────────────
      milestoneNoticesEnabled:  a.boolean(),      // true; a customer still has to opt in
      podRequestEnabled:        a.boolean(),      // true — ask the carrier on delivery
      requiredCarrierUploadTypes: a.string().array(), // ['POD','CARRIER_INVOICE']
      uploadLinkExpiryDays:     a.integer(),      // 30, counted from delivery
      milestoneEmailTemplate:   a.string(),       // must contain {url}
      podRequestEmailTemplate:  a.string(),       // must contain {url}
      bolTerms:                 a.string(),       // printed on every generated BOL
      documentDeleteAdminOnly:  a.boolean(),      // true — voiding a document is an admin act

      // ── AR: invoicing & payments org defaults (Step F) ────────────────
      // Taken with an atomic ADD, exactly like nextShipmentNumber: a failed
      // generation skips a number rather than handing the same one out twice.
      nextInvoiceNumber:        a.integer(),
      invoiceTerms:             a.string(),      // printed at the foot of every invoice
      invoiceEmailTemplate:     a.string(),      // must contain {number}
      invoiceAttachTypes:       a.string().array(),  // ['POD','BOL'] on top of the customer's required docs
      factorRemitTo:            a.json(),        // { name, address, email, noticeText }
      // One remittance e-mail per factoring company, keyed by the factor's normalized name:
      // { [key]: { name, email, updatedAt, updatedBy } }. See src/lib/factorRemit.ts.
      factorRemitEmails:        a.json(),
      // The Calendar's Capacity board (trucks to fill): { cards: CapacityCard[] }. Written only by tms-directory-actions CAPACITY_BOARD
      // with a compare-and-swap; read by the page. See src/lib/capacityBoard.ts.
      capacityBoard:            a.json(),
      factorFeeBps:             a.integer(),     // OTR's fee on a factored invoice, basis points; unset = 200 (2%)
      payAcceptAsEntered:       a.boolean(),     // receive payments as entered (close short pays, accept overpays); unset = on
      payDiffAutoAcceptCents:   a.integer(),     // a payment short/over by this many cents or less is accepted as paid in full; unset/0 = never
      arPostingAdminOnly:       a.boolean(),     // true — void/payment/credit/write-off/reversal
      invoiceBatchEmail:        a.enum(['PER_INVOICE', 'PER_BILL_TO']),

      // ── AP: carrier bills & payments org defaults (Step G) ────────────
      apApprovalAdminOnly:      a.boolean(),     // true — only owner/ADMIN approve a bill
      apPostingAdminOnly:       a.boolean(),     // true — payment/credit/reversal/void
      apRequireSignedRateCon:   a.boolean(),     // true — unsigned blocks approval
      remittanceEmailTemplate:  a.string(),      // must contain {reference}
      remittanceCcEmails:       a.string().array(), // copied on every remittance e-mail; unset = billing@bcatcorp.com, [] = nobody
      apBillDocsRequired:       a.string().array(), // defaults to requiredCarrierUploadTypes

      // ── Quotes & rates org defaults (Step H) ──────────────────────────────
      hoursToQuote:             a.integer(),     // 24 — how long a customer quote lives
      offerExpiryHours:         a.integer(),     // 24, capped at the first pickup appointment
      quoteNumberFormat:        a.string(),      // 'Q{n:6}' → Q000012
      // Counter behind the quote number. Taken with an atomic ADD, exactly like
      // nextShipmentNumber: a failed save skips a number, never repeats one.
      nextQuoteNumber:          a.integer(),
      quoteEmailTemplate:       a.string(),      // must contain {link}
      counterEmailTemplate:     a.string(),      // must contain {link}
      offerRequestEmailTemplate: a.string(),     // must contain {link}
      quoteTermsText:           a.string(),      // printed on every public quote page
      quoteBelowMinMarginAdminOnly: a.boolean(), // true — only owner/ADMIN send under the floor
      quoteOffersCarrierSeesBookNow: a.boolean(), // true — the offer link may show a book-now rate

      // ── Roles, teams, commissions (Step I) ───────────────────────────────
      // Team[] — [{ key, name, memberIds[], senderAddresses{...}, showContactOnTracking, active }].
      // Configuration an admin edits, a handful of rows: JSON on the singleton, not a table.
      teams:                    a.json(),
      limitCustomerRepView:     a.boolean(),     // false — a board filter, never a read boundary
      limitCarrierRepView:      a.boolean(),     // false — same
      commissionsEnabled:       a.boolean(),     // false — nothing is computed until this is on
      commissionTrigger:        a.enum(['GENERATE_INVOICE', 'INVOICE_PAID']),
      commissionPlans:          a.json(),        // CommissionPlan[] — validated on save
      commissionPaySchedule:    a.json(),        // { frequency, payDay, daysUntilPay }
      commissionApprovalAdminOnly: a.boolean(),  // false — managers approve
      commissionPayAdminOnly:   a.boolean(),     // true — only owner/ADMIN pay a period

      // ── Integrations (Step J) ──────────────────────────────────────────────
      // The shared tracking toggles row J asks for. Stored and shown now; read by
      // nothing until a carrier-tracking provider is live (TMS_DESIGN §4.16).
      trackByDefault:           a.boolean(),     // true
      autoStatusFromGeofence:   a.boolean(),     // false
      trackingIntervalMin:      a.integer(),     // 30
      trackingDurationHours:    a.integer(),     // 72
      // [{ zip, city, state }] — a ZIP whose carrier-facing city differs from the
      // postal one, applied when a lane key is built.
      postalCodeAliases:        a.json(),
      hubspotPortalId:          a.string(),
      // Slack channel health changes are posted to. Stored by J, used by K.
      integrationsNotifyChannel: a.string(),

      // ── Workflows & AI agents (Step K) ────────────────────────────────────
      // { general: Memory, dailyRunCap, QUOTE|TENDER|AP|CAPACITY: AgentSettings }
      // Human-edited; the agent reads it and never writes it.
      aiAgents:                 a.json(),

      // ── My Brokerage (Step L) ─────────────────────────────────────────────
      // Branding
      brandLogoSquareKey:    a.string(),   // S3 key under brand/
      brandLogoWideKey:      a.string(),   // S3 key under brand/
      brandLogoDocumentKey:  a.string(),   // S3 key under brand/
      brandAccent:           a.string(),   // YELLOW | BLUE | TEAL | RED | PURPLE | ORANGE
      brandTheme:            a.string(),   // DARK | LIGHT | SYSTEM
      brandSenders:          a.json(),     // { shipment?, rateCon?, quoteReply?, customerInvoice?, remittance? }
      emailSignatureTemplate: a.string(),  // HTML/markdown template for outbound e-mail
      whiteLabel:            a.json(),     // { domain, status, records, checkedAt }
      // Customer settings
      customerPortalDefaults: a.json(),    // { ltlQuoting, portalDispatchMode, portalStatusMask[], blockedLtlCarrierIds[], defaultQuoteNotes }
      customerTags:          a.json(),     // [{ key, label, color }]
      // Carrier documents
      rateConTemplate:       a.json(),     // { overrideDefaultTerms, extraTerms[], termsHtml, hideRep, legalPageBreak, requiredDocs[], requiredFields[] }
      carrierAgreementTemplate: a.json(),  // { bodyMarkdown, requiredDocs[], signatureBlock, version, updatedAt, updatedBy }
      // Consolidation
      consolidationRules:    a.json(),     // { rules[], hazmatMode, onHold }
      // Notifications
      notificationSubscriptions: a.json(), // [{ event, channel, audience, enabled }]
      notificationWebhooks:  a.json(),     // [{ id, url, events[], secretRef, secretLast4, active, ... }]
      notificationDefaults:  a.json(),     // { pauseAll, ... }
      // Billing
      paymentTerms:          a.json(),     // [{ key, name, days, description, quickPayFeeBps, apOnly, doNotUse }]

      // ── The demo flow's org defaults (Step P3) ────────────────────────────
      // Ryne, 2026-10-29: target margin 20%, configurable by mode (FTL vs LTL),
      // overridable per customer. Floor falls back to `marginFloorBps` above.
      marginTargetBps:          a.integer(),     // 2000 — the org default for every mode
      marginTargetBpsByMode:    a.json(),        // { FTL: 2000, LTL: 2500, … } — overrides per mode
      quoteAutoReplyDefault:    a.boolean(),     // false — a human presses Send unless a customer says otherwise
      // Ryne: pickup address, delivery address, bill-to, sales rep, revenue division.
      defaultRequiredLoadFields: a.string().array(),
      // { intervalHours: 4, channels: ['SMS','EMAIL'], milestones: [...], escalateAfterMinutes: 30 }
      defaultCheckCallPlan:     a.json(),
      // Step V. { global: AutomationPolicyPatch, divisions: { [code]: { policy?, plan? } } }
      trackingAutomation:       a.json(),
      // The P1 seed's version stamp, so the Demo page can say what it is looking at.
      demoSeedVersion:          a.string(),
      demoSeededAt:             a.datetime(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step J — one row per integration provider, plus one per BCAT API client and
   * one per received webhook event.
   *
   * `id` is the provider key ('DAT'), `api:<clientId>` for an issued API client,
   * or `evt:<PROVIDER>:<eventId>` for a webhook receipt — so a conditional put on
   * `attribute_not_exists(id)` is both the first-list seed and the idempotency
   * guard, and no index is needed: `list` is the only read.
   *
   * No credential value is ever stored here. `credentialRef` is a pointer (the SSM
   * parameter name, or the comma-joined Amplify secret names) and `credentialMask`
   * is `[{ key, last4 }]` — the only part of a secret that leaves SSM.
   *
   * Written only by tmsDirectoryActions, and by trackingApi for an API client's
   * `lastUsedAt` and a webhook receipt. There is no delete: a provider is
   * DISCONNECTED and an API client carries `revokedAt`.
   */
  Integration: a
    .model({
      provider:         a.string().required(),
      kind:             a.enum(['PROVIDER', 'API_CLIENT', 'WEBHOOK_EVENT']),
      category:         a.string(),
      mode:             a.enum(['STUB', 'LIVE']),
      credentialSource: a.enum(['NONE', 'STACK', 'PAGE', 'BRIDGE', 'SCRIPT', 'OWN']),
      credentialRef:    a.string(),            // parameter name or secret names — pointers only
      credentialMask:   a.json(),              // CredentialMaskEntry[] — [{ key, last4 }]
      status:           a.enum(['NOT_CONNECTED', 'CONNECTED', 'DISCONNECTED']),
      health:           a.enum(['UNKNOWN', 'OK', 'INVALID_CREDENTIALS', 'UNABLE_TO_VERIFY']),
      healthReason:     a.string(),
      healthDetail:     a.string(),            // redacted before it is written
      lastCheckAt:      a.datetime(),
      lastOkAt:         a.datetime(),
      lastCheckBy:      a.string(),
      settings:         a.json(),              // the behaviour card, validated against the descriptor
      capabilities:     a.string().array(),
      lastStubAt:       a.datetime(),
      stubCount:        a.integer(),
      connectedAt:      a.datetime(),
      disconnectedAt:   a.datetime(),
      connectedBy:      a.string(),
      disconnectedBy:   a.string(),
      // API clients (kind API_CLIENT). The secret itself is never here: only its
      // SHA-256 hash, which lives in the OPENAPI parameter.
      name:             a.string(),
      scopes:           a.string().array(),
      lastUsedAt:       a.datetime(),
      expiresAt:        a.datetime(),
      revokedAt:        a.datetime(),
      // Inbound webhooks: the receipt row's stamp, and the counter on the provider row.
      lastWebhookAt:    a.datetime(),
      webhookCount:     a.integer(),
      // DynamoDB TTL on a WEBHOOK_EVENT receipt: epoch SECONDS, ≈10 minutes out.
      // `expiresAt` above cannot serve — it is an ISO datetime an API client uses,
      // and TTL only reads a Number. Ten rather than five minutes because a
      // redelivery is accepted anywhere in the ±300 s signature window, so a
      // duplicate of a delivery first accepted at the far edge can land a full
      // window later and must still find its receipt.
      ttlEpoch:         a.integer(),
      events:           a.json(),              // IntegrationEvent[], newest first, capped at 50
      createdBy:        a.string(),
      updatedBy:        a.string(),
      version:          a.integer(),
    })
    // No GSI: ≤ 40 providers and a handful of clients, and `list` is the only read.
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    // `delete` is dropped too — nothing in step J removes an integration row.
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Step AB: per-rep Gmail spot quoter + CRM bones ───────────────────────────
  //
  // Seven additive tables. tms-spot-quoter owns SpotSettings, GmailConnection and
  // SpotRequest; tms-crm-actions owns CrmContact, CrmDomain, CrmActivity and CrmAccount
  // (the spot Lambda also writes the four CRM tables through _shared/crmStore.ts). Both
  // use the DynamoDB SDK directly — no schema-level `allow.resource` grant. The models
  // that carry e-mail (GmailConnection, SpotRequest, CrmActivity) are ADMIN-read only;
  // reps reach them through the Lambdas, which enforce owner / manager visibility.
  // No token or client secret is ever an attribute of any of them.

  // Org knobs for the spot quoter. id='default'.
  SpotSettings: a
    .model({
      enabled:                     a.boolean(),
      retentionDays:               a.integer(),
      dismissedRetentionDays:      a.integer(),
      allowAutoSend:               a.boolean(),
      autoSendDailyCapPerRep:      a.integer(),
      autoSendDailyCapPerCustomer: a.integer(),
      autoSendMinSamples:          a.integer(),
      modelCallsPerRepPerDay:      a.integer(),
      maxMessagesPerRepPerRun:     a.integer(),
      updatedBy:                   a.string(),
      version:                     a.integer(),
      // Step AL: the carrier-sales inbox rides row id='carrier-sales'. Nothing secret in either
      // attribute (hashes only); the AB reader reads only id='default'.
      carrierInbox:                a.json(),
      carrierInboxState:           a.json(),
    })
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // One row per rep who connected (or simulated) a mailbox. `id` is UserProfile.id.
  // Metadata only: the refresh token lives in SSM under /bcat/gmail/<poolId>/users/<id>.
  GmailConnection: a
    .model({
      userEmail:          a.string().required(),
      mode:               a.enum(['GOOGLE', 'SIMULATED']),
      status:             a.enum(['PENDING', 'CONNECTED', 'PAUSED', 'NEEDS_RECONNECT', 'DISCONNECTED']),
      googleEmail:        a.string(),
      scopes:             a.string().array(),
      connectedAt:        a.datetime(),
      disconnectedAt:     a.datetime(),
      historyId:          a.string(),
      lastPollAt:         a.datetime(),
      lastPollStartedAt:  a.datetime(),
      lastPollOk:         a.boolean(),
      lastPollStats:      a.json(),
      lastError:          a.string(),
      pendingState:       a.string(),
      pendingStateExp:    a.datetime(),
      settings:           a.json(),
      autoSendChangedAt:  a.datetime(),
      autoSendChangedBy:  a.string(),
      modelCallsDay:      a.string(),
      modelCallsToday:    a.integer(),
      autoSendDay:        a.string(),
      autoSendCount:      a.integer(),
      version:            a.integer().required(),
    })
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.groups(['ADMIN']).to(['read'])]),

  // A mail the classifier called a quote request, and nothing else from the mailbox.
  // `id` is `sr:<userId>:<gmailMessageId>` so a conditional put is the idempotency guard.
  // DynamoDB TTL on `ttlEpoch` (epoch SECONDS) enabled in backend.ts.
  SpotRequest: a
    .model({
      userId:          a.string().required(),
      mode:            a.enum(['GOOGLE', 'SIMULATED']),
      gmailMessageId:  a.string().required(),
      gmailThreadId:   a.string().required(),
      receivedAt:      a.datetime().required(),
      fromEmail:       a.string(),
      fromName:        a.string(),
      replyTo:         a.string(),
      subject:         a.string(),
      bodyText:        a.string(),
      attachments:     a.json(),
      status:          a.enum(['NEW', 'NEEDS_INFO', 'DRAFTED', 'AUTO_PENDING', 'SENT', 'WON', 'LOST', 'DISMISSED']),
      classification:  a.json(),
      extraction:      a.json(),
      fieldMeta:       a.json(),
      missingFields:   a.string().array(),
      customerId:      a.string(),
      contactEmail:    a.string(),
      matchHow:        a.enum(['EMAIL', 'DOMAIN', 'NONE', 'AMBIGUOUS']),
      matchCandidates: a.json(),
      suggestion:      a.json(),
      quoteId:         a.string(),
      quoteNumber:     a.string(),
      quoteStatus:     a.string(),
      draftId:         a.string(),
      draftMessageId:  a.string(),
      draftedAt:       a.datetime(),
      sentAt:          a.datetime(),
      sentVia:         a.enum(['REP_GMAIL', 'APP', 'AUTO']),
      autoDecision:    a.json(),
      thread:          a.json(),
      customerReplyAt: a.datetime(),
      replyIntent:     a.string(),
      needsAttention:  a.boolean(),
      shipmentId:      a.string(),
      shipmentNumber:  a.string(),
      dismissedAt:     a.datetime(),
      dismissedBy:     a.string(),
      dismissedReason: a.string(),
      ttlEpoch:        a.integer().required(),
      version:         a.integer().required(),
    })
    .secondaryIndexes((index) => [
      index('userId').sortKeys(['receivedAt']),
      index('gmailThreadId'),
      index('status').sortKeys(['receivedAt']),
    ])
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.groups(['ADMIN']).to(['read'])]),

  // Step AG: an invoice / credit-memo e-mail the AP-inbox classifier found, and nothing else
  // from the mailbox. `id` is `apin:<gmailMessageId>` (`apin:sim:<id>` for the simulated inbox), so
  // a conditional put is the idempotency guard. DynamoDB TTL on `ttlEpoch` (epoch SECONDS)
  // enabled in backend.ts. Written only by tms-ap-inbox; clients read.
  ApInboxItem: a
    .model({
      messageId:      a.string().required(),
      threadId:       a.string(),
      mailbox:        a.string(),
      mode:           a.enum(['GOOGLE', 'SIMULATED']),
      receivedAt:     a.datetime().required(),
      fromEmail:      a.string(),
      fromName:       a.string(),
      subject:        a.string(),
      kind:           a.enum(['INVOICE', 'CREDIT_MEMO']),
      status:         a.enum(['NEEDS_REVIEW', 'APPLIED', 'LINKED', 'CREATED', 'DISMISSED']),
      reviewReason:   a.string(),
      extraction:     a.json(),
      match:          a.json(),
      target:         a.json(),
      applied:        a.json(),
      attachments:    a.json(),
      sourceUrl:      a.string(),
      runId:          a.string(),
      resolvedAt:     a.datetime(),
      resolvedBy:     a.string(),
      dismissReason:  a.string(),
      ttlEpoch:       a.integer(),
      version:        a.integer().required(),
    })
    .secondaryIndexes((index) => [index('status').sortKeys(['receivedAt'])])
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // One person at a customer. `id` is the lower-case e-mail address.
  CrmContact: a
    .model({
      customerId: a.string(),
      name:       a.string(),
      title:      a.string(),
      phone:      a.string(),
      ownerId:    a.string(),
      source:     a.enum(['MANUAL', 'SPOT_REQUEST', 'BACKFILL', 'CUSTOMER_JSON']),
      status:     a.enum(['ACTIVE', 'ARCHIVED']),
      createdBy:  a.string(),
      updatedBy:  a.string(),
      version:    a.integer(),
    })
    .secondaryIndexes((index) => [index('customerId')])
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Registrable domain -> account. `id` is the domain.
  CrmDomain: a
    .model({
      customerId:          a.string(),
      source:              a.enum(['MANUAL', 'SPOT_REQUEST', 'BACKFILL', 'WEBSITE']),
      conflict:            a.boolean(),
      conflictCustomerIds: a.string().array(),
      claimedBy:           a.string(),
      claimedAt:           a.datetime(),
      version:             a.integer(),
    })
    .secondaryIndexes((index) => [index('customerId')])
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Timeline rows: notes, tasks, calls, texts, e-mail and quote-draft metadata.
  // `id` is `act:<ISO>:<rand6>`.
  CrmActivity: a
    .model({
      customerId:   a.string(),
      contactEmail: a.string(),
      ownerId:      a.string().required(),
      kind:         a.enum(['EMAIL_IN', 'EMAIL_OUT', 'QUOTE_DRAFTED', 'QUOTE_SENT', 'CALL', 'TEXT', 'NOTE', 'TASK']),
      direction:    a.enum(['IN', 'OUT']),
      at:           a.datetime().required(),
      subject:      a.string(),
      summary:      a.string(),
      refs:         a.json(),
      assigneeId:   a.string(),
      dueAt:        a.datetime(),
      doneAt:       a.datetime(),
      doneBy:       a.string(),
      createdBy:    a.string().required(),
      version:      a.integer(),
    })
    .secondaryIndexes((index) => [
      index('customerId').sortKeys(['at']),
      index('ownerId').sortKeys(['at']),
      index('assigneeId').sortKeys(['dueAt']),
    ])
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.groups(['ADMIN']).to(['read'])]),

  // Last touch and next step per account. `id` is Customer.id.
  CrmAccount: a
    .model({
      lastTouchAt:    a.datetime(),
      lastTouchKind:  a.string(),
      lastTouchBy:    a.string(),
      nextStep:       a.string(),
      nextStepDueAt:  a.datetime(),
      nextStepBy:     a.string(),
      openTaskCount:  a.integer(),
      updatedBy:      a.string(),
      version:        a.integer(),
    })
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step L. One row per spreadsheet import job: mapping, validation, dry run,
   * and applied execution.
   *
   * `id` is `imp:<sha20(fileHash)>:<entity>` — a deterministic hash of the
   * uploaded bytes plus the entity, so a conditional put on `id` makes re-running
   * the same file against the same entity a no-op that returns the first job.
   * `fileHash` is the sha256 of the uploaded bytes and serves as the idempotency
   * key together with `entity`.
   *
   * No delete: a job is superseded by a later run, never removed.
   */
  ImportJob: a
    .model({
      id:        a.id(),
      entity:    a.enum([
        'CUSTOMER', 'LOCATION', 'CARRIER', 'CARRIER_FACTOR', 'CHARGE_CODE',
        'PAYMENT_TERM', 'VENDOR_CONTACT',
      ]),
      status:    a.enum(['DRAFT', 'VALIDATED', 'DRY_RUN', 'APPLIED', 'FAILED']),
      fileName:  a.string(),
      fileHash:  a.string(),   // sha256 of uploaded bytes; part of idempotency key
      mapping:   a.json(),     // { sheetHeader: fieldName }
      rowCount:  a.integer(),
      counts:    a.json(),     // { created, updated, skipped, errored }
      errorKey:  a.string(),   // S3 key of per-row error CSV under imports/
      dryRun:    a.boolean(),
      note:      a.string(),
      createdBy: a.string().required(),
      appliedAt: a.datetime(),
      appliedBy: a.string(),
    })
    // No GSI: list by createdAt is a scan of a small table; reads are by id.
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    // `delete` is dropped — an import job is never removed.
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step N1. One row per uploaded Aljex CSV file. Idempotency key is the file
   * hash: `id = aljex:{fileHash}`. Re-running the same file returns the first job.
   */
  AljexImportJob: a
    .model({
      decisions:   a.json(),     // Step AW: reconciliation decisions { OPEN_BALANCE | APPROVED, by, at, reason }
      id:          a.id(),
      // DRY_RUN/APPLIED/FAILED are the pre-Phase-0 members; the rest drive the pipeline.
      status:      a.enum(['DRY_RUN', 'APPLIED', 'FAILED', 'STAGING', 'READY', 'PLANNING', 'PLANNED', 'RUNNING', 'PAUSED', 'CANCELED']),
      kind:        a.enum(['IMPORT', 'MCP_SYNC', 'RECONCILE']),
      phase:       a.string(),
      cursor:      a.json(),     // { phase, entity, chunk, offset }
      heartbeatAt: a.datetime(),
      startedAt:   a.datetime(),
      finishedAt:  a.datetime(),
      stageHash:   a.string(),
      layoutId:    a.string(),
      profileVersion: a.integer(),
      target:      a.enum(['LIVE', 'REHEARSAL']),
      targetTag:   a.string(),
      liveTag:     a.string(),
      options:     a.json(),
      entityCounts: a.json(),    // Partial<Record<AljexEntity, EntityCount>>
      reportPrefix: a.string(),
      error:       a.string(),
      parentJobId: a.string(),
      synthetic:   a.boolean(),
      fileName:    a.string(),
      fileHash:    a.string(),
      mapping:     a.json(),     // legacy: { sheetHeader: fieldName }
      rowCount:    a.integer(),
      counts:      a.json(),     // legacy AljexImportCounts
      errorKey:    a.string(),   // S3 key of per-row error CSV under imports/errors/
      dryRun:      a.boolean(),
      note:        a.string(),
      createdBy:   a.string().required(),
      appliedAt:   a.datetime(),
      appliedBy:   a.string(),
    })
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Aljex-exit Phase 0. The persisted, versioned mapping profile for one export layout
   * (`id` = layoutId). Written by tmsAljexImport only.
   */
  AljexMappingProfile: a
    .model({
      id:          a.id(),
      fingerprint: a.string(),
      headerCount: a.integer(),
      version:     a.integer(),
      profile:     a.json(),
      createdBy:   a.string().required(),
      updatedBy:   a.string().required(),
    })
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Aljex-exit Phase 0. The lossless copy of one imported source row (`aljex:<pro>` /
   * `aljex:memo:<pro>`): every non-empty column keyed `c<index>`. As sensitive as Customer.
   */
  LegacyAljexRow: a
    .model({
      id:           a.id(),
      pro:          a.string().required(),
      kind:         a.enum(['LOAD', 'MEMO_DEBT', 'MEMO_CRED']),
      shipmentId:   a.string(),
      importRunId:  a.string(),
      sourceSha256: a.string(),
      rowNumber:    a.integer(),
      fields:       a.json(),
      importedAt:   a.datetime(),
    })
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Aljex-exit. Settings > Users crosswalk: an Aljex code (Salesrep ID, or a staff code from
   * Created by / Service Rep / Assigned Dispatcher) to a UserProfile. id = `<kind>:<code>`.
   * Written only by tmsShipmentActions (owner/ADMIN); the client reads.
   */
  AljexCodeMap: a
    .model({
      id:               a.id(),
      kind:             a.enum(['SALES_REP', 'STAFF']),
      code:             a.string().required(),
      userId:           a.string(),
      userName:         a.string(),
      lastAppliedAt:    a.datetime(),
      lastAppliedBy:    a.string(),
      lastAppliedCount: a.integer(),
      updatedBy:        a.string(),
    })
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Aljex-exit Phase 0. One nightly / manual S3 export or export-everything CSV job.
   * Written only by tms-data-safety over DynamoDB.
   */
  DataExportJob: a
    .model({
      id:           a.id(),
      kind:         a.string(),     // NIGHTLY | NIGHTLY_CHECK | S3_EXPORT | CSV_ALL | ACCOUNTING
      status:       a.string(),
      scope:        a.string(),
      tables:       a.json(),
      prefix:       a.string(),
      cursor:       a.json(),
      heartbeatAt:  a.datetime(),
      includesPii:  a.boolean(),
      startedBy:    a.string(),
      startedAt:    a.datetime(),
      finishedAt:   a.datetime(),
      error:        a.string(),
    })
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step K. One row per piece of work an AI agent did: an inbound e-mail, a
   * vendor payable, a driver submission, a provider webhook.
   *
   * `id` is `wf:<AGENT>:<sha20(sourceKey)>` — a deterministic hash of the source,
   * not a random ULID, so the conditional put `attribute_not_exists(id)` IS the
   * dedupe. Two bridges handing the same message over (a Slack retry, a Gmail
   * redelivery) collide on the primary key and the second one does no work.
   *
   * `delete` is dropped: a run is DISMISSED or RESOLVED, never removed — it is
   * the audit trail for what the model was shown and what it proposed, and a
   * row linked from a Shipment must outlive the inbox it came from.
   * `subscriptions` are dropped for the TMS_DESIGN §12 reason the Integration
   * model above gives: no client subscribes, and three fewer resolvers keeps a
   * fresh stack create under the CloudFormation resource cap. The trace view
   * polls instead.
   *
   * Three indexes, one per screen:
   *   byAgent        — the AI Agents tab's per-agent list, newest first, and the
   *                    daily-cap count the pipeline takes before any model call.
   *   byShipment     — a shipment's AI Agent tab: the runs that touched this load.
   *   exceptionOpen  — the Errors queue. Sparse on the literal 'OPEN', the
   *                    `Load.checkCallOpen` precedent: the index holds the open
   *                    worklist and nothing else, so the queue never pays for the
   *                    runs that already succeeded.
   */
  WorkflowRun: a
    .model({
      agent:        a.enum(['QUOTE', 'TENDER', 'AP', 'CAPACITY', 'WEBHOOK']),
      inboxRole:    a.string(),
      status:       a.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED']),
      outcome:      a.enum(['PROPOSED', 'APPLIED', 'DISMISSED', 'NOTED', 'UNKNOWN_PARTY', 'IGNORED', 'NO_ACTION']),
      currentStep:  a.string(),
      errorCode:    a.string(),
      error:        a.string(),            // redacted, <= 1 KB
      exceptionOpen: a.string(),           // sparse: literal 'OPEN' while unresolved
      sourceKind:   a.enum(['INTAKE_ITEM', 'VENDOR_PAYABLE', 'DRIVER_SUBMISSION', 'INBOX', 'WEBHOOK']),
      sourceId:     a.string().required(),
      sourceKey:    a.string(),
      provider:     a.string(),
      subject:      a.string(),
      fromEmail:    a.string(),
      fromName:     a.string(),
      fromDomain:   a.string(),
      receivedAt:   a.datetime(),
      bodyPreview:  a.string(),            // <= 500 chars
      partyKind:    a.enum(['CUSTOMER', 'CARRIER', 'VENDOR', 'UNKNOWN']),
      partyId:      a.string(),
      partyName:    a.string(),
      partyMatchHow: a.enum(['EMAIL', 'DOMAIN', 'NAME', 'NONE']),
      partyCandidates: a.json(),           // <= 3 { kind, id, name, how }
      shipmentId:   a.string(),
      shipmentNumber: a.string(),
      quoteId:      a.string(),
      documentIds:  a.string().array(),
      proposalKind: a.enum(['TENDER', 'QUOTE', 'CARRIER_BILL', 'VENDOR_BILL', 'CAPACITY', 'NONE']),
      proposal:     a.json(),
      steps:        a.json(),              // <= 12 WorkflowStep
      documents:    a.json(),              // WorkflowDocumentRef[]
      attempts:     a.integer(),
      lastAttemptAt: a.datetime(),
      startedAt:    a.datetime(),
      endedAt:      a.datetime(),
      durationMs:   a.integer(),
      model:        a.string(),
      modelCalls:   a.integer(),
      inputTokens:  a.integer(),
      outputTokens: a.integer(),
      memoryRevisions: a.json(),           // { org, orgAgent, party, partyAgent }
      feedback:     a.json(),              // <= 20 { at, by, rating, text }
      appliedAt:    a.datetime(),
      appliedBy:    a.string(),
      dismissedAt:  a.datetime(),
      dismissedBy:  a.string(),
      dismissReason: a.string(),
      resolvedAt:   a.datetime(),
      resolvedBy:   a.string(),
      /*
       * The sort key of all three indexes. Amplify reserves `updatedAt` as a system
       * field and refuses it as a sort key, so the agent stamps its own copy on every
       * write — the `Quote.expiresAt` precedent. Newest-first on this is what makes
       * "the last 200 runs" and the exception queue one query apiece.
       */
      runUpdatedAt: a.datetime(),
      createdBy:    a.string().required(),
      updatedBy:    a.string().required(),
      version:      a.integer(),
    })
    .secondaryIndexes((index) => [
      index('agent').sortKeys(['runUpdatedAt']),
      index('shipmentId').sortKeys(['runUpdatedAt']),
      index('exceptionOpen').sortKeys(['runUpdatedAt']),
    ])
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step U. A tender e-mail that arrived at a division's intake address, staged as a
   * partially built load a person reviews before it becomes an Active shipment. It is
   * deliberately NOT a Shipment: every Shipment burns a permanent PRO, and a load nobody
   * has confirmed yet must be able to be dismissed without one. `id` is `il:` + the
   * WorkflowRun id, so the conditional put `attribute_not_exists(id)` makes staging
   * idempotent (one e-mail, one intake). workflow-agent creates rows; tmsShipmentActions
   * edits, promotes and dismisses them. No client write, no subscriptions (TMS_DESIGN
   * §12), and `delete` is dropped: a row is MOVED or DISMISSED, never removed.
   */
  IntakeLoad: a
    .model({
      id:            a.id(),
      status:        a.enum(['OPEN', 'PROMOTING', 'MOVED', 'DISMISSED']),
      divisionCode:  a.string(),             // null = Unrouted
      toAddress:     a.string(),             // the address that matched a division
      toAddresses:   a.string().array(),     // every recipient the bridge reported
      runId:         a.string().required(),
      sourceKey:     a.string(),
      subject:       a.string(),
      fromEmail:     a.string(),
      fromName:      a.string(),
      receivedAt:    a.datetime(),           // sort key of the status index
      bodyText:      a.string(),             // <= 20 000 chars
      attachments:   a.json(),               // [{ name, contentType, size, key }]
      parseState:    a.enum(['PARSED', 'NOT_PARSED', 'FAILED']),
      parseNote:     a.string(),
      format:        a.string(),
      fields:        a.json(),               // IntakeFields — the draft the reviewer edits
      autoFields:    a.json(),               // immutable snapshot of what automation built
      meta:          a.json(),               // per-field { source, confidence }
      confirmed:     a.string().array(),
      missingFields: a.string().array(),
      // Repeat e-mails for the same load roll up here: [{ at, subject, runId }] (Ryne 2026-11-10).
      emailLog:      a.json(),
      // Found when the e-mail arrived: [{ shipmentId, number, customerName, value, source }] — shipments with a PRO that already
      // hold this e-mail's references (src/lib/intakeBuilt.ts). Advice only; nothing is deleted or dismissed because of it.
      alreadyBuilt:  a.json(),
      alreadyBuiltCheckedAt: a.datetime(),
      // Team notes (Ryne 2026-11-12): [{ at, by, text }], newest last; written only by INTAKE_ADD_NOTE.
      notes:         a.json(),
      shipmentId:    a.string(),             // set the moment createShipment returns
      shipmentNumber: a.string(),
      reviewedBy:    a.string(),
      reviewedAt:    a.datetime(),
      lastEditedBy:  a.string(),
      lastEditedAt:  a.datetime(),
      dismissedBy:   a.string(),
      dismissedAt:   a.datetime(),
      dismissReason: a.string(),
      // The Slack message this e-mail arrived as in #intake-ivan / #intake-bcat, found by the intake-thread notifier (Ryne 2026-11-12).
      // Process updates are posted under it; the per-line claims live in an unmodelled `slackPosted` map on the same row.
      slackChannelId: a.string(),
      slackThreadTs:  a.string(),
      createdBy:     a.string().required(),
      updatedBy:     a.string().required(),
      version:       a.integer().required(),  // CAS token for every write
    })
    .secondaryIndexes((index) => [
      index('status').sortKeys(['receivedAt']),
    ])
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Long-running (but synchronous in pieces) location merge job. Lambdas move it through.
  DirectoryMergeJob: a
    .model({
      sourceId:       a.string().required(),
      targetId:       a.string().required(),
      status:         a.enum(['RUNNING', 'COMPLETED', 'FAILED', 'PENDING']),
      processedCount: a.integer().default(0),
      remainingCount: a.integer(),
      error:          a.string(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Shipment / Order / Load (Step B) ───────────────────────────────────────
  // Three records describe one piece of freight: the Shipment is the movement and
  // owns the single customer-facing status, the Order is the sell side (and AR),
  // and the existing Load is the buy side — one row per leg, with LoadCarrier
  // assignment rows, cached LoadFinancials, and LoadCharge line items.
  //
  // Every one of them is written by tmsShipmentActions only: the client reads, and
  // the Lambda owns the transactions that keep the five tables agreeing with each
  // other. Subscriptions are dropped (see TMS_DESIGN §12) — the board polls.

  Shipment: a
    .model({
      // `TmsSettings.shipmentPrefix` + the zero-padded counter, or 'L<aljexId>'
      // for the rows the backfill created from legacy loads.
      number:          a.string().required(),
      status: a.enum([
        'DRAFT', 'TENDER_PENDING', 'TENDER_REJECTED', 'OPEN', 'ON_HOLD',
        'BOOKED', 'PLANNED', 'DISPATCHED', 'LOADING', 'PICKED_UP', 'IN_TRANSIT',
        'RECOVERED', 'ARRIVED_AT_DELIVERY_TERMINAL', 'OUT_FOR_DELIVERY',
        'UNLOADING', 'DELIVERED', 'CANCELED',
      ]),
      // What to go back to when a hold is lifted or a cancel is undone.
      previousStatus:  a.string(),
      statusChangedAt: a.datetime(),
      statusChangedBy: a.string(),
      holdReason:      a.string(),
      cancelReason:    a.string(),
      tenderRejectReason: a.string(),
      // Soft delete: a deleted shipment keeps its row so the number is never reused.
      deletedAt:       a.datetime(),
      deletedBy:       a.string(),
      // Step R cutover. Optional: a shipment may exist with its customer not yet
      // resolved to a record — a legacy entrypoint often has only typed text, and
      // inventing a Customer is worse than saying so. The attribute is OMITTED on
      // such a row (never '' and never NULL, either of which a sparse GSI hash key
      // refuses), so the row is simply absent from the index below. Readiness is
      // derived from this being null, never from status. SET_SHIPMENT_CUSTOMER is
      // the only writer of customer identity.
      customerId:      a.string(),
      customerName:    a.string(),           // booked-name snapshot
      mode: a.enum([
        'FTL', 'PTL', 'BULK', 'DRAYAGE', 'INTERMODAL', 'RLTL', 'LTL', 'AIR', 'OCEAN', 'RAIL',
      ]),
      parentShipmentId: a.string(),          // consolidation parent (unused in B)
      orderIds:        a.string().array(),
      loadIds:         a.string().array(),
      // Mirrors of the first pickup / last delivery across the shipment's loads.
      pickupAppt:      a.string(),
      deliveryAppt:    a.string(),
      pickupMonth:     a.string(),           // 'YYYY-MM'
      originCity:      a.string(),
      destinationCity: a.string(),
      // Lower-cased number · customer · cities · reference values, so the board can
      // answer "find me 12345" without scanning five tables.
      searchKey:       a.string(),
      // Auto shipper (invoice via Square): { payer, vehicle, square:{ ids, status, ... } }. Null on every other shipment.
      carShipping:     a.json(),
      source:          a.enum(['MANUAL', 'TENDER', 'DUPLICATE', 'BACKFILL', 'FACTORING']),
      // ── Tracking & check calls (Step D) ─────────────────────────────────
      // The one ACTIVE CUSTOMER_VIEW TrackingLink for this shipment. Stable
      // across re-sends; Regenerate revokes it and mints a new token.
      customerLinkId:   a.string(),
      customerLinkSentAt: a.datetime(),
      // ── Documents & delivery (Step E) ───────────────────────────────────
      // Stamped when every load of the shipment has delivered.
      deliveredAt:      a.datetime(),
      lastNoticeAt:     a.datetime(),
      lastNoticeStatus: a.string(),

      // ── Revenue ownership, Void and DAT (Step R) ────────────────────────
      // Which business earned this shipment. Resolved through OwnershipRule
      // unless somebody tagged it by hand, and mirrored onto the Load.
      revDivision:     a.string(),   // top-level OwnershipDivision code
      revSubdivision:  a.string(),   // the matched descendant, when deeper
      revTagSource:    a.string(),   // 'HAND' | 'RULE'
      revRuleId:       a.string(),   // the OwnershipRule that resolved it
      revTaggedBy:     a.string(),   // who set a HAND tag; null while the rules decide
      salesRepId:      a.string(),   // Cognito username of the rep who sold it
      trackerId:       a.string(),   // Step V. UserProfile id of the person tracking it (null = unassigned)
      carrierRepId:    a.string(),   // Step I. rep covering the shipment, mirrored onto every load
      carrierTeamKey:  a.string(),   // Step I. team assigned to cover the shipment
      // Step AM. Mirror of the active carrier assignment's ladder rung; null when nobody is assigned.
      carrierAssignmentStatus: a.string(),
      // Ryne, 2026-10-28: Void is the only way a shipment leaves the working
      // set. The row, the PRO, the history and the documents all stay; the
      // number is never reused and the shipment can never be invoiced again.
      voidedAt:        a.datetime(),
      voidedBy:        a.string(),
      voidReason:      a.string(),
      // Aljex-exit Phase 0: imported history. Shipment is client-read-only, so only the
      // import engine writes these. `legacySource` is ALJEX (AR memos are invoice adjustments, never shipments).
      legacyImported:  a.boolean(),
      legacySource:    a.string(),
      importRunId:     a.string(),
      // Step AP: Load Review push. Written by tms-shipment-actions PUSH_TO_LOAD_REVIEW only.
      loadReviewPushedAt: a.datetime(),
      loadReviewPushedBy: a.string(),
      // Ryne 2026-11-16: a person moved the load back to Active; the auto-push to Load Review waits for a manual push.
      loadReviewHeldAt: a.datetime(),
      loadReviewHeldBy: a.string(),
      loadReviewHeldNote: a.string(),
      // Ryne 2026-12-12: an admin waived this load's documents (POD / rate confirmation). Written only by SET_DOCUMENTS_WAIVED.
      docsWaivedAt: a.datetime(),
      docsWaivedBy: a.string(),
      docsWaivedNote: a.string(),
      // Aljex codes kept verbatim so Settings > Users (AljexCodeMap) can map them to people
      // later without a re-import. `salesRepId` stays null until a mapping is applied.
      salesRepCode:    a.string(),
      createdByCode:   a.string(),
      serviceRepCode:  a.string(),
      dispatcherCode:  a.string(),
      osd:             a.boolean(),  // Aljex OSD (over, short, damaged)
      // When the load was posted to the DAT board. Written in step J; the
      // Brokerage dashboard's "posted to DAT" chart reads it from here.
      datPostedAt:     a.datetime(),
      // The WorkflowRun a person applied to create this shipment. Read-only to a
      // client (the `voidedAt` pattern above): CREATE_SHIPMENT writes it, nothing else.
      workflowRunId:   a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      // Step U. The IntakeLoad this shipment was moved from and who reviewed it, when.
      // Read-only to a client (the `workflowRunId` pattern): INTAKE_MOVE_TO_ACTIVE writes them.
      intakeLoadId:     a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      // The intake e-mail's Slack thread, copied from the IntakeLoad row when the shipment is created from it (intake-thread notifier).
      slackChannelId:   a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      slackThreadTs:    a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      intakeReviewedBy: a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      intakeReviewedAt: a.datetime().authorization((allow) => [allow.authenticated().to(['read'])]),

      // ── The demo flow (Step P) ──────────────────────────────────────────
      // P5. A shipment the automation built from an e-mail is BUILDING until every
      // required field the customer asks for is filled; nothing downstream —
      // posting, dispatch, release to billing — accepts one that is still BUILDING.
      buildState:      a.enum(['BUILDING', 'BUILT']),
      missingFields:   a.string().array(),   // the "Needs: …" list, recomputed on every write
      // P6. Which load boards this shipment is live on right now, so the board row
      // can say "Posted" without reading every ShipmentPosting.
      postedBoards:    a.string().array(),
      // P8. The per-shipment e-mail thread opened by the rate confirmation.
      threadKey:       a.string(),           // `tracking+<shipmentId>` local part
      threadOpenedAt:  a.datetime(),
      // P7. Sparse marker: literal 'OPEN' while a carrier offer is waiting on a human.
      carrierOfferOpen: a.string(),
      // P9. A human was asked to look at a POD the app refused twice.
      podFlaggedAt:    a.datetime(),
      podFlagReason:   a.string(),
      // Ryne 2026-11-09: a person editing a shipment holds a 10-minute lock (refreshed while the form is open, released on save and exit).
      // Written only by the LOCK_SHIPMENT / UNLOCK_SHIPMENT actions; clients read it to show the lock icon and the "X is editing" banner.
      editLockUserId:    a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      editLockUserName:  a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      editLockExpiresAt: a.datetime().authorization((allow) => [allow.authenticated().to(['read'])]),
      // P8. The tracking agent raised a flag the Tracking page shows.
      trackingFlaggedAt: a.datetime(),
      trackingFlagReason: a.string(),
      // Needs review (Ryne 2026-11-13): AR/AP should check this shipment; reason shown on both pages,
      // the AP note (carrier detail) on the AP page only. Cleared by tms-finance-actions CLEAR_FINANCE_REVIEW.
      financeReviewAt:     a.datetime(),
      financeReviewReason: a.string(),
      financeReviewApNote: a.string(),
      // Detention flag (Ryne 2026-11-13): { stopType, stopId?, stopLabel?, arrivedAt?, departedAt?, hours?, note?,
      // flaggedAt, flaggedBy } (src/lib/detentionFlag.ts). Written only by tms-shipment-actions SET_DETENTION_FLAG.
      detentionFlag:   a.json(),
      // TONU flag (Ryne 2026-11-16): { note?, amount?, flaggedAt, flaggedBy } (src/lib/tonuFlag.ts). Written only by tms-shipment-actions SET_TONU_FLAG.
      tonuFlag:        a.json(),
      // To-void flag (Ryne 2026-11-18): { reason, note?, flaggedAt, flaggedBy } (src/lib/toVoidFlag.ts). A review marker only: the shipment stays live until it is voided. Written by tms-shipment-actions SET_TO_VOID_FLAG; VOID_SHIPMENT clears it.
      toVoidFlag:      a.json(),
      // Invoice hold (Ryne 2026-12-08): { reason, note?, heldAt, heldBy } (src/lib/invoiceHold.ts). While set the shipment cannot be invoiced, factored or e-mailed. Written by tms-finance-actions SET_INVOICE_HOLD.
      invoiceHold:     a.json(),
      // Step AJ. Per-shipment override { mode?, method?, driverSms? }; null/absent = inherit the customer.
      trackingPrefs:   a.json(),
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
      version:         a.integer(),
    })
    .secondaryIndexes((index) => [
      index('number'),
      index('status').sortKeys(['pickupAppt']),
      index('customerId').sortKeys(['pickupAppt']),
      index('pickupMonth').sortKeys(['pickupAppt']),
    ])
    // Ryne, 2026-10-28: a PRO can never be deleted through any path. The client was
    // already read-only here; dropping the delete resolver means no identity — not
    // even a Lambda's IAM role — can reach `deleteShipment`. Void is the only exit.
    .disableOperations(['subscriptions', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // The sell side of a shipment: what the customer ordered and what they owe.
  Order: a
    .model({
      shipmentId:      a.string().required(),
      // Step R cutover. Optional for the same reason as Shipment.customerId above,
      // and it has to move with it: an Order is written beside every Shipment, and a
      // null in a `String!` field makes AppSync null out the whole row — the order
      // card, the AR worklist and the credit math would lose it entirely.
      customerId:      a.string(),
      customerName:    a.string(),
      customerContactId: a.string(),
      customerRepId:   a.string(),           // Cognito username
      billToId:        a.string(),           // Customer.billToParties[].id
      costCenter:      a.string(),
      mode: a.enum([
        'FTL', 'PTL', 'BULK', 'DRAYAGE', 'INTERMODAL', 'RLTL', 'LTL', 'AIR', 'OCEAN', 'RAIL',
      ]),
      rateType:        a.enum(['SPOT', 'CONTRACT']),
      references:      a.json(),             // OrderReference[]
      equipmentType:   a.string(),
      equipmentLengthFt: a.integer(),
      specialRequirements: a.json(),         // SpecialRequirements
      freight:         a.json(),             // FreightItem[]
      customerNotes:   a.string(),           // travels onto customer paperwork
      internalNotes:   a.string(),           // never leaves the office
      // Cached from LoadCharge CUSTOMER lines by RECALC_CHARGES.
      customerRateCents: a.integer(),
      revenueCents:    a.integer(),
      // Invoicing and payment are never inferred: B writes DOCS_NEEDED, UNBILLED
      // and INVOICE_NOT_NEEDED only. UNPAID is written only by GENERATE_INVOICE and
      // PAID only by RECORD_PAYMENT/WRITE_OFF, both inside tmsFinanceActions (step F).
      // LEGACY (step F) is an Aljex-era order whose invoice went out before this system
      // existed: it is never a worklist row and its credit falls back to the load rule.
      arStatus:        a.enum(['DOCS_NEEDED', 'UNBILLED', 'UNPAID', 'PAID', 'INVOICE_NOT_NEEDED', 'LEGACY']),
      arStatusChangedAt: a.datetime(),
      invoiceId:       a.string(),
      invoiceEarly:    a.boolean(),          // bill before delivery
      readyToInvoiceAt: a.datetime(),
      // ── AR (Step F) ─────────────────────────────────────────────────────
      // Cached from the Invoice so the board, the credit math and the shipment
      // card never have to read the invoice row to colour one cell.
      invoiceNumber:   a.string(),
      invoicedAt:      a.datetime(),
      paidAt:          a.datetime(),
      arBalanceCents:  a.integer(),          // what is still owed on this order
      factoringItemId: a.string(),           // the OTR queue row Send to Factor wrote
      // ── Documents & delivery (Step E) ───────────────────────────────────
      // What the required-document gate decided last time anything changed.
      // `docsMissing: []` means complete; the board's Docs column reads it so
      // the list never has to open five tables to colour one cell.
      docsRequired:    a.string().array(),
      docsMissing:     a.string().array(),
      // Every document type on file for the order (the gate's `present`), so the board's POD / RC cells
      // can say "on file" even when the customer's list does not require that document.
      docsPresent:     a.string().array(),
      // The subset of docsPresent that is only a driver-app page still waiting for review ("Driver sent · review").
      docsPendingReview: a.string().array(),
      docsCheckedAt:   a.datetime(),
      // An admin may invoice over a missing document, with a note, on the record.
      docsOverrideAt:  a.datetime(),
      docsOverrideBy:  a.string(),
      docsOverrideNote: a.string(),
      pickupAppt:      a.string(),           // mirror, sort key of the customer index
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
      version:         a.integer(),
      // ── Quotes & rates (Step H) ──────────────────────────────────────────
      // The quote this order was converted from, and the number it was won at.
      quoteId:         a.string(),
      quoteNumber:     a.string(),
      quoteAmountCents: a.integer(),
      quoteNotes:      a.string(),
    })
    .secondaryIndexes((index) => [
      index('shipmentId'),
      index('customerId').sortKeys(['pickupAppt']),
      // Step F worklists: Docs needed / To invoice / Unpaid are each one query.
      // Sparse by design — an order with no arStatusChangedAt is not a worklist row.
      index('arStatus').sortKeys(['arStatusChangedAt']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Who is pulling one leg. A bounce or a TONU does not erase the row: it is marked
  // and a new ACTIVE row is written, so the history of who dropped a load survives.
  LoadCarrier: a
    .model({
      loadId:          a.string().required(),
      shipmentId:      a.string().required(),
      kind:            a.enum(['OWN_ASSET', 'CARRIER']),
      status:          a.enum(['ACTIVE', 'BOUNCED', 'TONU']),
      removalReason:   a.string(),
      // Whatever the dispatcher typed alongside the reason code (<=250 chars).
      removalNote:     a.string(),
      removedAt:       a.datetime(),
      removedBy:       a.string(),
      sequence:        a.integer(),          // 1-based assignment attempt
      carrierId:       a.string(),           // directory Carrier (step C)
      carrierName:     a.string(),
      carrierMc:       a.string(),
      carrierRepId:    a.string(),
      dispatcherName:  a.string(),
      dispatcherPhone: a.string(),
      dispatcherEmail: a.string(),
      driverId:        a.string(),           // own-fleet Driver.id
      driverName:      a.string(),
      driverPhone:     a.string(),
      driver2Name:     a.string(),
      driver2Phone:    a.string(),
      truckId:         a.string(),
      truckNumber:     a.string(),
      trailerId:       a.string(),
      trailerNumber:   a.string(),
      plates:          a.string(),
      vin:             a.string(),
      sealNumber:      a.string(),
      tripNumber:      a.string(),
      pickupEtaAt:     a.datetime(),
      deliveryEtaAt:   a.datetime(),
      priorDeliveryAt: a.datetime(),
      priorDeliveryNote: a.string(),
      rateConSignedAt: a.datetime(),
      rateConKey:      a.string(),           // S3 key of the signed rate confirmation
      chargesFinalizedAt: a.datetime(),
      // Cached from LoadCharge CARRIER lines by RECALC_CHARGES.
      carrierRateCents: a.integer(),
      costCents:       a.integer(),
      // B writes AWAITING_INVOICE; G moves it the rest of the way. `invoiceId` is
      // the CarrierBill id once one is recorded.
      apStatus:        a.enum(['AWAITING_INVOICE', 'IN_REVIEW', 'TO_BE_PAID', 'PAID']),
      invoiceId:       a.string(),
      // ── AP (Step G) ──────────────────────────────────────────────────────
      // The sparse 'OPEN' marker that makes "every outside-carrier assignment we
      // still owe money on" one query. Carried on CARRIER rows that are ACTIVE or
      // TONU from booking until the bill is PAID, and REMOVEd — never nulled, a
      // NULL in an index key is rejected outright — on PAID and on a BOUNCE.
      apOpen:            a.string(),
      apStatusChangedAt: a.datetime(),
      apBalanceCents:    a.integer(),
      apPaidAt:          a.datetime(),

      // ── Carriers & booking (Step C) ──────────────────────────────────────
      // Quick pay: what we keep for paying early. Cached as both the bps the
      // tier charged and the cents it works out to, so AP, the rate con and
      // the booking screen can never disagree about the number.
      quickPay:          a.boolean(),
      quickPayDays:      a.integer(),
      quickPayFeeBps:    a.integer(),
      quickPayFeeCents:  a.integer(),
      paymentTermsDays:  a.integer(),
      // The rate confirmation the carrier signs. `rateConToken` is the one-time
      // secret in the emailed link, cleared the moment it is used or voided;
      // the public sign API finds the row by scanning for it. There is
      // deliberately no index on it — DynamoDB allows one new GSI per table
      // update, and carrierId below is the one the directory cannot do without.
      rateConStatus: a.enum([
        'NOT_SENT', 'SENT', 'OPENED', 'SIGNED', 'DECLINED', 'VOIDED', 'EXPIRED',
      ]),
      rateConToken:      a.string(),
      rateConSentAt:     a.datetime(),
      rateConSentTo:     a.string(),          // comma-joined recipients
      rateConExpiresAt:  a.datetime(),
      rateConDocumentId: a.string(),          // CarrierDocument holding the PDF
      rateConSignerName: a.string(),
      rateConSignerIp:   a.string(),
      rateConVersion:    a.integer(),         // bumped on every re-send
      bookedAt:          a.datetime(),
      // The eligibility findings whoever booked this carrier acknowledged, kept
      // as the record of what was waived — and appended to when a carrier's
      // status changes underneath a load that is already covered.
      bookingWarnings:   a.string().array(),
      dispatchedAt:      a.datetime(),
      dispatchNote:      a.string(),
      // ── Tracking & check calls (Step D) ─────────────────────────────────
      // The ACTIVE CARRIER_PING TrackingLink texted to this carrier's driver.
      trackingLinkId:    a.string(),
      trackingStartedAt: a.datetime(),
      trackingStoppedAt: a.datetime(),
      // Set once when tracking-automation texted the link by itself (autoTrackingLink.ts):
      // the claim that stops a second automatic send, and how the boards say "sent automatically".
      autoTrackingClaimAt: a.datetime(),
      // When the driver first accepted the tracking link and started sharing location (the link's consentAt, copied here so the boards
      // can show sent / accepted without reading TrackingLink). Written once per sent link by tracking-api.
      trackingAcceptedAt: a.datetime(),
      // ── Multiple carriers per load (AT-plan MC0) ───────────────────────
      // Stop.id values from Load.stops this carrier covers. Absent/empty = all stops.
      legStopIds:        a.string().array(),
      // Optional per-carrier override of Shipment.trackingPrefs (absent = inherit).
      trackingPrefs:     a.json(),
      // ── Documents & delivery (Step E) ───────────────────────────────────
      // The ACTIVE CARRIER_UPLOAD TrackingLink e-mailed to this carrier.
      uploadLinkId:      a.string(),
      podRequestedAt:    a.datetime(),
      // Carrier-scope paperwork still outstanding, cached for step G's AP gate.
      // Nothing in step E blocks a payment with it.
      docsMissing:       a.string().array(),
      ratingStars:       a.integer(),         // 1–5, set once the load delivered
      ratingNote:        a.string(),
      ratedAt:           a.datetime(),
      ratedBy:           a.string(),
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
      // The carrier offer this assignment was booked from (Step H).
      quoteId:         a.string(),
      // ── Assignment ladder (Step AM) ──────────────────────────────────────
      // ASSIGNED_SETUP_PENDING | ASSIGNED_SETUP_COMPLETE | RATE_CON_SENT | RATE_CON_SIGNED |
      // DRIVER_INFO_ENTERED (src/lib/carrierAssignment.ts). `assignmentTimes` is a JSON map status -> ISO.
      assignmentStatus: a.string(),
      assignmentTimes:  a.json(),
    })
    .secondaryIndexes((index) => [
      index('loadId'),
      index('shipmentId'),
      index('carrierId'),
      index('apOpen').sortKeys(['apStatusChangedAt']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Cached totals for one load. `id` IS the load id, so a bundle read is a GetItem
  // and the row can never drift onto a second record for the same load.
  LoadFinancials: a
    .model({
      // The row's `id` IS the load id — set explicitly on write, never generated.
      loadId:          a.string().required(),
      shipmentId:      a.string().required(),
      orderId:         a.string(),
      customerRateCents: a.integer().required(),
      revenueCents:    a.integer().required(),
      carrierRateCents: a.integer().required(),
      costCents:       a.integer().required(),
      profitCents:     a.integer().required(),
      marginBps:       a.integer().required(),
      topSpendCents:   a.integer(),
      targetBuyCents:  a.integer(),
      // Set once the money is committed (step F). RECALC_CHARGES refuses after this.
      frozenAt:        a.datetime(),
      frozenBy:        a.string(),
      updatedBy:       a.string().required(),
      version:         a.integer().required(),
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // One financial line item — MVMNT's FinancialLineItem. CUSTOMER lines sum into the
  // order's revenue, CARRIER lines into the assignment's cost.
  LoadCharge: a
    .model({
      shipmentId:      a.string().required(),
      side:            a.enum(['CUSTOMER', 'CARRIER']),
      orderId:         a.string(),           // CUSTOMER lines
      loadId:          a.string(),
      loadCarrierId:   a.string(),           // CARRIER lines
      code:            a.string().required(),
      label:           a.string(),
      calculatedBy:    a.enum(['FLAT', 'PER_MILE', 'PER_CWT', 'PERCENT']),
      rateCents:       a.integer().required(),
      count:           a.integer().default(1),
      amountCents:     a.integer().required(),
      // LINEHAUL and FSC are the rate: they are what "Customer Rate" and "Carrier
      // Rate" mean, and they are the base a PERCENT line is taken from.
      isRate:          a.boolean().required(),
      release:         a.string(),
      sortOrder:       a.integer().required(),
      note:            a.string(),
      createdBy:       a.string().required(),
    })
    .secondaryIndexes((index) => [index('shipmentId').sortKeys(['sortOrder'])])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── AR: invoicing & payments (Step F) ──────────────────────────────────────
  /*
   * One issued bill for one order.
   *
   * The row's `id` IS the invoice number — put with `attribute_not_exists(id)`, the
   * FactoringItem precedent — so two generations racing on the same counter cannot
   * both land. `lines`, `references`, `billTo` and `remitTo` are a SNAPSHOT taken at
   * issue: the charges may move afterwards (they cannot — generation freezes the
   * load's financials — but the invoice does not care either way). Nothing re-reads
   * them. A mistake is voided and re-issued, never edited.
   *
   * `arOpen` is the sparse marker 'OPEN', carried while ISSUED or PARTIAL and REMOVEd
   * (never nulled — a NULL in an index key is rejected outright) on PAID or VOID, so
   * the open book and the aging report are one query.
   */
  Invoice: a
    .model({
      aljexDueDate:  a.string(),    // Step AW: the Aljex due date (YYYY-MM-DD) kept as a reference when a carried-over invoice is redated (Danisco 120 days)
      aljexTerms:    a.integer(),   // Step AW: the Aljex customer terms days kept as a reference
      number:          a.string().required(),   // same value as `id`
      revision:        a.integer(),             // 1 until revised after sending ('Rev 2' …)
      adjustments:     a.json(),                // InvoiceAdjustment[] — hand credits/debits with reasons
      orderId:         a.string().required(),
      shipmentId:      a.string().required(),
      shipmentNumber:  a.string(),
      customerId:      a.string().required(),
      customerName:    a.string(),
      billToId:        a.string(),
      billTo:          a.json(),                // { name, address, email }
      divisionKey:     a.string(),
      status:          a.enum(['ISSUED', 'PARTIAL', 'PAID', 'VOID']),
      invoiceDate:     a.string().required(),   // YYYY-MM-DD
      issuedAt:        a.datetime().required(),
      issuedBy:        a.string().required(),
      dueAt:           a.string().required(),   // YYYY-MM-DD
      termsDays:       a.integer().required(),
      // The terms text as it was printed. Snapshotted, so re-rendering an old invoice
      // reproduces the bill that was sent rather than today's settings.
      termsText:       a.string(),
      invoiceMonth:    a.string().required(),   // 'YYYY-MM' of invoiceDate
      lines:           a.json(),                // InvoiceLine[] — the order's CUSTOMER charges
      references:      a.json(),                // CUSTOMER|ALL OrderReference[] only
      subtotalCents:   a.integer().required(),
      totalCents:      a.integer().required(),
      paidCents:       a.integer().required(),
      writtenOffCents: a.integer().required(),
      balanceCents:    a.integer().required(),
      arOpen:          a.string(),              // sparse 'OPEN'
      paidAt:          a.datetime(),
      remitTo:         a.json(),                // { name, address, email, noticeText }
      factored:        a.boolean(),
      factoringItemId: a.string(),
      pdfKey:          a.string(),
      pdfSizeBytes:    a.integer(),
      pdfVersion:      a.integer(),
      attachDocumentIds: a.string().array(),
      sentAt:          a.datetime(),
      sentTo:          a.string(),              // comma-joined, like ShipmentNotice.to
      sentCount:       a.integer(),
      pastDueReminderSentAt: a.datetime(),   // last past-due reminder e-mailed (PAST_DUE_REMINDER)
      pastDueReminderSentTo: a.string(),
      markedSentAt:    a.datetime(),
      markedSentBy:    a.string(),
      markedSentNote:  a.string(),
      factorSubmittedAt: a.datetime(),     // first hand-off to OTR; keeps a sent invoice sent when its queue row is reset
      lastNoticeId:    a.string(),
      voidedAt:        a.datetime(),
      voidedBy:        a.string(),
      voidReason:      a.string(),
      note:            a.string(),
      // OTR Solutions offset our payment and told us the customer paid us directly: { flaggedAt, flaggedBy, note }. Internal only,
      // never printed on an invoice or e-mailed; it changes no balance or payment (Ryne 2026-11-27).
      otrOffset:       a.json(),
      // Invoice issued through an outside system: { provider:'SQUARE', invoiceId, orderId, publicUrl }. Null = issued here.
      external:        a.json(),
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
      version:         a.integer().required(),
    })
    .secondaryIndexes((index) => [
      index('customerId').sortKeys(['issuedAt']),
      index('arOpen').sortKeys(['dueAt']),
      index('invoiceMonth').sortKeys(['issuedAt']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Every cash receipt, credit memo, write-off and reversal, with its allocations.
   *
   * One model rather than four tables: each would otherwise need its own customer
   * index, and `unappliedCents` — an overpayment kept as credit, or an unspent credit
   * memo — is the same idea in all of them. A posted row is IMMUTABLE except for
   * `unappliedCents` (spent down by a later payment, with a conditional ADD) and
   * `reversedByPaymentId`. Nothing deletes one: a mistake gets a REVERSAL row.
   */
  ArPayment: a
    .model({
      customerId:      a.string().required(),
      kind:            a.enum(['PAYMENT', 'CREDIT_MEMO', 'WRITE_OFF', 'REVERSAL']),
      // The typed date at noon UTC, so the customer index sorts by the day the money
      // arrived and a timezone cannot slide a receipt into the previous month.
      receivedAt:      a.datetime().required(),
      method:          a.enum(['CHECK', 'ACH', 'WIRE', 'CARD', 'ZELLE', 'FACTOR', 'OTHER']),
      reference:       a.string(),
      amountCents:     a.integer().required(),
      appliedCents:    a.integer().required(),
      unappliedCents:  a.integer().required(),
      applications:    a.json(),                // [{ invoiceId, amountCents }]
      creditApplications: a.json(),             // [{ paymentId, amountCents }]
      // An overpayment accepted as paid in full: the extra is recorded here and never becomes credit.
      overageAcceptedCents: a.integer(),
      overageReason:   a.string(),
      invoiceId:       a.string(),              // WRITE_OFF names its invoice
      reversesPaymentId:   a.string(),
      reversedByPaymentId: a.string(),
      note:            a.string(),
      createdBy:       a.string().required(),
    })
    .secondaryIndexes((index) => [index('customerId').sortKeys(['receivedAt'])])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── AP: carrier bills & payments (Step G) ──────────────────────────────────
  /*
   * One recorded bill for one carrier assignment.
   *
   * The row's `id` is `cb:<loadCarrierId>:<n>` and is put with
   * `attribute_not_exists(id)`, so two Record presses racing cannot both land.
   * `lines`, `remitTo`, the fee and the terms are a SNAPSHOT taken at RECORD_BILL,
   * in the same transaction that stamps `LoadCarrier.chargesFinalizedAt`. Nothing
   * re-reads them; a mistake is voided and re-recorded, never edited.
   *
   * `apOpen` is the sparse marker 'OPEN', carried while IN_REVIEW, TO_BE_PAID or
   * PARTIAL and REMOVEd (never nulled) on PAID or VOID.
   *
   * Own-fleet legs never get a row here: they are paid through driver settlements.
   */
  CarrierBill: a
    .model({
      aljexPayMethod:        a.string(),   // Step AW: Aljex Check/Draft code (C = check, D = direct deposit)
      aljexVendorInvoiceRef: a.string(),   // Step AW: Aljex 'Vend Invoice #' kept as a reference only
      loadCarrierId:   a.string().required(),
      loadId:          a.string().required(),
      shipmentId:      a.string().required(),
      shipmentNumber:  a.string(),
      loadNumber:      a.string(),
      carrierId:       a.string().required(),
      carrierName:     a.string(),
      carrierMc:       a.string(),
      // Who is owed is always the carrier; a FACTOR payee only says where the
      // money goes — and carries no quick-pay fee.
      payeeKind:       a.enum(['CARRIER', 'FACTOR']),
      paymentMethodId: a.string(),
      // { name, factorName, method, accountLast4, payeeEmail, address } — never
      // `bankDetailsKey`: a read of this table can not leak a bank account.
      remitTo:         a.json(),
      divisionKey:     a.string(),
      status:          a.enum(['IN_REVIEW', 'TO_BE_PAID', 'PARTIAL', 'PAID', 'VOID']),
      billNumber:      a.string(),             // the carrier's own invoice number
      billDate:        a.string().required(),  // YYYY-MM-DD
      billMonth:       a.string().required(),  // 'YYYY-MM' of billDate
      recordedAt:      a.datetime().required(),
      recordedBy:      a.string().required(),
      recordedEarly:   a.boolean(),            // recorded before the load delivered
      datesPending:    a.boolean(),            // created at Move to billing; invoice date + due date still to be set on the AP page
      invoiceAmountCents: a.integer(),         // the amount on the carrier's invoice when AP kept the payable and flagged the difference; null when they agree
      selectedForPayment: a.boolean(),         // chosen on the AP Aging tab for the next pay run; cleared on unapprove
      selectedAt:      a.datetime(),
      selectedBy:      a.string(),
      dueAt:           a.string().required(),  // YYYY-MM-DD
      termsDays:       a.integer().required(),
      quickPay:        a.boolean(),
      quickPayDays:    a.integer(),
      quickPayFeeBps:  a.integer(),
      // [{ chargeId, code, label, calculatedBy, rateCents, count, amountCents }]
      lines:           a.json(),
      grossCents:      a.integer().required(), // Σ the assignment's CARRIER lines
      quickPayFeeCents: a.integer().required(),
      netCents:        a.integer().required(), // gross − fee; what we actually pay
      billedCents:     a.integer().required(), // what the carrier's invoice says
      varianceCents:   a.integer().required(), // billed − gross; must be 0 to approve
      paidCents:       a.integer().required(),
      creditedCents:   a.integer().required(),
      balanceCents:    a.integer().required(), // net − paid − credited
      apOpen:          a.string(),             // sparse 'OPEN'
      documentId:      a.string(),             // the accepted CARRIER_INVOICE
      approvedAt:      a.datetime(),
      approvedBy:      a.string(),
      approvalWarnings: a.string().array(),
      docsOverrideAt:  a.datetime(),
      docsOverrideBy:  a.string(),
      docsOverrideNote: a.string(),
      paidAt:          a.datetime(),
      voidedAt:        a.datetime(),
      voidedBy:        a.string(),
      voidReason:      a.string(),
      // Paid outside BCAT Ops and hidden from the Paid tab (see ApPayment.archivedAt); the bill stays PAID.
      archivedAt:      a.datetime(),
      archivedBy:      a.string(),
      archivedReason:  a.string(),
      // Last time this bill went into a Chase ACH file. A mark, not a payment: posting stays a separate step.
      achExportedAt:   a.datetime(),
      achExportedBy:   a.string(),
      achExportId:     a.string(),
      note:            a.string(),
      // Step AG: provenance of an AP-inbox update (only tms-ap-inbox writes these).
      apInboxItemId:   a.string(),
      apInboxSourceUrl: a.string(),
      apInboxAppliedAt: a.datetime(),
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
      version:         a.integer().required(),
    })
    .secondaryIndexes((index) => [
      index('carrierId').sortKeys(['recordedAt']),
      index('apOpen').sortKeys(['dueAt']),
      index('billMonth').sortKeys(['recordedAt']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Every payment sent to a carrier, every AP credit and every reversal, with its
   * allocations — the AP twin of ArPayment, and immutable in the same way: a posted
   * row only ever changes `unappliedCents` (spent down with a conditional ADD) and
   * `reversedByPaymentId`. Nothing deletes one; a mistake gets a REVERSAL row.
   */
  ApPayment: a
    .model({
      carrierId:       a.string().required(),
      payeeKind:       a.enum(['CARRIER', 'FACTOR']),
      kind:            a.enum(['PAYMENT', 'CREDIT_MEMO', 'REVERSAL']),
      // The typed date at noon UTC, so the carrier index sorts by the day the money
      // left and a timezone cannot slide a payment into the previous month.
      paidAt:          a.datetime().required(),
      method:          a.enum(['ACH', 'WIRE', 'CHECK', 'ZELLE', 'VENMO', 'EFT', 'CARD', 'OTHER']),
      reference:       a.string(),
      amountCents:     a.integer().required(),
      appliedCents:    a.integer().required(),
      unappliedCents:  a.integer().required(),
      applications:    a.json(),               // [{ billId, amountCents }]
      creditApplications: a.json(),            // [{ paymentId, amountCents }]
      remitTo:         a.json(),               // snapshot at send
      /**
       * Every attempt, sent or not. `remittanceCount` only counts the ones SES
       * accepted, and the notice log keys on a deterministic id — so numbering the
       * notice by the successes would reuse `remit:<payment>:1` after a refused send
       * and make every later attempt a silent no-op.
       */
      remittanceAttempts: a.integer(),
      loadCarrierId:   a.string(),             // a credit raised against one leg
      reversesPaymentId:   a.string(),
      reversedByPaymentId: a.string(),
      pdfKey:          a.string(),
      pdfVersion:      a.integer(),
      remittanceSentAt: a.datetime(),
      remittanceSentTo: a.string(),            // comma-joined
      remittanceSentCc: a.string(),            // comma-joined; who was copied on that send
      remittanceCount: a.integer(),
      markedSentAt:    a.datetime(),
      markedSentBy:    a.string(),
      markedSentNote:  a.string(),
      // Paid outside BCAT Ops before go-live and hidden from the Paid and Payments views (Ryne 2026-11-18).
      // The bill stays PAID; this row is kept, not deleted, so UNARCHIVE_AP_PAYMENTS can bring it back.
      archivedAt:      a.datetime(),
      archivedBy:      a.string(),
      archivedReason:  a.string(),
      lastNoticeId:    a.string(),
      note:            a.string(),
      createdBy:       a.string().required(),
    })
    .secondaryIndexes((index) => [index('carrierId').sortKeys(['paidAt'])])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Tracking & check calls (Step D) ────────────────────────────────────────
  // One row per thing that happened to a load in transit: a check call somebody
  // logged, a stop the driver app stamped, a ping off the carrier's SMS link, the
  // dispatch itself, an ETA change, an incident. The Tracking tab is this table
  // read newest-first; Motive fixes are NOT copied in here (six an hour per truck
  // would swamp it) — they are merged in memory from TruckLocationHistory.
  //
  // Written by tmsShipmentActions, tmsTrackingActions, load-tracking-projector and
  // the public tracking-api; the client only reads.
  LoadCheckCall: a
    .model({
      loadId:        a.string().required(),
      shipmentId:    a.string().required(),
      loadCarrierId: a.string(),
      stopId:        a.string(),
      // When it happened. `createdAt` is when somebody typed it in.
      at:            a.datetime().required(),
      type: a.enum([
        'DISPATCH', 'LOCATION_UPDATE', 'ARRIVED', 'DEPARTED', 'ETA_UPDATE',
        'INCIDENT', 'NOTE', 'TRACKING_LINK_SENT', 'TRACKING_PING',
      ]),
      source:        a.enum(['MANUAL', 'DRIVER_APP', 'LINK', 'SYSTEM']),
      incidentType: a.enum([
        'ACCIDENT', 'ACTUAL_CLAIM', 'ATTEMPTED_DELIVERY', 'BREAKDOWN', 'DELAY',
        'DELIVERY_NOT_COMPLETED', 'DETENTION', 'FRAUD', 'GENERAL_EXCEPTION', 'LAYOVER',
        'LOAD_LOCK_ALERT', 'OVERAGE_SHORTAGE', 'PICKUP_EXCEPTION', 'POTENTIAL_CLAIM',
        'REFUSED_BY_CONSIGNEE', 'REJECTION', 'SHIPMENT_CANCELLED', 'SHIPMENT_DAMAGED',
        'SHIPMENT_DELAYED', 'SHIPMENT_RECONSIGNED', 'SHIPMENT_RETURNED_TO_SHIPPER',
        'STORAGE_IN_TRANSIT', 'TONU',
      ]),
      // Sparse marker: the literal 'OPEN' only while an incident is unresolved,
      // so the incidentOpen index holds the exceptions queue and nothing else.
      incidentOpen:   a.string(),
      resolvedAt:     a.datetime(),
      resolvedBy:     a.string(),
      resolutionNote: a.string(),
      // Null when the event moved nothing.
      statusBefore:   a.string(),
      statusAfter:    a.string(),
      city:           a.string(),
      state:          a.string(),
      lat:            a.float(),
      lng:            a.float(),
      accuracyM:      a.integer(),
      personName:     a.string(),
      note:           a.string(),
      // The DispatchMessage id when the note was texted to the driver.
      driverMessageId: a.string(),
      // Snapshot of the charge lines this event created: { side, code, amountCents, chargeId }[]
      charges:        a.json(),
      // What this call scheduled next, kept so the timeline reads back honestly.
      nextCheckCallAt:   a.datetime(),
      nextCheckCallNote: a.string(),
      pickupEtaAt:    a.datetime(),
      deliveryEtaAt:  a.datetime(),
      // staff e-mail · `driver:<id>` · `link:<token8>` · `system`
      createdBy:      a.string().required(),
    })
    .secondaryIndexes((index) => [
      index('loadId').sortKeys(['at']),
      index('shipmentId').sortKeys(['at']),
      index('incidentOpen').sortKeys(['at']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // A tokenised public link. The row's `id` IS the token (24 random bytes,
  // base64url) — the public Lambda does a GetItem on it, so there is no token
  // index anywhere and a guess has to hit a 192-bit primary key.
  TrackingLink: a
    .model({
      kind:           a.enum(['CARRIER_PING', 'CUSTOMER_VIEW', 'CARRIER_UPLOAD', 'PROVIDER_TRACK']),
      shipmentId:     a.string().required(),
      shipmentNumber: a.string(),
      customerId:     a.string(),
      customerName:   a.string(),
      url:            a.string(),
      notes:         a.string(),
      loadId:        a.string(),
      loadCarrierId: a.string(),
      status:        a.enum(['ACTIVE', 'REVOKED', 'EXPIRED']),
      expiresAt:     a.datetime().required(),
      sentTo:        a.string(),            // E.164, or comma-joined e-mails
      sentVia:       a.enum(['SMS', 'EMAIL', 'COPY']),
      sentAt:        a.datetime(),
      smsMessageId:  a.string(),
      // Snapshot of who the customer page says to call, taken when the link was minted.
      contactName:   a.string(),
      contactEmail:  a.string(),
      contactPhone:  a.string(),
      showCarrier:   a.boolean(),
      showPosition:  a.boolean(),
      openCount:     a.integer(),
      lastOpenedAt:  a.datetime(),
      // Rate limits, bumped with an atomic ADD by the public Lambda.
      requestCount:  a.integer(),
      pingCount:     a.integer(),
      lastPingAt:        a.datetime(),
      lastPingLat:       a.float(),
      lastPingLng:       a.float(),
      lastPingAccuracyM: a.integer(),
      revokedAt:     a.datetime(),
      revokedBy:     a.string(),
      // ── Documents & delivery (Step E) ───────────────────────────────────
      // A CARRIER_UPLOAD link's budget and what it was minted asking for.
      uploadCount:   a.integer(),
      lastUploadAt:  a.datetime(),
      neededTypes:   a.string().array(),
      // ── Step AO ─────────────────────────────────────────────────────────
      provider:      a.string(),      // PROVIDER_TRACK: registry key, e.g. 'MACROPOINT'
      providerRef:   a.string(),      // PROVIDER_TRACK: the provider's id ('stub:<token8>' while STUB)
      consentAt:     a.datetime(),    // CARRIER_PING: when the driver ticked the consent box (server clock)
      createdBy:     a.string().required(),
    })
    .secondaryIndexes((index) => [index('shipmentId'), index('loadId')])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Documents & delivery (Step E) ──────────────────────────────────────────
  // One typed row per file a shipment has, wherever the bytes live. Staff uploads,
  // carrier-portal uploads and generated PDFs sit under `shipment-docs/{shipmentId}/`;
  // a driver-app POD or a legacy rate con is a POINTER row whose `s3Key` is the key
  // the other store already uses, so nothing is ever copied and the driver app's
  // own records stay the truth about what a driver sent.
  //
  // Written by tmsShipmentActions and the public tracking-api; the client reads.
  // The public role may only ever Put a PENDING CARRIER_PORTAL row — nothing it
  // writes satisfies a requirement until a person accepts it.
  ShipmentDocument: a
    .model({
      shipmentId:    a.string().required(),
      // orderId set → the Customer section; loadCarrierId set → the Carrier
      // section, under that assignment; neither → the Shipment section.
      orderId:       a.string(),
      loadId:        a.string(),
      loadCarrierId: a.string(),
      stopId:        a.string(),
      type: a.enum([
        'BOL', 'POD', 'RATE_CON', 'CUSTOMER_RATE_CON', 'BCAT_RATE_CON', 'LOAD_SUMMARY',
        'LUMPER_RECEIPT', 'WEIGHT_TICKET', 'TEMP_LOG', 'INSPECTION_REPORT',
        'CUSTOMS', 'PACKING_LIST', 'CARRIER_INVOICE', 'INVOICE', 'PHOTO', 'OTHER',
      ]),
      name:          a.string().required(),
      s3Key:         a.string().required(),
      contentType:   a.string().required(),
      sizeBytes:     a.integer().required(),
      // A picture filed as a POD or rate confirmation is kept as the PDF made from it (s3Key); the picture stays here, never shown or sent.
      originalS3Key:       a.string(),
      originalContentType: a.string(),
      // CONVERTED, or FAILED when the picture could not be turned into a PDF (it is still filed and still counts).
      pdfConversion:       a.string(),
      pages:         a.integer(),
      source:        a.enum(['UPLOAD', 'CARRIER_PORTAL', 'GENERATED', 'DRIVER_APP', 'LEGACY']),
      // The DriverSubmissionDoc / Load id a pointer row points at.
      sourceRef:     a.string(),
      // Who may receive this file outside the company. INTERNAL never leaves.
      audience:      a.enum(['CUSTOMER', 'CARRIER', 'ALL', 'INTERNAL']),
      // A regenerated document supersedes its predecessor; the old bytes stay.
      status:        a.enum(['ACTIVE', 'SUPERSEDED', 'VOID']),
      version:       a.integer(),
      supersedesId:  a.string(),
      // Sparse: only CARRIER_PORTAL rows carry PENDING, so the reviewStatus index
      // holds exactly the review worklist and nothing else.
      reviewStatus:  a.enum(['PENDING', 'ACCEPTED', 'REJECTED']),
      reviewedAt:    a.datetime(),
      reviewedBy:    a.string(),
      reviewNote:    a.string(),
      uploadLinkId:  a.string(),
      voidedAt:      a.datetime(),
      voidedBy:      a.string(),
      voidReason:    a.string(),
      // staff e-mail · `link:<token8>` · `driver:<id>` · `migration:<script>`
      uploadedBy:    a.string().required(),
      // When the file was attached. Amplify's own createdAt cannot be a sort key.
      uploadedAt:    a.datetime().required(),
      createdBy:     a.string().required(),
    })
    .secondaryIndexes((index) => [
      index('shipmentId').sortKeys(['uploadedAt']),
      index('reviewStatus').sortKeys(['uploadedAt']),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Every e-mail step E tries to send, with the text it rendered. The row is written
  // BEFORE the send and patched with the outcome, so a send SES refuses is still a
  // readable, copyable artifact rather than a silent nothing. Milestone rows use the
  // deterministic id `ms:<shipmentId>:<milestone>` and the first POD request
  // `pod:<loadCarrierId>`, so a second leg or a stream retry never sends twice.
  ShipmentNotice: a
    .model({
      shipmentId:    a.string().required(),
      loadId:        a.string(),
      loadCarrierId: a.string(),
      kind:          a.enum(['MILESTONE', 'POD_REQUEST', 'DOCUMENTS', 'INVOICE', 'REMITTANCE', 'CARRIER_OFFER']),
      // The CustomerNotification vocabulary; null on POD_REQUEST and DOCUMENTS.
      milestone:     a.string(),
      channel:       a.enum(['EMAIL', 'COPY']),
      to:            a.string().required(),   // comma-joined
      cc:            a.string(),
      subject:       a.string().required(),
      body:          a.string().required(),
      // { documentId, name, sizeBytes }[]
      attachments:   a.json(),
      status:        a.enum(['SENT', 'NOT_SENT', 'FAILED', 'COPY']),
      error:         a.string(),
      messageId:     a.string(),
      sentAt:        a.datetime(),
      trackingLinkId: a.string(),
      // What SES reported after accepting it (ses-delivery-events): DELIVERED | DELAYED | BOUNCED | COMPLAINT | REJECTED.
      deliveryStatus: a.string(),
      deliveredAt:   a.datetime(),
      deliveryError: a.string(),
      // { type, at, recipients[], reason }[]
      deliveryLog:   a.json(),
      createdBy:     a.string().required(),
      // When the send was attempted. Amplify's own createdAt cannot be a sort key.
      at:            a.datetime().required(),
    })
    .secondaryIndexes((index) => [index('shipmentId').sortKeys(['at'])])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Postings, threads and the demo seed (Step P) ───────────────────────────
  /*
   * Step P6 — one row per board a shipment is (or was) posted to.
   *
   * `id` is `post:<shipmentId>:<PROVIDER>`, so posting the same shipment to the
   * same board twice updates one row instead of growing a history of duplicates,
   * and un-posting is a status change rather than a delete — "where has this been
   * offered?" is a question the Postings section has to answer after the fact.
   *
   * `mode` is the Step J adapter's own answer: a STUB posting is labelled STUB
   * everywhere it is shown, because a board id of `stub:…` is not a board id.
   */
  ShipmentPosting: a
    .model({
      shipmentId:    a.string().required(),
      loadId:        a.string(),
      provider:      a.string().required(),      // 'DAT' | 'TRUCKSTOP' | any Step J board key
      status:        a.enum(['POSTED', 'UNPOSTED', 'FAILED']),
      mode:          a.enum(['STUB', 'LIVE']),
      boardPostingId: a.string(),                // the provider's own id, `stub:…` on a stub
      message:       a.string(),                 // the provider's own answer, verbatim
      postedAt:      a.datetime(),
      postedBy:      a.string(),
      unpostedAt:    a.datetime(),
      unpostedBy:    a.string(),
      // The snapshot that was offered — a posting is a statement about a lane at a
      // price, and the lane may move underneath it.
      originCity:    a.string(),
      originState:   a.string(),
      destinationCity:  a.string(),
      destinationState: a.string(),
      pickupAppt:    a.datetime(),
      equipmentType: a.string(),
      lengthFt:      a.integer(),
      weightLbs:     a.integer(),
      rateCents:     a.integer(),                // what we offered to pay
      contactEmail:  a.string(),
      contactPhone:  a.string(),
      note:          a.string(),
      offerCount:    a.integer(),                // carrier answers that quoted this posting
      createdBy:     a.string().required(),
      updatedBy:     a.string().required(),
      version:       a.integer(),
    })
    .secondaryIndexes((index) => [
      index('shipmentId'),
      index('status').sortKeys(['postedAt']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step P8 / N4 — one e-mail or text per row on a shipment's thread.
   *
   * The rate confirmation opens the thread; every later message carries the same
   * `threadKey` (`tracking+<shipmentId>`) so an inbound reply can be matched to a
   * shipment by its reply address alone. `messageId` / `inReplyTo` are the real
   * RFC-5322 headers, so a mail client threads our messages the way it threads
   * anybody's.
   *
   * `channel` carries VOICE deliberately: Ryne's answer defers voice, and the UI
   * shows the leg greyed out rather than pretending it is not part of the plan.
   * Nothing writes a VOICE row today.
   */
  ShipmentMessage: a
    .model({
      shipmentId:  a.string().required(),
      threadKey:   a.string().required(),
      loadId:      a.string(),
      loadCarrierId: a.string(),
      direction:   a.enum(['IN', 'OUT']),
      channel:     a.enum(['EMAIL', 'SMS', 'VOICE']),
      kind:        a.enum([
        'RATE_CON', 'CHECK_CALL', 'CHECK_CALL_REPLY', 'POD_REQUEST', 'POD_REPLY',
        'ESCALATION', 'CARRIER_OFFER', 'QUOTE', 'TENDER', 'NOTE', 'OTHER',
      ]),
      party:       a.enum(['DRIVER', 'DISPATCHER', 'CARRIER', 'CUSTOMER', 'INTERNAL']),
      to:          a.string(),
      from:        a.string(),
      cc:          a.string(),
      subject:     a.string(),
      body:        a.string(),
      // What actually happened. On dev SES is denied and Twilio is unset, so a send
      // lands NOT_SENT with the exact message it would have sent kept in `body`.
      status:      a.enum(['SENT', 'NOT_SENT', 'FAILED', 'RECEIVED']),
      error:       a.string(),
      messageId:   a.string(),
      inReplyTo:   a.string(),
      providerRef: a.string(),                 // Twilio SID / SES message id
      attachments: a.json(),                   // [{ name, contentType, sizeBytes, s3Key }]
      documentIds: a.string().array(),         // ShipmentDocument rows this message produced
      trackingLinkId: a.string(),
      workflowRunId: a.string(),
      // Ryne, 2026-10-29 18:30: the receiver must always be able to tell whether a
      // person or the agent wrote to them, and so must the thread. The signature is
      // appended server-side from these two fields, never typed by the sender.
      authorKind:  a.enum(['AGENT', 'PERSON']),
      authorName:  a.string(),
      at:          a.datetime().required(),
      createdBy:   a.string().required(),
      // Step AL: classified inbound offer (InboundOfferRecord); ttlEpoch only on UNMATCHED rows.
      offer:       a.json(),
      ttlEpoch:    a.integer(),
    })
    .secondaryIndexes((index) => [
      index('shipmentId').sortKeys(['at']),
      index('threadKey').sortKeys(['at']),
      index('messageId'),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step P1/P11 — the demo seed's own index.
   *
   * `id` is `demo:<kind>:<key>`, which is how the seed stays idempotent without
   * inventing ids for records the normal actions mint: the seed asks this table
   * what it already made before it makes anything. Reset reads the same rows to
   * find exactly what it owns, so a reset can never touch a record a person made.
   *
   * Dev only. The seed refuses to run against a production table suffix and the
   * reset action refuses unless the stack is the dev stack.
   */
  DemoRecord: a
    .model({
      kind:        a.string().required(),    // 'SHIPMENT' | 'CUSTOMER' | 'CARRIER' | 'QUOTE' | 'USER' | …
      demoKey:     a.string().required(),    // the seed's stable name for this record
      recordId:    a.string().required(),    // the real row's id
      seedVersion: a.string().required(),
      step:        a.string(),               // which demo step opens on it ('P4', 'P9', …)
      label:       a.string(),               // what the Demo page calls it
      detail:      a.json(),
      createdBy:   a.string().required(),
    })
    .secondaryIndexes((index) => [index('kind').sortKeys(['demoKey'])])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Quotes & rates (Step H) ────────────────────────────────────────────────
  /*
   * One priced thing, on either side of the deal: `side` SELL is a customer
   * quote, BUY is an offer out to a carrier. Both walk the same ten-rung ladder,
   * so the board, the expiry sweep and the public link are written once.
   *
   * The row's `id` IS the quote number ('Q000012'), minted from
   * `TmsSettings.nextQuoteNumber` and put with `attribute_not_exists(id)`: a
   * staff URL carries no secret and a lookup by number is a GetItem.
   *
   * `linkToken` is the public secret behind /q/<token> — 32 base64url
   * characters, sparse and indexed, rotated every round and REMOVEd the moment
   * the other side answers, so a spent link can never be replayed.
   *
   * `quoteOpen` is the sparse marker 'OPEN', carried from DRAFT through
   * RECEIVED_COUNTER and REMOVEd — never nulled, a NULL in an index key is
   * rejected outright — on WON, LOST, PASS or CANCELED.
   *
   * `stops`, `references` and `lines` are a SNAPSHOT of what we said at the
   * time: converting a quote copies them onto the shipment, never the reverse.
   *
   * The enums below cannot carry .required() — Amplify Gen 2 enum fields take
   * no modifiers. tmsShipmentActions demands them.
   */
  Quote: a
    .model({
      side:   a.enum(['SELL', 'BUY']),
      status: a.enum([
        'DRAFT', 'REQUESTED', 'QUOTED', 'SENT_COUNTER', 'RECEIVED_REPLY',
        'RECEIVED_COUNTER', 'WON', 'LOST', 'PASS', 'CANCELED',
      ]),
      // A sell quote and its duplicates, or one request round across carriers.
      groupId:         a.string(),
      quoteDate:       a.string().required(),   // YYYY-MM-DD
      quoteMonth:      a.string().required(),   // 'YYYY-MM' of quoteDate
      customerId:      a.string(),
      customerName:    a.string(),
      contactName:     a.string(),
      contactEmail:    a.string(),
      customerRepId:   a.string(),              // Cognito username
      carrierId:       a.string(),              // BUY only
      carrierName:     a.string(),
      carrierMc:       a.string(),
      carrierEmail:    a.string(),
      shipmentId:      a.string(),              // written at conversion
      shipmentNumber:  a.string(),
      orderId:         a.string(),
      loadId:          a.string(),              // BUY: the leg being covered
      loadNumber:      a.string(),
      divisionKey:     a.string(),
      mode: a.enum([
        'FTL', 'PTL', 'BULK', 'DRAYAGE', 'INTERMODAL', 'RLTL', 'LTL', 'AIR', 'OCEAN', 'RAIL',
      ]),
      rateType:        a.enum(['SPOT', 'CONTRACT']),
      equipmentType:   a.string(),
      equipmentLengthFt: a.integer(),
      stops:           a.json(),                // Stop[] — the Load.stops shape
      laneKey:         a.string(),              // 'CHICAGO|IL>DANVILLE|IL'
      laneKey3:        a.string(),              // '606>618'
      pickupAppt:      a.datetime(),
      deliveryAppt:    a.datetime(),
      commodity:       a.string(),
      weightLbs:       a.integer(),
      miles:           a.integer(),
      references:      a.json(),                // OrderReference[]
      // SELL: the CUSTOMER lines. BUY: the one CARRIER rate line.
      lines:           a.json(),                // LoadChargeInput[]
      // SELL: Σ lines = revenue. BUY: the carrier's number.
      amountCents:     a.integer().required(),
      customerRateCents: a.integer(),
      targetBuyCents:  a.integer(),
      topSpendCents:   a.integer(),
      marginBps:       a.integer(),
      // BUY only: the number a carrier may accept outright on the link.
      bookNowRateCents: a.integer(),
      counterCents:    a.integer(),
      counterBy:       a.enum(['US', 'THEM']),
      rounds:          a.integer().required(),  // how many numbers have crossed
      expiresAt:       a.datetime(),
      // The current round's public secret. Sparse and indexed; gone once spent.
      linkToken:       a.string(),
      linkVersion:     a.integer(),             // bumped on every rotation
      requestCount:    a.integer(),             // public reads, rate-limited
      sentAt:          a.datetime(),
      sentTo:          a.string(),              // comma-joined recipients
      sendCount:       a.integer(),
      lastSendStatus:  a.enum(['SENT', 'NOT_SENT']),
      respondedAt:     a.datetime(),
      response:        a.enum(['ACCEPTED', 'COUNTERED', 'DECLINED', 'PASSED']),
      responderName:   a.string(),
      responderEmail:  a.string(),
      responderIp:     a.string(),
      acceptedVia:     a.enum(['LINK', 'PHONE', 'EMAIL']),
      lostReason: a.enum([
        'EXPIRED', 'NO_RESPONSE', 'TOO_HIGH', 'TOO_SLOW', 'TRUCK_NOT_AVAILABLE',
        'WITHDRAWN', 'OTHER', 'NO_REASON',
      ]),
      lostNote:        a.string(),
      wonAt:           a.datetime(),
      closedAt:        a.datetime(),
      duplicatedFromId: a.string(),
      // What pricing complained about when the number was last saved.
      pricingWarnings: a.string().array(),
      // Sparse 'OPEN' from DRAFT through RECEIVED_COUNTER; REMOVEd when it closes.
      quoteOpen:       a.string(),
      customerMessage: a.string(),              // travels onto the public page
      internalNotes:   a.string(),              // never leaves the office
      events:          a.json(),                // QuoteEvent[] — the thread
      // The WorkflowRun a person applied to create this quote. Read-only to a
      // client (the `voidedAt` pattern): SAVE_QUOTE writes it, nothing else.
      workflowRunId:   a.string().authorization((allow) => [allow.authenticated().to(['read'])]),

      // ── Step P4: what the market said, and whether it was real ────────────
      // The DAT RateView answer the sell rate was built from. `marketStub` is true
      // when the adapter ran in stub mode, and the quote says so wherever it shows
      // the number — a stub price must never read like a quoted one.
      marketRateCents: a.integer(),
      marketSource:    a.string(),              // 'DAT_RATEVIEW' | 'LANE_HISTORY' | 'MANUAL'
      marketStub:      a.boolean(),
      marketAt:        a.datetime(),
      marketDetail:    a.json(),                // { low, high, average, fuel, days, reports }
      marginTargetBps: a.integer(),             // the margin the sell rate was built with
      autoReplied:     a.boolean(),             // true when the agent sent it without a human

      // ── Step P7: a carrier's answer to a posting ──────────────────────────
      // A BUY-side quote that came in from a posting rather than from our asking.
      // PHONE exists in the model and in the UI as a manually-logged call today;
      // it is what the deferred voice agent will write later.
      offerSource:       a.enum(['EMAIL', 'PHONE', 'BOARD', 'MANUAL']),
      offerContactName:  a.string(),
      offerContactPhone: a.string(),
      offerAvailableAt:  a.datetime(),
      offerPostingId:    a.string(),            // the ShipmentPosting it answered
      offerMessageRef:   a.string(),            // the ShipmentMessage / e-mail it came from

      // ── Step AB: the spot request this quote answers ─────────────────────
      // `sr:<userId>:<gmailMessageId>`; set once by SAVE_QUOTE, never changed.
      spotRequestId:     a.string(),
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
      version:         a.integer().required(),
    })
    .secondaryIndexes((index) => [
      index('customerId').sortKeys(['quoteDate']),
      index('loadId').sortKeys(['quoteDate']),
      // Sparse by design: the open board and the expiry sweep are one query each.
      index('quoteOpen').sortKeys(['expiresAt']),
      index('quoteMonth').sortKeys(['quoteDate']),
      // The public link's only door in — a GetItem is impossible, the token is
      // not the key, and a Scan from a public Lambda is out of the question.
      index('linkToken'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * One delivered load, priced, keyed by lane: the whole of what the Historical
   * Rates panel reads when somebody asks "what has this lane paid before?".
   *
   * The row's `id` is `lrs:<loadId>`, so a re-price overwrites the sample rather
   * than doubling the lane's history. A load canceled or TONU'd after the sample
   * was taken is marked `excluded` and kept — the record of what happened stays,
   * the statistics simply stop counting it.
   */
  LaneRateSample: a
    .model({
      laneKey:         a.string().required(),   // 'CHICAGO|IL>DANVILLE|IL'
      laneKey3:        a.string(),              // '606>618'
      date:            a.string().required(),   // YYYY-MM-DD the load delivered
      loadId:          a.string().required(),
      shipmentId:      a.string().required(),
      shipmentNumber:  a.string(),
      orderId:         a.string(),
      customerId:      a.string(),
      customerName:    a.string(),
      carrierId:       a.string(),
      carrierName:     a.string(),
      assignmentKind:  a.enum(['OWN_ASSET', 'CARRIER']),
      divisionKey:     a.string(),
      mode: a.enum([
        'FTL', 'PTL', 'BULK', 'DRAYAGE', 'INTERMODAL', 'RLTL', 'LTL', 'AIR', 'OCEAN', 'RAIL',
      ]),
      rateType:        a.enum(['SPOT', 'CONTRACT']),
      equipmentType:   a.string(),
      miles:           a.integer(),
      customerRateCents: a.integer(),
      revenueCents:    a.integer(),
      carrierRateCents: a.integer(),
      costCents:       a.integer(),
      profitCents:     a.integer(),
      marginBps:       a.integer(),
      loadStatus:      a.string(),
      // Canceled or TONU'd after the sample was taken: kept, never counted.
      excluded:        a.boolean(),
      // Where the sample came from: a live load, the backfill, or a legacy load.
      source:          a.enum(['LOAD', 'BACKFILL', 'LEGACY_LOAD']),
      sampledAt:       a.datetime().required(),
      version:         a.integer().required(),

      // ── Reporting fact fields (Step I) ───────────────────────────────────
      // This row already is one delivered, priced load; the classic dashboard
      // reads it by month instead of scanning Load + LoadFinancials.
      sampleMonth:     a.string(),              // 'YYYY-MM' of `date`
      customerRepId:   a.string(),              // Order.customerRepId
      carrierRepId:    a.string(),              // LoadCarrier.carrierRepId ?? Load.carrierRepId
      teamKey:         a.string(),              // the customer's team at sample time
      invoiceId:       a.string(),
      invoiceMonth:    a.string(),              // 'YYYY-MM' of Order.invoicedAt

      // ── Brokerage dashboard facts (Step R) ───────────────────────────────
      // Grouping by business, and the tracking / POD-timing history the
      // Brokerage dashboard charts, all written by the sample refresh so no
      // chart has to scan Load, LoadCheckCall and ShipmentDocument per month.
      revDivision:     a.string(),              // Shipment.revDivision at sample time
      revSubdivision:  a.string(),
      salesRepId:      a.string(),
      deliveredAt:     a.datetime(),            // Load.deliveredAt
      podReceivedAt:   a.datetime(),            // the POD document's createdAt
      trackingProvider: a.string(),             // how this load was tracked
      firstPingAt:     a.datetime(),            // first position report of any kind
      datPostedAt:     a.datetime(),
      checkCallsDue:   a.integer(),             // check calls the schedule asked for
      checkCallsMet:   a.integer(),             // how many actually landed on time
    })
    .secondaryIndexes((index) => [
      index('laneKey').sortKeys(['date']),
      index('laneKey3').sortKeys(['date']),
      // The reporting read: every delivered load in a month, newest first.
      index('sampleMonth').sortKeys(['date']),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * Step AF. Pre-aggregated dashboard figures: one row per calendar month
   * ('M:YYYY-MM'), one legacy-KPI row per month ('LG:YYYY-MM') and one live row for
   * open AR/AP ('L:CURRENT'), plus the Lambda's own dirty markers ('D:<rowId>') and
   * leases ('K:<rowId>'). ~100 rows, read by id, so no secondary index. Only the
   * tms-dashboard-rollup Lambda writes (SDK, IAM); clients read.
   */
  DashboardRollup: a
    .model({
      id:            a.id(),                 // 'M:2026-11' | 'LG:2026-11' | 'L:CURRENT' | 'D:<rowId>' | 'K:<rowId>' | 'DASH:<uuid>' | 'DASH:INDEX' (Step AI dashboard specs; never rollup data)
      kind:          a.string().required(),  // 'M' | 'LG' | 'L' | 'D' | 'K'
      periodKey:     a.string().required(),  // '2026-11' | 'CURRENT'
      schemaVersion: a.integer(),
      payload:       a.json(),
      computedAt:    a.datetime(),
      computeMs:     a.integer(),
      sourceCounts:  a.json(),
      dirtyAt:       a.datetime(),
      leaseUntil:    a.integer(),            // K rows: epoch seconds
      version:       a.integer().required(),
    })
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Revenue ownership & department views (Step R) ──────────────────────────
  /*
   * Ryne, 2026-10-28: who owns a shipment is DATA, not code. BCAT runs three
   * businesses today (BCAT Logistics, Ivan Cartage with its three subsidiaries,
   * Best Care Auto Transport) and must be able to add a fourth — or hand the TMS
   * to a company with entirely different parties — without a deploy.
   *
   * All three tables are tiny (tens of rows), read with one `list`, and written
   * only by tmsDirectoryActions. No secondary indexes, no subscriptions.
   */

  // One business or subsidiary. `id` IS the code ('BROKERAGE', 'BOX_TRUCK'), so a
  // Shipment/Load carrying the code resolves with a GetItem and survives a rename.
  OwnershipDivision: a
    .model({
      id:          a.id(),
      code:        a.string().required(),  // same value as `id`
      name:        a.string().required(),
      brand:       a.string(),             // shown in brackets in the sidebar
      parentId:    a.string(),             // null = top-level business; any depth
      color:       a.string(),             // '#f4c50c'
      sortOrder:   a.integer().required(),
      active:      a.boolean().required(),
      // Which party owns each part of this division's work:
      // { building, booking, tracking, invoicing, carrierPay, settlements }.
      owners:      a.json(),
      // Which existing views its shipments flow into:
      // { calendar, dispatch, driverApp, driverPay, fleetDashboards, carShipping }.
      flows:       a.json(),
      // Step U. The address tender e-mails for this division arrive at, lower-cased.
      // Optional here (seed rows have none); SAVE_OWNERSHIP_DIVISION requires it on an
      // active division and keeps it unique across active divisions.
      intakeEmail: a.string(),
      // Phase 0: false/absent = placeholder nobody confirmed (UNCONFIRMED badge in the UI).
      intakeEmailConfirmed: a.boolean(),
      createdBy:   a.string().required(),
      updatedBy:   a.string().required(),
      version:     a.integer().required(),
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // An ordered rule that tags a shipment with a division. First match wins; a hand
  // tag (Shipment.revTagSource 'HAND') beats every rule.
  OwnershipRule: a
    .model({
      name:        a.string(),
      sortOrder:   a.integer().required(),
      active:      a.boolean().required(),
      // { kind: CARRIER_IS | DRIVER_FLEET_GROUP_IS | DRIVER_TYPE_IS |
      //         DRIVER_PROGRAM_IS | CUSTOMER_IS | EQUIPMENT_IS | MODE_IS |
      //         LOAD_SOURCE_IS | REFERENCE_MATCHES | ALWAYS, value }
      condition:   a.json(),
      divisionCode: a.string().required(),
      createdBy:   a.string().required(),
      updatedBy:   a.string().required(),
      version:     a.integer().required(),
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // A saved slice of the Shipments page — one per department. `id` IS the slug, so
  // `/tms/shipments/view/<slug>` resolves without an index.
  ShipmentView: a
    .model({
      id:          a.id(),
      slug:        a.string().required(),  // same value as `id`
      name:        a.string().required(),
      department:  a.string(),
      description: a.string(),
      // ShipmentViewFilters: divisions, subdivisions, statuses, carrierType, repId,
      // pickupWindow, docsState, trackingState, arStatuses, apStatuses,
      // quoteToBooked, search.
      filters:     a.json(),
      columns:     a.string().array(),
      columnTemplateId: a.string(),
      sort:        a.json(),               // { key, dir }
      isDefault:   a.boolean(),
      // { groups, roles, divisions } — empty or null means everyone who can open
      // Shipments; `divisions` groups the view, it never hides it.
      audience:    a.json(),
      sortOrder:   a.integer().required(),
      active:      a.boolean().required(),
      createdBy:   a.string().required(),
      updatedBy:   a.string().required(),
      version:     a.integer().required(),
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // A saved column set for the R2 board. Written only by tms-directory-actions;
  // the client reads directly and never writes.
  ShipmentColumnTemplate: a
    .model({
      id:          a.id(),
      name:        a.string().required(),
      columns:     a.string().array().required(),
      widths:      a.json(),
      pinned:      a.string().array(),
      ownerEmail:  a.string().required(),
      shared:      a.boolean().required(),
      createdBy:   a.string().required(),
      updatedBy:   a.string().required(),
      version:     a.integer().required(),
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Staff, roles & commissions (Step I) ────────────────────────────────────
  /*
   * One row per staff login. `id` IS the Cognito username, which is the e-mail for
   * everybody created through the Users page — the same value every rep field on
   * Order/Load/Customer/Carrier already holds, so a picker resolves a name with a
   * GetItem and no index.
   *
   * The role is data here and is PROJECTED onto Cognito groups by userManagement:
   * nothing reads this table to authorize. Access stays `cognito:groups` in the
   * token, so a role change costs no table read per request.
   */
  UserProfile: a
    .model({
      email:        a.string().required(),
      name:         a.string(),
      role: a.enum([
        'ADMIN', 'MANAGER', 'CUSTOMER_REP', 'CARRIER_REP', 'AR_AP', 'COMPLIANCE', 'NONE',
      ]),
      teamKeys:     a.string().array(),
      // Which businesses this person works in (OwnershipDivision codes). A saved
      // Shipment view can name the divisions that see it, and this is what that
      // audience is matched against; empty means the division facet never admits
      // them, the same way an unlisted group does not.
      divisions:    a.string().array(),
      managerId:    a.string(),
      claims:       a.string().array(),     // UserClaim keys; only a few are enforced
      extraPages:   a.string().array(),     // page keys granted beyond the role
      status:       a.enum(['PENDING', 'ACTIVE', 'INACTIVE']),
      title:        a.string(),
      phone:        a.string(),
      datEmail:     a.string(),             // the rep's own DAT login, listed on the DAT page
      // ── Integrations (Step J) ──────────────────────────────────────────────
      hubspotId:    a.string(),
      // Per-user Truckstop OAuth. Null until Truckstop is live; stamped by nothing yet.
      truckstopAuthorizedAt: a.datetime(),
      invitedAt:    a.string(),
      invitedBy:    a.string(),
      lastRoleChangeAt: a.string(),
      lastRoleChangeBy: a.string(),
      createdBy:    a.string().required(),
      updatedBy:    a.string().required(),
      version:      a.integer().required(),
    })
    // No GSI: a staff table is tens of rows and `list` is the only read.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * One immutable row per order × commission role × rep. Written only by
   * tmsFinanceActions, and only once the money is frozen (invoice generated, or
   * invoice paid when that is the trigger).
   *
   * An unapproved row is a proposal and is recomputed in place; from
   * MANAGER_APPROVED on it is a liability and every later change arrives as an
   * ADJUSTMENT or a REVERSAL, exactly as the AR and AP ledgers already work.
   */
  Commission: a
    .model({
      kind:          a.enum(['EARNED', 'ADJUSTMENT', 'REVERSAL']),
      adjustsId:     a.string(),
      orderId:       a.string().required(),
      shipmentId:    a.string(),
      shipmentNumber: a.string(),
      invoiceId:     a.string().required(),
      invoiceNumber: a.string(),
      customerId:    a.string(),
      customerName:  a.string(),
      carrierId:     a.string(),
      carrierName:   a.string(),
      divisionKey:   a.string(),
      teamKey:       a.string(),
      repId:         a.string().required(),
      repName:       a.string(),
      managerId:     a.string(),
      roleName:      a.string().required(),   // CommissionRoleName
      planId:        a.string(),
      planName:      a.string(),
      rateType:      a.enum(['FIXED', 'PERCENT_PROFIT', 'PERCENT_REVENUE']),
      rateBps:       a.integer(),
      rateCents:     a.integer(),
      tierLabel:     a.string(),
      splitBps:      a.integer(),
      basis:         a.enum(['REVENUE', 'PROFIT', 'FIXED']),
      basisCents:    a.integer().required(),
      revenueCents:  a.integer().required(),
      costCents:     a.integer().required(),
      profitCents:   a.integer().required(),
      marginBps:     a.integer(),
      amountCents:   a.integer().required(),  // the computed number, never erased
      overrideCents: a.integer(),
      overrideBy:    a.string(),
      overrideNote:  a.string(),
      netCents:      a.integer().required(),  // override ?? counter ?? amount
      basisNote:     a.string(),              // e.g. 'OWN_FLEET_NO_COST'
      needsReview:   a.boolean(),
      costFinal:     a.boolean(),
      status: a.enum([
        'UN_APPROVED', 'REP_COUNTERED', 'MANAGER_COUNTERED', 'MANAGER_APPROVED',
        'FULLY_APPROVED', 'PAID', 'CANCELLED',
      ]),
      counterCents:  a.integer(),
      counterBy:     a.string(),
      counterNote:   a.string(),
      approvedAt:    a.string(),
      approvedBy:    a.string(),
      cancelledAt:   a.string(),
      cancelReason:  a.string(),
      trigger:       a.enum(['GENERATE_INVOICE', 'INVOICE_PAID']),
      triggerAt:     a.string().required(),
      commissionMonth: a.string().required(),  // 'YYYY-MM' of triggerAt
      payPeriodId:   a.string(),
      paidAt:        a.string(),
      paymentRef:    a.string(),
      source:        a.enum(['RUN', 'RERUN', 'VOID', 'WRITE_OFF', 'OVERRIDE']),
      computedAt:    a.string().required(),
      events:        a.json(),                 // ≤ 50 entries, the Quote precedent
      createdBy:     a.string().required(),
      updatedBy:     a.string().required(),
      version:       a.integer().required(),
    })
    .secondaryIndexes((index) => [
      index('repId').sortKeys(['commissionMonth']),
      index('invoiceId'),
      index('payPeriodId'),
      index('commissionMonth').sortKeys(['triggerAt']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  /*
   * A commission pay period. `id` is `cpp:<periodStart>`. Paying a period records
   * that payroll happened elsewhere — no money leaves this stack, the same way
   * MARK_SENT records an invoice that a person e-mailed.
   */
  CommissionPayPeriod: a
    .model({
      periodStart:  a.string().required(),   // YYYY-MM-DD
      periodEnd:    a.string().required(),
      payDate:      a.string().required(),
      status:       a.enum(['OPEN', 'PENDING_APPROVAL', 'APPROVED', 'PAID']),
      commissionCount: a.integer(),
      totalCents:   a.integer(),
      byRep:        a.json(),                // [{repId, repName, count, amountCents, statementKey}]
      submittedAt:  a.string(),
      submittedBy:  a.string(),
      approvedAt:   a.string(),
      approvedBy:   a.string(),
      paidAt:       a.string(),
      paidBy:       a.string(),
      paymentRef:   a.string(),
      note:         a.string(),
      createdBy:    a.string().required(),
      updatedBy:    a.string().required(),
      version:      a.integer().required(),
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Carriers (Step C) ──────────────────────────────────────────────────────
  // Outside carriers only: a row here is somebody we pay by the load. The own
  // fleet stays Driver + Equipment and books through the existing ASSIGN_ASSET
  // picker, so nothing on the calendar, settlements or the driver app changes.
  //
  // All four carrier models are written by tmsCarrierActions alone — the client
  // reads. Subscriptions are dropped (see TMS_DESIGN §12); the directory polls.
  //
  // `type`, `status` and the rest of the enums below cannot carry .required():
  // Amplify Gen 2 enum fields take no modifiers. The Lambda demands them.
  Carrier: a
    .model({
      aljexAliases:   a.string().array(),   // Step AW: Aljex Carrier IDs of merged duplicate rows
      name:           a.string().required(),
      aljexCode:      a.string(),            // Aljex `Line Haul Carrier ID` (Phase 0 import); no index
      dbaName:        a.string(),
      normalizedName: a.string(),            // dedupe key (lower, strip punctuation)
      type: a.enum(['TL', 'LTL', 'CARTAGE', 'LINEHAUL', 'AIR', 'OCEAN', 'RAIL', 'AGENT']),
      status: a.enum(['PENDING', 'REVIEW', 'ACTIVE', 'INACTIVE', 'DO_NOT_USE']),
      // One list, both halves: the first five reasons belong to INACTIVE, the
      // last five to DO_NOT_USE. Which ones a status may use is a lib decision
      // (src/lib/carrierStatus.ts), not a schema one.
      statusReason: a.enum([
        'EXPIRED_INSURANCE', 'INACTIVE_AUTHORITY', 'INACTIVE_AGREEMENT', 'SAFETY_ISSUES', 'OTHER',
        'DOUBLE_BROKERING', 'CARGO_CLAIM', 'THEFT', 'FRAUD', 'SUSPICIOUS_ACTIVITY',
      ]),
      statusNote:      a.string(),
      statusChangedAt: a.datetime(),
      statusChangedBy: a.string(),

      // Authority and identity
      mcNumber:   a.string(),
      dotNumber:  a.string(),
      scac:       a.string(),
      // Tax ID (EIN/SSN): the number itself is NEVER a Carrier field. It lives encrypted in the Lambda-only
      // CarrierTaxVault (AW_TAXID_DESIGN.md). These three are the read-only mirror the UI shows as "on file ••••1234";
      // only tmsCarrierActions / mcpSync write them, in the same transaction as the vault item.
      taxIdLast4:    a.string().authorization((allow) => [allow.authenticated().to(['read'])]),
      taxIdType:     a.string().authorization((allow) => [allow.authenticated().to(['read'])]),   // EIN | SSN
      taxIdOnFileAt: a.datetime().authorization((allow) => [allow.authenticated().to(['read'])]),
      inFmcsa:    a.boolean(),
      authorityStatus: a.enum(['ACTIVE', 'INACTIVE', 'NONE', 'UNKNOWN']),
      authorityGrantedAt: a.datetime(),
      authorityExpiresAt: a.datetime(),

      // Safety profile, typed in from SAFER until J brings an integration.
      safetyRating: a.enum(['SATISFACTORY', 'CONDITIONAL', 'UNSATISFACTORY', 'NONE', 'UNKNOWN']),
      safetyRatingAt:     a.datetime(),
      reviewType:         a.string(),
      reviewedAt:         a.datetime(),
      driverInspections:  a.integer(),
      driverOos:          a.integer(),
      vehicleInspections: a.integer(),
      vehicleOos:         a.integer(),

      // InsurancePolicy[] — validated element-by-element in tmsCarrierActions,
      // capped at 50. Expiry against the pickup date is what blocks a booking.
      insurancePolicies: a.json(),
      aiMemory: a.json(),                    // PartyAiMemory — human-edited, agent-read
      equipment:    a.string().array(),      // CONTAINER | FLATBED | POWER_ONLY | REEFER | SPECIALIZED | TANKER | VAN
      cargoTypes:   a.string().array(),
      powerUnits:   a.integer(),
      trailerCount: a.integer(),
      driverCount:  a.integer(),

      address:  a.json(),                    // { street, city, state, zip, country }
      phone:    a.string(),
      email:    a.string(),
      website:  a.string(),
      // Mirror of the primary DISPATCH contact, so booking a load does not have
      // to read the contact table to fill in who answers the phone.
      dispatcherName:  a.string(),
      dispatcherPhone: a.string(),
      dispatcherEmail: a.string(),

      paymentTermsDays:      a.integer(),
      quickPayEligible:      a.boolean(),
      defaultQuickPayDays:   a.integer(),
      factorPaymentMethodId: a.string(),     // CarrierPaymentMethod the factor is paid through

      // Manual compliance status until the Highway / RMIS / MyCarrierPackets
      // integrations land in J. MCP is free text — their statuses are theirs.
      highwayStatus: a.enum(['PASS', 'FAIL', 'INCOMPLETE', 'PARTIAL', 'NONE']),
      rmisStatus:    a.enum(['PASS', 'FAIL', 'INCOMPLETE', 'PARTIAL', 'NONE']),
      mcpStatus:     a.string(),
      mcpRiskScore:  a.integer(),   // Step N2 — MyCarrierPackets risk assessment points
      // Aljex Carrier CA Intrastate / TX PUC numbers + expiries (YYYY-MM-DD).
      caIntrastateNumber:    a.string(),
      caIntrastateExpiresAt: a.string(),
      txPucNumber:           a.string(),
      txPucExpiresAt:        a.string(),
      // Aljex-exit: imported from Aljex, compliance still PENDING. Written only by the import Lambda.
      legacyImported:        a.boolean(),
      legacySource:          a.string(),
      // MyCarrierPackets sync.
      mcpReviewStatus:       a.string(),
      mcpPacketCompletedAt:  a.datetime(),
      mcpSyncedAt:           a.datetime(),
      mcpSyncRunId:          a.string(),
      // Step AD: the last MyCarrierPackets packet invitation sent from Find & Invite.
      mcpInvitedAt:          a.datetime(),
      mcpInvitedTo:          a.string(),
      mcpInvitedBy:          a.string(),

      accountOwnerIds: a.string().array(),   // [0] is primary owner
      teamKey:         a.string(),
      internalNotes:   a.string(),
      loadCount:       a.integer(),          // cached by BOOK_CARRIER
      lastLoadAt:      a.datetime(),
      createdBy:       a.string().required(),
      updatedBy:       a.string().required(),
      version:         a.integer(),
    })
    .secondaryIndexes((index) => [
      index('normalizedName'),
      index('status').sortKeys(['name']),
      index('mcNumber'),
      index('dotNumber'),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Who to call at a carrier. One row may wear several hats (`types`), and at
  // most one row per carrier is `isPrimary` — enforced in the Lambda, which
  // demotes the previous primary in the same write.
  CarrierContact: a
    .model({
      carrierId: a.string().required(),
      name:      a.string().required(),
      types:     a.string().array(),         // ACCOUNTING | AFTER_HOURS | CLAIMS | DISPATCH | DRIVER | EMERGENCY | MANAGER | OWNER
      email:     a.string(),
      phone:     a.string(),
      isPrimary: a.boolean(),
      rateConRecipient: a.boolean(),         // defaulted into the rate-con To: line
      active:    a.boolean(),
      createdBy: a.string().required(),
      updatedBy: a.string().required(),
    })
    .secondaryIndexes((index) => [index('carrierId')])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Where the money goes. Full account and routing numbers are never stored on
  // the item — only the last four and a `bankDetailsKey` pointing at the
  // document in S3 — so a read of this table can never leak a bank account.
  CarrierPaymentMethod: a
    .model({
      carrierId:     a.string().required(),
      method:        a.enum(['ACH', 'WIRE', 'CHECK', 'ZELLE', 'VENMO', 'EFT', 'CARD']),
      // A factored carrier is paid through its factor, not through itself.
      recipientType: a.enum(['CARRIER', 'FACTOR']),
      factorName:    a.string(),
      factorAddress: a.json(),               // Address
      bankName:      a.string(),
      accountName:   a.string(),
      accountLast4:  a.string(),
      routingLast4:  a.string(),
      bankDetailsKey: a.string(),            // carrier-docs/{carrierId}/private/…
      // The full routing + account numbers live KMS-encrypted on this same item under `bankCipher`, written only by
      // the Lambdas (see _shared/bankVault.ts). `bankCipher` is deliberately NOT declared here: no AppSync query or
      // mutation can ever carry it. These two are the safe mirror a screen may read.
      bankDetailsOnFileAt: a.datetime(),
      bankAccountType:     a.enum(['CHECKING', 'SAVINGS']),
      payeeEmail:    a.string(),
      remitToAddress: a.json(),              // Address
      isPreferred:   a.boolean(),            // at most one per carrier
      status:        a.enum(['ACTIVE', 'INACTIVE']),
      source:        a.string(),             // 'MCP' when MyCarrierPackets wrote it
      createdBy:     a.string().required(),
      updatedBy:     a.string().required(),
    })
    .secondaryIndexes((index) => [index('carrierId')])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // A carrier's paperwork: the packet they send us (authority, COIs, W9, the
  // signed agreement) plus every rate confirmation we generate for them. The
  // bytes live under carrier-docs/{carrierId}/; this row is the index of them.
  CarrierDocument: a
    .model({
      carrierId: a.string().required(),
      type: a.enum([
        'AUTHORITY', 'COI_AUTO', 'COI_CARGO', 'COI_GENERAL', 'W9', 'CARRIER_AGREEMENT',
        'FACTOR_NOA', 'CDL', 'RATE_CON', 'OTHER',
      ]),
      name:        a.string().required(),
      s3Key:       a.string().required(),
      contentType: a.string().required(),
      sizeBytes:   a.integer().required(),
      expiresAt:   a.datetime(),             // COIs expire; a missing date is "never checked"
      loadCarrierId: a.string(),             // RATE_CON rows only
      // UPLOAD is a file somebody sent us, GENERATED is a rate con we built,
      // SIGNED is the copy that came back with a signature on it.
      source:      a.enum(['UPLOAD', 'GENERATED', 'SIGNED']),
      uploadedBy:  a.string().required(),
    })
    .secondaryIndexes((index) => [index('carrierId').sortKeys(['type'])])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  IntakeItem: a
    .model({
      source:               a.enum(['IVAN_CARTAGE', 'BCAT_LOGISTICS']),
      status:               a.enum(['NEW', 'IN_PROGRESS', 'BUILT', 'DONE', 'ARCHIVED']),
      assignedTo:           a.string(),        // email of the team member responsible
      receivedAt:           a.datetime(),
      fromEmail:            a.string(),        // Slack user ID or legacy email
      subject:              a.string(),        // first line of message or legacy subject
      bodyText:             a.string(),
      bodyHtml:             a.string(),
      s3KeyPdfAttachments:  a.string().array(),
      externalSource:       a.enum(['gmail', 'slack', 'manual']),   // platform origin
      externalId:           a.string(),        // dedup key: "channelId:ts" or legacy gmailMessageId
      externalUrl:          a.string(),        // Slack permalink or Gmail link
      slackChannelId:       a.string(),        // Slack channel ID (slack only)
      slackMessageTs:       a.string(),        // Slack message timestamp (slack only)
      gmailMessageId:       a.string(),        // legacy — kept for backward compat
      extractedMetadata:    a.json(),
      builtLoadId:          a.id(),
      proNumber:            a.string(),   // BCAT Logistics: Pro# entered on Mark as Done
      notes:                a.string(),
      /*
       * When the reconciler replied in this item's Slack thread, ISO.
       *
       * The idempotency key for automatic replies. Set the moment chat.postMessage
       * succeeds, checked before every send — a cron that ran twice, or retried after a
       * timeout, must not post "PRO# 14589 - Added in BCAT Ops" into the same thread again.
       */
      slackRepliedAt:       a.string(),
      /*
       * A cached summary of the item's Slack thread, refreshed by intake-reconcile.
       *
       * The queue's whole problem is that the conversation happens in Slack and the app
       * never sees it. Fetching 1,000+ threads when the page opens would exceed Slack's
       * rate limit many times over, so the job that already holds the token and already
       * walks these items stores the last thing said in each one.
       */
      lastReplyText:        a.string(),
      lastReplyAt:          a.string(),   // Slack ts of that reply
      lastReplyUser:        a.string(),   // Slack user id
      replyCount:           a.integer(),
      threadSyncedAt:       a.string(),
    })
    .secondaryIndexes((index) => [
      index('assignedTo').sortKeys(['receivedAt']),
      index('source').sortKeys(['receivedAt']),
      index('externalId'),
      index('gmailMessageId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Factoring queue (Operations page) ──────────────────────────────────────
  // Emails sent to ivanfactoring@bcatcorp.com become rows here. The id is the literal
  // PRO number string so duplicate PROs safely collide instead of creating
  // multiple rows. Status is advanced by the finance team in the UI; the intake
  // Lambda never overwrites an existing row.
  FactoringItem: a
    .model({
      proNumber:  a.string().required(),
      /*
       * ARCHIVED takes a row out of the working queue without destroying it. Added when the
       * queue was reset to a clean slate: the history is worth keeping, and a status is
       * reversible in a way a delete is not.
       */
      // MANUAL_INVOICE: OTR said No Buy (or a person chose direct billing); the invoice goes
      // out by hand through the steps in src/lib/manualInvoice.ts. INVOICED_MANUALLY: done.
      status:     a.enum(['NEED_TO_FACTOR', 'PENDING_WITH_OTR', 'FACTORED', 'ARCHIVED', 'MANUAL_INVOICE', 'INVOICED_MANUALLY']),
      subject:    a.string().required(),
      fromEmail:  a.string().required(),
      /** Who the invoice email was delivered to. The queue only accepts the factoring group. */
      toEmails:   a.string().array(),
      receivedAt: a.datetime().required(),
      messageId:  a.string().required(),

      // ── OTR Solutions factoring (see src/lib/otrInvoice.ts) ──────────────
      // The Load this PRO belongs to. Resolved on intake by matching proNumber
      // against Load.aljexId (trimmed — the live table stores trailing spaces).
      loadId:          a.string(),
      // Values a human typed on the queue row; highest precedence when the
      // payload is assembled. Shape: Partial<Record<OtrRequiredField, string>>.
      otrManualFields: a.json(),
      // Last assembled readiness, cached so the queue renders without
      // re-deriving: { ready, payload, sources, missingFields, missingDocuments }.
      otrReadiness:    a.json(),
      // The broker this row bills, set when an MC is entered on the row. Lets a row
      // whose load was never built still name its customer and carry the MC.
      customerId:      a.string(),
      // Broker approval from OTR's /broker-check, checked BEFORE submit so an
      // unapproved MC shows on the row instead of failing with a 402.
      brokerMcChecked:   a.string(),
      /*
       * NOT_FOUND is distinct from NOT_APPROVED on purpose. "Not approved" is OTR declining
       * a broker they know; "not found" is OTR having no such MC at all — which is the case
       * that makes a create return 204 and silently do nothing, so it blocks the submit.
       */
      // NO_BUY: OTR knows the broker and will not factor its paper. Flagged, and the row
      // moves to MANUAL_INVOICE on its own.
      brokerCheckResult: a.enum(['APPROVED', 'CALL_OFFICE', 'NOT_APPROVED', 'NOT_FOUND', 'UNKNOWN', 'NO_BUY']),
      brokerCheckedAt:   a.datetime(),
      // Set once the invoice exists at OTR. otrInvoiceId is their identifier and
      // is required by every document upload and status read.
      otrInvoiceId:    a.string(),
      otrSubmittedAt:  a.datetime(),
      otrSubmittedBy:  a.string(),
      // Mirrored from GET /invoices/{id} so the queue shows OTR's own board:
      // Pending, Advance Pending, Advance Paid, Approved, Client Request,
      // Duplicate, OTR Follow-Up, Paid.
      otrStatus:       a.string(),
      otrScheduleId:   a.string(),
      otrAmount:       a.integer(), // cents, as submitted
      otrStatusSyncedAt: a.datetime(),
      factoredAt:      a.datetime(),   // when OTR's board first said Approved (funded); dates the FACTOR payment
      // ── Invoicing by hand ─────────────────────────────────────────────────
      manualReason:     a.string(),    // 'NO_BUY' | 'MANUAL'
      manualSteps:      a.json(),      // ManualInvoiceSteps — see src/lib/manualInvoice.ts
      apEmail:          a.string(),    // the broker's AP address the invoice goes to
      manualInvoicedAt: a.datetime(),
      // Which documents reached OTR, so a partial upload is visible.
      otrDocsUploaded: a.json(), // { pod?: string, rateConfirmation?: string }
      // Last failure from OTR, surfaced on the row rather than only in logs.
      otrError:        a.string(),
      // ── Step F: a row this system raised, rather than one an intake e-mail did.
      // `source` null reads as EMAIL, so every existing row is untouched.
      source:          a.enum(['EMAIL', 'TMS']),
      invoiceId:       a.string(),
      orderId:         a.string(),
      shipmentId:      a.string(),
      // ── When the customer paid the invoice (not when OTR funded it) ──────────────
      // Set by hand through the otr-actions setCustomerPaid action, with an audit row. A
      // payment-received tab in AR is expected to feed these two later; the reference is the
      // check number or ACH trace the payment carried.
      customerPaidOn:        a.date(),
      customerPaymentRef:    a.string(),
      customerPaidSetBy:     a.string(),
      customerPaidSetAt:     a.datetime(),
      // Earlier OTR invoices this row had before a 'Send to OTR again' made a new one:
      // [{ otrInvoiceId, otrStatus, otrSubmittedAt, otrSubmittedBy, replacedAt, replacedBy }].
      otrPriorInvoices:      a.json(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [
      allow.authenticated().to(['create', 'read', 'update']),
      allow.groups(['ADMIN']).to(['delete']),
    ]),

  // Writes go through the action Lambda so payment details and linked maintenance
  // invoices are validated and committed together. Direct deletes are admin-only.
  VendorPayable: a
    .model({
      // STATEMENT (Ryne 2026-12-08): a vendor statement. It is a record, never a bill: each invoice it lists became its own row.
      status: a.enum(['NEED_TO_PAY', 'DONE', 'STATEMENT']),
      source: a.enum(['MAINTENANCE', 'EMAIL']),
      // The statement e-mail this row was split out of (its invoice lines each became one row).
      statementPayableId: a.string(),
      sourceInvoiceId: a.string(),
      sourceMessageId: a.string(),
      subject: a.string().required(),
      vendor: a.string(),
      invoiceNumber: a.string(),
      amount: a.integer(), // cents; absent until an email invoice is reviewed
      invoiceDate: a.date(),
      dueDate: a.date(),                 // from the invoice, read by the extractor or typed
      vendorEmail: a.string(),           // where the payment confirmation goes; defaults to the sender
      confirmationSentAt: a.datetime(),  // when the payment confirmation email went out
      confirmationSentTo: a.string(),
      extractedAt: a.datetime(),         // when the extractor last read the attachments
      extractionNote: a.string(),        // what it found or why it could not
      description: a.string(),
      fromEmail: a.string(),
      emailBody: a.string(),
      attachments: a.json(),
      receivedAt: a.datetime().required(),
      // Mail that came in through quickpay@bcatcorp.com: pay as soon as possible (the Quickpay tab on Vendors).
      payAsap: a.boolean(),
      paymentMethod: a.string(),
      paymentDate: a.date(),
      paymentReference: a.string(),
      paidBy: a.string(),
      paidAt: a.datetime(),
      // Step AG: set when an AP-inbox mail was attached to / filled blanks on this payable.
      apInboxItemId: a.string(),
      apInboxSourceUrl: a.string(),
      apInboxAppliedAt: a.datetime(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [
      allow.authenticated().to(['read']),
      allow.groups(['ADMIN']).to(['delete']),
    ]),

  manageVendorPayable: a
    .mutation()
    .arguments({
      action: a.string().required(),
      id: a.id(),
      maintenanceInvoiceId: a.id(),
      input: a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(vendorApActions)),

  // Vendor profile (Ryne 2026-12-08): how a vendor is paid, who pays them, who the money goes to, and whether it is a maintenance vendor
  // (its invoices also land in Fleet > Invoices for Jason to allocate). Matched to payables by `nameKey` (lowercase letters and digits of
  // the name) or any alias. Edited straight from the Vendors page.
  VendorProfile: a
    .model({
      name:           a.string().required(),
      nameKey:        a.string().required(),
      aliases:        a.string().array(),
      paymentMethod:  a.enum(['ACH', 'CREDIT_CARD', 'CREDIT_CARD_PHONE', 'ZELLE', 'AUTOPAY_FIXED']),
      // AUTOPAY_FIXED: the fixed monthly amount (cents) and the day of the month it draws.
      autopayAmountCents: a.integer(),
      autopayDay:     a.integer(),
      paidBy:         a.string(),            // who pays this vendor (a person or the card/account used)
      payableTo:      a.string(),            // who the payment is made out to, when it is not the vendor itself (Kriete -> Interstate Billing Service)
      payableToNote:  a.string(),
      grokbotAutoSend: a.boolean(),          // a label for now: Grokbot is auto-sending for this vendor
      isMaintenance:  a.boolean(),
      contactEmail:   a.string(),
      // Remittance: where the payment notice goes when a bill that is paid to this name is paid (a pay-to has its own).
      remitEmail:     a.string(),            // one or more addresses, comma-separated
      remitAddress:   a.string(),
      // Our account number with this vendor; printed on the remittance and payment e-mails.
      accountNumber:  a.string(),
      notes:          a.string(),
      archivedAt:     a.datetime(),
    })
    .secondaryIndexes((index) => [index('nameKey')])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [
      allow.authenticated().to(['create', 'read', 'update']),
      allow.groups(['ADMIN']).to(['delete']),
    ]),

  // ── JobsDone POD documents ─────────────────────────────────────────────────
  // All access is routed through the managePods custom action below. Clients never
  // write directly; original image keys and source URLs stay backend-only.
  PodDocument: a
    .model({
      clientId:          a.string().required(),
      sourceMessageId:   a.string().required(),
      mediaIndex:        a.integer().required(),
      companyName:       a.string().required(),
      senderName:        a.string().required(),
      senderContact:     a.string().required(),
      receivedAt:        a.string().required(),   // ISO8601 from JobsDone createdAt
      referenceNumber:   a.string().required(),
      notes:             a.string().required(),
      isAllowed:         a.boolean().required(),
      fileName:          a.string().required(),
      contentType:       a.string(),
      originalKey:       a.string(),
      enhancedKey:       a.string(),
      processingStatus:  a.string().required(),   // PENDING | READY | ORIGINAL_ONLY | FAILED
      processingError:   a.string(),
      processingVersion: a.integer(),             // scanner version that produced enhancedKey
      scanReviewReason:  a.string(),               // JSON array of review flags or summary
      sourceUrl:         a.string().required(),   // backend-only; omitted from responses
      loadId:            a.string(),
      assignedBy:        a.string(),
      assignedAt:        a.string(),
      version:           a.integer().required().default(1),
      createdAt:         a.datetime().required(),
      updatedAt:         a.datetime().required(),
    })
    .secondaryIndexes((index) => [
      index('clientId').sortKeys(['receivedAt']),
      index('loadId').sortKeys(['receivedAt']),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [
      // No direct client operations; all access is routed through managePods.
      allow.authenticated().to([]),
    ]),

  // User-managed mapping from JobsDone sender identifiers to local Driver.id.
  // Key by normalized phone (phone:<10 digits>) or name (name:<normalized tokens>).
  // No direct client operations; all access is routed through managePods.
  PodSenderMapping: a
    .model({
      clientId:   a.string().required(),   // JobsDone tenant/client id
      senderKey:  a.string().required(),   // phone:<digits> or name:<lowercased-tokens>
      senderName: a.string().required(),   // display name from JobsDone
      driverId:   a.string().required(),   // local Driver.id
      updatedBy:  a.string().required(),
      updatedAt:  a.datetime().required(),
    })
    .identifier(['clientId', 'senderKey'])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [
      allow.authenticated().to([]),
    ]),

  AuditLog: a
    .model({
      entityType: a.string().required(),
      entityId:   a.string().required(),
      action:     a.string().required(),
      user:       a.string().required(),
      changes:    a.json().required(),
    })
    // The one PERF index: History, the carrier activity tab, Load Review's Released tab and
    // the driver-signup refusals read one record's rows (or one entity type) instead of scanning
    // the whole table. The client falls back to the old filtered scan until this is deployed.
    .secondaryIndexes((index) => [index('entityType').sortKeys(['entityId'])])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [
      allow.authenticated().to(['create', 'read']),
    ]),

  // ── Feedback ───────────────────────────────────────────────────────────────
  // "What is not working" reports from any signed-in user, triaged by the owner/admins
  // on /feedback. Screenshots live in S3 under feedback/{id}/ (keys in screenshotKeys).
  Feedback: a
    .model({
      page:             a.string().required(),
      summary:          a.string().required(),
      details:          a.string(),
      screenshotKeys:   a.string().array(),
      status:           a.enum(['NEW', 'IN_PROGRESS', 'DONE']),
      // 1 = blocking me from working, 2 = need to fix but not ASAP, 3 = nice to have. Absent on older reports.
      priority:         a.integer(),
      submittedBy:      a.string(),
      submittedByName:  a.string(),
      adminNotes:       a.string(),
      resolvedAt:       a.string(),
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [
      allow.authenticated().to(['create', 'read', 'update']),
    ]),

  // ── Fuel transactions ──────────────────────────────────────────────────────
  // Imported from EFS Transaction Reports. One record per line item.
  // Covers fuel (ULSD/DEFD), scale fees (SCLE), cash advances (CASH), and others.
  FuelTransaction: a
    .model({
      transactionDate: a.date().required(),
      cardNumber:      a.string().required(),   // as it appears in the EFS report (e.g. "00007")
      invoiceNumber:   a.string(),
      unitNumber:      a.string(),              // raw from report Unit column
      truckId:         a.string(),              // Equipment.id resolved via cardNumber lookup
      driverName:      a.string(),
      odometer:        a.integer(),
      locationName:    a.string(),
      city:            a.string(),
      state:           a.string(),
      fees:            a.float(),               // dollars; 0 if none
      fuelType:        a.string().required(),   // raw item type: ULSD, DEFD, SCLE, CASH, etc.
      itemCategory:    a.enum(['FUEL', 'SCALE', 'CASH_ADVANCE', 'OTHER']), // derived category
      pricePerUnit:    a.float().required(),
      quantity:        a.float().required(),
      amount:          a.float().required(),
      currency:        a.string(),
      sourceFile:      a.string(),
      importedAt:      a.datetime(),
    })
    .secondaryIndexes((index) => [
      index('truckId').sortKeys(['transactionDate']),
      index('cardNumber').sortKeys(['transactionDate']),
      index('transactionDate'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Per-truck expense tracking ─────────────────────────────────────────────

  // Catalog of cost categories (insurance, fuel, financing, etc.)
  ExpenseType: a
    .model({
      name:               a.string().required(),
      // FUEL is tracked via FuelTransaction; this entry enables fuel in the
      // aggregation engine without duplicating data into ExpenseRecord.
      category:           a.enum(['FUEL', 'INSURANCE', 'FINANCING', 'LEASE', 'MAINTENANCE', 'PERMITS', 'TOLLS', 'OTHER']),
      defaultEntryMethod: a.enum(['FIXED', 'MANUAL', 'AUTO_INGESTED']),
      active:             a.boolean().required(),
      notes:              a.string(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Defines which trucks share a cost and how it splits
  TruckExpenseAllocation: a
    .model({
      expenseTypeId:    a.string().required(),
      // DIRECT: one truck per record (directTruckId on ExpenseRecord)
      // SPLIT_EVEN: amount ÷ truckIds.length, shared across truckIds
      allocationMethod: a.enum(['DIRECT', 'SPLIT_EVEN']),
      truckIds:         a.string().array(),  // trucks in this allocation
      notes:            a.string(),
      // Reserved for future SPLIT_WEIGHTED (per-truck percent/shares):
      // shares: a.json(),
    })
    .secondaryIndexes((index) => [
      index('expenseTypeId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Actual cost record for a time period
  // Store the TOTAL amount once; per-truck share is computed on read.
  ExpenseRecord: a
    .model({
      expenseTypeId:   a.string().required(),
      allocationId:    a.string(),           // → TruckExpenseAllocation (SPLIT_EVEN)
      amount:          a.float().required(),  // total cost before any split
      periodMonth:     a.string(),           // "2026-05" — for recurring/monthly costs
      transactionDate: a.date(),             // specific date — for one-off costs
      entryMethod:     a.enum(['FIXED', 'MANUAL', 'AUTO_INGESTED']),
      directTruckId:   a.string(),           // set for DIRECT allocation only
      notes:           a.string(),
      source:          a.string(),           // "recurring-generator", "manual-entry", etc.
    })
    .secondaryIndexes((index) => [
      index('expenseTypeId').sortKeys(['periodMonth']),
      index('periodMonth'),
      index('directTruckId').sortKeys(['transactionDate']),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Template for FIXED costs that repeat monthly.
  // The generate-recurring-expenses Lambda creates one ExpenseRecord per
  // active RecurringExpense per calendar month.
  RecurringExpense: a
    .model({
      expenseTypeId: a.string().required(),
      allocationId:  a.string().required(),
      monthlyAmount: a.float().required(),
      startMonth:    a.string().required(),  // "2026-05"
      endMonth:      a.string(),             // null = ongoing
      // The day the amount took effect / stopped. Set by every change made on the Finances or
      // Expenses page; the boundary months are prorated by day. Null = the whole month.
      startDate:     a.date(),
      endDate:       a.date(),
      active:        a.boolean().required(),
      notes:         a.string(),
    })
    .secondaryIndexes((index) => [
      index('expenseTypeId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Truck ownership + Motive vehicle mapping ──────────────────────────────
  // One record per truck (truckId = Equipment.id as primary key).
  // ownershipType drives which trucks appear in efficiency metrics and get synced.
  // motiveVehicleId is discovered on first sync by matching unitNumber → Motive number.
  TruckConfig: a
    .model({
      truckId:             a.string().required(),   // Equipment.id — used as PK
      unitNumber:          a.string().required(),   // e.g. "009"
      // ownershipType is load-bearing for Motive sync (filters 'COMPANY'). The DOT-compliance
      // spec's "COMPANY_OWNED" maps onto the existing 'COMPANY' value; only 'LEASED' is added so
      // existing records and the motive-mileage-sync filter keep working unchanged.
      ownershipType:       a.enum(['COMPANY', 'OWNER_OPERATOR', 'LEASED']),
      motiveVehicleId:     a.integer(),             // Motive integer vehicle ID
      motiveVehicleNumber: a.string(),              // Motive 'number' field (should = unitNumber)
      // ── DOT onboarding / compliance (internal only — trucks have no portal) ──
      onboardingStatus:       a.enum(['NOT_STARTED', 'IN_PROGRESS', 'COMPLETE']),
      complianceStatus:       a.enum(['COMPLIANT', 'EXPIRING_SOON', 'NON_COMPLIANT', 'UNKNOWN']), // cached, updated by scanner
      assignedFuelCardNumber: a.string(),   // LAST 4 DIGITS ONLY — never store full card numbers
      assignedPhone:          a.string(),
      // Steps AJ/AK. The work phone physically in this truck (E.164, +1XXXXXXXXXX); null = none.
      phone:                  a.string(),
      phoneLabel:             a.string(),   // free label, e.g. "Cab phone"
      assignedTablet:         a.string(),
      eldSerialNumber:        a.string(),
      inServiceDate:          a.date(),
    })
    .identifier(['truckId'])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Company phones handed to Ivan's local drivers ─────────────────────────
  // One row per device ("Ivan Cartage #1", "Ivan Cartage Ipad"), keyed by that name so a
  // device can never be entered twice. The number belongs to the device, not the driver:
  // when a phone changes hands its number goes with it. The driver's own number stays on
  // Driver.phone.
  CompanyPhone: a
    .model({
      label:            a.string().required(),
      number:           a.string(),
      assignedDriverId: a.string(),   // Driver.id; null = in the office
      sortOrder:        a.integer(),
    })
    .identifier(['label'])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Per-truck odometer day from Motive ELD ────────────────────────────────
  // One row per truck per calendar day. The Sunday 00:00 reading opens the week
  // and every later day closes against the one before it, so a week's miles are
  // the sum of its day rows and never double-count a reading. Idempotent:
  // re-syncing a day overwrites it. Lambda writes via DynamoDB SDK; the fleet
  // pages read via AppSync.
  TruckOdometerDay: a
    .model({
      truckId:        a.string().required(),  // Equipment.id
      date:           a.string().required(),  // YYYY-MM-DD, the day being measured
      unitNumber:     a.string().required(),  // denormalised for display
      weekStart:      a.string().required(),  // YYYY-MM-DD Sunday that opened this week
      startOdometer:  a.float(),              // miles at 00:00 local; absent when Motive reported nothing
      endOdometer:    a.float(),              // miles at 23:59 local
      miles:          a.float(),              // endOdometer - startOdometer, never negative
      fuelGallons:    a.float(),              // gallons burned that day: driving + idle, from Motive
      mpg:            a.float(),              // miles / gallons; absent when the day cannot report one
      source:         a.string().required(),  // 'motive'
      syncedAt:       a.datetime().required(),
    })
    .identifier(['truckId', 'date'])
    // Only the week index: identifier(['truckId','date']) already makes
    // truckId+date the table's own key, so a truckId/date GSI would be a second
    // copy of the table paid for in write throughput and stack resources.
    .secondaryIndexes((index) => [index('weekStart')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Per-truck mileage from Motive ELD ─────────────────────────────────────
  // Stored per truck per period (WEEK or MONTH). Idempotent: re-syncing the
  // same (truckId, periodStart, periodType) overwrites the existing record.
  // Lambda writes directly via DynamoDB SDK; frontend reads via AppSync.
  TruckMileage: a
    .model({
      truckId:     a.string().required(),   // Equipment.id
      unitNumber:  a.string().required(),   // denormalised for display
      periodStart: a.string().required(),   // YYYY-MM-DD — week Monday or month 1st
      periodType:  a.string().required(),   // 'WEEK' | 'MONTH'
      miles:       a.float().required(),
      /*
       * US gallons burned in the same period, driving plus idle, from Motive.
       *
       * Optional because it arrives from a different endpoint than the miles and may be
       * absent for an older record or a vehicle Motive has no fuel data for. A null means
       * "not known", and MPG is simply not shown — never a zero, which would read as a
       * truck that burned nothing.
       */
      gallons:     a.float(),
      source:      a.string().required(),   // 'motive'
      syncedAt:    a.datetime().required(),
    })
    .identifier(['truckId', 'periodStart', 'periodType'])
    .secondaryIndexes((index) => [
      index('truckId').sortKeys(['periodStart']),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Current truck location from Motive ELD ────────────────────────────────
  // One record per truck (truckId = Equipment.id as PK). Upserted every sync so
  // it always holds the latest known position. Lambda writes via DynamoDB SDK;
  // dashboard map reads via AppSync.
  TruckLocation: a
    .model({
      truckId:     a.string().required(),   // Equipment.id — used as PK
      unitNumber:  a.string().required(),   // denormalised for display, e.g. "009"
      lat:         a.float().required(),
      lon:         a.float().required(),
      bearing:     a.float(),               // heading in degrees, may be absent
      speed:       a.float(),               // mph (X-Metric-Units: false), may be null
      locatedAt:   a.string().required(),   // ISO timestamp Motive reported the fix
      description: a.string(),              // human-readable, e.g. "4.5 mi NE of Tucson, AZ"
      motion:      a.string(),              // 'MOVING' | 'STATIONARY' (derived from speed)
      motionSince: a.string(),              // ISO timestamp the truck entered its current motion state
      odometer:    a.float(),               // latest odometer (miles) from Motive, if reported (fractional)
      source:      a.string().required(),   // 'motive'
      syncedAt:    a.datetime().required(),
    })
    .identifier(['truckId'])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Truck location breadcrumb history ─────────────────────────────────────
  // One record per truck per fix (truckId + locatedAt). Powers the breadcrumb
  // trail drawn when a truck marker is clicked on the dashboard map.
  TruckLocationHistory: a
    .model({
      truckId:     a.string().required(),   // Equipment.id
      locatedAt:   a.string().required(),   // ISO timestamp — sort key
      unitNumber:  a.string().required(),
      lat:         a.float().required(),
      lon:         a.float().required(),
      bearing:     a.float(),
      speed:       a.float(),
      description: a.string(),
      source:      a.string().required(),   // 'motive' · 'blueink' · load pings: 'link' 'sms-share' 'sms-geocode' 'provider:<key>'
      syncedAt:    a.datetime().required(),
      // ── Step AO: load-keyed breadcrumbs share this table (truckId = 'load:<loadId>') ──
      loadId:      a.string(),    // set on load-keyed rows; null on Motive / Blue Ink rows
      accuracyM:   a.integer(),   // reported horizontal accuracy; for approx fixes, the radius of the guess
      approx:      a.boolean(),   // true = geocoded from free text, never a GPS reading
      refId:       a.string(),    // provider event id / Twilio MessageSid — audit and idempotency, never shown
      ttlEpoch:    a.integer(),   // epoch SECONDS; DynamoDB TTL (backend.ts). Absent on Motive / Blue Ink rows
      payload:     a.json(),      // route-cache rows only: { encoded, meters, seconds, source, fetchedAt, key, waypoints }
    })
    .identifier(['truckId', 'locatedAt'])
    .secondaryIndexes((index) => [
      index('truckId').sortKeys(['locatedAt']),
    ])
    // Nothing writes this model through GraphQL (the sync Lambdas and the public tracking
    // Lambda use the DynamoDB SDK), and a customer-visible breadcrumb must not be forgeable
    // by a signed-in user: no subscriptions and no create/update/delete resolvers.
    .disableOperations(['subscriptions', 'create', 'update', 'delete'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // ── Open engine fault codes (DTCs) from Motive ────────────────────────────
  // One record per truck per open Motive fault code, refreshed hourly by the
  // motive-fault-sync Lambda: it writes every code Motive reports as `open` and
  // deletes the rows Motive no longer reports, so the table IS the current fault
  // list. Nothing here is entered by hand.
  TruckFaultCode: a
    .model({
      truckId:         a.string().required(),  // Equipment.id, or `motive:<number>` when unmatched
      faultId:         a.string().required(),  // Motive fault_code id — sort key
      unitNumber:      a.string().required(),  // denormalised for display, e.g. "009"
      code:            a.string().required(),  // code_label, e.g. "SPN-3563"
      description:     a.string(),             // code_description
      sourceLabel:     a.string(),             // source_address_label, e.g. "Engine #2"
      fmiDescription:  a.string(),             // what the failure mode means in plain English
      faultType:       a.string(),             // Motive `type`, e.g. "constant"
      occurrenceCount: a.integer(),
      firstObservedAt: a.string(),             // ISO — when Motive first saw the code
      lastObservedAt:  a.string(),             // ISO — most recent observation
      vehicleMake:     a.string(),
      vehicleModel:    a.string(),
      network:         a.string(),             // 'j1939' | 'obd2' …
      source:          a.string().required(),  // 'motive'
      syncedAt:        a.datetime().required(),
    })
    .identifier(['truckId', 'faultId'])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Driver availability (dispatch-entered, calendar display only) ─────────────
  // Covers full days off and partial availability (early/late start).
  // Multi-day ranges supported via startDate/endDate pair.
  DriverAvailability: a
    .model({
      driverId:  a.string().required(),
      type:      a.enum(['FULL_DAY_OFF', 'EARLY_START', 'LATE_START', 'PTO']),
      startDate: a.string().required(),   // YYYY-MM-DD
      endDate:   a.string().required(),   // YYYY-MM-DD (= startDate for single day)
      time:      a.string(),              // "HH:MM" for EARLY_START / LATE_START
      note:      a.string(),
      createdBy: a.string().required(),
      // Driver requests (src/lib/timeOff.ts). A row with no status predates requests and
      // reads as APPROVED; staff-entered rows are written APPROVED, driver ones PENDING.
      status:     a.enum(['PENDING', 'APPROVED', 'DENIED']),
      hours:      a.float(),              // requested hours (a PTO day is always 8)
      source:     a.enum(['DRIVER', 'STAFF']),
      reviewedBy: a.string(),             // staff email who approved / denied
      reviewedAt: a.datetime(),
      reviewNote: a.string(),             // shown to the driver
    })
    .secondaryIndexes((index) => [
      index('driverId').sortKeys(['startDate']),
    ])
    .authorization((allow) => [allow.authenticated()]),

  // ── DOT compliance & onboarding ────────────────────────────────────────────
  // Internal models use allow.authenticated() like the rest of the schema.
  // The driver portal does NOT get AppSync access — it goes through a dedicated
  // Lambda (Phase 3) that validates the invite token server-side and reads/writes
  // via the DynamoDB SDK, so no public auth modes are exposed on these models.

  // Powers the driver onboarding portal. One active invite per driver at a time;
  // resending revokes the old token and issues a new one.
  OnboardingInvite: a
    .model({
      driverId:       a.string().required(),
      email:          a.string().required(),
      driverType:     a.enum(['COMPANY', 'OWNER_OPERATOR']),   // set at invite time — determines checklist
      token:          a.string().required(),   // 32+ bytes crypto-random, URL-safe
      status:         a.enum(['SENT', 'OPENED', 'IN_PROGRESS', 'SUBMITTED', 'EXPIRED', 'REVOKED']),
      expiresAt:      a.datetime().required(),  // default 14 days, extendable
      sentAt:         a.datetime(),
      openedAt:       a.datetime(),
      lastActivityAt: a.datetime(),
      requestCount:   a.integer(),              // simple per-token rate limiting (Phase 3)
    })
    .secondaryIndexes((index) => [
      index('driverId'),
      index('token'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // A "send for signature" request for a Driver Documents form (e.g. the WI Independent
  // Contractor Status statement). The office creates one; the driver opens /sign/<token>,
  // fills + e-signs, and the portal Lambda stores the signed PDF on their compliance
  // record and flips this to SIGNED. Token is validated server-side (raw DynamoDB), so
  // the model itself is only authenticated-facing for the office UI.
  DocumentSignatureRequest: a
    .model({
      driverId:             a.string().required(),
      driverName:           a.string(),
      documentType:         a.string().required(),   // e.g. 'ic_status_wi'
      documentTitle:        a.string(),
      token:                a.string().required(),    // URL-safe crypto-random
      status:               a.enum(['SENT', 'OPENED', 'SIGNED', 'VOIDED']),
      sentTo:               a.string(),               // recipient email (record only)
      valuesJson:           a.json(),                 // filled form values, captured on sign
      complianceDocumentId: a.string(),               // linked signed ComplianceDocument
      signedAt:             a.datetime(),
      signerIp:             a.string(),
      createdBy:            a.string(),
    })
    .secondaryIndexes((index) => [
      index('driverId'),
      index('token'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // The 49 CFR 391.21 employment application, filled by the driver in the portal.
  // NEVER collect or store a full SSN here — last 4 only.
  DriverApplication: a
    .model({
      driverId:        a.string().required(),
      // Personal
      legalName:       a.string(),
      dob:             a.date(),
      ssnLast4:        a.string(),    // LAST 4 ONLY
      phone:           a.string(),
      currentAddress:  a.string(),
      addressHistory:  a.json(),      // 3 years of residences
      // License
      cdlNumber:       a.string(),
      cdlState:        a.string(),
      cdlClass:        a.string(),
      endorsements:    a.string().array(),
      cdlExpiration:   a.date(),
      priorLicenses:   a.json(),
      // Employment history — JSON array; ≥3yr coverage (10yr for CDL); gaps > 30d explained
      employmentHistory: a.json(),
      // Driving record
      accidents:       a.json(),      // last 3 years
      violations:      a.json(),      // last 3 years
      // ELDT
      cdlIssuedAfterFeb2022: a.boolean(),
      eldtProviderName: a.string(),   // conditional
      // Certification (electronic signature per FMCSA: typed name + timestamp + attestation)
      signatureName:   a.string(),
      signedAt:        a.datetime(),
      ipAddress:       a.string(),
      status:          a.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED']),
      reviewedBy:      a.string(),
      reviewedAt:      a.datetime(),
      rejectionReason: a.string(),
    })
    .secondaryIndexes((index) => [
      index('driverId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // One generic document model for both drivers and trucks.
  // Replacing a document creates a NEW record (history preserved for audits).
  ComplianceDocument: a
    .model({
      entityType:      a.enum(['DRIVER', 'TRUCK']),
      entityId:        a.string().required(),
      documentType:    a.string().required(),   // key from the requirement catalog
      title:           a.string().required(),
      s3Key:           a.string(),              // optional — some items are confirmations, not files
      issueDate:       a.date(),
      expirationDate:  a.date(),                // null = non-expiring
      status:          a.enum(['PENDING_REVIEW', 'VALID', 'EXPIRING_SOON', 'EXPIRED', 'REJECTED', 'MISSING', 'WAIVED']),
      uploadedBy:      a.enum(['DRIVER_PORTAL', 'INTERNAL']),
      rejectionReason: a.string(),              // shown to the driver in the portal
      waivedReason:    a.string(),
      notes:           a.string(),
      verifiedBy:      a.string(),              // username
      verifiedAt:      a.datetime(),
    })
    .secondaryIndexes((index) => [
      index('entityId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // A single checklist item generated from the requirement catalog per classification.
  OnboardingTask: a
    .model({
      entityType:           a.enum(['DRIVER', 'TRUCK']),
      entityId:             a.string().required(),
      requirementKey:       a.string().required(),
      label:                a.string().required(),
      category:             a.string().required(),
      required:             a.boolean().required(),
      requiresDocument:     a.boolean().required(),
      requiresExpiration:   a.boolean().required(),
      driverVisible:        a.boolean().required(),   // appears in driver portal?
      driverActionable:     a.boolean().required(),   // driver can upload vs view-only
      status:               a.enum(['PENDING', 'AWAITING_DRIVER', 'PENDING_REVIEW', 'COMPLETE', 'WAIVED', 'NOT_APPLICABLE']),
      completedBy:          a.string(),
      completedAt:          a.datetime(),
      complianceDocumentId: a.string(),               // optional link
      sortOrder:            a.integer().required(),
      // ── Phased-template onboarding (all optional; legacy tasks read null) ──
      // Added for the Amazon driver onboarding flow. Ivan/Local tasks leave these null.
      phase:               a.integer(),               // 1-based phase index within the template
      owner:               a.enum(['DRIVER', 'OFFICE']),  // who is responsible for the task
      assignee:            a.string(),                // specific staff/driver assigned
      dueDate:             a.string(),                // YYYY-MM-DD
      templateId:          a.string(),                // OnboardingTemplate.id
      catalogVersion:      a.string(),                // CATALOG_VERSION at generation time
      links:               a.json(),                  // [{label,url}] form/policy links shown in the portal (editable)
    })
    .secondaryIndexes((index) => [
      index('entityId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Created by the Phase 2 compliance-scanner. Model defined now.
  ComplianceAlert: a
    .model({
      entityType:     a.enum(['DRIVER', 'TRUCK']),
      entityId:       a.string().required(),
      entityName:     a.string(),               // denormalized
      documentType:   a.string().required(),
      documentTitle:  a.string(),
      complianceDocumentId: a.string(),         // link back to the document
      expirationDate: a.date(),
      severity:       a.enum(['UPCOMING', 'URGENT', 'CRITICAL', 'EXPIRED']), // 31-60d / 8-30d / 0-7d / past
      acknowledged:   a.boolean().required(),
      acknowledgedBy: a.string(),
      acknowledgedAt: a.datetime(),
      emailSentAt:    a.datetime(),             // Phase 4
      resolvedAt:     a.datetime(),             // set when the document is renewed/replaced
    })
    // NOTE: Amplify GSIs can't key on a boolean, so there is no index on `acknowledged`.
    // The alert set is small; open-vs-acknowledged filtering is done client-side
    // (consistent with FuelTransaction/IntakeItem in this schema).
    .secondaryIndexes((index) => [
      index('entityId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Phase 4: expiration escalation rules. Admin-editable via /compliance settings.
  EscalationRule: a
    .model({
      documentType:         a.string().required(),   // a catalog key, or 'ALL'
      daysBeforeExpiration: a.integer().required(),  // 30 / 14 / 7 / 0
      recipients:           a.enum(['DRIVER', 'MANAGER', 'BOTH']),
      templateKey:          a.string().required(),
      active:               a.boolean().required(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Phase 4: one record per escalation email sent. Powers per-(alert, rule) dedup in
  // the scanner and the "Email history" sub-tab on the alert detail.
  EscalationEmailLog: a
    .model({
      alertId:              a.string().required(),
      entityType:           a.enum(['DRIVER', 'TRUCK']),
      entityName:           a.string(),
      documentType:         a.string(),
      daysBeforeExpiration: a.integer().required(),  // the rule threshold that fired
      templateKey:          a.string(),
      recipients:           a.string().array(),      // actual addresses emailed
      sentAt:               a.datetime().required(),
    })
    .secondaryIndexes((index) => [
      index('alertId'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Phase 3/4: single-row settings records (e.g. id 'GLOBAL') for kill switches and
  // manager-recipient lists. Both email paths default to PAUSED.
  ComplianceSettings: a
    .model({
      settingsKey:          a.string().required(),   // 'GLOBAL'
      portalEmailsPaused:   a.boolean().required(),   // default true (PAUSED)
      escalationEmailsPaused: a.boolean().required(), // default true (PAUSED)
      managerEmails:        a.string().array(),       // escalation manager recipients
      // documentTypes hidden from everyone except admins — pay-term paperwork the fleet
      // manager must not see. Editable here so it changes without a deploy.
      // NOTE: presentation-level only; the documents remain readable via the API.
      privateDocumentTypes: a.string().array(),
      // documentType → 'OFFICE' | 'DRIVER'. Who maintains each document; overrides the
      // catalog default so it can change without a deploy.
      documentResponsibility: a.json(),
    })
    .secondaryIndexes((index) => [
      index('settingsKey'),
    ])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Editable onboarding template (phased flows). One row per templateId (e.g.
  // 'amazon-driver-v1') holding the full phases[] as JSON. When present, kickoff reads
  // this instead of the code default, so staff can edit what onboarding looks like.
  OnboardingTemplateConfig: a
    .model({
      templateId: a.string().required(),   // e.g. 'amazon-driver-v1' — PK
      label:      a.string(),
      phases:     a.json(),                 // OnboardingPhase[] (see src/lib/onboardingTemplates.ts)
      updatedBy:  a.string(),
    })
    .identifier(['templateId'])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Fleet insurance ─────────────────────────────────────────────────────────
  // Insurance is entered per named PERIOD (a policy term, e.g. "2026 Policy Year") so the
  // Insurance page can compare spend period-over-period. One InsurancePeriod holds many
  // InsuranceLineItems: a per-truck or per-trailer annual amount, or a single workmans-comp
  // total. All amounts are ANNUAL and stored in cents (app convention; monthly = /12).
  InsurancePeriod: a
    .model({
      label:     a.string().required(),   // e.g. "2026 Policy Year"
      startDate: a.string(),              // YYYY-MM-DD (optional)
      endDate:   a.string(),              // YYYY-MM-DD (optional)
      isCurrent: a.boolean(),             // the period used for the "current insurance cost" card
      notes:     a.string(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  InsuranceLineItem: a
    .model({
      periodId:    a.string().required(), // InsurancePeriod.id
      kind:        a.string().required(), // 'TRUCK' | 'TRAILER' | 'WORKMANS_COMP'
      equipmentId: a.string(),            // Equipment.id for TRUCK/TRAILER; empty for WORKMANS_COMP
      unitNumber:  a.string(),            // denormalised for display
      annualCents: a.integer().required(),// annual insurance amount, in cents
      notes:       a.string(),
    })
    .secondaryIndexes((index) => [index('periodId')])
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // Pay-credit approval gate: NOTIFY (Slack DM to Ryne after a non-owner adds a credit),
  // APPROVE / REJECT (owner or ADMIN only, enforced in the Lambda).
  managePayCredit: a
    .mutation()
    .arguments({
      action:   a.string().required(),   // 'NOTIFY' | 'APPROVE' | 'REJECT'
      creditId: a.id().required(),
      reason:   a.string(),              // rejection reason
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(payCreditApproval)),

  // Notify Slack when an IntakeItem status changes.
  // Called fire-and-forget from the frontend after a successful updateIntakeItem.
  notifySlackStatusChange: a
    .mutation()
    .arguments({
      intakeItemId: a.id().required(),
      oldStatus:    a.string(),
      newStatus:    a.string().required(),
      actorName:    a.string(),
      proNumber:    a.string(),     // included in DONE message for BCAT items
      reassignedTo: a.string(),     // set (display name) when posting a reassignment reply
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(slackStatusNotifier)),

  manageUsers: a
    .query()
    .arguments({
      action:   a.string().required(),
      // Step I: the role/team/claim/profile actions. `input` is a JSON string
      // carrying whatever the action needs beyond these scalars — one argument
      // instead of a dozen, the way every TMS router already takes its input.
      role:     a.string(),
      input:    a.string(),
      email:    a.string(),
      username: a.string(),
      pages:    a.string(),
      isAdmin:  a.boolean(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(userManagement)),

  // Send a driver-facing onboarding email via SES.
  // 'invite' starts the hiring paperwork; 'appInvite' gives an already-hired driver a
  // link to set up their driver-app sign-in. Honors the portalEmailsPaused kill switch
  // (default PAUSED) inside the Lambda for every type EXCEPT appInvite, which a person
  // presses by hand for one driver and therefore must actually send.
  sendOnboardingEmail: a
    .mutation()
    .arguments({
      type:          a.string().required(),   // 'invite' | 'appInvite' | 'rejected' | 'declined' | 'complete'
      driverId:      a.string(),
      inviteId:      a.string(),
      itemLabel:     a.string(),
      reason:        a.string(),
      portalBaseUrl: a.string(),               // caller's origin → correct portal link in the email
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(onboardingEmailer)),

  // Email a driver their weekly pay statement as a PDF attachment. The frontend
  // builds the branded PDF (jsPDF) and passes it as base64; the Lambda wraps it in
  // a MIME message and sends via SES.
  sendDriverPayEmail: a
    .mutation()
    .arguments({
      to:          a.string().required(),
      cc:          a.string(),
      driverName:  a.string(),
      periodLabel: a.string(),
      subject:     a.string(),
      bodyText:    a.string(),
      filename:    a.string(),
      pdfBase64:   a.string().required(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(driverPayEmailer)),

  // Read an Amazon Relay trips-list screenshot into structured trip rows for the
  // Driver Pay import (upload or paste an image instead of a CSV). The frontend
  // downscales the image and previews the rows before anything is saved.
  // Read a rate confirmation (PDF/image) into pickup/delivery appointment date-times.
  // Non-Batory loads auto-fill + auto-confirm their appts from this.
  // Send an appointment-request email to a facility's appt contact (Appts page).
  sendApptRequestEmail: a
    .mutation()
    .arguments({
      to:      a.string().required(),
      cc:      a.string(),
      subject: a.string().required(),
      body:    a.string().required(),
      replyTo: a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(apptRequestEmailer)),

  parseRateConfirm: a
    .mutation()
    .arguments({
      fileBase64: a.string().required(),
      mediaType:  a.string(),
      todayISO:   a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(rateconParser)),

  parseTripScreenshot: a
    .mutation()
    .arguments({
      imageBase64: a.string().required(),
      mediaType:   a.string(),
      todayISO:    a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tripScreenshotParser)),

  // Email a customer their Best Care Auto Transport vehicle quote as branded HTML.
  // The frontend builds the HTML (identical to the on-screen preview); the Lambda
  // sends it from ruben@bcatcorp.com and always BCCs cars@bcatcorp.com.
  sendVehicleQuoteEmail: a
    .mutation()
    .arguments({
      to:      a.string().required(),
      subject: a.string().required(),
      html:    a.string().required(),
      replyTo: a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(vehicleQuoteEmailer)),

  // ── Cash Flow (STANDALONE) ──────────────────────────────────────────────────
  // A manual weekly cash-flow forecast for BCAT + IVAN. These two tables are
  // deliberately isolated: no relations, no shared IDs, and nothing else in the app
  // reads or writes them. Every value is typed in on the Cash Flow page. Do NOT wire
  // these to Load/Invoice/ExpenseRecord — the page's whole premise is that the
  // operator enters the numbers by hand.
  //
  // Money is stored in integer cents, same as the insurance module.

  // The current input set. One active row (isCurrent) is read on page load; older
  // rows are kept so an input set can be traced back if a figure is questioned.
  CashFlowInputs: a
    .model({
      weekOf:                  a.date().required(),
      isCurrent:               a.boolean().required(),
      cashBcatCents:           a.integer().required(),
      cashIvanCents:           a.integer().required(),
      ar30Cents:               a.integer().required(),
      ar120Cents:              a.integer().required(),
      ar120CollectionRate:     a.float().required(),   // 0–1
      apBcatAgingCents:        a.integer().required(),
      apBcatExpectedCents:     a.integer().required(),
      apBcatAmexCents:         a.integer().required(),
      apIvanCcCents:           a.integer().required(),
      apIvanMiscCents:         a.integer().required(),
      recurringRevenueCents:   a.integer().required(),
      recurringExpensesCents:  a.integer().required(),
      // Months the payables backlog is spread over (1 = pay it all in month 1).
      payablesSpreadMonths:    a.integer(),
      minCashThresholdCents:   a.integer(),
      notes:                   a.string(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // One appended row per week — the history log behind the trend chart. Snapshots the
  // headline figures plus the projection it produced, so a past week still shows the
  // forecast it was based on even after the model's assumptions change.
  CashFlowWeekLog: a
    .model({
      weekOf:               a.date().required(),
      totalCashCents:       a.integer().required(),
      ar30Cents:            a.integer().required(),
      ar120Cents:           a.integer().required(),
      totalPayablesCents:   a.integer().required(),
      projectedLowCents:    a.integer().required(),
      projectedEndingCents: a.integer().required(),
      // Months of runway at the time of the snapshot. Null = wasn't burning that week,
      // which is meaningfully different from zero and must not collapse into it.
      runwayMonths:         a.integer(),
      notes:                a.string(),
    })
    // No client subscribes to this model (see TMS_DESIGN §12): dropping the three
    // subscription resolvers keeps a fresh stack create under the CloudFormation cap.
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated()]),

  // ── Weekly Cash Check-in ───────────────────────────────────────────────────
  // Cash check-ins and the assumptions that drive the cash outlook. ADMIN group has
  // full CRUD; every authenticated user can read. Floats are whole dollars on the
  // frontend; the JSON fields hold the run-rate, one-time items, and factoring scenario.

  CashCheckIn: a
    .model({
      date:            a.string().required(),   // YYYY-MM-DD
      cash:            a.float().required(),    // whole dollars
      ar:              a.float(),               // receivables outstanding
      ap:              a.float(),               // payables outstanding
      cards:           a.float(),               // credit cards owed
      bcatMtdProfit:   a.float(),               // BCAT month-to-date profit
      ivanMtdProfit:   a.float(),               // Ivan month-to-date profit
      amazonMtdProfit: a.float(),               // Amazon DSP month-to-date profit
      note:            a.string(),
      createdBy:       a.string(),              // user email
    })
    .authorization((allow) => [
      allow.groups(['ADMIN']),
      allow.authenticated().to(['read']),
    ]),

  CashSettings: a
    .model({
      id:        a.id().required(),         // 'default'
      floor:     a.float().default(25000),  // cash floor to hold
      months:    a.integer().default(12),   // months in outlook (3..12)
      runrate:   a.json().required(),       // Record<center,{fixed,profit,lagMonths}>
      items:     a.json().required(),       // {ym,label,amount}[]
      factoring: a.json().required(),       // {on,start,stop,eligible,fee,advance}
      // Biweekly Slack reminder: the morning after every 14th day from payrollAnchor,
      // posted to slackChannel by the cash-checkin-reminder Lambda. Blank = off.
      payrollAnchor: a.string(),            // YYYY-MM-DD of a payroll day
      slackChannel:  a.string(),            // Slack channel/user ID
      lastReminderFor: a.string(),          // payroll date (YYYY-MM-DD) last reminded about — re-run guard
    })
    .authorization((allow) => [
      allow.groups(['ADMIN']),
      allow.authenticated().to(['read']),
    ]),

  // Post to Slack #appts-ivan about an appointment. Fired by the client on a TRANSITION
  // only — into NEED, or a time change on a stop already asked about — so re-saving a
  // load stays quiet.
  //
  // `kind: 'updated'` with a `threadTs` replies inside the thread that asked, which is
  // what keeps one appointment's history in one place instead of scattered posts.
  // Returns { ok, ts }; the caller persists ts on the stop as apptThreadTs.
  notifyApptNeeded: a
    .mutation()
    .arguments({
      stopKind:     a.string().required(),   // 'pickup' | 'delivery'
      kind:         a.string(),              // 'needed' (default) | 'updated'
      threadTs:     a.string(),              // reply into this thread when updating
      apptLabel:    a.string(),              // e.g. "Aug 20, 2026 · 09:30"
      aljexId:      a.string(),
      pickupNumber: a.string(),
      customer:     a.string(),
      location:     a.string(),
      apptDate:     a.string(),
      actorName:    a.string(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(apptNeedNotifier)),

  // Live Google rating + review count for the Best Care Auto Transport listing,
  // shown as a CTA in the quote email. Returns { configured, ok, rating, total, url }.
  getGoogleReviews: a
    .query()
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(googleReviews)),

  // Phase 1: all directory, config, and load writes route through this Lambda.
  // Actions: UPSERT_CUSTOMER, UPSERT_LOCATION, ARCHIVE_CUSTOMER, ARCHIVE_LOCATION,
  // SAVE_DIVISION, SAVE_SETTINGS, PREVIEW_MERGE_LOCATIONS, MERGE_LOCATIONS, RESUME_MERGE.
  // Loads stay on the generated mutations; the merge repoint is the only Load write here.
  // Step J adds the integration framework: LIST_INTEGRATIONS, CONNECT_INTEGRATION,
  // VALIDATE_INTEGRATION, SAVE_INTEGRATION_SETTINGS, DISCONNECT_INTEGRATION, RUN_STUB,
  // CONNECT_QUICKBOOKS, REFRESH_QUICKBOOKS, PREVIEW_QBO_SYNC, ISSUE_API_CLIENT,
  // REVOKE_API_CLIENT — owner/ADMIN only. They write the Integration table and SSM
  // under /bcat/integrations/<poolId>/; this Lambda holds no grant on Shipment,
  // Order, Load, Invoice or FactoringItem, so no integration can reach AR.
  tmsDirectoryActions: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsDirectoryActions)),

  // Step B: every Shipment / Order / Load-carrier / charge write goes through this
  // Lambda. Actions: CREATE_SHIPMENT, SAVE_ORDER_FORM, CHECK_CREDIT, SUBMIT_ORDER,
  // SET_SHIPMENT_STATUS, SET_LOAD_STATUS, DELETE_SHIPMENT, RESTORE_SHIPMENT,
  // TENDER_RESPOND, DUPLICATE_SHIPMENT, UPDATE_STOP, ASSIGN_ASSET, ASSIGN_CARRIER,
  // REMOVE_LOAD_CARRIER, RECALC_CHARGES, SET_AR_STATUS, GET_SHIPMENT_BUNDLE.
  // Load itself is written with the generated updateLoad mutation so the calendar's
  // subscriptions still fire.
  tmsShipmentActions: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsShipmentActions)),

  // Step K: every workflow/AI-agent read and disposition goes through this Lambda.
  // Actions: LIST_RUNS, GET_RUN, LIST_RUNS_FOR_SHIPMENT, LIST_EXCEPTIONS, RETRY_RUN,
  // LINK_RUN, SET_RUN_PARTY, DISMISS_RUN, RESOLVE_EXCEPTION, SAVE_FEEDBACK,
  // RUN_SAMPLE, BACKFILL_AP, SWEEP_STALLED. None of them creates freight: applying a
  // proposal is still CREATE_SHIPMENT / SAVE_QUOTE / RECORD_BILL under the person's
  // own identity.
  tmsWorkflowActions: a
    .mutation()
    .arguments({ action: a.string().required(), input: a.json() })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(workflowAgent)),

  // Step AB: the per-rep Gmail spot quoter. Actions: SPOT_STATUS, SPOT_OAUTH_START,
  // SPOT_OAUTH_FINISH, SPOT_CONNECT_SIMULATED, SPOT_DISCONNECT, SPOT_SET_PAUSED,
  // SPOT_PURGE_MINE, SPOT_SAVE_MY_SETTINGS, SPOT_POLL_NOW, SPOT_LIST_REQUESTS,
  // SPOT_GET_REQUEST, SPOT_COUNT, SPOT_ADD_MANUAL, SPOT_UPDATE_FIELDS, SPOT_SET_CUSTOMER,
  // SPOT_SUGGEST_RESPONSE, SPOT_LOG_COPIED, SPOT_MARK_SENT, SPOT_DISMISS, SPOT_MARK_OUTCOME,
  // SPOT_SAVE_SETTINGS, SPOT_ADMIN_DISCONNECT and the dev-only SPOT_SIM_*. The same
  // Lambda answers the five-minute poll rule. The mailbox is READ-ONLY: a reply is a
  // suggested text the rep copies; nothing is drafted or sent.
  tmsSpotActions: a
    .mutation()
    .arguments({ action: a.string().required(), input: a.json() })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsSpotQuoter)),

  // Step AG: the Accounting AP inbox (Lambda tms-ap-inbox). Actions: AP_INBOX_STATUS,
  // AP_INBOX_PREVIEW_LINK, AP_INBOX_SYNC_NOW, AP_INBOX_LINK, AP_INBOX_MARK_CREATED,
  // AP_INBOX_CREATE_VENDOR_BILL, AP_INBOX_DISMISS, AP_INBOX_REVERT, AP_INBOX_SAVE_SETTINGS,
  // AP_INBOX_OAUTH_*, and the dev-only AP_INBOX_SIM_*. The same Lambda answers the hourly rule.
  // The mailbox is READ-ONLY; nothing is sent, drafted, approved or paid.
  tmsApInboxActions: a
    .mutation()
    .arguments({ action: a.string().required(), input: a.json() })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsApInbox)),

  // Step AB: CRM bones. Actions: CRM_GET_ACCOUNT, CRM_LIST_ACCOUNTS, CRM_ADD_ACTIVITY,
  // CRM_ADD_TASK, CRM_COMPLETE_TASK, CRM_SET_NEXT_STEP, CRM_LIST_FOLLOWUPS,
  // CRM_UPSERT_CONTACT, CRM_CLAIM_DOMAIN, CRM_ASSIGN_OWNER, CRM_BACKFILL.
  tmsCrmActions: a
    .mutation()
    .arguments({ action: a.string().required(), input: a.json() })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsCrmActions)),

  // Step C: every carrier-directory write goes through this Lambda. Actions:
  // UPSERT_CARRIER, SET_CARRIER_STATUS, UPSERT_CONTACT, ARCHIVE_CONTACT,
  // UPSERT_PAYMENT_METHOD, ARCHIVE_PAYMENT_METHOD, PREPARE_DOCUMENT,
  // COMMIT_DOCUMENT, DELETE_DOCUMENT, SAVE_CARRIER_SETTINGS.
  // Booking a carrier onto a load is tmsShipmentActions' BOOK_CARRIER — that is
  // where the transaction across the shipment tables already lives.
  tmsCarrierActions: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsCarrierActions)),

  // Step D: tracking links and the texts/e-mails that carry them. Kept off
  // tmsShipmentActions so Twilio, SES, Cognito and the dispatch tables stay off
  // that router's role. Actions: SEND_TRACKING_LINK, REVOKE_TRACKING_LINK,
  // SEND_CUSTOMER_LINK, REVOKE_CUSTOMER_LINK, TEXT_DRIVER, SAVE_TRACKING_SETTINGS.
  // Logging a check call moves Load status and money, so it stays in tmsShipmentActions.
  tmsTrackingActions: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsTrackingActions)),

  // Step F: everything that posts money against a customer — generate/e-mail/void an
  // invoice, receive a payment, issue a credit, write off, reverse, hand an invoice to
  // the factor. Its own router because tmsShipmentActions admits anyone with
  // `page-loads`, and a ledger is not a dispatch board: this one is gated to
  // owner / ADMIN / `page-invoicing`, with every posting action admin-only by default.
  tmsFinanceActions: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsFinanceActions)),

  // Phase 1: server-side geocoding, Places autocomplete, and place details.
  tmsGeocode: a
    .query()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsGeocode)),

  // JobsDone POD custom action router. All access goes through this mutation so
  // the backend controls tenant isolation, S3 presigned URLs, and conditional writes.
  managePods: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(podActions)),

  // OTR Solutions factoring router. Actions: resolve, assemble, setMc,
  // brokerCheck, submit, syncStatus. Submitting is human-initiated only — the
  // handler refuses unless every required field and both documents are present.
  manageOtr: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(otrActions)),

  // ── Dispatch: texts and calls with drivers through the Twilio number ──────
  // Rows are written by the two dispatch Lambdas; the page only reads. One row per phone.
  DispatchConversation: a
    .model({
      phone:         a.string().required(),   // E.164
      driverId:      a.string(),
      driverName:    a.string(),              // snapshot for the list; re-resolved on link
      displayName:   a.string(),              // staff label for a number that is not a driver
      status:        a.enum(['OPEN', 'ARCHIVED']),
      lastMessageAt: a.datetime(),
      lastPreview:   a.string(),
      lastDirection: a.enum(['IN', 'OUT']),
      lastKind:      a.string(),
      lastSentBy:    a.string(),              // staff email behind the last OUT message
      lastStatusAt:  a.datetime(),            // the driver's last app status update (on site, departed, POD…)
      lastStatusText: a.string(),
      unreadCount:   a.integer(),
      assignedTo:    a.string(),              // primary dispatcher (staff email)
      assignedBackup: a.string(),             // backup dispatcher
      nudgedFor:     a.datetime(),            // the lastMessageAt a Slack nudge was sent for
      nudgeStage:    a.integer(),             // 1 = primary pinged, 2 = backup pinged
      lastReadAt:    a.datetime(),
      lastReadBy:    a.string(),
      slackChannelId:   a.string(),           // the driver's own Slack channel (bridge)
      slackChannelName: a.string(),
    })
    .secondaryIndexes((index) => [index('phone'), index('slackChannelId')])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  DispatchMessage: a
    .model({
      conversationId:  a.string().required(),
      phone:           a.string().required(),
      direction:       a.enum(['IN', 'OUT']),
      kind:            a.enum(['SMS', 'MMS', 'CALL', 'VOICEMAIL', 'NOTE', 'STATUS']),   // STATUS: driver-app stop events
      body:            a.string(),
      media:           a.json(),              // [{ key, contentType }] in S3 dispatch-media/
      twilioSid:       a.string(),            // MessageSid / CallSid / RecordingSid
      status:          a.string(),            // received|queued|sent|delivered|failed|ringing|answered|missed|voicemail
      errorCode:       a.string(),
      errorMessage:    a.string(),
      sentBy:          a.string(),            // staff email for OUT
      at:              a.datetime().required(),
      callDurationSec: a.integer(),
      recordingKey:    a.string(),
      transcript:      a.string(),
      via:             a.string(),            // 'app' | 'slack' for OUT
      slackTs:         a.string(),
    })
    .secondaryIndexes((index) => [
      index('conversationId').sortKeys(['at']),
      index('twilioSid'),
    ])
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Single row (id 'default'): who the phones ring, voicemail, Slack, auto-reply.
  DispatchSettings: a
    .model({
      forwardTo:        a.json(),             // [{ name, phone }]
      ringSeconds:      a.integer(),
      greeting:         a.string(),
      voicemailEnabled: a.boolean(),
      slackChannelId:   a.string(),
      autoReply:        a.string(),
      introText:        a.string(),           // the first text to a driver; {name} and {number} are filled in
      slackMirror:      a.boolean(),          // one Slack channel per driver, both ways
      slackInviteEmails: a.json(),            // staff emails invited into every driver channel
      dispatcherContacts: a.json(),           // [{ email, name, phone }] — a driver's dispatcher's own number, shown in their app
    })
    .disableOperations(['subscriptions'])
    .authorization((allow) => [allow.authenticated().to(['read'])]),

  // Step N1: bulk import from Aljex CSV. Owner/ADMIN only. Idempotent by file hash;
  // dry-run preview; per-row error CSV uploaded to S3.
  tmsAljexImport: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsAljexImport)),

  // Aljex-exit Phase 0: backup status, S3 export and export-everything CSV. Owner/ADMIN
  // only (the Lambda checks). The Lambda reads DynamoDB directly, so it holds no schema grant.
  tmsDataSafety: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(tmsDataSafety)),

  // Dispatch router: send, start, markRead, assign, link, archive, reopen, note,
  // mediaUrl, status, getSettings, saveSettings. Requires the page-dispatch group.
  manageDispatch: a
    .mutation()
    .arguments({
      action: a.string().required(),
      input:  a.json(),
    })
    .returns(a.json())
    .authorization((allow) => [allow.authenticated()])
    .handler(a.handler.function(dispatchActions)),
})).authorization((allow) => [
  // Phase 1: tmsDirectoryActions Lambda invokes the AppSync API via IAM auth
  // (generated mutations for Load, plus queries for Customer/Location/Division/etc.).
  allow.resource(tmsDirectoryActions).to(['query', 'mutate']),
  // Step B: tmsShipmentActions writes Load through the generated updateLoad mutation
  // for the same reason (subscriptions), and reads Customer/TmsSettings/Driver.
  allow.resource(tmsShipmentActions).to(['query', 'mutate']),
  // Step C: tmsCarrierActions owns the four carrier tables through the SDK and
  // reaches the generated queries over IAM for the rows it only reads.
  allow.resource(tmsCarrierActions).to(['query', 'mutate']),
  // Step D: tmsTrackingActions owns TrackingLink through the SDK and reads
  // Shipment/Order/Load/LoadCarrier/Customer over IAM.
  allow.resource(tmsTrackingActions).to(['query', 'mutate']),
  // Step F: tmsFinanceActions owns Invoice and ArPayment through the SDK and reads
  // Order/Shipment/Load/LoadCharge/Customer/Division over IAM.
  allow.resource(tmsFinanceActions).to(['query', 'mutate']),
  // Step N1: tmsAljexImport writes Shipment/Order/Load/LoadFinancials/LoadCharge
  // and reads Customer/Location/Division/TmsSettings over IAM.
  allow.resource(tmsAljexImport).to(['query', 'mutate']),
  // Step K: workflowAgent deliberately holds NO schema grant — it reads its tables
  // directly over DynamoDB, so an appsync:GraphQL grant on every Query field (Invoice
  // and FactoringItem reads included) would be authority nothing exercises.
])

export type Schema = ClientSchema<typeof schema>

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
  },
})
