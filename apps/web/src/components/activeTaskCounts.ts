import type { Task } from '@task-manager/shared/model'

interface CounterTask {
  task: Pick<Task, 'id' | 'status' | 'cancelled'>
  unit: { id: string } | null
}

/** Receives the already visible tasks; department membership comes from the resolved task's unit. */
export function activeTaskCounts<Unit extends { id: string }>(visible: readonly CounterTask[], units: readonly Unit[]) {
  const counted = new Set<string>()
  const byUnit = new Map<string, number>()
  for (const { task, unit } of visible) {
    if (task.cancelled || (task.status !== 'new' && task.status !== 'in_progress') || counted.has(task.id)) continue
    counted.add(task.id)
    if (unit) byUnit.set(unit.id, (byUnit.get(unit.id) ?? 0) + 1)
  }
  return {
    taskCount: counted.size,
    unitCounts: units.map((unit) => ({ unit, count: byUnit.get(unit.id) ?? 0 })),
  }
}
