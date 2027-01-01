import { getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { FieldValue, getFirestore } from 'firebase-admin/firestore'
import { HttpsError, onCall } from 'firebase-functions/v2/https'

if (getApps().length === 0) initializeApp()

const db = getFirestore()

type AdminRequest = {
  auth?: { uid: string } | undefined
  data: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requireAdmin(request: AdminRequest): Promise<string> {
  const uid = request.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to continue.')

  const admin = await db.doc(`admins/${uid}`).get()
  if (!admin.exists) throw new HttpsError('permission-denied', 'Administrator access is required.')
  return uid
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new HttpsError('invalid-argument', `${field} is required.`)
  }
  const text = value.trim()
  if (!text || text.length > maxLength) {
    throw new HttpsError('invalid-argument', `${field} must be between 1 and ${maxLength} characters.`)
  }
  return text
}

function requiredUid(value: unknown): string {
  const uid = requiredText(value, 'Account ID', 128)
  if (!/^[A-Za-z0-9_-]+$/.test(uid)) {
    throw new HttpsError('invalid-argument', 'Invalid account ID.')
  }
  return uid
}

function profileText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length > 160) {
    throw new HttpsError('invalid-argument', `${field} must be 160 characters or fewer.`)
  }
  return value.trim()
}

function auditRecord(actorUid: string, targetUid: string, action: string, details: object) {
  return {
    actorUid,
    targetUserId: targetUid,
    action,
    details,
    timestamp: new Date().toISOString(),
    createdAt: FieldValue.serverTimestamp(),
  }
}

const subscriptionPlans = [
  '1_week',
  '2_weeks',
  '1_month',
  '3_months',
  '6_months',
  '1_year',
  'lifetime',
] as const

function isSubscriptionPlan(value: unknown): value is typeof subscriptionPlans[number] {
  return typeof value === 'string' && (subscriptionPlans as readonly string[]).includes(value)
}

function addPlanDuration(start: Date, plan: typeof subscriptionPlans[number]) {
  const expires = new Date(start)
  if (plan === '1_week') expires.setDate(expires.getDate() + 7)
  else if (plan === '2_weeks') expires.setDate(expires.getDate() + 14)
  else if (plan === '1_month') expires.setMonth(expires.getMonth() + 1)
  else if (plan === '3_months') expires.setMonth(expires.getMonth() + 3)
  else if (plan === '6_months') expires.setMonth(expires.getMonth() + 6)
  else if (plan === '1_year') expires.setFullYear(expires.getFullYear() + 1)
  else expires.setFullYear(expires.getFullYear() + 100)
  return expires
}

export const updateManagedSubscription = onCall(async (request) => {
  const actorUid = await requireAdmin(request)
  if (!isRecord(request.data)) throw new HttpsError('invalid-argument', 'Invalid subscription update.')

  const targetUid = requiredUid(request.data.uid)
  const status = request.data.status
  const planType = request.data.planType
  if (status !== 'active' && status !== 'halted') {
    throw new HttpsError('invalid-argument', 'Invalid subscription status.')
  }
  if (!isSubscriptionPlan(planType)) {
    throw new HttpsError('invalid-argument', 'Invalid subscription plan.')
  }

  const subscriptionRef = db.doc(`subscriptions/${targetUid}`)
  const [metadata, subscriptionSnapshot] = await Promise.all([
    db.doc(`users_metadata/${targetUid}`).get(),
    subscriptionRef.get(),
  ])
  if (!metadata.exists) throw new HttpsError('not-found', 'The account was not found.')

  const previous = subscriptionSnapshot.data() ?? {}
  const now = new Date()
  const storedExpiry = typeof previous.expiresAt === 'string' ? Date.parse(previous.expiresAt) : Number.NaN
  const currentExpiry = Number.isFinite(storedExpiry) ? new Date(storedExpiry) : now
  const start = status === 'active' && currentExpiry > now ? currentExpiry : now
  const expiresAt = status === 'active' ? addPlanDuration(start, planType) : currentExpiry
  const next = {
    userId: targetUid,
    status,
    planType,
    startsAt: status === 'active'
      ? now.toISOString()
      : typeof previous.startsAt === 'string' ? previous.startsAt : now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    updatedAt: now.toISOString(),
    grantedBy: actorUid,
    haltReason: status === 'halted'
      ? 'Payment overdue. Please contact the developer after paying.'
      : '',
  }
  const batch = db.batch()
  batch.set(subscriptionRef, next, { merge: true })
  batch.set(db.collection('activity_logs').doc(), auditRecord(actorUid, targetUid, 'subscription_updated', {
    before: previous,
    after: next,
  }))
  await batch.commit()
  return next
})

export const createManagedAccount = onCall(async (request) => {
  const actorUid = await requireAdmin(request)
  if (!isRecord(request.data)) throw new HttpsError('invalid-argument', 'Invalid account details.')

  const email = requiredText(request.data.email, 'Email', 254).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError('invalid-argument', 'Enter a valid email address.')
  }
  const displayName = requiredText(request.data.displayName, 'Display name', 120)

  let user
  try {
    user = await getAuth().createUser({ email, displayName, emailVerified: false })
  } catch (error) {
    if (isRecord(error) && error.code === 'auth/email-already-exists') {
      throw new HttpsError('already-exists', 'An account already uses this email address.')
    }
    console.error('Could not create managed Firebase Auth user:', error)
    throw new HttpsError('internal', 'The account could not be created.')
  }

  const now = new Date().toISOString()
  const batch = db.batch()
  batch.set(db.doc(`users_metadata/${user.uid}`), {
    uid: user.uid,
    email,
    displayName,
    createdAt: now,
    approved: false,
  })
  batch.set(db.doc(`users/${user.uid}/profile/default`), {
    society: '',
    circuit: '',
    diocese: '',
    updatedAt: now,
  })
  batch.set(db.collection('activity_logs').doc(), auditRecord(actorUid, user.uid, 'account_created', {
    email,
    displayName,
  }))

  try {
    await batch.commit()
  } catch (error) {
    try {
      await getAuth().deleteUser(user.uid)
    } catch (rollbackError) {
      console.error(`Could not roll back Firebase Auth user ${user.uid}:`, rollbackError)
    }
    console.error('Could not save managed account records:', error)
    throw new HttpsError('internal', 'The account records could not be saved.')
  }

  return { uid: user.uid, email, displayName }
})

export const setManagedAccountApproval = onCall(async (request) => {
  const actorUid = await requireAdmin(request)
  if (!isRecord(request.data)) throw new HttpsError('invalid-argument', 'Invalid account approval update.')

  const targetUid = requiredUid(request.data.uid)
  if (typeof request.data.approved !== 'boolean') {
    throw new HttpsError('invalid-argument', 'Approval status must be true or false.')
  }

  const metadataRef = db.doc(`users_metadata/${targetUid}`)
  const metadata = await metadataRef.get()
  if (!metadata.exists) throw new HttpsError('not-found', 'The account was not found.')

  const approved = request.data.approved
  const batch = db.batch()
  batch.update(metadataRef, { approved })
  batch.set(db.collection('activity_logs').doc(), auditRecord(
    actorUid,
    targetUid,
    approved ? 'account_approved' : 'account_approval_revoked',
    { approved }
  ))
  await batch.commit()
  return { uid: targetUid, approved }
})

export const updateManagedProfile = onCall(async (request) => {
  const actorUid = await requireAdmin(request)
  if (!isRecord(request.data)) throw new HttpsError('invalid-argument', 'Invalid profile details.')

  const targetUid = requiredUid(request.data.uid)
  const displayName = requiredText(request.data.displayName, 'Display name', 120)
  const society = profileText(request.data.society, 'Society')
  const circuit = profileText(request.data.circuit, 'Circuit')
  const diocese = profileText(request.data.diocese, 'Diocese')
  const profileRef = db.doc(`users/${targetUid}/profile/default`)
  const metadataRef = db.doc(`users_metadata/${targetUid}`)
  let previousDisplayName: string | null = null
  let authDisplayNameUpdated = false

  try {
    const [user, metadata, previousProfile] = await Promise.all([
      getAuth().getUser(targetUid),
      metadataRef.get(),
      profileRef.get(),
    ])
    const before = {
      displayName: metadata.get('displayName') ?? user.displayName ?? '',
      society: previousProfile.get('society') ?? '',
      circuit: previousProfile.get('circuit') ?? '',
      diocese: previousProfile.get('diocese') ?? '',
    }
    const after = { displayName, society, circuit, diocese }

    previousDisplayName = user.displayName ?? null
    await getAuth().updateUser(targetUid, { displayName })
    authDisplayNameUpdated = true
    const batch = db.batch()
    batch.set(metadataRef, { uid: targetUid, displayName }, { merge: true })
    batch.set(profileRef, { society, circuit, diocese, updatedAt: new Date().toISOString() }, { merge: true })
    batch.set(db.collection('activity_logs').doc(), auditRecord(actorUid, targetUid, 'profile_updated', { before, after }))
    await batch.commit()
  } catch (error) {
    if (error instanceof HttpsError) throw error
    if (authDisplayNameUpdated) {
      try {
        await getAuth().updateUser(targetUid, { displayName: previousDisplayName })
      } catch (rollbackError) {
        console.error(`Could not restore Firebase Auth display name for ${targetUid}:`, rollbackError)
      }
    }
    console.error(`Could not update profile for ${targetUid}:`, error)
    throw new HttpsError('internal', 'The account profile could not be updated.')
  }

  return { uid: targetUid, displayName, society, circuit, diocese }
})

export const recordPasswordResetAttempt = onCall(async (request) => {
  const actorUid = await requireAdmin(request)
  if (!isRecord(request.data)) throw new HttpsError('invalid-argument', 'Invalid reset request.')

  const targetUid = requiredUid(request.data.uid)
  const outcome = request.data.outcome
  if (outcome !== 'sent' && outcome !== 'failed') {
    throw new HttpsError('invalid-argument', 'Invalid reset outcome.')
  }

  const metadata = await db.doc(`users_metadata/${targetUid}`).get()
  if (!metadata.exists) throw new HttpsError('not-found', 'The account was not found.')
  await db.collection('activity_logs').add(auditRecord(
    actorUid,
    targetUid,
    outcome === 'sent' ? 'password_reset_email_sent' : 'password_reset_email_failed',
    { email: metadata.get('email') ?? '' }
  ))
  return { recorded: true }
})
