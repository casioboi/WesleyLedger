import type { CustomLinesPayload } from '../ledger/customLinesStore'
import type { LedgerTransaction } from '../ledger/ledgerTypes'
import type { LedgerSettings } from './firestoreSyncService'

export type LedgerRecoverySnapshot = {
  format: 'wesleyledger-recovery'
  version: 1
  userId: string
  projectId: string
  exportedAt: string
  transactions: LedgerTransaction[]
  settings: LedgerSettings
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTransaction(value: unknown): LedgerTransaction | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    !value.id.trim() ||
    value.id.includes('/') ||
    typeof value.dateIso !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.dateIso) ||
    (value.kind !== 'income' && value.kind !== 'expenditure') ||
    typeof value.lineId !== 'string' ||
    !value.lineId.trim() ||
    typeof value.amountMinor !== 'number' ||
    !Number.isSafeInteger(value.amountMinor) ||
    value.amountMinor < 0 ||
    typeof value.createdAt !== 'string' ||
    (value.note !== undefined && typeof value.note !== 'string')
  ) {
    return null
  }
  return {
    id: value.id,
    dateIso: value.dateIso,
    kind: value.kind,
    lineId: value.lineId,
    amountMinor: value.amountMinor,
    createdAt: value.createdAt,
    ...(typeof value.note === 'string' ? { note: value.note } : {}),
  }
}

function parseCustomLines(value: unknown): CustomLinesPayload | null {
  if (!isRecord(value)) return null
  const parseLines = (input: unknown) => {
    if (!Array.isArray(input)) return null
    const lines: CustomLinesPayload['addedIncomeLines'] = []
    for (const entry of input) {
      if (
        !isRecord(entry) ||
        typeof entry.id !== 'string' ||
        !entry.id.trim() ||
        typeof entry.sectionId !== 'string' ||
        !entry.sectionId.trim() ||
        typeof entry.sectionTitle !== 'string' ||
        !entry.sectionTitle.trim() ||
        typeof entry.label !== 'string' ||
        !entry.label.trim() ||
        (entry.defaultGriEligible !== undefined &&
          typeof entry.defaultGriEligible !== 'boolean')
      ) {
        return null
      }
      lines.push({
        id: entry.id,
        sectionId: entry.sectionId,
        sectionTitle: entry.sectionTitle,
        label: entry.label,
        ...(typeof entry.defaultGriEligible === 'boolean'
          ? { defaultGriEligible: entry.defaultGriEligible }
          : {}),
      })
    }
    return lines
  }
  const addedIncomeLines = parseLines(value.addedIncomeLines)
  const addedExpenditureLines = parseLines(value.addedExpenditureLines)
  if (!addedIncomeLines || !addedExpenditureLines) return null
  const ids = [...addedIncomeLines, ...addedExpenditureLines].map((line) => line.id)
  if (new Set(ids).size !== ids.length) return null

  const renamedLines: Record<string, string> = {}
  if (!isRecord(value.renamedLines)) return null
  for (const [id, label] of Object.entries(value.renamedLines)) {
    if (typeof label !== 'string') return null
    renamedLines[id] = label
  }
  return { addedIncomeLines, addedExpenditureLines, renamedLines }
}

function parseSettings(value: unknown): LedgerSettings | null {
  if (!isRecord(value) || !isRecord(value.activeQuarter)) return null
  const { year, quarter } = value.activeQuarter
  if (
    typeof year !== 'number' ||
    !Number.isSafeInteger(year) ||
    (quarter !== 1 && quarter !== 2 && quarter !== 3 && quarter !== 4) ||
    !isRecord(value.griOverrides)
  ) {
    return null
  }
  const griOverrides: Record<string, boolean> = {}
  for (const [lineId, eligible] of Object.entries(value.griOverrides)) {
    if (typeof eligible !== 'boolean') return null
    griOverrides[lineId] = eligible
  }
  const customLines = parseCustomLines(value.customLines)
  if (!customLines) return null
  return {
    activeQuarter: { year, quarter },
    griOverrides,
    customLines,
  }
}

export function parseLedgerRecoverySnapshot(value: unknown): LedgerRecoverySnapshot | null {
  if (
    !isRecord(value) ||
    value.format !== 'wesleyledger-recovery' ||
    value.version !== 1 ||
    typeof value.userId !== 'string' ||
    !value.userId.trim() ||
    typeof value.projectId !== 'string' ||
    !value.projectId.trim() ||
    typeof value.exportedAt !== 'string' ||
    !Array.isArray(value.transactions)
  ) {
    return null
  }

  const transactions: LedgerTransaction[] = []
  for (const row of value.transactions) {
    const transaction = parseTransaction(row)
    if (!transaction) return null
    transactions.push(transaction)
  }
  if (new Set(transactions.map((transaction) => transaction.id)).size !== transactions.length) {
    return null
  }
  const settings = parseSettings(value.settings)
  if (!settings) return null

  return {
    format: 'wesleyledger-recovery',
    version: 1,
    userId: value.userId,
    projectId: value.projectId,
    exportedAt: value.exportedAt,
    transactions,
    settings,
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])])
    )
  }
  return value
}

export function fingerprintTransactions(transactions: LedgerTransaction[]): string {
  const sorted = [...transactions].sort((a, b) => a.id.localeCompare(b.id))
  return JSON.stringify(canonicalize(sorted))
}

export function fingerprintSettings(settings: LedgerSettings | null): string {
  return JSON.stringify(canonicalize(settings))
}

export function localTransactionsMatchRemote(
  localTransactions: LedgerTransaction[],
  remoteTransactions: LedgerTransaction[]
): boolean {
  const remoteById = new Map(
    remoteTransactions.map((transaction) => [transaction.id, transaction])
  )
  return localTransactions.every((transaction) => {
    const remote = remoteById.get(transaction.id)
    return remote !== undefined &&
      fingerprintTransactions([transaction]) === fingerprintTransactions([remote])
  })
}

export function mergeCustomLinePayloads(
  remote: CustomLinesPayload | null | undefined,
  local: CustomLinesPayload | null | undefined
): CustomLinesPayload {
  const empty: CustomLinesPayload = {
    addedIncomeLines: [],
    addedExpenditureLines: [],
    renamedLines: {},
  }
  const remoteLines = remote ?? empty
  const localLines = local ?? empty
  const mergeLines = (
    remoteEntries: CustomLinesPayload['addedIncomeLines'],
    localEntries: CustomLinesPayload['addedIncomeLines']
  ) => {
    const merged = new Map(localEntries.map((line) => [line.id, line]))
    for (const line of remoteEntries) merged.set(line.id, line)
    return Array.from(merged.values())
  }
  return {
    addedIncomeLines: mergeLines(remoteLines.addedIncomeLines, localLines.addedIncomeLines),
    addedExpenditureLines: mergeLines(
      remoteLines.addedExpenditureLines,
      localLines.addedExpenditureLines
    ),
    renamedLines: { ...localLines.renamedLines, ...remoteLines.renamedLines },
  }
}
