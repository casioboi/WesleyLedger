import { useState } from 'react'
import { useToast } from '../context/ToastContext'
import {
  getGriOverridesSnapshot,
  replaceGriOverrides,
} from '../gri/griOverridesStore'
import { getCustomLinesSnapshot, setCustomLines } from '../ledger/customLinesStore'
import { loadActiveQuarter, saveActiveQuarter } from '../ledger/activeQuarterStorage'
import { getLedgerTransactionsSnapshot, setLedgerTransactions } from '../ledger/ledgerTransactionsStore'
import { formatMinorAsGHS } from '../lib/money'
import { EXPENDITURE_LINES, INCOME_LINES } from '../data/ledgerLines'
import { app } from '../firebase'
import {
  fetchRemoteRecoveryData,
  replaceRemoteLedgerSnapshot,
  type LedgerSettings,
} from '../sync/firestoreSyncService'
import {
  fingerprintSettings,
  fingerprintTransactions,
  type LedgerRecoverySnapshot,
} from '../sync/ledgerRecoverySnapshot'
import { setAccountSyncReadOnly } from '../sync/accountSyncState'
import { RETRY_REALTIME_SYNC_EVENT } from '../sync/useRealtimeCloudSync'
import styles from '../pages/SettingsPage.module.css'

type CloudPreview = {
  transactions: Awaited<ReturnType<typeof fetchRemoteRecoveryData>>['transactions']
  settings: LedgerSettings | null
  invalidTransactionCount: number
}

function downloadJson(value: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function localSettings(): LedgerSettings {
  const quarter = loadActiveQuarter()
  return {
    activeQuarter: { year: quarter.year, quarter: quarter.quarter },
    griOverrides: { ...getGriOverridesSnapshot() },
    customLines: getCustomLinesSnapshot(),
  }
}

function totalMinor(
  transactions: LedgerRecoverySnapshot['transactions'],
  kind: 'income' | 'expenditure'
): number {
  return transactions.reduce(
    (total, transaction) => total + (transaction.kind === kind ? transaction.amountMinor : 0),
    0
  )
}

function unknownLineIds(snapshot: LedgerRecoverySnapshot): string[] {
  const knownIncome = new Set([
    ...INCOME_LINES.map((line) => line.id),
    ...(snapshot.settings.customLines?.addedIncomeLines ?? []).map((line) => line.id),
  ])
  const knownExpenditure = new Set([
    ...EXPENDITURE_LINES.map((line) => line.id),
    ...(snapshot.settings.customLines?.addedExpenditureLines ?? []).map((line) => line.id),
  ])
  return Array.from(new Set(snapshot.transactions
    .filter((transaction) => (
      transaction.kind === 'income'
        ? !knownIncome.has(transaction.lineId)
        : !knownExpenditure.has(transaction.lineId)
    ))
    .map((transaction) => transaction.lineId)))
}

export function OneTimeWebsiteUploadSection({ userId }: { userId: string }) {
  const { showToast } = useToast()
  const [snapshot, setSnapshot] = useState<LedgerRecoverySnapshot | null>(null)
  const [cloudPreview, setCloudPreview] = useState<CloudPreview | null>(null)
  const [backupSaved, setBackupSaved] = useState(false)
  const [backupAcknowledged, setBackupAcknowledged] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const projectId = app?.options.projectId
  const unmappedLineIds = snapshot ? unknownLineIds(snapshot) : []
  const canReplace =
    snapshot !== null &&
    cloudPreview !== null &&
    cloudPreview.invalidTransactionCount === 0 &&
    cloudPreview.settings?.syncMode !== 'firebase-read-only' &&
    backupSaved &&
    backupAcknowledged &&
    confirmation === 'REPLACE' &&
    !busy

  async function previewThisWebsite() {
    if (!projectId) {
      showToast('Firebase project is not configured in this build.', 'error')
      return
    }
    const hostname = window.location.hostname.toLowerCase()
    if (
      !import.meta.env.PROD ||
      window.location.protocol !== 'https:' ||
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1'
    ) {
      showToast('The one-time upload is available only on the hosted website, not localhost.', 'error')
      return
    }

    setSnapshot(null)
    setCloudPreview(null)
    setBackupSaved(false)
    setBackupAcknowledged(false)
    setConfirmation('')
    setError('')
    setBusy(true)
    try {
      const source: LedgerRecoverySnapshot = {
        format: 'wesleyledger-recovery',
        version: 1,
        userId,
        projectId,
        exportedAt: new Date().toISOString(),
        transactions: getLedgerTransactionsSnapshot(),
        settings: localSettings(),
      }
      const remoteData = await fetchRemoteRecoveryData(userId)
      setSnapshot(source)
      setCloudPreview({
        transactions: remoteData.transactions,
        settings: remoteData.settings,
        invalidTransactionCount: remoteData.invalidTransactionCount,
      })
      showToast('Website data preview is ready. Check the totals before continuing.', 'success')
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Could not preview website data.'
      setError(message)
      showToast(message, 'error', 'Website preview failed')
    } finally {
      setBusy(false)
    }
  }

  function downloadCloudBackup() {
    if (!snapshot || !cloudPreview) return
    const backup = {
      format: 'wesleyledger-cloud-backup',
      version: 1,
      userId,
      projectId,
      exportedAt: new Date().toISOString(),
      transactions: cloudPreview.transactions,
      settings: cloudPreview.settings,
    }
    downloadJson(
      backup,
      `WesleyLedger-cloud-before-recovery-${userId}-${new Date().toISOString().slice(0, 10)}.json`
    )
    setBackupSaved(true)
    setBackupAcknowledged(false)
    showToast('Cloud backup download started. Save it before continuing.', 'info', 'Backup required')
  }

  async function replaceCloudRecords() {
    if (!snapshot || !cloudPreview || !canReplace) return
    setBusy(true)
    setError('')
    try {
      const readOnlySettings: LedgerSettings = {
        ...snapshot.settings,
        syncMode: 'firebase-read-only',
      }
      const result = await replaceRemoteLedgerSnapshot(
        userId,
        snapshot.transactions,
        readOnlySettings,
        fingerprintTransactions(cloudPreview.transactions),
        fingerprintSettings(cloudPreview.settings)
      )
      setLedgerTransactions(snapshot.transactions)
      setCustomLines(snapshot.settings.customLines ?? {
        addedIncomeLines: [],
        addedExpenditureLines: [],
        renamedLines: {},
      })
      replaceGriOverrides(snapshot.settings.griOverrides)
      saveActiveQuarter(
        snapshot.settings.activeQuarter.year,
        snapshot.settings.activeQuarter.quarter
      )
      setAccountSyncReadOnly(userId, true)
      window.dispatchEvent(new Event(RETRY_REALTIME_SYNC_EVENT))
      showToast(
        `Uploaded ${snapshot.transactions.length} records; removed ${result.deleted} old cloud records.`,
        'success',
        'One-time upload complete'
      )
      setSnapshot(null)
      setCloudPreview(null)
      setConfirmation('')
      setBackupSaved(false)
      setBackupAcknowledged(false)
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Website upload failed.'
      setError(message)
      showToast(message, 'error', 'Website upload failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={styles.cloud} aria-labelledby="one-time-upload-heading">
      <h2 id="one-time-upload-heading" className={styles.profileTitle}>One-time website upload</h2>
      <p className={styles.profileHint}>
        This uploads the ledger currently loaded in this hosted browser to Firebase, replaces this
        account’s cloud transactions and ledger settings, then protects existing Firebase records from
        edits or deletes while allowing new entries to be appended. Use the Incognito tab showing the
        correct data. Localhost is blocked.
      </p>
      <div className={styles.cloudActions}>
        <button type="button" className={styles.saveBtn} disabled={busy} onClick={() => void previewThisWebsite()}>
          {busy ? 'Loading preview…' : 'Preview this website’s data'}
        </button>
      </div>
      {error && (
        <p role="alert" style={{ marginTop: '0.75rem', color: 'var(--wl-danger, #a43d3d)' }}>
          {error}
        </p>
      )}
      {snapshot && cloudPreview && (
        <div className={styles.profileHint} style={{ marginTop: '1rem' }}>
          <p>Firebase project: {projectId}; account ID: {userId}.</p>
          <p>
            Source snapshot: {snapshot.transactions.length} transactions; income GHS{' '}
            {formatMinorAsGHS(totalMinor(snapshot.transactions, 'income'))}; expenditure GHS{' '}
            {formatMinorAsGHS(totalMinor(snapshot.transactions, 'expenditure'))}.
          </p>
          <p>
            Current cloud: {cloudPreview.transactions.length} transactions; income GHS{' '}
            {formatMinorAsGHS(totalMinor(cloudPreview.transactions, 'income'))}; expenditure GHS{' '}
            {formatMinorAsGHS(totalMinor(cloudPreview.transactions, 'expenditure'))}. Source export:{' '}
            {new Date(snapshot.exportedAt).toLocaleString()}.
          </p>
          {cloudPreview.invalidTransactionCount > 0 && (
            <p role="alert">
              {cloudPreview.invalidTransactionCount} cloud transaction record(s) could not be read.
              Recovery is disabled so the backup and replacement cannot omit them.
            </p>
          )}
          {cloudPreview.settings?.syncMode === 'firebase-read-only' && (
            <p role="alert">
              This Firebase account is already in append-only mode. The one-time upload cannot be run
              again from the website.
            </p>
          )}
          {unmappedLineIds.length > 0 && (
            <p role="status">
              This snapshot has no category definitions for: {unmappedLineIds.join(', ')}.
              The amounts will be restored, but their names cannot be recovered from IDs alone.
            </p>
          )}
          <button
            type="button"
            className={styles.resetBtn}
            disabled={busy || cloudPreview.invalidTransactionCount > 0}
            onClick={downloadCloudBackup}
          >
            Download current cloud backup
          </button>
          {backupSaved && (
            <>
              <label style={{ display: 'block', marginTop: '0.75rem' }}>
                <input
                  type="checkbox"
                  checked={backupAcknowledged}
                  onChange={(event) => setBackupAcknowledged(event.target.checked)}
                />{' '}
                I saved the cloud backup file.
              </label>
              <label className={styles.cloudLabel} style={{ marginTop: '0.75rem' }}>
                Type REPLACE to upload these website records and protect the existing cloud ledger
                <input
                  className={styles.cloudInput}
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  autoComplete="off"
                />
              </label>
              <button
                type="button"
                className={styles.resetBtn}
                disabled={!canReplace}
                onClick={() => void replaceCloudRecords()}
              >
                {busy ? 'Uploading…' : 'Replace cloud data and enable append-only sync'}
              </button>
            </>
          )}
        </div>
      )}
    </section>
  )
}
