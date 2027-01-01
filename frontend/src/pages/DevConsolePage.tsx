import { useCallback, useEffect, useMemo, useState, type CSSProperties, type FormEvent } from 'react'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
} from 'firebase/firestore'
import { app } from '../firebase'
import { useAuth } from '../context/useAuth'
import { useToast } from '../context/ToastContext'
import type { UserMetadata, UserSubscription, SubscriptionPlan } from '../sync/subTypes'
import type { ChurchProfile } from '../lib/churchProfileModel'
import type { LedgerTransaction } from '../ledger/ledgerTypes'
import { parseWesleyLedgerPayloadV1 } from '../sync/wesleyLedgerPayload'
import { INCOME_LINES, EXPENDITURE_LINES } from '../data/ledgerLines'
import { formatMinorAsGHS } from '../lib/money'
import {
  createManagedAccount,
  recordPasswordResetAttempt,
  setManagedAccountApproval,
  updateManagedProfile,
  updateManagedSubscription,
} from '../lib/adminManagement'

type ManagedAccount = UserMetadata & { subscription?: UserSubscription }
type AccountDetails = {
  profile: ChurchProfile
  transactions: LedgerTransaction[]
  lineLabels: Record<string, string>
}
type LedgerKindFilter = 'all' | 'income' | 'expenditure'

function emptyProfile(): ChurchProfile {
  return { society: '', circuit: '', diocese: '', updatedAt: '' }
}

function parseTransaction(value: unknown): LedgerTransaction | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  if (
    typeof row.id !== 'string' ||
    typeof row.dateIso !== 'string' ||
    (row.kind !== 'income' && row.kind !== 'expenditure') ||
    typeof row.lineId !== 'string' ||
    typeof row.amountMinor !== 'number' ||
    !Number.isFinite(row.amountMinor) ||
    row.amountMinor < 0 ||
    typeof row.createdAt !== 'string'
  ) return null
  return {
    id: row.id,
    dateIso: row.dateIso,
    kind: row.kind,
    lineId: row.lineId,
    amountMinor: Math.round(row.amountMinor),
    note: typeof row.note === 'string' ? row.note : undefined,
    createdAt: row.createdAt,
  }
}

function parseAccountLineLabels(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const data = value as Record<string, unknown>
  const labels: Record<string, string> = {}
  if (data.renamedLines && typeof data.renamedLines === 'object' && !Array.isArray(data.renamedLines)) {
    for (const [id, label] of Object.entries(data.renamedLines)) {
      if (typeof label === 'string') labels[id] = label
    }
  }
  for (const key of ['addedIncomeLines', 'addedExpenditureLines']) {
    const lines = data[key]
    if (!Array.isArray(lines)) continue
    for (const line of lines) {
      if (!line || typeof line !== 'object' || Array.isArray(line)) continue
      const row = line as Record<string, unknown>
      if (typeof row.id === 'string' && typeof row.label === 'string') labels[row.id] = row.label
    }
  }
  return labels
}

const plans: { value: SubscriptionPlan; label: string }[] = [
  { value: '1_week', label: '1 Week' },
  { value: '2_weeks', label: '2 Weeks' },
  { value: '1_month', label: '1 Month' },
  { value: '3_months', label: '3 Months' },
  { value: '6_months', label: '6 Months' },
  { value: '1_year', label: '1 Year' },
  { value: 'lifetime', label: 'Lifetime' },
]

export function DevConsolePage() {
  const { session, signOut, resetPassword } = useAuth()
  const { showToast } = useToast()
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null)
  const [adminCheckError, setAdminCheckError] = useState('')
  const [accounts, setAccounts] = useState<ManagedAccount[]>([])
  const [pageLoading, setPageLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [newEmail, setNewEmail] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [selectedAccount, setSelectedAccount] = useState<ManagedAccount | null>(null)
  const [details, setDetails] = useState<AccountDetails | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [profileDraft, setProfileDraft] = useState<ChurchProfile & { displayName: string } | null>(null)
  const [ledgerKind, setLedgerKind] = useState<LedgerKindFilter>('all')
  const [ledgerFrom, setLedgerFrom] = useState('')
  const [ledgerThrough, setLedgerThrough] = useState('')

  const loadAccounts = useCallback(async () => {
    if (!app) return
    const db = getFirestore(app)
    const [metadataSnapshot, subscriptionSnapshot] = await Promise.all([
      getDocs(collection(db, 'users_metadata')),
      getDocs(collection(db, 'subscriptions')),
    ])
    const subscriptions = new Map(
      subscriptionSnapshot.docs.map((entry) => [entry.id, entry.data() as UserSubscription])
    )
    setAccounts(metadataSnapshot.docs.map((entry) => ({
      ...entry.data(),
      uid: entry.id,
      subscription: subscriptions.get(entry.id),
    } as ManagedAccount)).sort((a, b) => a.email.localeCompare(b.email)))
  }, [])

  const loadAccountDetails = useCallback(async (account: ManagedAccount) => {
    if (!app) return
    setSelectedAccount(account)
    setDetails(null)
    setProfileDraft(null)
    setDetailsLoading(true)
    try {
      const db = getFirestore(app)
      const [transactionsSnapshot, profileSnapshot, legacySnapshot, settingsSnapshot] = await Promise.all([
        getDocs(collection(db, 'users', account.uid, 'transactions')),
        getDoc(doc(db, 'users', account.uid, 'profile', 'default')),
        getDoc(doc(db, 'user_ledger_data', account.uid)),
        getDoc(doc(db, 'users', account.uid, 'settings', 'ledger')),
      ])
      const legacy = legacySnapshot.exists()
        ? parseWesleyLedgerPayloadV1(legacySnapshot.data().payload)
        : null
      const subcollectionTransactions = transactionsSnapshot.docs
        .map((entry) => parseTransaction(entry.data()))
        .filter((entry): entry is LedgerTransaction => entry !== null)
      const transactions = (subcollectionTransactions.length > 0
        ? subcollectionTransactions
        : legacy?.transactions ?? [])
        .sort((a, b) => b.dateIso.localeCompare(a.dateIso) || b.createdAt.localeCompare(a.createdAt))
      const rawProfile = profileSnapshot.exists() ? profileSnapshot.data() : legacy?.churchProfile
      const profile: ChurchProfile = rawProfile && typeof rawProfile.society === 'string'
        && typeof rawProfile.circuit === 'string' && typeof rawProfile.diocese === 'string'
        ? {
          society: rawProfile.society,
          circuit: rawProfile.circuit,
          diocese: rawProfile.diocese,
          updatedAt: typeof rawProfile.updatedAt === 'string' ? rawProfile.updatedAt : '',
        }
        : emptyProfile()
      const customLines = settingsSnapshot.data()?.customLines ?? legacy?.customLines
      setDetails({ profile, transactions, lineLabels: parseAccountLineLabels(customLines) })
      setProfileDraft({ ...profile, displayName: account.displayName ?? '' })
    } catch (error) {
      console.error(`Could not load details for account ${account.uid}:`, error)
      showToast('Could not load this account’s profile and ledger. Check Firestore access and try again.', 'error', 'Load failed')
    } finally {
      setDetailsLoading(false)
    }
  }, [showToast])

  async function createAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const email = newEmail.trim()
    const displayName = newDisplayName.trim()
    if (!email || !displayName) {
      showToast('Enter an email address and display name.', 'error', 'Missing details')
      return
    }

    setBusy('create')
    try {
      const created = await createManagedAccount(email, displayName)
      const reset = await resetPassword(created.email)
      if (reset.error) {
        showToast(
          `The account was created, but the password setup email could not be sent. Ask ${created.email} to use Forgot password.`,
          'info',
          'Account created'
        )
        try {
          await recordPasswordResetAttempt(created.uid, 'failed')
        } catch (auditError) {
          console.error('Could not audit failed account invitation:', auditError)
        }
      } else {
        try {
          await recordPasswordResetAttempt(created.uid, 'sent')
          showToast(`Account created. A password setup email was sent to ${created.email}.`, 'success', 'Account created')
        } catch (auditError) {
          console.error('Invitation email was sent, but its audit record failed:', auditError)
          showToast(`Account created and setup email sent to ${created.email}, but the audit record could not be saved.`, 'info', 'Audit needs attention')
        }
      }
      setNewEmail('')
      setNewDisplayName('')
      setShowCreate(false)
      await loadAccounts()
    } catch (error) {
      console.error('Could not create managed account:', error)
      showToast(error instanceof Error ? error.message : 'Could not create the account.', 'error', 'Create failed')
    } finally {
      setBusy(null)
    }
  }

  async function sendPasswordReset(account: ManagedAccount) {
    setBusy(account.uid)
    const result = await resetPassword(account.email)
    try {
      await recordPasswordResetAttempt(account.uid, result.error ? 'failed' : 'sent')
    } catch (auditError) {
      console.error('Could not record admin password-reset attempt:', auditError)
      showToast(
        result.error
          ? 'The reset email failed and the audit record could not be saved.'
          : `The reset email was sent, but the audit record could not be saved for ${account.email}.`,
        'error',
        'Audit failed'
      )
      setBusy(null)
      return
    }
    if (result.error) {
      console.error('Could not send admin-triggered password reset:', result.error)
      showToast(`Could not send a password reset email to ${account.email}.`, 'error', 'Reset failed')
    } else {
      showToast(`Password reset email sent to ${account.email}.`, 'success', 'Reset sent')
    }
    setBusy(null)
  }

  async function saveAccountProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedAccount || !profileDraft) return
    setBusy(selectedAccount.uid)
    try {
      const updated = await updateManagedProfile({
        uid: selectedAccount.uid,
        displayName: profileDraft.displayName,
        society: profileDraft.society,
        circuit: profileDraft.circuit,
        diocese: profileDraft.diocese,
      })
      const nextAccount = { ...selectedAccount, displayName: updated.displayName }
      setSelectedAccount(nextAccount)
      setAccounts((current) => current.map((account) =>
        account.uid === selectedAccount.uid ? nextAccount : account
      ))
      setDetails((current) => current ? {
        ...current,
        profile: { society: updated.society, circuit: updated.circuit, diocese: updated.diocese, updatedAt: new Date().toISOString() },
      } : current)
      showToast('Account profile updated and audited.', 'success', 'Profile saved')
    } catch (error) {
      console.error('Could not save managed account profile:', error)
      showToast(error instanceof Error ? error.message : 'Could not update the account profile.', 'error', 'Update failed')
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => {
    let cancelled = false
    async function checkAdmin() {
      if (!app || !session?.user.id) {
        if (!cancelled) {
          setIsAdmin(false)
          setPageLoading(false)
        }
        return
      }
      try {
        const db = getFirestore(app)
        const adminDoc = await getDoc(doc(db, 'admins', session.user.id))
        if (cancelled) return
        setIsAdmin(adminDoc.exists())
        if (!adminDoc.exists()) {
          setAdminCheckError(`No document was found at admins/${session.user.id} in Firebase project ${app.options.projectId ?? '(unknown)'}.`)
        }
        if (adminDoc.exists()) await loadAccounts()
      } catch (error) {
        console.error('Could not verify admin access:', error)
        if (!cancelled) {
          setIsAdmin(false)
          const detail = error instanceof Error ? error.message : String(error)
          setAdminCheckError(`Firestore could not read admins/${session.user.id} in project ${app.options.projectId ?? '(unknown)'}: ${detail}`)
        }
      } finally {
        if (!cancelled) setPageLoading(false)
      }
    }
    void checkAdmin()
    return () => { cancelled = true }
  }, [session?.user.id, loadAccounts])

  const visibleLedgerTransactions = useMemo(() => details?.transactions.filter((transaction) => (
    (ledgerKind === 'all' || transaction.kind === ledgerKind) &&
    (!ledgerFrom || transaction.dateIso >= ledgerFrom) &&
    (!ledgerThrough || transaction.dateIso <= ledgerThrough)
  )) ?? [], [details, ledgerKind, ledgerFrom, ledgerThrough])
  const ledgerTotals = useMemo(() => visibleLedgerTransactions.reduce(
    (totals, transaction) => {
      if (transaction.kind === 'income') totals.income += transaction.amountMinor
      else totals.expenditure += transaction.amountMinor
      return totals
    },
    { income: 0, expenditure: 0 }
  ), [visibleLedgerTransactions])

  async function updateSubscription(account: ManagedAccount, plan: SubscriptionPlan, status: 'active' | 'halted') {
    setBusy(account.uid)
    try {
      await updateManagedSubscription({ uid: account.uid, planType: plan, status })
      showToast(
        status === 'active'
          ? `${account.email} can now access WesleyLedger. Plan: ${plan.replaceAll('_', ' ')}.`
          : `${account.email}'s access has been suspended.`,
        status === 'active' ? 'success' : 'info',
        status === 'active' ? 'Access granted' : 'Access suspended'
      )
      try {
        await loadAccounts()
      } catch (error) {
        console.error('Subscription was updated, but the account list could not refresh:', error)
        showToast('The change was saved, but the list did not refresh. Reload the admin page.', 'info', 'Refresh needed')
      }
    } catch (error) {
      console.error('Could not update subscription:', error)
      showToast('Could not save the access change. Check the Firestore rules and try again.', 'error', 'Update failed')
    } finally {
      setBusy(null)
    }
  }

  async function approveAccount(account: ManagedAccount) {
    setBusy(account.uid)
    try {
      await setManagedAccountApproval(account.uid, true)
      showToast(`${account.email} can now sign in to WesleyLedger.`, 'success', 'Account approved')
      try {
        await loadAccounts()
      } catch (error) {
        console.error('Account was approved, but the account list could not refresh:', error)
        showToast('Approval was saved, but the list did not refresh. Reload the admin page.', 'info', 'Refresh needed')
      }
    } catch (error) {
      console.error('Could not approve managed account:', error)
      showToast(error instanceof Error ? error.message : 'Could not approve this account.', 'error', 'Approval failed')
    } finally {
      setBusy(null)
    }
  }

  if (pageLoading || isAdmin === null) {
    return <main style={styles.center}>Checking administrator access…</main>
  }
  if (!isAdmin) return (
    <main style={styles.center}>
      <section style={{ maxWidth: 520, padding: 32, textAlign: 'center' }}>
        <h1>Admin access not verified</h1>
        <p>
          This account is signed in, but WesleyLedger could not find its administrator
          record. Check that the document ID in the <code>admins</code> collection exactly
          matches this account's Firebase Authentication UID and that both are in the same project.
        </p>
        <p role="status" style={{ overflowWrap: 'anywhere', fontSize: 13, color: '#64746b' }}>
          {adminCheckError || `Signed-in UID: ${session?.user.id ?? '(unavailable)'}`}
        </p>
        <button type="button" style={styles.secondaryButton} onClick={() => void signOut()}>
          Sign out
        </button>
      </section>
    </main>
  )

  const filtered = accounts.filter((account) =>
    `${account.email} ${account.displayName} ${account.uid}`.toLowerCase().includes(search.toLowerCase())
  )

  return (
    <main style={styles.page}>
      <header style={styles.header}>
        <div>
          <p style={styles.eyebrow}>WesleyLedger · Administration</p>
          <h1 style={styles.title}>Account management</h1>
          <p style={styles.subtitle}>Manage access, profiles, password setup, and account ledgers.</p>
        </div>
        <div style={styles.actions}>
          <button style={styles.grantButton} onClick={() => setShowCreate((current) => !current)}>
            {showCreate ? 'Close form' : 'Create account'}
          </button>
          <button style={styles.secondaryButton} onClick={() => void signOut()}>Sign out</button>
        </div>
      </header>
      {showCreate && (
        <form style={styles.createPanel} onSubmit={(event) => void createAccount(event)}>
          <h2 style={styles.sectionTitle}>Create an account</h2>
          <p style={styles.subtitle}>The user will receive an email to set their password. New accounts remain inactive until an administrator approves them.</p>
          <div style={styles.formGrid}>
            <label style={styles.fieldLabel}>Display name
              <input required maxLength={120} value={newDisplayName} onChange={(event) => setNewDisplayName(event.target.value)} style={styles.search} />
            </label>
            <label style={styles.fieldLabel}>Email address
              <input required type="email" maxLength={254} value={newEmail} onChange={(event) => setNewEmail(event.target.value)} style={styles.search} />
            </label>
          </div>
          <button type="submit" disabled={busy === 'create'} style={styles.grantButton}>
            {busy === 'create' ? 'Creating…' : 'Create and send setup email'}
          </button>
        </form>
      )}
      <section style={styles.toolbar}>
        <span>{accounts.length} registered account{accounts.length === 1 ? '' : 's'}</span>
        <input aria-label="Search accounts" placeholder="Search email or name" value={search} onChange={(event) => setSearch(event.target.value)} style={styles.search} />
      </section>
      {filtered.length === 0 ? <p style={styles.empty}>No matching accounts found.</p> : (
        <div style={styles.tableWrap}>
          <table style={styles.table}>
            <thead><tr>{['Account', 'User ID', 'Approval', 'Subscription', 'Plan', 'Expires', 'Access'].map((heading) => <th key={heading} style={styles.th}>{heading}</th>)}</tr></thead>
            <tbody>{filtered.map((account) => {
              const active = account.subscription?.status === 'active' && Date.parse(account.subscription.expiresAt) > Date.now()
              return <AccountRow key={account.uid} account={account} active={active} busy={busy === account.uid} onUpdate={updateSubscription} onApprove={approveAccount} onDetails={loadAccountDetails} onReset={sendPasswordReset} />
            })}</tbody>
          </table>
        </div>
      )}
      {selectedAccount && (
        <section style={styles.detailsPanel}>
          <div style={styles.detailsHeader}>
            <div>
              <p style={styles.eyebrow}>Account details</p>
              <h2 style={styles.sectionTitle}>{selectedAccount.displayName || selectedAccount.email}</h2>
              <p style={styles.subtitle}>{selectedAccount.email} · {selectedAccount.uid}</p>
            </div>
            <button type="button" style={styles.secondaryButton} onClick={() => { setSelectedAccount(null); setDetails(null); setProfileDraft(null) }}>Close details</button>
          </div>
          {detailsLoading ? <p style={styles.empty}>Loading profile and ledger…</p> : details && profileDraft ? (
            <>
              <form style={styles.profileForm} onSubmit={(event) => void saveAccountProfile(event)}>
                <h3 style={styles.sectionTitle}>Profile details</h3>
                <div style={styles.formGrid}>
                  {([
                    ['displayName', 'Display name'],
                    ['society', 'Society'],
                    ['circuit', 'Circuit'],
                    ['diocese', 'Diocese'],
                  ] as const).map(([field, label]) => (
                    <label key={field} style={styles.fieldLabel}>{label}
                      <input
                        required={field === 'displayName'}
                        maxLength={field === 'displayName' ? 120 : 160}
                        value={profileDraft[field]}
                        onChange={(event) => setProfileDraft({ ...profileDraft, [field]: event.target.value })}
                        style={styles.search}
                      />
                    </label>
                  ))}
                </div>
                <button type="submit" disabled={busy === selectedAccount.uid} style={styles.grantButton}>
                  {busy === selectedAccount.uid ? 'Saving…' : 'Save profile'}
                </button>
              </form>
              <div style={styles.detailsHeader}>
                <h3 style={styles.sectionTitle}>Ledger records ({visibleLedgerTransactions.length} of {details.transactions.length})</h3>
                <span style={styles.muted}>Read-only view</span>
              </div>
              <div style={styles.ledgerFilters}>
                <label style={styles.fieldLabel}>From
                  <input aria-label="Ledger start date" type="date" value={ledgerFrom} onChange={(event) => setLedgerFrom(event.target.value)} style={styles.search} />
                </label>
                <label style={styles.fieldLabel}>Through
                  <input aria-label="Ledger end date" type="date" value={ledgerThrough} onChange={(event) => setLedgerThrough(event.target.value)} style={styles.search} />
                </label>
                <label style={styles.fieldLabel}>Entry type
                  <select aria-label="Ledger entry type" value={ledgerKind} onChange={(event) => setLedgerKind(event.target.value as LedgerKindFilter)} style={styles.select}>
                    <option value="all">All entries</option>
                    <option value="income">Income</option>
                    <option value="expenditure">Expenditure</option>
                  </select>
                </label>
                <div style={styles.ledgerTotals}>
                  <span>Income: GHS {formatMinorAsGHS(ledgerTotals.income)}</span>
                  <span>Expenditure: GHS {formatMinorAsGHS(ledgerTotals.expenditure)}</span>
                </div>
              </div>
              {visibleLedgerTransactions.length === 0 ? <p style={styles.empty}>{details.transactions.length === 0 ? 'No ledger records found.' : 'No records match these filters.'}</p> : (
                <div style={styles.tableWrap}>
                  <table style={styles.ledgerTable}>
                    <thead><tr>{['Date', 'Type', 'Ledger line', 'Amount (GHS)', 'Note', 'Recorded'].map((heading) => <th key={heading} style={styles.th}>{heading}</th>)}</tr></thead>
                    <tbody>{visibleLedgerTransactions.map((transaction) => {
                      const line = transaction.kind === 'income'
                        ? INCOME_LINES.find((item) => item.id === transaction.lineId)
                        : EXPENDITURE_LINES.find((item) => item.id === transaction.lineId)
                      return <tr key={transaction.id}>
                        <td style={styles.td}>{transaction.dateIso}</td>
                        <td style={styles.td}>{transaction.kind}</td>
                        <td style={styles.td}>{details.lineLabels[transaction.lineId] ?? line?.label ?? transaction.lineId}</td>
                        <td style={styles.td}>{formatMinorAsGHS(transaction.amountMinor)}</td>
                        <td style={styles.td}>{transaction.note || '—'}</td>
                        <td style={styles.td}>{new Date(transaction.createdAt).toLocaleString()}</td>
                      </tr>
                    })}</tbody>
                  </table>
                </div>
              )}
            </>
          ) : null}
        </section>
      )}
    </main>
  )
}

function AccountRow({ account, active, busy, onUpdate, onApprove, onDetails, onReset }: {
  account: ManagedAccount
  active: boolean
  busy: boolean
  onUpdate: (account: ManagedAccount, plan: SubscriptionPlan, status: 'active' | 'halted') => Promise<void>
  onApprove: (account: ManagedAccount) => Promise<void>
  onDetails: (account: ManagedAccount) => Promise<void>
  onReset: (account: ManagedAccount) => Promise<void>
}) {
  const [plan, setPlan] = useState<SubscriptionPlan>('1_month')
  const subscription = account.subscription
  const approved = account.approved !== false
  return <tr>
    <td style={styles.td}><strong>{account.displayName || 'WesleyLedger user'}</strong><br /><span style={styles.muted}>{account.email}</span></td>
    <td style={styles.uid}>{account.uid}</td>
    <td style={styles.td}>
      <span style={{ ...styles.badge, ...(approved ? styles.active : styles.inactive) }}>
        {approved ? 'APPROVED' : 'PENDING'}
      </span>
    </td>
    <td style={styles.td}><span style={{ ...styles.badge, ...(active ? styles.active : styles.inactive) }}>{active ? 'ACTIVE' : subscription ? 'SUSPENDED' : 'AWAITING PAYMENT'}</span></td>
    <td style={styles.td}>{subscription?.planType ?? '—'}</td>
    <td style={styles.td}>{subscription?.expiresAt ? new Date(subscription.expiresAt).toLocaleDateString() : '—'}</td>
    <td style={styles.td}><div style={styles.actions}>
      {!approved && <button disabled={busy} style={styles.grantButton} onClick={() => void onApprove(account)}>{busy ? 'Saving…' : 'Approve account'}</button>}
      <select aria-label={`Plan for ${account.email}`} value={plan} onChange={(event) => setPlan(event.target.value as SubscriptionPlan)} style={styles.select}>{plans.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
      <button disabled={busy} style={styles.grantButton} onClick={() => void onUpdate(account, plan, 'active')}>{busy ? 'Saving…' : 'Confirm payment & grant'}</button>
      {subscription && active && <button disabled={busy} style={styles.haltButton} onClick={() => void onUpdate(account, subscription.planType ?? plan, 'halted')}>Suspend</button>}
      <button disabled={busy} style={styles.secondaryButton} onClick={() => void onDetails(account)}>View details</button>
      <button disabled={busy} style={styles.secondaryButton} onClick={() => void onReset(account)}>Send password reset</button>
    </div></td>
  </tr>
}

const styles: Record<string, CSSProperties> = {
  page: { minHeight: '100vh', padding: '36px clamp(16px, 4vw, 56px)', background: '#f5f7f6', color: '#17221d', fontFamily: 'Inter, system-ui, sans-serif' },
  center: { minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#f5f7f6', color: '#33443b', fontFamily: 'Inter, system-ui, sans-serif' },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 20, borderBottom: '1px solid #dce5df', paddingBottom: 24 },
  eyebrow: { margin: '0 0 8px', color: '#428365', fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.1em' },
  title: { margin: 0, fontSize: 'clamp(28px, 4vw, 40px)', letterSpacing: '-0.04em' },
  subtitle: { margin: '8px 0 0', color: '#64746b' },
  toolbar: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, padding: '22px 0', color: '#56665d', fontSize: 14 },
  search: { width: 'min(320px, 100%)', padding: '10px 12px', border: '1px solid #cad7ce', borderRadius: 8, background: '#fff', font: 'inherit' },
  tableWrap: { overflowX: 'auto', border: '1px solid #dce5df', borderRadius: 12, background: '#fff' },
  table: { width: '100%', borderCollapse: 'collapse', minWidth: 1150, textAlign: 'left' },
  ledgerTable: { width: '100%', borderCollapse: 'collapse', minWidth: 900, textAlign: 'left' },
  th: { padding: '14px 16px', background: '#f8faf8', color: '#718078', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.08em', borderBottom: '1px solid #e5ebe7' },
  td: { padding: '14px 16px', borderBottom: '1px solid #edf1ee', fontSize: 13, verticalAlign: 'middle' },
  uid: { padding: '14px 16px', borderBottom: '1px solid #edf1ee', color: '#75837b', fontFamily: 'monospace', fontSize: 11 },
  muted: { color: '#718078', fontSize: 12 },
  badge: { display: 'inline-block', padding: '5px 8px', borderRadius: 99, fontSize: 10, fontWeight: 800, letterSpacing: '0.04em' },
  active: { color: '#22734f', background: '#e3f4ea' },
  inactive: { color: '#936315', background: '#fff2d9' },
  actions: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' },
  createPanel: { display: 'grid', gap: 16, margin: '8px 0 22px', padding: 22, border: '1px solid #dce5df', borderRadius: 12, background: '#fff' },
  detailsPanel: { display: 'grid', gap: 20, marginTop: 28, padding: 24, border: '1px solid #dce5df', borderRadius: 12, background: '#fff' },
  profileForm: { display: 'grid', gap: 16, paddingBottom: 22, borderBottom: '1px solid #e5ebe7' },
  detailsHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 },
  formGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 },
  ledgerFilters: { display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: 14 },
  ledgerTotals: { display: 'grid', gap: 4, padding: '9px 12px', borderRadius: 8, background: '#f5f7f6', color: '#34463b', fontSize: 13, fontWeight: 700 },
  fieldLabel: { display: 'grid', gap: 7, color: '#56665d', fontSize: 13, fontWeight: 700 },
  sectionTitle: { margin: 0, fontSize: 19, color: '#17221d' },
  select: { padding: '8px 9px', border: '1px solid #d5dfd8', borderRadius: 7, background: '#fff', color: '#26372e' },
  grantButton: { padding: '8px 10px', border: 0, borderRadius: 7, background: '#16764f', color: '#fff', fontWeight: 700, cursor: 'pointer' },
  haltButton: { padding: '8px 10px', border: '1px solid #edcaca', borderRadius: 7, background: '#fff', color: '#a43d3d', fontWeight: 700, cursor: 'pointer' },
  secondaryButton: { padding: '9px 14px', border: '1px solid #cad7ce', borderRadius: 8, background: '#fff', color: '#34463b', fontWeight: 700, cursor: 'pointer' },
  empty: { padding: 30, color: '#718078', textAlign: 'center' },
  message: { color: '#24704f', fontSize: 14 },
}
