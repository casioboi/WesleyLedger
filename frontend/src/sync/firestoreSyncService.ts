/**
 * firestoreSyncService.ts
 *
 * Real-time Firestore Subcollection Sync
 * ─────────────────────────────────────────────────────────────────────────────
 * Architecture:
 *   users/{userId}/
 *     ├── transactions/{txId}    — one doc per transaction
 *     ├── profile/default        — church profile
 *     └── settings/ledger        — activeQuarter, griOverrides, customLines
 *
 * Why subcollections instead of a blob?
 *   - Firebase Offline Persistence caches individual docs, not blobs.
 *     With subcollections, every write/delete is tracked individually and
 *     replayed when the device comes back online.
 *   - APK updates cannot corrupt partial data: each record is independent.
 *   - No more timestamp-comparison hacks. onSnapshot() is the source of truth.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  collection,
  doc,
  writeBatch,
  onSnapshot,
  setDoc,
  updateDoc,
  deleteDoc,
  getDocs,
  getDoc,
  type Unsubscribe,
} from 'firebase/firestore'
import { db } from '../firebase'
import type { LedgerTransaction } from '../ledger/ledgerTypes'
import type { ChurchProfile } from '../lib/churchProfileModel'
import type { CustomLinesPayload } from '../ledger/customLinesStore'
import type { Quarter } from '../lib/quarters'
import {
  fingerprintSettings,
  fingerprintTransactions,
} from './ledgerRecoverySnapshot'

// ─── Firestore path helpers ───────────────────────────────────────────────────

function txCol(userId: string) {
  return collection(db!, 'users', userId, 'transactions')
}
function txDoc(userId: string, txId: string) {
  return doc(db!, 'users', userId, 'transactions', txId)
}
function profileDoc(userId: string) {
  return doc(db!, 'users', userId, 'profile', 'default')
}
function settingsDoc(userId: string) {
  return doc(db!, 'users', userId, 'settings', 'ledger')
}

function getDb() {
  if (!db) throw new Error('Cloud sync is not configured for this build.')
  return db
}

// ─── Settings type ────────────────────────────────────────────────────────────

export type LedgerSettings = {
  activeQuarter: { year: number; quarter: Quarter }
  griOverrides: Record<string, boolean>
  customLines?: CustomLinesPayload
  syncMode?: 'firebase-read-only'
}

// ─── Migration: push existing local blob data into subcollections ─────────────

/**
 * Called once on first login after the refactor.
 * Pushes all existing local transactions, profile, and settings up
 * to the new subcollection structure in a single batch write.
 */
export async function migrateLocalDataToSubcollections(
  userId: string,
  transactions: LedgerTransaction[],
  profile: ChurchProfile,
  settings: LedgerSettings
): Promise<void> {
  getDb()
  const BATCH_LIMIT = 500
  let batch = writeBatch(db!)
  let opCount = 0

  const flush = async () => {
    if (opCount > 0) {
      await batch.commit()
      batch = writeBatch(db!)
      opCount = 0
    }
  }

  for (const tx of transactions) {
    batch.set(txDoc(userId, tx.id), sanitize(tx))
    opCount++
    if (opCount >= BATCH_LIMIT) await flush()
  }

  batch.set(profileDoc(userId), sanitize(profile))
  opCount++
  batch.set(settingsDoc(userId), sanitize(settings))
  opCount++

  await flush()
  console.log(`[firestoreSync] Migrated ${transactions.length} transactions + profile + settings.`)
}

// ─── Real-time listener ───────────────────────────────────────────────────────

export type RemoteTransactionsCallback = (transactions: LedgerTransaction[]) => void

/**
 * Opens a real-time onSnapshot listener on the transactions subcollection.
 * Firebase Offline Persistence ensures this works even while offline —
 * the listener fires immediately from cache, then again when online data arrives.
 * Returns an unsubscribe function.
 */
export function subscribeRemoteTransactions(
  userId: string,
  onChange: RemoteTransactionsCallback
): Unsubscribe {
  getDb()
  const col = txCol(userId)
  return onSnapshot(
    col,
    { includeMetadataChanges: false },
    (snapshot) => {
      const txs: LedgerTransaction[] = []
      snapshot.forEach((d) => {
        const data = d.data() as Record<string, unknown>
        const tx = parseTx(data)
        if (tx) txs.push(tx)
      })
      onChange(txs)
    },
    (err) => {
      console.error('[firestoreSync] onSnapshot error:', err)
    }
  )
}

// ─── Individual write/delete helpers (called by LedgerProvider) ───────────────

/** Write a single transaction to Firestore. Queued when offline, synced when online. */
export async function upsertRemoteTransaction(
  userId: string,
  tx: LedgerTransaction
): Promise<void> {
  getDb()
  await setDoc(txDoc(userId, tx.id), sanitize(tx))
}

/** Delete a single transaction from Firestore. Safe to call while offline. */
export async function deleteRemoteTransaction(
  userId: string,
  txId: string
): Promise<void> {
  getDb()
  await deleteDoc(txDoc(userId, txId))
}

/** Write the church profile document. */
export async function upsertRemoteProfile(
  userId: string,
  profile: ChurchProfile
): Promise<void> {
  getDb()
  await setDoc(profileDoc(userId), sanitize(profile))
}

/** Read the church profile (used for initial load). */
export async function fetchRemoteProfile(userId: string): Promise<ChurchProfile | null> {
  getDb()
  const snap = await getDoc(profileDoc(userId))
  if (!snap.exists()) return null
  return snap.data() as ChurchProfile
}

/** Write ledger settings (quarter, GRI overrides, custom lines). */
export async function upsertRemoteSettings(
  userId: string,
  settings: LedgerSettings
): Promise<void> {
  getDb()
  await setDoc(settingsDoc(userId), sanitize(settings))
}

/** Update category definitions without changing the read-only ledger mode. */
export async function upsertRemoteCustomLines(
  userId: string,
  customLines: CustomLinesPayload
): Promise<void> {
  getDb()
  await updateDoc(settingsDoc(userId), {
    customLines: sanitize(customLines),
  })
}

/** Read ledger settings (used for initial load after login). */
export async function fetchRemoteSettings(userId: string): Promise<LedgerSettings | null> {
  getDb()
  const snap = await getDoc(settingsDoc(userId))
  if (!snap.exists()) return null
  return snap.data() as LedgerSettings
}

/** Fetch all remote transactions once (used for initial login pull). */
export async function fetchAllRemoteTransactions(userId: string): Promise<LedgerTransaction[]> {
  getDb()
  const snap = await getDocs(txCol(userId))
  const txs: LedgerTransaction[] = []
  const seenIds = new Set<string>()
  snap.forEach((d) => {
    const tx = parseTx(d.data() as Record<string, unknown>)
    if (tx && tx.id === d.id && !seenIds.has(tx.id)) {
      txs.push(tx)
      seenIds.add(tx.id)
    }
  })
  return txs
}

export async function fetchRemoteRecoveryData(userId: string): Promise<{
  transactions: LedgerTransaction[]
  settings: LedgerSettings | null
  invalidTransactionCount: number
}> {
  getDb()
  const [transactionsSnapshot, settings] = await Promise.all([
    getDocs(txCol(userId)),
    fetchRemoteSettings(userId),
  ])
  const transactions: LedgerTransaction[] = []
  const seenIds = new Set<string>()
  let invalidTransactionCount = 0
  transactionsSnapshot.forEach((entry) => {
    const transaction = parseTx(entry.data() as Record<string, unknown>)
    if (
      transaction &&
      transaction.id === entry.id &&
      !seenIds.has(transaction.id)
    ) {
      transactions.push(transaction)
      seenIds.add(transaction.id)
    } else {
      invalidTransactionCount += 1
    }
  })
  return { transactions, settings, invalidTransactionCount }
}

/**
 * Replaces one account's transactions only after confirming the cloud still
 * matches the preview the user reviewed.
 */
export async function replaceRemoteLedgerSnapshot(
  userId: string,
  transactions: LedgerTransaction[],
  settings: LedgerSettings,
  expectedTransactionsFingerprint: string,
  expectedSettingsFingerprint: string
): Promise<{ added: number; deleted: number; retained: number }> {
  getDb()
  const [remoteTransactionsSnapshot, remoteSettingsSnapshot] = await Promise.all([
    getDocs(txCol(userId)),
    getDoc(settingsDoc(userId)),
  ])
  const remoteTransactions: LedgerTransaction[] = []
  const seenRemoteIds = new Set<string>()
  let invalidRemoteCount = 0
  remoteTransactionsSnapshot.forEach((entry) => {
    const transaction = parseTx(entry.data() as Record<string, unknown>)
    if (
      transaction &&
      transaction.id === entry.id &&
      !seenRemoteIds.has(transaction.id)
    ) {
      remoteTransactions.push(transaction)
      seenRemoteIds.add(transaction.id)
    } else {
      invalidRemoteCount += 1
    }
  })
  if (invalidRemoteCount > 0) {
    throw new Error(
      `Cloud contains ${invalidRemoteCount} malformed transaction record(s) that are not in the preview. Nothing was replaced.`
    )
  }
  const remoteSettings = remoteSettingsSnapshot.exists()
    ? remoteSettingsSnapshot.data() as LedgerSettings
    : null
  if (
    fingerprintTransactions(remoteTransactions) !== expectedTransactionsFingerprint ||
    fingerprintSettings(remoteSettings) !== expectedSettingsFingerprint
  ) {
    throw new Error('Cloud data changed after the preview. Reload the preview and download a fresh backup before replacing it.')
  }
  if (new Set(transactions.map((transaction) => transaction.id)).size !== transactions.length) {
    throw new Error('The recovery snapshot contains duplicate transaction IDs.')
  }

  const nextIds = new Set(transactions.map((transaction) => transaction.id))
  const existingIds = new Set(remoteTransactionsSnapshot.docs.map((entry) => entry.id))
  const added = transactions.filter((transaction) => !existingIds.has(transaction.id)).length
  const retained = transactions.length - added

  for (let offset = 0; offset < transactions.length; offset += 450) {
    const batch = writeBatch(db!)
    for (const transaction of transactions.slice(offset, offset + 450)) {
      batch.set(txDoc(userId, transaction.id), sanitize(transaction))
    }
    await batch.commit()
  }

  const staleDocs = remoteTransactionsSnapshot.docs.filter((entry) => !nextIds.has(entry.id))
  for (let offset = 0; offset < staleDocs.length; offset += 450) {
    const batch = writeBatch(db!)
    for (const entry of staleDocs.slice(offset, offset + 450)) {
      batch.delete(entry.ref)
    }
    await batch.commit()
  }

  await setDoc(settingsDoc(userId), sanitize(settings))

  return { added, deleted: staleDocs.length, retained }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sanitize<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function parseTx(r: Record<string, unknown>): LedgerTransaction | null {
  if (
    typeof r.id === 'string' &&
    typeof r.dateIso === 'string' &&
    (r.kind === 'income' || r.kind === 'expenditure') &&
    typeof r.lineId === 'string' &&
    typeof r.amountMinor === 'number' &&
    Number.isSafeInteger(r.amountMinor) &&
    r.amountMinor >= 0 &&
    typeof r.createdAt === 'string'
  ) {
    return {
      id: r.id,
      dateIso: r.dateIso,
      kind: r.kind,
      lineId: r.lineId,
      amountMinor: r.amountMinor,
      note: typeof r.note === 'string' ? r.note : undefined,
      createdAt: r.createdAt,
    }
  }
  return null
}
