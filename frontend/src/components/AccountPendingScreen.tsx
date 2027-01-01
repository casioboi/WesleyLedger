import { useState } from 'react'
import { useAuth } from '../context/useAuth'

export function AccountPendingScreen({ verificationFailed = false }: { verificationFailed?: boolean }) {
  const { signOut } = useAuth()
  const [signOutError, setSignOutError] = useState('')

  async function handleSignOut() {
    setSignOutError('')
    try {
      await signOut()
    } catch (error) {
      console.error('Could not sign out from the inactive account:', error)
      setSignOutError('Sign out failed. Please try again.')
    }
  }

  return (
    <main style={{
      minHeight: '100vh',
      display: 'grid',
      placeItems: 'center',
      padding: 24,
      background: '#f5f7f6',
      color: '#17221d',
      fontFamily: 'Inter, system-ui, sans-serif',
    }}>
      <section
        aria-labelledby="account-pending-title"
        style={{
          width: 'min(100%, 480px)',
          padding: 32,
          border: '1px solid #dce5df',
          borderRadius: 16,
          background: '#fff',
          textAlign: 'center',
          boxShadow: '0 18px 50px #183a2812',
        }}
      >
        <p style={{ margin: '0 0 10px', color: '#428365', fontSize: 12, fontWeight: 700, letterSpacing: '0.1em', textTransform: 'uppercase' }}>
          WesleyLedger account
        </p>
        <h1 id="account-pending-title" style={{ margin: 0, fontSize: 28 }}>
          {verificationFailed ? 'Account status unavailable' : 'Account awaiting approval'}
        </h1>
        <p style={{ margin: '16px 0 24px', color: '#64746b', lineHeight: 1.6 }}>
          {verificationFailed
            ? 'We could not verify your account approval. Your account is inactive until its status can be confirmed. Please check your connection and try again.'
            : 'Your account is inactive until an administrator approves it. Please contact your WesleyLedger administrator for activation.'}
        </p>
        {signOutError && <p role="alert" style={{ color: '#a43d3d' }}>{signOutError}</p>}
        <button
          type="button"
          onClick={() => void handleSignOut()}
          style={{
            padding: '10px 16px',
            border: '1px solid #cad7ce',
            borderRadius: 8,
            background: '#fff',
            color: '#34463b',
            font: 'inherit',
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          Sign out
        </button>
      </section>
    </main>
  )
}
