import { useState, type FormEvent } from 'react'
import * as api from '../api'
import { PLAN_CATALOG, SUPPORT_CONTACT } from '../constants/contact'
import type { AuthResponse } from '../types'

interface AuthPageProps {
  connectionStatus: string
  apiError: string
  health: api.HealthStatus | null
  onAuthenticated: (auth: AuthResponse) => void
  onRetry: () => void
}

type AuthView = 'welcome' | 'auth'
type AuthTab = 'login' | 'register'

const FEATURES = [
  {
    title: 'Fast LKR Billing & 10-Day Returns',
    description: 'Rapid checkout, change calculator, cash/card tracking, and hassle-free exchanges.',
  },
  {
    title: 'Stock & Low Stock Alerts',
    description: 'Real-time inventory tracking with automated warnings when stock drops below 20 items.',
  },
  {
    title: 'Profit & Loss Analytics',
    description: 'Track daily, monthly, and annual sales, net margins, and business performance.',
  },
  {
    title: 'Bank Card Commission Tracker',
    description: 'Monitor card processing fees and net payouts automatically.',
  },
  {
    title: 'Worker Sales Tracking',
    description: 'Monitor individual sales, items sold, and contributions with active-year stats.',
  },
  {
    title: 'Secure Owner Sudo Mode',
    description: 'Password-locked stock updates, price changes, and deletions.',
  },
] as const

const AUTH_HIGHLIGHTS = [
  'Super-fast LKR billing & instant receipt sharing',
  'Stock tracking with low-stock alerts (<20 items)',
  'Daily, monthly & annual profit & loss analytics',
  'Secure Owner Sudo password for price edits & deletions',
] as const

function EyeIcon({ visible }: { visible: boolean }) {
  return visible ? (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.1A10.7 10.7 0 0 1 12 5c5 0 9.3 3.1 11 7a11.8 11.8 0 0 1-4.1 5.1M6.6 6.6A11.8 11.8 0 0 0 1 12c1.7 3.9 6 7 11 7 1.3 0 2.5-.2 3.7-.6" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}

function HeroFallbackIllustration() {
  return (
    <div className="welcome-hero-fallback" role="img" aria-label="Salty POS retail shop illustration">
      <div className="welcome-fallback-card">
        <div className="welcome-fallback-top">
          <span className="brand-mark">S</span>
          <div>
            <strong>Salty POS</strong>
            <small>Live Retail Counter</small>
          </div>
          <span className="welcome-fallback-dot" />
        </div>
        <div className="welcome-fallback-bars">
          <span style={{ height: '42%' }} />
          <span style={{ height: '68%' }} />
          <span style={{ height: '54%' }} />
          <span style={{ height: '86%' }} />
          <span style={{ height: '72%' }} />
          <span style={{ height: '94%' }} />
        </div>
        <div className="welcome-fallback-stats">
          <div><small>Today Sales</small><strong>LKR 84,500</strong></div>
          <div><small>Net Profit</small><strong className="is-green">+LKR 26,200</strong></div>
        </div>
      </div>
    </div>
  )
}

export default function AuthPage({
  connectionStatus,
  apiError,
  health,
  onAuthenticated,
  onRetry,
}: AuthPageProps) {
  const [view, setView] = useState<AuthView>('welcome')
  const [tab, setTab] = useState<AuthTab>('login')
  const [shopName, setShopName] = useState('')
  const [ownerName, setOwnerName] = useState('')
  const [phoneNumber, setPhoneNumber] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [ownerSudoPassword, setOwnerSudoPassword] = useState('')
  const [confirmOwnerSudoPassword, setConfirmOwnerSudoPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [showSudoPassword, setShowSudoPassword] = useState(false)
  const [showConfirmSudoPassword, setShowConfirmSudoPassword] = useState(false)
  const [heroImageFailed, setHeroImageFailed] = useState(false)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  function openAuth(nextTab: AuthTab) {
    setTab(nextTab)
    setView('auth')
    setError('')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function backToWelcome() {
    setView('welcome')
    setError('')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function switchTab(nextTab: AuthTab) {
    setTab(nextTab)
    setError('')
  }

  function scrollToSection(sectionId: string) {
    const el = document.getElementById(sectionId)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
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
      if (password !== confirmPassword) {
        setError('Login passwords do not match.')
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
      setConfirmPassword('')
      setOwnerSudoPassword('')
      setConfirmOwnerSudoPassword('')
      onAuthenticated(auth)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  if (view === 'welcome') {
    return (
      <div className="welcome-page" id="welcome-top">
        <header className="welcome-nav">
          <div className="welcome-nav-inner">
            <a
              href="#welcome-top"
              className="welcome-brand"
              onClick={(event) => {
                event.preventDefault()
                window.scrollTo({ top: 0, behavior: 'smooth' })
              }}
            >
              <span className="brand-mark">S</span>
              <span className="welcome-brand-text">
                <strong>Salty</strong> <span className="welcome-amber">POS</span>
              </span>
            </a>

            <nav className="welcome-nav-links" aria-label="Landing navigation">
              <button type="button" onClick={() => scrollToSection('features')}>Features</button>
              <button type="button" onClick={() => scrollToSection('purchasing')}>Purchasing</button>
              <button type="button" onClick={() => scrollToSection('contact')}>Contact</button>
            </nav>

            <div className="welcome-nav-actions">
              <button type="button" className="welcome-btn-outline" onClick={() => openAuth('login')}>
                Sign In
              </button>
              <button type="button" className="welcome-btn-primary" onClick={() => openAuth('register')}>
                Create Shop
              </button>
            </div>
          </div>
        </header>

        <main>
          <section className="welcome-hero">
            <div className="welcome-container welcome-hero-grid">
              <div className="welcome-hero-copy">
                <span className="welcome-kicker">BUILT FOR SRI LANKAN RETAILERS</span>
                <h1>
                  Your retail shop, <span className="welcome-amber">In one place.</span>
                </h1>
                <p>
                  The fastest, most reliable retail manager for Sri Lankan shops. Ring up sales, calculate change, and track real-time profit from your tablet.
                </p>
                <div className="welcome-hero-actions">
                  <button type="button" className="welcome-btn-primary welcome-btn-lg" onClick={() => openAuth('register')}>
                    Get Started
                  </button>
                  <button type="button" className="welcome-btn-outline welcome-btn-lg" onClick={() => scrollToSection('features')}>
                    Explore Features
                  </button>
                </div>
              </div>

              <div className="welcome-hero-media">
                {heroImageFailed ? (
                  <HeroFallbackIllustration />
                ) : (
                  <img
                    src="/hero-owner.jpg"
                    alt="Retail shop owner managing sales with Salty POS"
                    className="welcome-hero-image"
                    onError={() => setHeroImageFailed(true)}
                  />
                )}
              </div>
            </div>
          </section>

          <section className="welcome-section" id="features">
            <div className="welcome-container">
              <div className="welcome-section-head">
                <span className="welcome-kicker">FEATURES</span>
                <h2>Managing your shop is easier with Salty POS</h2>
                <p>Built specifically for clothing stores, boutiques, and retail shops</p>
              </div>
              <div className="welcome-features-list">
                {FEATURES.map((feature) => (
                  <article className="welcome-feature-card" key={feature.title}>
                    <span className="welcome-check-icon" aria-hidden="true">
                      <CheckIcon />
                    </span>
                    <div>
                      <h3>{feature.title}</h3>
                      <p>{feature.description}</p>
                    </div>
                  </article>
                ))}
              </div>
            </div>
          </section>

          <section className="welcome-section welcome-section-alt" id="purchasing">
            <div className="welcome-container">
              <div className="welcome-section-head">
                <span className="welcome-kicker">PRICING</span>
                <h2>A plan built to grow with your shop</h2>
                <p>Simple monthly pricing in Sri Lankan Rupees (LKR). No hidden fees.</p>
              </div>
              <div className="welcome-pricing-grid">
                <article className="welcome-price-card">
                  <h3>{PLAN_CATALOG.mini.fullName}</h3>
                  <p className="welcome-price-desc">For small kiosks &amp; single-register shops</p>
                  <div className="welcome-price-amount">
                    <strong>{PLAN_CATALOG.mini.price}</strong>
                    <span>{PLAN_CATALOG.mini.period}</span>
                  </div>
                  <ul className="welcome-price-features">
                    <li><CheckIcon /> {PLAN_CATALOG.mini.workersLimit}</li>
                    <li><CheckIcon /> {PLAN_CATALOG.mini.categoryLimit}</li>
                    <li><CheckIcon /> Core LKR billing &amp; receipts</li>
                    <li><CheckIcon /> Low-stock alerts (1–20 units)</li>
                    <li><CheckIcon /> Daily dashboard analytics</li>
                    <li><CheckIcon /> Bill &amp; Daily/Period PDFs</li>
                  </ul>
                  <button type="button" className="welcome-btn-outline welcome-btn-full" onClick={() => openAuth('register')}>
                    Get Started
                  </button>
                </article>

                <article className="welcome-price-card is-popular">
                  <span className="welcome-popular-ribbon">POPULAR</span>
                  <h3>{PLAN_CATALOG.medium.fullName}</h3>
                  <p className="welcome-price-desc">For busy clothing stores &amp; retail outlets</p>
                  <div className="welcome-price-amount">
                    <strong>{PLAN_CATALOG.medium.price}</strong>
                    <span>{PLAN_CATALOG.medium.period}</span>
                  </div>
                  <ul className="welcome-price-features">
                    <li><CheckIcon /> {PLAN_CATALOG.medium.workersLimit}</li>
                    <li><CheckIcon /> {PLAN_CATALOG.medium.categoryLimit}</li>
                    <li><CheckIcon /> Full analytics (Daily / Monthly / Yearly)</li>
                    <li><CheckIcon /> 10-day Returns &amp; Exchange</li>
                    <li><CheckIcon /> Bank Commission tracker</li>
                    <li><CheckIcon /> All PDFs &amp; Backup Restore</li>
                    <li><CheckIcon /> Owner Sudo Security</li>
                  </ul>
                  <p className="welcome-trial-note"><em>Includes 1-month free trial on signup.</em></p>
                  <button type="button" className="welcome-btn-primary welcome-btn-full" onClick={() => openAuth('register')}>
                    Try for Free
                  </button>
                </article>

                <article className="welcome-price-card">
                  <h3>{PLAN_CATALOG.large.fullName}</h3>
                  <p className="welcome-price-desc">For multi-register showrooms &amp; multi-branch operations</p>
                  <div className="welcome-price-amount">
                    <strong>{PLAN_CATALOG.large.price}</strong>
                  </div>
                  <ul className="welcome-price-features">
                    <li><CheckIcon /> {PLAN_CATALOG.large.workersLimit}</li>
                    <li><CheckIcon /> {PLAN_CATALOG.large.categoryLimit}</li>
                    <li><CheckIcon /> All Medium Scale features</li>
                    <li><CheckIcon /> Custom overrides &amp; priority support</li>
                  </ul>
                  <button type="button" className="welcome-btn-outline welcome-btn-full" onClick={() => scrollToSection('contact')}>
                    Contact Us
                  </button>
                </article>
              </div>
            </div>
          </section>
        </main>

        <footer className="welcome-footer" id="contact">
          <div className="welcome-container welcome-footer-grid">
            <div className="welcome-footer-brand">
              <div className="welcome-brand">
                <span className="brand-mark">S</span>
                <span className="welcome-brand-text">
                  <strong>Salty</strong> <span className="welcome-amber">POS</span>
                </span>
              </div>
              <p>
                Retail manager built for Sri Lankan shops. Fast billing, inventory control, and real-time profit tracking.
              </p>
              <small>© 2026 Salty POS. All rights reserved.</small>
            </div>

            <div className="welcome-footer-col">
              <h4>Contact Details</h4>
              <ul>
                <li><strong>Phone &amp; WhatsApp:</strong> <a href={SUPPORT_CONTACT.telUrl} className="sub-contact-link">{SUPPORT_CONTACT.phone}</a></li>
                <li><strong>Email:</strong> <a href={SUPPORT_CONTACT.emailUrl} className="sub-contact-link">{SUPPORT_CONTACT.email}</a></li>
                <li><strong>Hours:</strong> {SUPPORT_CONTACT.hours}</li>
              </ul>
            </div>

            <div className="welcome-footer-col">
              <h4>Quick Links</h4>
              <ul className="welcome-footer-links">
                <li><button type="button" onClick={() => scrollToSection('features')}>Features</button></li>
                <li><button type="button" onClick={() => scrollToSection('purchasing')}>Pricing</button></li>
                <li><button type="button" onClick={() => openAuth('login')}>Sign In</button></li>
                <li><button type="button" onClick={() => openAuth('register')}>Create Shop</button></li>
                <li><a href={SUPPORT_CONTACT.whatsappUrl} target="_blank" rel="noreferrer">WhatsApp Support</a></li>
              </ul>
              <button
                type="button"
                className="welcome-back-top"
                onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
              >
                Back to top ↑
              </button>
            </div>
          </div>
        </footer>
      </div>
    )
  }

  return (
    <div className="auth-split-shell">
      <header className="auth-split-topbar">
        <div className="auth-split-topbar-inner">
          <div className="auth-split-top-left">
            <button type="button" className="welcome-btn-outline auth-split-back-btn" onClick={backToWelcome}>
              ← Back to Welcome
            </button>
            <div className="welcome-brand">
              <span className="brand-mark">S</span>
              <span className="welcome-brand-text">
                <strong>Salty</strong> <span className="welcome-amber">POS</span>
              </span>
            </div>
          </div>
          {health && (
            <span
              className={`db-badge ${health.database === 'postgresql' ? 'db-badge-cloud' : 'db-badge-local'}`}
            >
              {health.database === 'postgresql' ? 'Cloud DB Connected' : 'Temporary Local DB'}
            </span>
          )}
        </div>
      </header>

      <div className="auth-split-grid">
        <section className="auth-split-left" aria-label="Salty POS overview">
          {!heroImageFailed && (
            <img
              src="/hero-owner.jpg"
              alt=""
              className="auth-split-bg-img"
              aria-hidden="true"
              onError={() => setHeroImageFailed(true)}
            />
          )}
          <div className="auth-split-left-overlay" />
          <div className="auth-split-left-content">
            <span className="welcome-kicker">RETAIL MANAGEMENT PLATFORM</span>
            <h1>Grow your retail business with Salty POS.</h1>
            <p>
              The complete shop manager built for Sri Lankan retailers. Fast billing, 10-day returns, real-time profit tracking, and secure owner controls.
            </p>
            <ul className="auth-split-highlights">
              {AUTH_HIGHLIGHTS.map((point) => (
                <li key={point}>
                  <span className="welcome-check-icon" aria-hidden="true">
                    <CheckIcon />
                  </span>
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="auth-split-right">
          <div className="auth-split-card">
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

            <div className="auth-split-tabs" role="tablist" aria-label="Authentication mode">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'login'}
                className={`auth-split-tab ${tab === 'login' ? 'active' : ''}`}
                onClick={() => switchTab('login')}
                disabled={submitting}
              >
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'register'}
                className={`auth-split-tab ${tab === 'register' ? 'active' : ''}`}
                onClick={() => switchTab('register')}
                disabled={submitting}
              >
                Create Shop
              </button>
            </div>

            <div className="auth-split-intro">
              <h2>{tab === 'login' ? 'Sign in to your shop' : 'Create your shop account'}</h2>
              <p>
                {tab === 'login'
                  ? 'Enter your mobile number and password to access your counter.'
                  : 'Launch your isolated POS workspace in under a minute.'}
              </p>
            </div>

            <form className="auth-split-form" onSubmit={handleSubmit} noValidate>
              {tab === 'register' ? (
                <>
                  <div className="auth-split-two-col">
                    <label className="auth-split-field">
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
                    <label className="auth-split-field">
                      <span>Owner Name</span>
                      <input
                        type="text"
                        value={ownerName}
                        onChange={(event) => setOwnerName(event.target.value)}
                        placeholder="Enter owner name"
                        autoComplete="name"
                        required
                      />
                    </label>
                  </div>

                  <label className="auth-split-field">
                    <span>Mobile Number</span>
                    <input
                      type="tel"
                      value={phoneNumber}
                      onChange={(event) => setPhoneNumber(event.target.value)}
                      placeholder="e.g., 0771234567"
                      autoComplete="tel"
                      required
                    />
                  </label>

                  <div className="auth-split-two-col">
                    <label className="auth-split-field">
                      <span>Login Password</span>
                      <div className="auth-split-pw-wrap">
                        <input
                          type={showPassword ? 'text' : 'password'}
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                          placeholder="Min 4 characters"
                          autoComplete="new-password"
                          required
                        />
                        <button
                          type="button"
                          className="auth-split-eye"
                          aria-label={showPassword ? 'Hide password' : 'Show password'}
                          onClick={() => setShowPassword((v) => !v)}
                        >
                          <EyeIcon visible={showPassword} />
                        </button>
                      </div>
                    </label>
                    <label className="auth-split-field">
                      <span>Confirm Password</span>
                      <div className="auth-split-pw-wrap">
                        <input
                          type={showConfirmPassword ? 'text' : 'password'}
                          value={confirmPassword}
                          onChange={(event) => setConfirmPassword(event.target.value)}
                          placeholder="Re-enter password"
                          autoComplete="new-password"
                          required
                        />
                        <button
                          type="button"
                          className="auth-split-eye"
                          aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                          onClick={() => setShowConfirmPassword((v) => !v)}
                        >
                          <EyeIcon visible={showConfirmPassword} />
                        </button>
                      </div>
                    </label>
                  </div>

                  <div className="auth-split-sudo-box">
                    <div className="auth-split-sudo-title">
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="4" y="11" width="16" height="10" rx="2" />
                        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                      </svg>
                      <strong>Owner Sudo Security Password</strong>
                    </div>
                    <div className="auth-split-two-col">
                      <label className="auth-split-field">
                        <span>Owner Sudo Password</span>
                        <div className="auth-split-pw-wrap">
                          <input
                            type={showSudoPassword ? 'text' : 'password'}
                            value={ownerSudoPassword}
                            onChange={(event) => setOwnerSudoPassword(event.target.value)}
                            placeholder="Min 6 characters"
                            autoComplete="new-password"
                            required
                          />
                          <button
                            type="button"
                            className="auth-split-eye"
                            aria-label={showSudoPassword ? 'Hide sudo password' : 'Show sudo password'}
                            onClick={() => setShowSudoPassword((v) => !v)}
                          >
                            <EyeIcon visible={showSudoPassword} />
                          </button>
                        </div>
                      </label>
                      <label className="auth-split-field">
                        <span>Confirm Sudo Password</span>
                        <div className="auth-split-pw-wrap">
                          <input
                            type={showConfirmSudoPassword ? 'text' : 'password'}
                            value={confirmOwnerSudoPassword}
                            onChange={(event) => setConfirmOwnerSudoPassword(event.target.value)}
                            placeholder="Re-enter sudo password"
                            autoComplete="new-password"
                            required
                          />
                          <button
                            type="button"
                            className="auth-split-eye"
                            aria-label={showConfirmSudoPassword ? 'Hide confirm sudo password' : 'Show confirm sudo password'}
                            onClick={() => setShowConfirmSudoPassword((v) => !v)}
                          >
                            <EyeIcon visible={showConfirmSudoPassword} />
                          </button>
                        </div>
                      </label>
                    </div>
                    <small className="auth-split-sudo-hint">
                      Required for sensitive actions like editing buying prices, deleting items, and accessing owner settings.
                    </small>
                  </div>
                </>
              ) : (
                <>
                  <label className="auth-split-field">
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

                  <label className="auth-split-field">
                    <span>Password</span>
                    <div className="auth-split-pw-wrap">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        placeholder="Enter your password"
                        autoComplete="current-password"
                        required
                      />
                      <button
                        type="button"
                        className="auth-split-eye"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowPassword((v) => !v)}
                      >
                        <EyeIcon visible={showPassword} />
                      </button>
                    </div>
                  </label>
                </>
              )}

              {error && <p className="auth-split-error" role="alert">{error}</p>}

              <button
                type="submit"
                className="welcome-btn-primary welcome-btn-full auth-split-submit"
                disabled={submitting}
              >
                {submitting
                  ? (connectionStatus || 'Connecting to server...')
                  : tab === 'login'
                    ? 'Sign In'
                    : 'Create My Shop — Start Free Trial'}
              </button>

              <p className="auth-split-switch">
                {tab === 'login' ? (
                  <>
                    Don&apos;t have a shop?{' '}
                    <button type="button" onClick={() => switchTab('register')}>
                      Create Shop
                    </button>
                  </>
                ) : (
                  <>
                    Already have a shop?{' '}
                    <button type="button" onClick={() => switchTab('login')}>
                      Sign In
                    </button>
                  </>
                )}
              </p>
            </form>
          </div>
        </section>
      </div>
    </div>
  )
}
