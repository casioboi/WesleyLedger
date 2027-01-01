import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  getCustomLinesSnapshot,
  subscribeCustomLines,
  updateCustomLines,
  setCustomLines,
} from '../ledger/customLinesStore'
import {
  getMergedExpenditureLines,
  getMergedIncomeLines,
  incomeLineGroups,
  expenditureLineGroups,
  type LineGroup,
} from '../data/ledgerLines'
import type { LedgerLineDef } from '../ledger/ledgerTypes'
import { useLedger } from '../ledger/useLedger'
import { useAuth } from '../context/useAuth'
import { useToast } from '../context/ToastContext'
import { isAccountSyncReadOnly } from '../sync/accountSyncState'
import { upsertRemoteCustomLines } from '../sync/firestoreSyncService'
import { formatMinorAsGHS } from '../lib/money'
import { Link } from 'react-router-dom'
import styles from './ManageCategoriesPage.module.css'
import layout from './PlaceholderPage.module.css'

type UnmappedLine = {
  kind: 'income' | 'expenditure'
  lineId: string
  count: number
  amountMinor: number
}

function UnmappedCategoryEditor({
  line,
  sections,
  userId,
  onSaved,
}: {
  line: UnmappedLine
  sections: LineGroup[]
  userId: string | undefined
  onSaved: (savedToCloud: boolean) => void
}) {
  const { showToast } = useToast()
  const sectionOptions = sections
    .map((group) => ({
      sectionId: group.lines[0]?.sectionId ?? '',
      sectionTitle: group.sectionTitle,
    }))
    .filter((section) => section.sectionId)
  const [label, setLabel] = useState('')
  const [sectionId, setSectionId] = useState(sectionOptions[0]?.sectionId ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function saveDefinition() {
    const section = sectionOptions.find((option) => option.sectionId === sectionId)
    if (!label.trim() || !section) return

    const previous = getCustomLinesSnapshot()
    const definition: LedgerLineDef = {
      id: line.lineId,
      sectionId: section.sectionId,
      sectionTitle: section.sectionTitle,
      label: label.trim(),
      ...(line.kind === 'income' ? { defaultGriEligible: false } : {}),
    }
    const next = {
      ...previous,
      ...(line.kind === 'income'
        ? {
            addedIncomeLines: [
              ...previous.addedIncomeLines.filter((entry) => entry.id !== line.lineId),
              definition,
            ],
          }
        : {
            addedExpenditureLines: [
              ...previous.addedExpenditureLines.filter((entry) => entry.id !== line.lineId),
              definition,
            ],
          }),
    }

    setSaving(true)
    setError('')
    try {
      const readOnly = userId ? isAccountSyncReadOnly(userId) : false
      if (readOnly && userId) {
        await upsertRemoteCustomLines(userId, next)
      }
      setCustomLines(next)
      setLabel('')
      onSaved(readOnly)
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Could not save this category.'
      setCustomLines(next)
      setError(`Saved on this device only; Firebase rejected the category update. ${message}`)
      showToast('Category label is local only; it did not sync to Firebase.', 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={styles.unmappedItem}>
      <p className={styles.unmappedMeta}>
        <code>{line.lineId}</code> · {line.count} transaction{line.count === 1 ? '' : 's'} · GHS{' '}
        {formatMinorAsGHS(line.amountMinor)}
      </p>
      <label className={styles.unmappedField}>
        Category name
        <input
          className={styles.input}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          autoComplete="off"
        />
      </label>
      <label className={styles.unmappedField}>
        Report section
        <select
          className={styles.select}
          value={sectionId}
          onChange={(event) => setSectionId(event.target.value)}
        >
          {sectionOptions.map((section) => (
            <option key={section.sectionId} value={section.sectionId}>
              {section.sectionTitle}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className={styles.saveBtn}
        disabled={saving || !label.trim() || !sectionId}
        onClick={() => void saveDefinition()}
      >
        {saving ? 'Saving…' : 'Save name'}
      </button>
      {error && <p className={styles.unmappedError} role="alert">{error}</p>}
    </div>
  )
}

export function ManageCategoriesPage() {
  const customLines = useSyncExternalStore(subscribeCustomLines, getCustomLinesSnapshot)
  const { transactions } = useLedger()
  const { session } = useAuth()
  const { showToast } = useToast()

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')

  // Also form state for adding new category
  const [isAdding, setIsAdding] = useState<'income' | 'expenditure' | null>(null)
  const [addLabel, setAddLabel] = useState('')
  const [addSection, setAddSection] = useState('')

  const incGroups = incomeLineGroups()
  const expGroups = expenditureLineGroups()
  const unmappedLines = useMemo(() => {
    const knownIds = {
      income: new Set(getMergedIncomeLines(customLines).map((line) => line.id)),
      expenditure: new Set(getMergedExpenditureLines(customLines).map((line) => line.id)),
    }
    const totals = new Map<string, {
      kind: 'income' | 'expenditure'
      lineId: string
      count: number
      amountMinor: number
    }>()
    for (const transaction of transactions) {
      if (knownIds[transaction.kind].has(transaction.lineId)) continue
      const key = `${transaction.kind}:${transaction.lineId}`
      const entry = totals.get(key) ?? {
        kind: transaction.kind,
        lineId: transaction.lineId,
        count: 0,
        amountMinor: 0,
      }
      entry.count += 1
      entry.amountMinor += transaction.amountMinor
      totals.set(key, entry)
    }
    return Array.from(totals.values())
  }, [transactions, customLines])

  function startEdit(line: LedgerLineDef) {
    setEditingId(line.id)
    setEditValue(line.label)
    setIsAdding(null)
  }

  function saveEdit() {
    if (!editingId) return
    if (editValue.trim()) {
      updateCustomLines((prev) => ({
        ...prev,
        renamedLines: { ...prev.renamedLines, [editingId]: editValue.trim() },
      }))
    }
    setEditingId(null)
  }

  function startAdd(kind: 'income' | 'expenditure') {
    setIsAdding(kind)
    setAddLabel('')
    const groups = kind === 'income' ? incGroups : expGroups
    setAddSection(groups[0]?.lines[0]?.sectionId ?? '')
    setEditingId(null)
  }

  function saveAdd() {
    if (!isAdding || !addLabel.trim() || !addSection) return
    const groups = isAdding === 'income' ? incGroups : expGroups
    const section = groups.find((g) => g.lines[0]?.sectionId === addSection)
    if (!section) return
    
    const newId = `c-${Date.now()}`
    const newLine: LedgerLineDef = {
      id: newId,
      sectionId: addSection,
      sectionTitle: section.sectionTitle,
      label: addLabel.trim(),
      defaultGriEligible: isAdding === 'income' ? false : undefined, // safe default
    }

    updateCustomLines((prev) => ({
      ...prev,
      ...(isAdding === 'income'
        ? { addedIncomeLines: [...prev.addedIncomeLines, newLine] }
        : { addedExpenditureLines: [...prev.addedExpenditureLines, newLine] }),
    }))

    setIsAdding(null)
  }

  function renderGroup(g: { sectionTitle: string; lines: LedgerLineDef[] }) {
    return (
      <div key={g.sectionTitle} className={styles.group}>
        <h4 className={styles.groupTitle}>{g.sectionTitle}</h4>
        <ul className={styles.list}>
          {g.lines.map((l) => (
            <li key={l.id} className={styles.listItem}>
              {editingId === l.id ? (
                <div className={styles.editRow}>
                  <input
                    type="text"
                    className={styles.input}
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    autoFocus
                  />
                  <button className={styles.saveBtn} onClick={saveEdit}>Save</button>
                  <button className={styles.cancelBtn} onClick={() => setEditingId(null)}>Cancel</button>
                </div>
              ) : (
                <div className={styles.viewRow}>
                  <span className={styles.label}>{l.label}</span>
                  <button className={styles.editBtn} onClick={() => startEdit(l)}>Edit</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    )
  }

  return (
    <div className={layout.wrap}>
      <h1 className={layout.title}>Manage Categories</h1>
      <p className={layout.text}>
        <Link to="/app/settings" className={styles.backLink}>&larr; Back to Settings</Link>
      </p>

      <div className={styles.wrap}>
        {unmappedLines.length > 0 && (
          <section className={styles.unmappedSection} aria-labelledby="unmapped-categories-heading">
            <h2 id="unmapped-categories-heading" className={styles.columnTitle}>
              Unmapped transaction categories
            </h2>
            <p className={layout.text}>
              These IDs already have ledger entries, but their category names were missing from synced
              settings. Add the original label to the existing ID; this keeps the transactions and totals
              unchanged.
            </p>
            {unmappedLines.map((line) => (
              <UnmappedCategoryEditor
                key={`${line.kind}:${line.lineId}`}
                line={line}
                sections={line.kind === 'income' ? incGroups : expGroups}
                userId={session?.user.id}
                onSaved={(savedToCloud) => showToast(
                  savedToCloud ? 'Category name saved and synced.' : 'Category name saved on this device.',
                  'success'
                )}
              />
            ))}
          </section>
        )}
        <div className={styles.columns}>
        {/* Income Column */}
        <div className={styles.column}>
          <div className={styles.colHeader}>
            <h3 className={styles.columnTitle}>Income</h3>
            <button className={styles.addBtn} onClick={() => startAdd('income')}>Add Income</button>
          </div>
          {isAdding === 'income' && (
            <div className={styles.addForm}>
              <select
                className={styles.select}
                value={addSection}
                onChange={(e) => setAddSection(e.target.value)}
              >
                {incGroups.map((g) => (
                  <option key={g.lines[0]?.sectionId} value={g.lines[0]?.sectionId}>
                    {g.sectionTitle}
                  </option>
                ))}
              </select>
              <input
                type="text"
                placeholder="New income category"
                className={styles.input}
                value={addLabel}
                onChange={(e) => setAddLabel(e.target.value)}
                autoFocus
              />
              <div className={styles.addActions}>
                <button className={styles.saveBtn} onClick={saveAdd}>Add</button>
                <button className={styles.cancelBtn} onClick={() => setIsAdding(null)}>Cancel</button>
              </div>
            </div>
          )}
          <div className={styles.groups}>
            {incGroups.map(renderGroup)}
          </div>
        </div>

        {/* Expenditure Column */}
        <div className={styles.column}>
          <div className={styles.colHeader}>
            <h3 className={styles.columnTitle}>Expenditure</h3>
            <button className={styles.addBtn} onClick={() => startAdd('expenditure')}>Add Expenditure</button>
          </div>
          {isAdding === 'expenditure' && (
             <div className={styles.addForm}>
             <select
               className={styles.select}
               value={addSection}
               onChange={(e) => setAddSection(e.target.value)}
             >
               {expGroups.map((g) => (
                 <option key={g.lines[0]?.sectionId} value={g.lines[0]?.sectionId}>
                   {g.sectionTitle}
                 </option>
               ))}
             </select>
             <input
               type="text"
               placeholder="New expenditure category"
               className={styles.input}
               value={addLabel}
               onChange={(e) => setAddLabel(e.target.value)}
               autoFocus
             />
             <div className={styles.addActions}>
               <button className={styles.saveBtn} onClick={saveAdd}>Add</button>
               <button className={styles.cancelBtn} onClick={() => setIsAdding(null)}>Cancel</button>
             </div>
           </div>
          )}
          <div className={styles.groups}>
            {expGroups.map(renderGroup)}
          </div>
        </div>
      </div>
    </div>
    </div>
  )
}
