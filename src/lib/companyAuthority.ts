import { OWN_FLEET_MCS } from './ownFleet'

/**
 * BCAT's own operating authority (Ivan Cartage), the numbers painted on the trucks and printed on every rate confirmation. Company
 * identifiers, not secrets. The MC comes from the own-fleet list so there is one place to change it; the DOT matches the one the OTR
 * invoice integration sends as ClientDOT (amplify/backend.ts).
 */
export const BCAT_MC = OWN_FLEET_MCS[0]
export const BCAT_DOT = '547328'
