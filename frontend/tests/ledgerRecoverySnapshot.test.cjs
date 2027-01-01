const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const sourceRoot = path.join(__dirname, '..', 'src')
const filename = path.join(sourceRoot, 'sync/ledgerRecoverySnapshot.ts')
const source = fs.readFileSync(filename, 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
})
const loaded = { exports: {} }
new Function('require', 'module', 'exports', outputText)(
  require,
  loaded,
  loaded.exports
)
const recovery = loaded.exports
const accountSyncFilename = path.join(sourceRoot, 'sync/accountSyncState.ts')
const accountSyncSource = fs.readFileSync(accountSyncFilename, 'utf8')
const accountSyncOutput = ts.transpileModule(accountSyncSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText
const accountSyncLoaded = { exports: {} }
new Function('require', 'module', 'exports', accountSyncOutput)(
  require,
  accountSyncLoaded,
  accountSyncLoaded.exports
)
const accountSyncState = accountSyncLoaded.exports

const transaction = {
  id: 'tx-1',
  dateIso: '2026-10-10',
  kind: 'expenditure',
  lineId: 'c-custom',
  amountMinor: 12500,
  createdAt: '2026-10-10T12:00:00.000Z',
}
const settings = {
  activeQuarter: { year: 2026, quarter: 4 },
  griOverrides: {},
  customLines: {
    addedIncomeLines: [],
    addedExpenditureLines: [
      { id: 'c-custom', sectionId: 'exp-1', sectionTitle: 'Expenses', label: 'New expense' },
    ],
    renamedLines: {},
  },
}

function snapshot(transactions = [transaction]) {
  return {
    format: 'wesleyledger-recovery',
    version: 1,
    userId: 'user-1',
    projectId: 'project-1',
    exportedAt: '2026-10-10T12:05:00.000Z',
    transactions,
    settings,
  }
}

test('parses a complete recovery snapshot without dropping transaction or category data', () => {
  const parsed = recovery.parseLedgerRecoverySnapshot(snapshot())

  assert.equal(parsed.userId, 'user-1')
  assert.deepEqual(parsed.transactions, [transaction])
  assert.deepEqual(parsed.settings, settings)
})

test('rejects duplicate or malformed transaction records before a restore can begin', () => {
  assert.equal(
    recovery.parseLedgerRecoverySnapshot(snapshot([transaction, transaction])),
    null
  )
  assert.equal(
    recovery.parseLedgerRecoverySnapshot(snapshot([{ ...transaction, amountMinor: -1 }])),
    null
  )
})

test('allows cloud sync only when every local transaction exactly matches a cloud record', () => {
  const newerRemote = { ...transaction, id: 'tx-2', amountMinor: 500 }

  assert.equal(
    recovery.localTransactionsMatchRemote([transaction], [transaction, newerRemote]),
    true
  )
  assert.equal(
    recovery.localTransactionsMatchRemote(
      [{ ...transaction, amountMinor: 12501 }],
      [transaction]
    ),
    false
  )
  assert.equal(recovery.localTransactionsMatchRemote([transaction], []), false)
})

test('merges custom category definitions without losing definitions on either device', () => {
  const result = recovery.mergeCustomLinePayloads(
    {
      addedIncomeLines: [],
      addedExpenditureLines: [
        { id: 'c-remote', sectionId: 'exp-1', sectionTitle: 'Expenses', label: 'Remote expense' },
      ],
      renamedLines: { 'e1-1': 'Remote label' },
    },
    {
      addedIncomeLines: [
        { id: 'c-local-income', sectionId: 'inc-1', sectionTitle: 'Income', label: 'Local income' },
      ],
      addedExpenditureLines: [
        { id: 'c-local', sectionId: 'exp-1', sectionTitle: 'Expenses', label: 'Local expense' },
      ],
      renamedLines: { 'e1-1': 'Local label', 'e1-2': 'Local-only rename' },
    }
  )

  assert.deepEqual(result.addedIncomeLines.map((line) => line.id), ['c-local-income'])
  assert.deepEqual(result.addedExpenditureLines.map((line) => line.id), [
    'c-local',
    'c-remote',
  ])
  assert.deepEqual(result.renamedLines, {
    'e1-1': 'Remote label',
    'e1-2': 'Local-only rename',
  })
})

test('keeps Firebase read-only state scoped to the signed-in account', () => {
  accountSyncState.setAccountSyncReadOnly('user-1', true)

  assert.equal(accountSyncState.isAccountSyncReadOnly('user-1'), true)
  assert.equal(accountSyncState.isAccountSyncReadOnly('user-2'), false)

  accountSyncState.setAccountSyncReadOnly('user-1', false)
  assert.equal(accountSyncState.isAccountSyncReadOnly('user-1'), false)
})
