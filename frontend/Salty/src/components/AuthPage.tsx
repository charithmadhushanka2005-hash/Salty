import { useState, type FormEvent } from 'react'
import * as api from '../api'
import type { AuthResponse } from '../types'

interface AuthPageProps {
  connectionStatus: string
  apiError: string
  health: api.HealthStatus | null
  onAuthenticated: (auth: AuthResponse) => void
  onRetry: () => void
}

type AuthTab = 'login' | 'register'

export default function AuthPage({
  connectionStatus,
  apiError,
  health,
  onAuthenticated,
  onRetry,
}: AuthPageProps) {
  const [tab, setTab] = useState<AuthTab>('login')
  const [shopName, setShopName] = useState('')
  const [ownerName, setOwnerName] = useState('')
  const [phoneNumber, setPhoneNumber] = useState('')
  const [password, setPassword] = useState('')
  const [ownerSudoPassword, setOwnerSudoPassword] = useState('')
  const [confirmOwnerSudoPassword, setConfirmOwnerSudoPassword] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  function switchTab(nextTab: AuthTab) {
    setTab(nextTab)
    setError('')
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')

    const trimmedPhone = phoneNumber.trim()
    if (!trimmedPhone || !password) {
      setError('Enter your mobile phone number and password.')
      return
    }

    if (tab === 'register') {
      const trimmedShop = shopName.trim()
      const trimmedOwner = ownerName.trim()
      if (!trimmedShop || !trimmedOwner) {
        setError('Enter your shop name and owner name.')
        return
      }
      if (password.length < 4) {
        setError('Password must be at least 4 characters long.')
        return
      }
      if (ownerSudoPassword.trim().length < 6) {
        setError('Owner sudo password must be at least 6 characters long.')
        return
      }
      if (ownerSudoPassword !== confirmOwnerSudoPassword) {
        setError('Owner sudo passwords do not match.')
        return
      }
      if (ownerSudoPassword === password || ownerSudoPassword.trim() === password.trim()) {
        setError('Owner sudo password must be different from your normal account password.')
        return
      }
    }

    setSubmitting(true)
    try {
      const auth = tab === 'login'
        ? await api.loginUser({
          phone_number: trimmedPhone,
          password,
        })
        : await api.registerShop({
          shop_name: shopName.trim(),
          owner_name: ownerName.trim(),
          phone_number: trimmedPhone,
          password,
          owner_sudo_password: ownerSudoPassword,
        })
      api.saveAuthSession(auth)
      setOwnerSudoPassword('')
      setConfirmOwnerSudoPassword('')
      onAuthenticated(auth)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="auth-shell">
      <div className="auth-card panel">
        <div className="auth-header">
          <div className="brand">
            <span className="brand-mark">S</span>
            <span className="brand-copy">
              <strong>salty</strong>
              <small>RETAIL POS &amp; STOCK PLATFORM</small>
            </span>
          </div>
          {health && (
            <span
              className={`db-badge ${health.database === 'postgresql' ? 'db-badge-cloud' : 'db-badge-local'}`}
            >
              {health.database === 'postgresql' ? 'Cloud DB Connected' : 'Temporary Local DB'}
            </span>
          )}
        </div>

        {(connectionStatus || apiError) && (
          <div className="connection-banner auth-connection-banner" role="status" aria-live="polite">
            <div>
              <strong>{api.WAKE_UP_STATUS_MESSAGE}</strong>
              {apiError && <span className="connection-banner-detail">{apiError}</span>}
            </div>
            <button type="button" className="button connection-retry-button" onClick={onRetry}>
              Retry Now
            </button>
          </div>
        )}

        {health && health.database !== 'postgresql' && (
          <div className="db-warning-banner auth-warning" role="alert">
            <strong>Warning: Using Temporary Local Storage</strong>
            <span>Local SQLite active. Configure PostgreSQL for permanent cloud storage.</span>
          </div>
        )}

        <div className="auth-intro">
          <h1>{tab === 'login' ? 'Sign in to your shop' : 'Create your shop account'}</h1>
          <p>
            {tab === 'login'
              ? 'Access your isolated inventory, billing counter, workers, and profit analytics.'
              : 'Launch a private POS workspace for your clothing store in seconds.'}
          </p>
        </div>

        <div className="auth-tabs" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'login'}
            className={`auth-tab ${tab === 'login' ? 'active' : ''}`}
            onClick={() => switchTab('login')}
            disabled={submitting}
          >
            Log In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'register'}
            className={`auth-tab ${tab === 'register' ? 'active' : ''}`}
            onClick={() => switchTab('register')}
            disabled={submitting}
          >
            Create Shop Account
          </button>
        </div>

        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          {tab === 'register' && (
            <>
              <label className="auth-field">
                <span>Shop Name</span>
                <input
                  type="text"
                  value={shopName}
                  onChange={(event) => setShopName(event.target.value)}
                  placeholder="e.g., Salty Fashion House"
                  autoComplete="organization"
                  required
                />
              </label>
              <label className="auth-field">
                <span>Owner Name</span>
                <input
                  type="text"
                  value={ownerName}
                  onChange={(event) => setOwnerName(event.target.value)}
                  placeholder="Enter owner name..."
                  autoComplete="name"
                  required
                />
              </label>
            </>
          )}

          <label className="auth-field">
            <span>Mobile Phone Number</span>
            <input
              type="tel"
              value={phoneNumber}
              onChange={(event) => setPhoneNumber(event.target.value)}
              placeholder="e.g., 0771234567"
              autoComplete="tel"
              required
            />
          </label>

          <label className="auth-field">
            <span>Password</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={tab === 'login' ? 'Enter your password' : 'Create a password (min 4 chars)'}
              autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
              required
            />
          </label>

          {tab === 'register' && (
            <>
              <label className="auth-field">
                <span>Owner Sudo Password</span>
                <input
                  type="password"
                  value={ownerSudoPassword}
                  onChange={(event) => setOwnerSudoPassword(event.target.value)}
                  placeholder="Create an owner sudo password (min 6 chars)"
                  autoComplete="new-password"
                  required
                />
                <small className="auth-field-hint">Separate password used to lock Owner Page settings</small>
              </label>
              <label className="auth-field">
                <span>Confirm Owner Sudo Password</span>
                <input
                  type="password"
                  value={confirmOwnerSudoPassword}
                  onChange={(event) => setConfirmOwnerSudoPassword(event.target.value)}
                  placeholder="Re-enter the owner sudo password"
                  autoComplete="new-password"
                  required
                />
              </label>
            </>
          )}

          {error && <p className="form-error auth-error" role="alert">{error}</p>}

          <button
            type="submit"
            className="button button-primary auth-submit"
            disabled={submitting}
          >
            {submitting
              ? (connectionStatus || 'Connecting to server...')
              : tab === 'login'
                  ? 'Log In'
                : 'Create Shop Account'}
          </button>
        </form>
      </div>
    </div>
  )
}
