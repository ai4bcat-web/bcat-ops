import { canonicalEquipment, CAPACITY_EQUIPMENT, type CapacityCard } from '@/lib/capacityBoard'

/** The card's fields as the form holds them: everything text, so a half-typed number never fights the person. */
export interface FormValues {
  availableFrom: string
  availableTo: string
  origin: string
  destination: string
  originZip: string
  destinationZip: string
  originRadiusMi: string
  destinationRadiusMi: string
  pickupTimeFrom: string
  pickupTimeTo: string
  deliveryTimeFrom: string
  deliveryTimeTo: string
  equipment: string
  loadType: string
  lengthFt: string
  weightLbs: string
  minRatePerMile: string
  comments: string
  driverId: string
}

export function initialValues(card: CapacityCard | null, day: string): FormValues {
  if (card) {
    return {
      availableFrom: card.availableFrom, availableTo: card.availableTo,
      origin: card.origin, destination: card.destination, originZip: card.originZip ?? '', destinationZip: card.destinationZip ?? '',
      originRadiusMi: card.originRadiusMi != null ? String(card.originRadiusMi) : '', destinationRadiusMi: card.destinationRadiusMi != null ? String(card.destinationRadiusMi) : '',
      pickupTimeFrom: card.pickupTimeFrom ?? '', pickupTimeTo: card.pickupTimeTo ?? '', deliveryTimeFrom: card.deliveryTimeFrom ?? '', deliveryTimeTo: card.deliveryTimeTo ?? '',
      equipment: canonicalEquipment(card.equipment), loadType: card.loadType,
      lengthFt: String(card.lengthFt), weightLbs: card.weightLbs != null ? String(card.weightLbs) : '',
      minRatePerMile: card.minRatePerMileCents != null ? (card.minRatePerMileCents / 100).toFixed(2) : '',
      comments: card.comments ?? '', driverId: card.driverId ?? '',
    }
  }
  return {
    availableFrom: day, availableTo: day, origin: '', destination: '', originZip: '', destinationZip: '', originRadiusMi: '', destinationRadiusMi: '',
    pickupTimeFrom: '', pickupTimeTo: '', deliveryTimeFrom: '', deliveryTimeTo: '', equipment: CAPACITY_EQUIPMENT[0].value, loadType: 'FULL', lengthFt: String(CAPACITY_EQUIPMENT[0].defaultLengthFt),
    weightLbs: '', minRatePerMile: '', comments: '', driverId: '',
  }
}
