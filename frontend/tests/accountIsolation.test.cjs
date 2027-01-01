const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const sourceRoot = path.join(__dirname, '..', 'src')

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    get length() {
      return map.size
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      map.set(String(k), String(v))
    },
    removeItem(k) {
      map.delete(String(k))
    },
    _dump() {
      return Object.fromEntries(map.entries())
    },
  }
}

function loadTs(relativePath, dependencies = {}) {
  const filename = path.join(sourceRoot, relativePath)
  const source = fs.readFileSync(filename, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  })
  const loaded = { exports: {} }
  const resolveDependency = (id) => {
    if (Object.prototype.hasOwnProperty.call(dependencies, id)) {
      return dependencies[id]
    }
    return require(id)
  }
  new Function('require', 'module', 'exports', outputText)(
    resolveDependency,
    loaded,
    loaded.exports
  )
  return loaded.exports
}

function setupHarness(initialStorage = {}) {
  const storage = createMemoryStorage(initialStorage)
  global.window = { localStorage: storage }
  global.localStorage = storage

  const quarters = loadTs('lib/quarters.ts')
  const churchProfileModel = loadTs('lib/churchProfileModel.ts')
  const ledgerLines = {
    getMergedIncomeLines: () => [{ id: 'i1-1', sectionId: 'inc-1', defaultGriEligible: true }],
    isIncomeGriEligibleByDefault: (id) => id === 'i1-1',
  }

  const transactionsStore = loadTs('ledger/ledgerTransactionsStore.ts')
  const archiveStore = loadTs('ledger/ledgerArchiveStore.ts')
  const activeQuarterStorage = loadTs('ledger/activeQuarterStorage.ts', {
    '../lib/quarters': quarters,
  })
  const customLinesStore = loadTs('ledger/customLinesStore.ts')
  const griOverridesStore = loadTs('gri/griOverridesStore.ts', {
    '../data/ledgerLines': ledgerLines,
  })
  const cloudSyncMeta = loadTs('sync/cloudSyncMeta.ts')
  const churchProfileProvider = loadTs('context/ChurchProfileProvider.tsx', {
    react: { useCallback: (fn) => fn, useMemo: (fn) => fn(), useSyncExternalStore: () => null },
    './churchProfileContext': { ChurchProfileContext: {} },
    '../lib/churchProfileModel': churchProfileModel,
  })

  const accountLocalState = loadTs('sync/accountLocalState.ts', {
    '../context/ChurchProfileProvider': churchProfileProvider,
    '../gri/griOverridesStore': griOverridesStore,
    '../ledger/activeQuarterStorage': activeQuarterStorage,
    '../ledger/customLinesStore': customLinesStore,
    '../ledger/ledgerArchiveStore': archiveStore,
    '../ledger/ledgerTransactionsStore': transactionsStore,
    './cloudSyncMeta': cloudSyncMeta,
  })

  return {
    storage,
    transactionsStore,
    archiveStore,
    activeQuarterStorage,
    customLinesStore,
    griOverridesStore,
    cloudSyncMeta,
    churchProfileProvider,
    accountLocalState,
  }
}

test('inferLegacyOwnerUid detects offline session or single migration marker, and rejects multiple owners', () => {
  const { accountLocalState } = setupHarness()

  const s1 = createMemoryStorage({
    wesleyledger_offline_session: JSON.stringify({ user: { id: 'uid-a' } }),
  })
  assert.equal(accountLocalState.inferLegacyOwnerUid(s1), 'uid-a')

  const s2 = createMemoryStorage({
    'wesleyLedger.subcollMigrated.v1.uid-b': 'true',
  })
  assert.equal(accountLocalState.inferLegacyOwnerUid(s2), 'uid-b')

  const s3 = createMemoryStorage({
    'wesleyLedger.subcollMigrated.v1.uid-a': 'true',
    'wesleyLedger.subcollMigrated.v1.uid-b': 'true',
  })
  assert.equal(accountLocalState.inferLegacyOwnerUid(s3), '__multiple_legacy_owners__')
})

test('prepareLocalStoresForAccount wipes previous account data when creating or switching to a new account', () => {
  const {
    storage,
    transactionsStore,
    archiveStore,
    customLinesStore,
    griOverridesStore,
    churchProfileProvider,
    accountLocalState,
  } = setupHarness({
    'wesleyLedger.localOwnerUid.v1': 'uid-old',
    'wesleyLedger.transactions.v1': JSON.stringify([
      {
        id: 'tx-1',
        dateIso: '2026-06-01',
        kind: 'income',
        lineId: 'i1-1',
        amountMinor: 5000,
        createdAt: '2026-06-01T10:00:00.000Z',
      },
    ]),
    'wesleyLedger.archivedTransactions.v1': JSON.stringify([
      {
        id: 'tx-2',
        dateIso: '2026-06-01',
        kind: 'income',
        lineId: 'i1-1',
        amountMinor: 1000,
        createdAt: '2026-06-01T10:00:00.000Z',
        archivedAt: '2026-06-02T10:00:00.000Z',
      },
    ]),
    'wesleyLedger.churchProfile.v1': JSON.stringify({
      society: 'Old Society',
      circuit: 'Old Circuit',
      diocese: 'Old Diocese',
      updatedAt: '2026-06-01T10:00:00.000Z',
    }),
    'wesleyLedger.griEligibility.v1': JSON.stringify({ 'i1-1': false }),
    'wesleyLedger.customLines.v1': JSON.stringify({
      addedIncomeLines: [{ id: 'c-1', sectionId: 'inc-1', sectionTitle: '1. Offertory', label: 'Custom' }],
      addedExpenditureLines: [],
      renamedLines: { 'i1-1': 'Renamed' },
    }),
    'wesleyLedger.cloudSyncMeta.v1': JSON.stringify({
      byUser: { 'uid-old': { lastIntegratedRemoteAt: '2026-06-01T10:00:00.000Z' } },
    }),
  })

  // Confirm old account data is loaded initially
  assert.equal(transactionsStore.getLedgerTransactionsSnapshot().length, 1)
  assert.equal(churchProfileProvider.getChurchProfileStorageSnapshot().society, 'Old Society')

  // Fresh account signup (uid-new) must wipe every store
  const result = accountLocalState.prepareLocalStoresForAccount('uid-new', { isNewAccount: true })
  assert.equal(result.reset, true)
  assert.equal(accountLocalState.getLocalOwnerUid(storage), 'uid-new')
  assert.deepEqual(transactionsStore.getLedgerTransactionsSnapshot(), [])
  assert.deepEqual(archiveStore.getArchivedLedgerTransactionsSnapshot(), [])
  assert.equal(churchProfileProvider.getChurchProfileStorageSnapshot(), null)
  assert.deepEqual(griOverridesStore.getGriOverridesSnapshot(), {})
  assert.deepEqual(customLinesStore.getCustomLinesSnapshot(), {
    addedIncomeLines: [],
    addedExpenditureLines: [],
    renamedLines: {},
  })
  assert.equal(storage.getItem('wesleyLedger.cloudSyncMeta.v1'), null)
})

test('prepareLocalStoresForAccount preserves offline data for the same owner and clears on sign-out', () => {
  const {
    storage,
    transactionsStore,
    churchProfileProvider,
    accountLocalState,
  } = setupHarness({
    'wesleyLedger.localOwnerUid.v1': 'uid-same',
    'wesleyLedger.transactions.v1': JSON.stringify([
      {
        id: 'tx-offline',
        dateIso: '2026-06-01',
        kind: 'income',
        lineId: 'i1-1',
        amountMinor: 2500,
        createdAt: '2026-06-01T10:00:00.000Z',
      },
    ]),
    'wesleyLedger.churchProfile.v1': JSON.stringify({
      society: 'My Society',
      circuit: 'My Circuit',
      diocese: 'My Diocese',
      updatedAt: '2026-06-01T10:00:00.000Z',
    }),
  })

  // Same account offline restore preserves data
  const sameResult = accountLocalState.prepareLocalStoresForAccount('uid-same')
  assert.equal(sameResult.reset, false)
  assert.equal(transactionsStore.getLedgerTransactionsSnapshot().length, 1)
  assert.equal(churchProfileProvider.getChurchProfileStorageSnapshot().society, 'My Society')

  // Sign-out wipes everything and clears owner
  accountLocalState.clearLocalStoresOnSignOut()
  assert.equal(accountLocalState.getLocalOwnerUid(storage), null)
  assert.deepEqual(transactionsStore.getLedgerTransactionsSnapshot(), [])
  assert.equal(churchProfileProvider.getChurchProfileStorageSnapshot(), null)
})

test('prepareLocalStoresForAccount wipes unowned leftover local data after a legacy sign-out', () => {
  const {
    transactionsStore,
    churchProfileProvider,
    accountLocalState,
  } = setupHarness({
    // Simulates pre-fix state where old user signed out (OFFLINE_SESSION_KEY removed)
    // but left transactions & profile in localStorage without an owner key.
    'wesleyLedger.transactions.v1': JSON.stringify([
      {
        id: 'tx-leaked',
        dateIso: '2026-06-01',
        kind: 'income',
        lineId: 'i1-1',
        amountMinor: 9900,
        createdAt: '2026-06-01T10:00:00.000Z',
      },
    ]),
    'wesleyLedger.churchProfile.v1': JSON.stringify({
      society: 'Leaked Society',
      circuit: 'Leaked Circuit',
      diocese: 'Leaked Diocese',
      updatedAt: '2026-06-01T10:00:00.000Z',
    }),
  })

  const result = accountLocalState.prepareLocalStoresForAccount('uid-fresh')
  assert.equal(result.reset, true)
  assert.deepEqual(transactionsStore.getLedgerTransactionsSnapshot(), [])
  assert.equal(churchProfileProvider.getChurchProfileStorageSnapshot(), null)
})
