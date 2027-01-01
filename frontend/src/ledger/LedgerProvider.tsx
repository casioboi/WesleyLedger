import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useGriEligibility } from '../gri/useGriEligibility'
import { quarterDateRangeIso, type Quarter } from '../lib/quarters'
import { LedgerContext } from './ledgerContext'
import { saveActiveQuarter, loadActiveQuarter, subscribeActiveQuarter } from './activeQuarterStorage'
import { computeTotalsForRange } from './ledgerTotals'
import type { LedgerTransaction } from './ledgerTypes'
import {
  getLedgerTransactionsSnapshot,
  setLedgerTransactions,
  subscribeLedgerTransactions,
} from './ledgerTransactionsStore'
import {
  getArchivedLedgerTransactionsSnapshot,
  setArchivedLedgerTransactions,
  subscribeArchivedLedgerTransactions,
} from './ledgerArchiveStore'
import { useAuth } from '../context/useAuth'
import { useToast } from '../context/ToastContext'
import {
  upsertRemoteTransaction,
  deleteRemoteTransaction,
} from '../sync/firestoreSyncService'
import {
  isAccountSyncConflicted,
  isAccountSyncReadOnly,
} from '../sync/accountSyncState'

function newTxId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `tx-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

export function LedgerProvider({ children }: { children: ReactNode }) {
  const { resolveIncomeGriEligible } = useGriEligibility()
  const { session, configured } = useAuth()
  const { showToast } = useToast()
  const userId = configured ? session?.user.id : undefined

  const transactions = useSyncExternalStore(
    subscribeLedgerTransactions,
    getLedgerTransactionsSnapshot,
    () => []
  )
  const archivedTransactions = useSyncExternalStore(
    subscribeArchivedLedgerTransactions,
    getArchivedLedgerTransactionsSnapshot,
    () => []
  )

  const [year, setYear] = useState(() => loadActiveQuarter().year)
  const [quarter, setQuarterState] = useState<Quarter>(() => loadActiveQuarter().quarter)

  useEffect(() => {
    saveActiveQuarter(year, quarter)
  }, [year, quarter])

  useEffect(() => {
    return subscribeActiveQuarter(() => {
      const next = loadActiveQuarter()
      setYear(next.year)
      setQuarterState(next.quarter)
    })
  }, [])

  useEffect(() => {
    if (!userId) return
    // Debounce physical backups by 5 seconds to avoid excessive native file writes
    const timer = setTimeout(() => {
      import('../sync/capacitorFileSystemBackup').then(m => {
        m.createLocalDeviceBackup({
          userId,
          transactions,
          archivedTransactions,
          year,
          quarter
        })
      })
    }, 5000)
    return () => clearTimeout(timer)
  }, [userId, transactions, archivedTransactions, year, quarter])


  const setQuarter = useCallback((y: number, q: Quarter) => {
    setYear(y)
    setQuarterState(q)
  }, [])

  const addTransaction = useCallback(
    (input: Omit<LedgerTransaction, 'id' | 'createdAt'>) => {
      const tx: LedgerTransaction = {
        ...input,
        amountMinor: Math.round(input.amountMinor),
        id: newTxId(),
        createdAt: new Date().toISOString(),
      }
      const prev = getLedgerTransactionsSnapshot()
      setLedgerTransactions([...prev, tx])
      // Write-through to Firestore (queued offline, synced when online)
      if (userId && !isAccountSyncConflicted(userId)) {
        upsertRemoteTransaction(userId, tx).catch((error: unknown) => {
          console.error('[ledger] Could not sync new transaction:', error)
          showToast('The entry is saved on this device but could not be sent to Firebase.', 'error')
        })
      }
    },
    [userId, showToast]
  )

  const removeTransaction = useCallback((id: string) => {
    if (userId && isAccountSyncReadOnly(userId)) {
      showToast('Existing Firebase records cannot be deleted in append-only mode.', 'error')
      return
    }
    const prev = getLedgerTransactionsSnapshot()
    setLedgerTransactions(prev.filter((t) => t.id !== id))
    // Delete from Firestore (queued offline, synced when online)
    if (userId && !isAccountSyncConflicted(userId) && !isAccountSyncReadOnly(userId)) {
      deleteRemoteTransaction(userId, id).catch(() => {})
    }
  }, [userId, showToast])

  const archiveTransaction = useCallback((id: string) => {
    if (userId && isAccountSyncReadOnly(userId)) {
      showToast('Existing Firebase records cannot be archived in append-only mode.', 'error')
      return false
    }
    const prev = getLedgerTransactionsSnapshot()
    const found = prev.find((t) => t.id === id)
    if (!found) return false

    setLedgerTransactions(prev.filter((t) => t.id !== id))
    const archivedPrev = getArchivedLedgerTransactionsSnapshot()
    setArchivedLedgerTransactions([{ ...found, archivedAt: new Date().toISOString() }, ...archivedPrev])
    // Remove from active transactions in Firestore
    if (userId && !isAccountSyncConflicted(userId) && !isAccountSyncReadOnly(userId)) {
      deleteRemoteTransaction(userId, id).catch(() => {})
    }
    return true
  }, [userId, showToast])

  const restoreArchivedTransaction = useCallback((id: string) => {
    const archivedPrev = getArchivedLedgerTransactionsSnapshot()
    const found = archivedPrev.find((t) => t.id === id)
    if (!found) return false

    const restored: LedgerTransaction = {
      id: found.id,
      dateIso: found.dateIso,
      kind: found.kind,
      lineId: found.lineId,
      amountMinor: found.amountMinor,
      note: found.note,
      createdAt: found.createdAt,
    }

    setArchivedLedgerTransactions(archivedPrev.filter((t) => t.id !== id))
    const activePrev = getLedgerTransactionsSnapshot()
    const existingIndex = activePrev.findIndex((t) => t.id === id)
    if (existingIndex >= 0) {
      const next = [...activePrev]
      next[existingIndex] = restored
      setLedgerTransactions(next)
    } else {
      setLedgerTransactions([...activePrev, restored])
    }
    if (userId && !isAccountSyncConflicted(userId)) {
      upsertRemoteTransaction(userId, restored).catch((error: unknown) => {
        console.error('[ledger] Could not sync restored transaction:', error)
        showToast('The restored entry is saved on this device but could not be sent to Firebase.', 'error')
      })
    }
    return true
  }, [userId, showToast])

  const clearArchivedTransactions = useCallback(() => {
    setArchivedLedgerTransactions([])
  }, [])

  const totalsInSelectedQuarter = useMemo(() => {
    const { startIso, endIso } = quarterDateRangeIso(year, quarter)
    return computeTotalsForRange(transactions, startIso, endIso, resolveIncomeGriEligible)
  }, [transactions, year, quarter, resolveIncomeGriEligible])

  const value = useMemo(
    () => ({
      transactions,
      archivedTransactions,
      year,
      quarter,
      setQuarter,
      addTransaction,
      archiveTransaction,
      restoreArchivedTransaction,
      clearArchivedTransactions,
      removeTransaction,
      totalsInSelectedQuarter,
    }),
    [
      transactions,
      archivedTransactions,
      year,
      quarter,
      setQuarter,
      addTransaction,
      archiveTransaction,
      restoreArchivedTransaction,
      clearArchivedTransactions,
      removeTransaction,
      totalsInSelectedQuarter,
    ]
  )

  return <LedgerContext.Provider value={value}>{children}</LedgerContext.Provider>
}
