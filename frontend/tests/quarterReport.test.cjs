const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const sourceRoot = path.join(__dirname, '..', 'src')

function loadTypeScriptModule(relativePath, dependencies = {}) {
  const filename = path.join(sourceRoot, relativePath)
  const source = fs.readFileSync(filename, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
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

const quarters = loadTypeScriptModule('lib/quarters.ts')
const remittance = loadTypeScriptModule('lib/remittance.ts')
const incomeLines = [
  { id: 'i-known', sectionTitle: 'Income', label: 'Known income' },
]
const expenditureLines = [
  { id: 'e-known', sectionTitle: 'Expenditure', label: 'Known expense' },
]
const emptyCustomLines = {
  addedIncomeLines: [],
  addedExpenditureLines: [],
  renamedLines: {},
}
const reportModule = loadTypeScriptModule('reports/aggregateQuarterReport.ts', {
  '../data/ledgerLines': {
    getMergedIncomeLines: (custom) => [
      ...incomeLines,
      ...(custom?.addedIncomeLines ?? []),
    ],
    getMergedExpenditureLines: (custom) => [
      ...expenditureLines,
      ...(custom?.addedExpenditureLines ?? []),
    ],
  },
  '../lib/quarters': quarters,
  '../lib/remittance': remittance,
})

test('quarter report includes transactions with line IDs missing from synced definitions', () => {
  const result = reportModule.buildQuarterReport(
    [
      { id: 'income', dateIso: '2026-10-10', kind: 'income', lineId: 'i-known', amountMinor: 8_009_201 },
      { id: 'expense', dateIso: '2026-10-11', kind: 'expenditure', lineId: 'e-known', amountMinor: 2_970_399 },
      { id: 'custom-expense', dateIso: '2026-10-12', kind: 'expenditure', lineId: 'c-1760000000000', amountMinor: 97_600 },
    ],
    '2026-10-01',
    '2026-12-31',
    () => false,
    emptyCustomLines
  )

  assert.equal(result.totalIncomeMinor, 8_009_201)
  assert.equal(result.totalExpenditureMinor, 3_067_999)
  assert.equal(result.surplusMinor, 4_941_202)
  assert.deepEqual(
    result.expenditureRows.at(-1),
    {
      sectionTitle: 'Unmapped expenditure',
      label: 'Unmapped line (c-1760000000000)',
      minor: 97_600,
    }
  )
})

test('quarter report preserves income and expenditure amounts for unmapped IDs', () => {
  const result = reportModule.buildQuarterReport(
    [
      { id: 'custom-income', dateIso: '2026-10-10', kind: 'income', lineId: 'c-income', amountMinor: 12_500 },
      { id: 'custom-expense', dateIso: '2026-10-11', kind: 'expenditure', lineId: 'c-expense', amountMinor: 3_400 },
    ],
    '2026-10-01',
    '2026-12-31',
    () => false,
    emptyCustomLines
  )

  assert.equal(result.totalIncomeMinor, 12_500)
  assert.equal(result.totalExpenditureMinor, 3_400)
  assert.equal(result.surplusMinor, 9_100)
  assert.equal(result.incomeRows.at(-1).label, 'Unmapped line (c-income)')
  assert.equal(result.expenditureRows.at(-1).label, 'Unmapped line (c-expense)')
})

test('quarter report uses the current custom-line definitions for row labels', () => {
  const result = reportModule.buildQuarterReport(
    [
      { id: 'custom-expense', dateIso: '2026-10-11', kind: 'expenditure', lineId: 'c-expense', amountMinor: 3_400 },
    ],
    '2026-10-01',
    '2026-12-31',
    () => false,
    {
      ...emptyCustomLines,
      addedExpenditureLines: [
        { id: 'c-expense', sectionTitle: 'Custom section', label: 'Custom category' },
      ],
    }
  )

  assert.equal(result.totalExpenditureMinor, 3_400)
  assert.deepEqual(result.expenditureRows.at(-1), {
    sectionTitle: 'Custom section',
    label: 'Custom category',
    minor: 3_400,
  })
})
