import { useEffect, useState } from 'react'
import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { doc, getDoc, getFirestore, onSnapshot } from 'firebase/firestore'
import { useAuth } from '../context/useAuth'
import { app } from '../firebase'
import { AccountPendingScreen } from '../components/AccountPendingScreen'

type AccountAccess = {
  userId: string | null
  metadataLoaded: boolean
  approved: boolean
  adminLoaded: boolean
  isAdmin: boolean
  verificationFailed: boolean
}

export function RequireAuth() {
  const { session, loading: authLoading } = useAuth()
  const location = useLocation()
  const [accountAccess, setAccountAccess] = useState<AccountAccess>({
    userId: null,
    metadataLoaded: false,
    approved: false,
    adminLoaded: false,
    isAdmin: false,
    verificationFailed: false,
  })

  useEffect(() => {
    const userId = session?.user.id
    if (!userId) return

    setAccountAccess({
      userId,
      metadataLoaded: false,
      approved: false,
      adminLoaded: false,
      isAdmin: false,
      verificationFailed: false,
    })

    if (!app) {
      setAccountAccess({
        userId,
        metadataLoaded: true,
        approved: false,
        adminLoaded: true,
        isAdmin: false,
        verificationFailed: true,
      })
      return
    }

    const db = getFirestore(app)
    let active = true
    const unsubscribe = onSnapshot(doc(db, 'users_metadata', userId), (snapshot) => {
      if (!active) return
      setAccountAccess((current) => ({
        ...current,
        userId,
        metadataLoaded: true,
        approved: snapshot.exists()
          && (snapshot.data().approved === true || snapshot.data().approved === undefined),
        verificationFailed: false,
      }))
    }, (error) => {
      if (!active) return
      console.error('Could not verify account approval:', error)
      setAccountAccess((current) => ({
        ...current,
        userId,
        metadataLoaded: true,
        approved: false,
        verificationFailed: true,
      }))
    })

    getDoc(doc(db, 'admins', userId)).then((snapshot) => {
      if (!active) return
      setAccountAccess((current) => ({
        ...current,
        userId,
        adminLoaded: true,
        isAdmin: snapshot.exists(),
        verificationFailed: false,
      }))
    }).catch((error: unknown) => {
      if (!active) return
      console.error('Could not verify administrator status:', error)
      setAccountAccess((current) => ({
        ...current,
        userId,
        adminLoaded: true,
        isAdmin: false,
        verificationFailed: true,
      }))
    })

    return () => {
      active = false
      unsubscribe()
    }
  }, [session?.user.id])

  const accessBelongsToSession = session && accountAccess.userId === session.user.id
  if (authLoading || (session && (!accessBelongsToSession || !accountAccess.metadataLoaded || !accountAccess.adminLoaded))) {
    return null
  }

  if (!session) {
    return <Navigate to="/auth" state={{ from: location }} replace />
  }

  if (accountAccess.verificationFailed && !accountAccess.isAdmin && !accountAccess.approved) {
    return <AccountPendingScreen verificationFailed />
  }

  if (!accountAccess.isAdmin && !accountAccess.approved) {
    return <AccountPendingScreen />
  }

  return <Outlet />
}
