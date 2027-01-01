import { getFunctions, httpsCallable } from 'firebase/functions'
import { app } from '../firebase'

type ManagedAccountResponse = {
  uid: string
  email: string
  displayName: string
}

export type ManagedProfileUpdate = {
  uid: string
  displayName: string
  society: string
  circuit: string
  diocese: string
}

export type ManagedSubscriptionUpdate = {
  uid: string
  planType: '1_week' | '2_weeks' | '1_month' | '3_months' | '6_months' | '1_year' | 'lifetime'
  status: 'active' | 'halted'
}

function getCallable<TRequest, TResponse>(name: string) {
  if (!app) throw new Error('Firebase is not configured for this build.')
  return httpsCallable<TRequest, TResponse>(getFunctions(app), name)
}

export async function createManagedAccount(email: string, displayName: string) {
  const result = await getCallable<{ email: string; displayName: string }, ManagedAccountResponse>(
    'createManagedAccount'
  )({ email, displayName })
  return result.data
}

export async function setManagedAccountApproval(uid: string, approved: boolean) {
  const result = await getCallable<{ uid: string; approved: boolean }, { uid: string; approved: boolean }>(
    'setManagedAccountApproval'
  )({ uid, approved })
  return result.data
}

export async function updateManagedProfile(profile: ManagedProfileUpdate) {
  const result = await getCallable<ManagedProfileUpdate, ManagedProfileUpdate>(
    'updateManagedProfile'
  )(profile)
  return result.data
}

export async function recordPasswordResetAttempt(uid: string, outcome: 'sent' | 'failed') {
  const result = await getCallable<{ uid: string; outcome: 'sent' | 'failed' }, { recorded: boolean }>(
    'recordPasswordResetAttempt'
  )({ uid, outcome })
  return result.data
}

export async function updateManagedSubscription(subscription: ManagedSubscriptionUpdate) {
  const result = await getCallable<ManagedSubscriptionUpdate, Record<string, unknown>>(
    'updateManagedSubscription'
  )(subscription)
  return result.data
}
