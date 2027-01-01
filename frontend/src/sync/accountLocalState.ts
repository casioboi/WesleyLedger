import { clearChurchProfileStorage } from '../context/ChurchProfileProvider'
import { resetGriOverridesToDefaults } from '../gri/griOverridesStore'
import { resetActiveQuarterToDefault } from '../ledger/activeQuarterStorage'
import { resetCustomLinesToDefaults } from '../ledger/customLinesStore'
import { setArchivedLedgerTransactions } from '../ledger/ledgerArchiveStore'
import { setLedgerTransactions } from '../ledger/ledgerTransactionsStore'
import { clearCloudSyncMeta } from './cloudSyncMeta'

export const LOCAL_OWNER_KEY = 'wesleyLedger.localOwnerUid.v1'
export const OFFLINE_SESSION_KEY = 'wesleyledger_offline_session'
const MIGRATION_KEY_PREFIX = 'wesleyLedger.subcollMigrated.v1.'
const CLOUD_SYNC_META_KEY = 'wesleyLedger.cloudSyncMeta.v1'

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'length' | 'key'>

function getBrowserStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function getLocalOwnerUid(storage: StorageLike | null = getBrowserStorage()): string | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(LOCAL_OWNER_KEY)
    return raw && raw.trim().length > 0 ? raw.trim() : null
  } catch {
    return null
  }
}

export function setLocalOwnerUid(
  uid: string | null,
  storage: StorageLike | null = getBrowserStorage()
): void {
  if (!storage) return
  try {
    if (uid && uid.trim().length > 0) {
      storage.setItem(LOCAL_OWNER_KEY, uid.trim())
    } else {
      storage.removeItem(LOCAL_OWNER_KEY)
    }
  } catch {
    /* ignore */
  }
}

/**
 * Best-effort owner detection for devices upgrading from versions that did not
 * persist `LOCAL_OWNER_KEY`. Never returns a single UID if multiple accounts
 * have markers on this device.
 */
export function inferLegacyOwnerUid(storage: StorageLike | null = getBrowserStorage()): string | null {
  if (!storage) return null

  try {
    const offlineRaw = storage.getItem(OFFLINE_SESSION_KEY)
    if (offlineRaw) {
      const parsed = JSON.parse(offlineRaw) as { user?: { id?: unknown } }
      if (typeof parsed?.user?.id === 'string' && parsed.user.id.trim().length > 0) {
        return parsed.user.id.trim()
      }
    }
  } catch {
    /* ignore */
  }

  const candidateUids = new Set<string>()
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i)
      if (key && key.startsWith(MIGRATION_KEY_PREFIX)) {
        const uid = key.slice(MIGRATION_KEY_PREFIX.length).trim()
        if (uid) candidateUids.add(uid)
      }
    }

    const metaRaw = storage.getItem(CLOUD_SYNC_META_KEY)
    if (metaRaw) {
      const parsed = JSON.parse(metaRaw) as { byUser?: Record<string, unknown> }
      if (parsed?.byUser && typeof parsed.byUser === 'object' && !Array.isArray(parsed.byUser)) {
        for (const uid of Object.keys(parsed.byUser)) {
          if (uid.trim()) candidateUids.add(uid.trim())
        }
      }
    }
  } catch {
    /* ignore */
  }

  if (candidateUids.size === 1) {
    return Array.from(candidateUids)[0]
  }
  if (candidateUids.size > 1) {
    return '__multiple_legacy_owners__'
  }
  return null
}

export function shouldResetLocalStoresForAccount(
  currentOwnerUid: string | null,
  nextUid: string,
  options?: { isNewAccount?: boolean }
): boolean {
  if (options?.isNewAccount) return true
  return currentOwnerUid !== nextUid
}

/** Clears every account-scoped local store in memory and localStorage. */
export function resetAllAccountLocalStores(nextOwnerUid: string | null): void {
  setLedgerTransactions([])
  setArchivedLedgerTransactions([])
  clearChurchProfileStorage()
  resetGriOverridesToDefaults()
  resetActiveQuarterToDefault()
  resetCustomLinesToDefaults()
  clearCloudSyncMeta()
  setLocalOwnerUid(nextOwnerUid)
}

/**
 * Ensures local stores belong exclusively to `uid`.
 * Wipes local data whenever switching accounts, signing into an unowned/foreign
 * local cache, or creating a brand-new account.
 */
export function prepareLocalStoresForAccount(
  uid: string,
  options?: { isNewAccount?: boolean }
): { reset: boolean } {
  const storage = getBrowserStorage()
  const currentOwner = getLocalOwnerUid(storage) ?? inferLegacyOwnerUid(storage)

  if (shouldResetLocalStoresForAccount(currentOwner, uid, options)) {
    resetAllAccountLocalStores(uid)
    if (options?.isNewAccount && storage) {
      try {
        storage.removeItem(`${MIGRATION_KEY_PREFIX}${uid}`)
      } catch {
        /* ignore */
      }
    }
    return { reset: true }
  }

  setLocalOwnerUid(uid, storage)
  return { reset: false }
}

export function clearLocalStoresOnSignOut(): void {
  resetAllAccountLocalStores(null)
}
