import { createContext, useContext } from 'react'
import type { DriverAvailability } from '@/lib/apiClient'

/** The approved time off the calendar is showing, so a driver picker deep in the planner can refuse an off day. */
const TimeOffContext = createContext<readonly DriverAvailability[]>([])
export const TimeOffProvider = TimeOffContext.Provider
export const useTimeOff = () => useContext(TimeOffContext)
