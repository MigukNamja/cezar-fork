/** Stable ids persisted in `~/.cezar/ui-state.json`; never derive them from labels. */
export const TASK_COLUMN_IDS = [
  'status',
  'task',
  'workflow',
  'branch',
  'diff',
  'reference',
  'tokens',
  'cost',
  'planLimit',
  'cpu',
  'memory',
  'started',
] as const

export type TaskColumnId = (typeof TASK_COLUMN_IDS)[number]

export interface TaskColumnDefinition {
  id: TaskColumnId
  label: string
  canHide: boolean
  defaultExpanded: boolean
  align: 'left' | 'right'
  /** Preferred width when shown. Task deliberately has none and receives the flexible remainder. */
  width?: string
  capability?: 'tokens' | 'cost'
  /** One-line explanation behind an ⓘ beside the shown header. */
  hint?: string
}

/**
 * The one ordered description of the desktop Tasks table. Header, colgroup, and every row consume
 * this list so capability-hidden and hidden columns cannot drift structurally.
 */
export const TASK_COLUMNS = [
  // A dot, or a dot and a short word: 116px is "needs review" in its pill plus the cell's padding
  // (measured in Inter 500/12px), the widest of the common open labels — narrower clips it.
  { id: 'status', label: 'Status', canHide: false, defaultExpanded: true, align: 'left', width: '116px' },
  { id: 'task', label: 'Task', canHide: false, defaultExpanded: true, align: 'left' },
  {
    id: 'workflow',
    label: 'Workflow',
    canHide: true,
    defaultExpanded: true,
    align: 'left',
    width: '124px',
  },
  {
    id: 'branch',
    label: 'Branch',
    canHide: true,
    defaultExpanded: false,
    align: 'left',
    width: '128px',
  },
  { id: 'diff', label: '±', canHide: true, defaultExpanded: true, align: 'left', width: '78px' },
  {
    id: 'reference',
    label: 'Ref',
    canHide: true,
    defaultExpanded: true,
    align: 'left',
    width: '76px',
  },
  {
    id: 'tokens',
    label: 'IN / OUT',
    canHide: true,
    defaultExpanded: true,
    align: 'right',
    width: '112px',
    capability: 'tokens',
  },
  {
    id: 'cost',
    label: 'Cost',
    canHide: true,
    defaultExpanded: true,
    align: 'right',
    width: '76px',
    capability: 'cost',
  },
  // Optional (plan-usage design, screen 4): hidden until chosen, and only then is the ledger asked.
  {
    id: 'planLimit',
    label: 'Plan limit',
    canHide: true,
    defaultExpanded: false,
    align: 'right',
    width: '144px',
    hint: "Each task's estimated share of its Claude or Codex account's 5-hour limit. Providers report usage per account, so busy periods are split by each task's cost.",
  },
  { id: 'cpu', label: 'CPU', canHide: true, defaultExpanded: true, align: 'right', width: '68px' },
  {
    id: 'memory',
    label: 'Mem',
    canHide: true,
    // Shown, as on main: a stored choice only exists for columns a user toggled, so flipping
    // the default would hide Mem for every existing user too.
    defaultExpanded: true,

    align: 'right',
    width: '88px',
  },
  {
    id: 'started',
    label: 'Started',
    canHide: true,
    defaultExpanded: true,
    align: 'right',
    width: '82px',
  },
] as const satisfies readonly TaskColumnDefinition[]

export type NormalizedExpandedColumns = Partial<Record<TaskColumnId, boolean>>

const TASK_COLUMN_BY_ID = new Map<TaskColumnId, TaskColumnDefinition>(
  TASK_COLUMNS.map((column) => [column.id, column]),
)

function booleanEntries(raw: unknown): Record<string, boolean> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
  )
}

/** Rendering reads known, toggleable booleans only; malformed user-edited state acts as absent. */
export function normalizeExpandedColumns(raw: unknown): NormalizedExpandedColumns {
  const normalized: NormalizedExpandedColumns = {}
  for (const [id, expanded] of Object.entries(booleanEntries(raw))) {
    const column = TASK_COLUMN_BY_ID.get(id as TaskColumnId)
    if (column?.canHide) normalized[column.id] = expanded
  }
  return normalized
}

/** Status and Task are immutable even if a user manually writes false for either id. */
export function isColumnExpanded(
  id: TaskColumnId,
  normalized: NormalizedExpandedColumns,
): boolean {
  const column = TASK_COLUMN_BY_ID.get(id)
  if (!column) return true
  if (!column.canHide) return true
  return normalized[id] ?? column.defaultExpanded
}

/**
 * Compose one toggle from the raw cache value. Valid unknown ids survive for forward
 * compatibility; malformed values are omitted so this bounded map can pass the PUT contract.
 */
export function toggleExpandedColumn(raw: unknown, id: TaskColumnId): Record<string, boolean> {
  const current = booleanEntries(raw)
  const column = TASK_COLUMN_BY_ID.get(id)
  if (!column?.canHide) return current
  return {
    ...current,
    [id]: !isColumnExpanded(id, normalizeExpandedColumns(raw)),
  }
}

/** The controls (checkbox) column's width in the colgroup. */
export const CONTROLS_COLUMN_WIDTH_PX = 36
/** The Task column's floor for a root row; `taskCellMinWidth` in tasks-table.ts adds the indent. */
export const TASK_COLUMN_MIN_PX = 220

/** The narrowest the fixed-layout table may get before the Task column would drop under its floor.
 *  Hidden columns contribute nothing — their width belongs to the Task column's remainder. */
export function tableMinWidth(
  columns: readonly TaskColumnDefinition[],
  normalized: NormalizedExpandedColumns,
  controls: boolean,
): number {
  let total = (controls ? CONTROLS_COLUMN_WIDTH_PX : 0) + TASK_COLUMN_MIN_PX
  for (const column of columns) {
    if (column.width === undefined) continue
    if (isColumnExpanded(column.id, normalized)) total += Number.parseFloat(column.width)
  }
  return total
}

export function taskColumnsForCapabilities(capabilities: {
  tokens: boolean
  cost: boolean
}): readonly TaskColumnDefinition[] {
  return TASK_COLUMNS.filter((column: TaskColumnDefinition) => {
    return column.capability === undefined || capabilities[column.capability]
  })
}
