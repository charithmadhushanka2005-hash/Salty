import { useEffect } from 'react'
import { PLAN_CATALOG, SUPPORT_CONTACT } from '../constants/contact'
import type { PlanTier } from '../types'
import { getPlanLabel } from '../utils/planAccess'

export interface UpgradePromptContext {
  title: string
  description: string
  requiredPlan?: PlanTier
}

interface UpgradeModalProps {
  prompt: UpgradePromptContext | null
  currentPlan?: PlanTier | null
  onClose: () => void
}

export default function UpgradeModal({ prompt, currentPlan, onClose }: UpgradeModalProps) {
  useEffect(() => {
    if (!prompt) return
    const bodyOverflow = document.body.style.overflow
    const docOverflow = document.documentElement.style.overflow
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    window.addEventListener('keydown', handleKey)
    return () => {
      document.body.style.overflow = bodyOverflow
      document.documentElement.style.overflow = docOverflow
      window.removeEventListener('keydown', handleKey)
    }
  }, [prompt, onClose])

  if (!prompt) return null

  const currentLabel = getPlanLabel(currentPlan)

  return (
    <div
      className="plan-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="plan-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="upgrade-modal-title"
      >
        <header className="plan-modal-header">
          <div>
            <span className="plan-modal-eyebrow">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="4" y="11" width="16" height="10" rx="2" />
                <path d="M8 11V7a4 4 0 0 1 8 0v4" />
              </svg>
              UPGRADE REQUIRED
            </span>
            <h2 id="upgrade-modal-title">{prompt.title}</h2>
            <p className="plan-modal-subtitle">{prompt.description}</p>
          </div>
          <button
            type="button"
            className="plan-modal-close"
            aria-label="Close upgrade dialog"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="plan-modal-body">
          <div className="plan-modal-current">
            <span>Your current plan</span>
            <strong>{currentLabel}</strong>
          </div>

          <div className="plan-modal-options">
            <article className={`plan-modal-tier ${prompt.requiredPlan !== 'large' ? 'is-recommended' : ''}`}>
              <div className="plan-modal-tier-head">
                <strong>{PLAN_CATALOG.medium.name}</strong>
                {prompt.requiredPlan !== 'large' && <span className="plan-modal-pill">RECOMMENDED</span>}
              </div>
              <div className="plan-modal-price">
                <span>{PLAN_CATALOG.medium.price}</span>
                <small>{PLAN_CATALOG.medium.period}</small>
              </div>
              <ul>
                <li>{PLAN_CATALOG.medium.workersLimit}</li>
                <li>{PLAN_CATALOG.medium.categoryLimit}</li>
                <li>Monthly &amp; Yearly analytics</li>
                <li>10-day Returns &amp; Exchange</li>
                <li>Bank Commission, full PDFs &amp; Backup Restore</li>
              </ul>
            </article>

            <article className={`plan-modal-tier ${prompt.requiredPlan === 'large' ? 'is-recommended' : ''}`}>
              <div className="plan-modal-tier-head">
                <strong>{PLAN_CATALOG.large.name}</strong>
                {prompt.requiredPlan === 'large' && <span className="plan-modal-pill">RECOMMENDED</span>}
              </div>
              <div className="plan-modal-price">
                <span>{PLAN_CATALOG.large.price}</span>
              </div>
              <ul>
                <li>{PLAN_CATALOG.large.workersLimit}</li>
                <li>{PLAN_CATALOG.large.categoryLimit}</li>
                <li>All Medium Scale features included</li>
                <li>Custom overrides &amp; priority support</li>
              </ul>
            </article>
          </div>

          <div className="plan-modal-contact">
            <p className="plan-modal-contact-title">Contact us to upgrade your shop</p>
            <div className="plan-modal-contact-grid">
              <span><strong>Phone &amp; WhatsApp:</strong> <a href={SUPPORT_CONTACT.telUrl} className="sub-contact-link">{SUPPORT_CONTACT.phone}</a></span>
              <span><strong>Email:</strong> <a href={SUPPORT_CONTACT.emailUrl} className="sub-contact-link">{SUPPORT_CONTACT.email}</a></span>
              <span className="sub-contact-span-full"><strong>Hours:</strong> {SUPPORT_CONTACT.hours}</span>
            </div>
          </div>
        </div>

        <footer className="plan-modal-footer">
          <button type="button" className="plan-modal-btn-secondary" onClick={onClose}>
            Close
          </button>
          <a
            href={SUPPORT_CONTACT.whatsappUrl}
            target="_blank"
            rel="noreferrer"
            className="plan-modal-btn-primary"
          >
            WhatsApp to Upgrade
          </a>
        </footer>
      </section>
    </div>
  )
}
