import { createContext, useCallback, useContext, useState, type ReactNode } from 'react'
import type { Lookup } from '../workspace'
import { EmployeeCard } from './EmployeeCard'
import { employeeTarget, type EmployeeTarget } from './employeeNavigation'

const OpenEmployee = createContext<(userId: string) => void>(() => {})
const OpenEmployeeTarget = createContext<(target: EmployeeTarget) => void>(() => {})
export const useOpenEmployeeTarget = () => useContext(OpenEmployeeTarget)

/** Opens the employee card from anywhere: names in tasks and chats, the structure page, the card itself. */
export function useOpenEmployee(): (userId: string) => void {
  return useContext(OpenEmployee)
}

/** Holds the open employee card; MainScreen wraps the app in it. */
export function EmployeeCardHost({ lookup, onChanged, children, onOpenEmployee }: { lookup: Lookup; onChanged: () => Promise<void>; children: ReactNode; onOpenEmployee?: (target: EmployeeTarget) => void }) {
  const [userId, setUserId] = useState<string | null>(null)
  const openTarget = useCallback((target: EmployeeTarget) => onOpenEmployee ? onOpenEmployee(target) : setUserId(target.employeeId), [onOpenEmployee])
  const open = useCallback((id: string) => openTarget(employeeTarget(id)), [openTarget])
  return (
    <OpenEmployee.Provider value={open}>
    <OpenEmployeeTarget.Provider value={openTarget}>
      {children}
      {!onOpenEmployee && userId && (
        <EmployeeCard key={userId} userId={userId} lookup={lookup} onOpen={open} onChanged={onChanged} onClose={() => setUserId(null)} />
      )}
    </OpenEmployeeTarget.Provider>
    </OpenEmployee.Provider>
  )
}
