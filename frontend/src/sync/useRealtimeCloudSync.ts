/**
 * useRealtimeCloudSync.ts
 *
 * Wires the Firestore subcollection real-time listener into the local stores.
 *
 * Security & Isolation Guarantees:
 *  - Never reads or migrates local stores unless `localOwnerUid === userId`.
 *  - Gates Firestore subcollection access on `users_metadata/{userId}.approved`
 *    (or `admins/{userId}`) so unapproved signups do not trigger permission errors
 *    or stale writes.
 *  - Keeps ChurchProfile, GRI overrides, activeQuarter, and customLines synced
 *    to `users/{userId}/profile/default` and `users/{userId}/settings/ledger`.
 */

import { useEffect } from 'react'
import { doc, getDoc, getFirestore, onSnapshot } from 'firebase/firestore'
import { useAuth } from '../context/useAuth'
import { app } from '../firebase'
import {
  subscribeRemoteTransactions,
  fetchAllRemoteTransactions,
  fetchRemoteProfile,
  fetchRemoteSettings,
  migrateLocalDataToSubcollections,
  upsertRemoteProfile,
  upsertRemoteSettings,
  type LedgerSettings,
} from './firestoreSyncService'
import {
  getLedgerTransactionsSnapshot,
  setLedgerTransactions,
} from '../ledger/ledgerTransactionsStore'
import {
  getChurchProfileStorageSnapshot,
  applyChurchProfileFromSync,
  subscribeChurchProfileStore,
} from '../context/ChurchProfileProvider'
import {
  getGriOverridesSnapshot,
  replaceGriOverrides,
  subscribeGriOverrides,
} from '../gri/griOverridesStore'
import {
  loadActiveQuarter,
  saveActiveQuarter,
  subscribeActiveQuarter,
} from '../ledger/activeQuarterStorage'
import {
  getCustomLinesSnapshot,
  setCustomLines,
  subscribeCustomLines,
} from '../ledger/customLinesStore'
import { isProfileComplete } from '../lib/churchProfileModel'
import { getLocalOwnerUid, prepareLocalStoresForAccount } from './accountLocalState'
import { parseWesleyLedgerPayloadV1 } from './wesleyLedgerPayload'
import {
  isAccountSyncConflicted,
  isAccountSyncReadOnly,
  setAccountSyncConflict,
  setAccountSyncReadOnly,
} from './accountSyncState'
import {
  fingerprintSettings,
  localTransactionsMatchRemote,
  mergeCustomLinePayloads,
} from './ledgerRecoverySnapshot'

/** Flag persisted in localStorage so we only migrate once per device/account. */
function getMigrationKey(userId: string) {
  return `wesleyLedger.subcollMigrated.v1.${userId}`
}

export const RETRY_REALTIME_SYNC_EVENT = 'wesleyLedger:retry-realtime-sync'

export class LocalCloudSyncConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalCloudSyncConflictError'
  }
}

function isMigrated(userId: string): boolean {
  try {
    return localStorage.getItem(getMigrationKey(userId)) === 'true'
  } catch {
    return false
  }
}
function markMigrated(userId: string) {
  try {
    localStorage.setItem(getMigrationKey(userId), 'true')
  } catch {
    /* ignore */
  }
}

function collectLocalSettings(): LedgerSettings {
  const aq = loadActiveQuarter()
  return {
    activeQuarter: { year: aq.year, quarter: aq.quarter },
    griOverrides: { ...getGriOverridesSnapshot() },
    customLines: getCustomLinesSnapshot(),
  }
}

async function fetchLegacyPayloadIfPresent(userId: string) {
  if (!app) return null
  const db = getFirestore(app)
  const snap = await getDoc(doc(db, 'user_ledger_data', userId))
  if (!snap.exists()) return null
  return parseWesleyLedgerPayloadV1(snap.data()?.payload)
}

/**
 * Pulls authoritative subcollection data for `userId` and reconciles any
 * offline local writes that belong strictly to `userId`.
 */
async function syncAccountNowInternal(userId: string): Promise<void> {
  prepareLocalStoresForAccount(userId)

  const [remoteTxs, remoteProfile, remoteSettings] = await Promise.all([
    fetchAllRemoteTransactions(userId),
    fetchRemoteProfile(userId),
    fetchRemoteSettings(userId),
  ])

  if (getLocalOwnerUid() !== userId) return

  const firebaseReadOnly = remoteSettings?.syncMode === 'firebase-read-only'
  setAccountSyncReadOnly(userId, firebaseReadOnly)

  const localTxs = getLedgerTransactionsSnapshot()
  const localProfile = getChurchProfileStorageSnapshot()

  if (remoteTxs.length > 0) {
    if (!firebaseReadOnly && !localTransactionsMatchRemote(localTxs, remoteTxs)) {
      throw new LocalCloudSyncConflictError(
        'This device has transactions that differ from cloud records. Sync was paused without changing either copy. Use the one-time upload from the website that has the correct data.'
      )
    }
    setLedgerTransactions(remoteTxs)
  } else if (firebaseReadOnly) {
    setLedgerTransactions([])
  } else if (localTxs.length > 0 && (remoteProfile || remoteSettings || isMigrated(userId))) {
    throw new LocalCloudSyncConflictError(
      'This device has transactions but the cloud has none. Sync was paused to avoid uploading an old or incomplete ledger.'
    )
  } else if (!remoteProfile && !remoteSettings && !isMigrated(userId)) {
    // Only check legacy user_ledger_data/{userId} for THIS exact userId.
    const legacy = await fetchLegacyPayloadIfPresent(userId)
    if (getLocalOwnerUid() !== userId) return

    if (legacy) {
      if (!localTransactionsMatchRemote(localTxs, legacy.transactions)) {
        throw new LocalCloudSyncConflictError(
          'This device and the legacy cloud ledger differ. Sync was paused without changing either copy.'
        )
      }
      const mergedTxs = legacy.transactions
      const mergedProfile = isProfileComplete(legacy.churchProfile)
        ? legacy.churchProfile
        : (localProfile ?? legacy.churchProfile)
      const settings: LedgerSettings = {
        activeQuarter: legacy.activeQuarter,
        griOverrides: legacy.griOverrides,
        customLines: legacy.customLines ?? getCustomLinesSnapshot(),
      }
      await migrateLocalDataToSubcollections(userId, mergedTxs, mergedProfile, settings)
      markMigrated(userId)
      setLedgerTransactions(mergedTxs)
      applyChurchProfileFromSync(mergedProfile)
      replaceGriOverrides(settings.griOverrides)
      saveActiveQuarter(settings.activeQuarter.year, settings.activeQuarter.quarter)
      if (settings.customLines) setCustomLines(settings.customLines)
      return
    }

    if (localTxs.length > 0) {
      throw new LocalCloudSyncConflictError(
        'This device has transactions but the cloud ledger is empty. Sync was paused to protect both copies.'
      )
    }
  }

  if (remoteProfile && isProfileComplete(remoteProfile)) {
    applyChurchProfileFromSync(remoteProfile)
  } else if (!firebaseReadOnly && localProfile && isProfileComplete(localProfile)) {
    await upsertRemoteProfile(userId, localProfile)
  } else if (remoteProfile) {
    applyChurchProfileFromSync(remoteProfile)
  }

  if (remoteSettings) {
    replaceGriOverrides(remoteSettings.griOverrides ?? {})
    saveActiveQuarter(
      remoteSettings.activeQuarter.year,
      remoteSettings.activeQuarter.quarter
    )
  }

  if (remoteTxs.length > 0 || remoteSettings) {
    if (firebaseReadOnly) {
      setCustomLines(remoteSettings?.customLines ?? {
        addedIncomeLines: [],
        addedExpenditureLines: [],
        renamedLines: {},
      })
    } else {
      const localSettings = collectLocalSettings()
      const settingsToApply: LedgerSettings = {
        ...(remoteSettings ?? localSettings),
        customLines: mergeCustomLinePayloads(
          remoteSettings?.customLines,
          localSettings.customLines
        ),
      }
      if (
        !remoteSettings ||
        fingerprintSettings(remoteSettings) !== fingerprintSettings(settingsToApply)
      ) {
        await upsertRemoteSettings(userId, settingsToApply)
      }
      if (settingsToApply.customLines) setCustomLines(settingsToApply.customLines)
    }
  }
}

export async function syncAccountNow(userId: string): Promise<void> {
  try {
    await syncAccountNowInternal(userId)
    if (getLocalOwnerUid() === userId) setAccountSyncConflict(userId, false)
  } catch (error) {
    if (error instanceof LocalCloudSyncConflictError) {
      setAccountSyncConflict(userId, true)
    }
    throw error
  }
}

export function useRealtimeCloudSync() {
  const { session, loading, configured } = useAuth()
  const userId = session?.user.id

  useEffect(() => {
    if (!configured || loading || !userId || !app) {
      return
    }

    const activeUserId = userId
    // Immediately enforce local store isolation before any sync runs.
    prepareLocalStoresForAccount(activeUserId)

    const db = getFirestore(app)
    let cancelled = false
    let syncStarted = false
    let syncReady = false
    let suppressWriteThrough = false
    let unsubscribeTxs: (() => void) | null = null
    let unsubProfile: (() => void) | null = null
    let unsubGri: (() => void) | null = null
    let unsubQuarter: (() => void) | null = null
    let unsubCustomLines: (() => void) | null = null
    let settingsTimer: ReturnType<typeof setTimeout> | null = null

    let metadataApproved = false
    let adminChecked = false
    let isAdmin = false

    const scheduleSettingsUpload = () => {
      if (suppressWriteThrough || !syncReady || cancelled) return
      if (isAccountSyncReadOnly(activeUserId)) return
      if (getLocalOwnerUid() !== activeUserId) return
      if (settingsTimer) clearTimeout(settingsTimer)
      settingsTimer = setTimeout(() => {
        if (cancelled || getLocalOwnerUid() !== activeUserId) return
        upsertRemoteSettings(activeUserId, collectLocalSettings()).catch(() => {})
      }, 600)
    }

    const startSync = async () => {
      if (syncStarted || cancelled) return
      syncStarted = true

      suppressWriteThrough = true
      let initialSyncSucceeded = false
      try {
        await syncAccountNow(activeUserId)
        initialSyncSucceeded = true
      } catch (e) {
        console.error('[realtimeSync] Initial pull failed (offline?):', e)
      } finally {
        suppressWriteThrough = false
      }

      if (!initialSyncSucceeded) {
        syncStarted = false
        return
      }
      if (cancelled || getLocalOwnerUid() !== activeUserId) return
      syncReady = true

      unsubscribeTxs = subscribeRemoteTransactions(activeUserId, (remoteTxs) => {
        if (cancelled || getLocalOwnerUid() !== activeUserId) return
        if (isAccountSyncConflicted(activeUserId)) return
        setLedgerTransactions(remoteTxs)
      })

      unsubProfile = subscribeChurchProfileStore(() => {
        if (suppressWriteThrough || !syncReady || cancelled) return
        if (isAccountSyncReadOnly(activeUserId)) return
        if (getLocalOwnerUid() !== activeUserId) return
        const profile = getChurchProfileStorageSnapshot()
        if (profile && isProfileComplete(profile)) {
          upsertRemoteProfile(activeUserId, profile).catch(() => {})
        }
      })

      unsubGri = subscribeGriOverrides(scheduleSettingsUpload)
      unsubQuarter = subscribeActiveQuarter(scheduleSettingsUpload)
      unsubCustomLines = subscribeCustomLines(scheduleSettingsUpload)
    }

    const retrySync = () => {
      if (!syncReady && !cancelled) {
        syncStarted = false
        void startSync()
      }
    }
    window.addEventListener(RETRY_REALTIME_SYNC_EVENT, retrySync)

    const maybeStartSync = () => {
      if (cancelled || syncStarted) return
      if (metadataApproved || (adminChecked && isAdmin)) {
        void startSync()
      }
    }

    const unsubMetadata = onSnapshot(
      doc(db, 'users_metadata', activeUserId),
      (snapshot) => {
        if (cancelled) return
        metadataApproved =
          snapshot.exists() &&
          (snapshot.data().approved === true || snapshot.data().approved === undefined)
        maybeStartSync()
      },
      (err) => {
        console.error('[realtimeSync] Could not verify approval status:', err)
      }
    )

    getDoc(doc(db, 'admins', activeUserId))
      .then((snapshot) => {
        if (cancelled) return
        adminChecked = true
        isAdmin = snapshot.exists()
        maybeStartSync()
      })
      .catch(() => {
        if (cancelled) return
        adminChecked = true
      })

    return () => {
      cancelled = true
      window.removeEventListener(RETRY_REALTIME_SYNC_EVENT, retrySync)
      unsubMetadata()
      if (unsubscribeTxs) unsubscribeTxs()
      if (unsubProfile) unsubProfile()
      if (unsubGri) unsubGri()
      if (unsubQuarter) unsubQuarter()
      if (unsubCustomLines) unsubCustomLines()
      if (settingsTimer) clearTimeout(settingsTimer)
    }
  }, [configured, loading, userId])
}
