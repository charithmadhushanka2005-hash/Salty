import type {
  AuthUser,
  EffectiveSubscriptionStatus,
  PlanTier,
  ShopSubscription,
  SubscriptionFeatureKey,
} from '../types'
import { PLAN_CATALOG } from '../constants/contact'

export interface LimitStatus {
  count: number
  limit: number | null
  tone: 'ok' | 'warn' | 'full' | 'unlimited'
  isAtOrOverLimit: boolean
  label: string
}

export function getEffectiveStatus(user: AuthUser | null | undefined): EffectiveSubscriptionStatus {
  if (!user || user.role === 'host') return 'active'
  return user.subscription?.effective_status ?? 'active'
}

export function isSubscriptionSuspended(user: AuthUser | null | undefined): boolean {
  return getEffectiveStatus(user) === 'suspended'
}

export function isSubscriptionExpired(user: AuthUser | null | undefined): boolean {
  return getEffectiveStatus(user) === 'expired'
}

export function isSubscriptionTrial(user: AuthUser | null | undefined): boolean {
  return getEffectiveStatus(user) === 'trial'
}

export function hasFeature(
  subscription: ShopSubscription | null | undefined,
  featureKey: SubscriptionFeatureKey,
  role?: string,
): boolean {
  if (role === 'host') return true
  if (!subscription) return true
  return Boolean(subscription.features[featureKey])
}

export function getPlanLabel(plan: PlanTier | null | undefined): string {
  if (!plan) return PLAN_CATALOG.large.name
  return PLAN_CATALOG[plan]?.name ?? PLAN_CATALOG.large.name
}

export function extractItemCodePrefix(code: string): string {
  const cleaned = (code || '').trim()
  const match = /^([A-Za-z]+)/.exec(cleaned)
  return (match ? match[1] : cleaned).toUpperCase()
}

function buildLimitStatus(count: number, limit: number | null): LimitStatus {
  if (limit === null) {
    return {
      count,
      limit: null,
      tone: 'unlimited',
      isAtOrOverLimit: false,
      label: `${count.toLocaleString()} / Unlimited`,
    }
  }
  const safeLimit = Math.max(0, limit)
  const ratio = safeLimit === 0 ? 1 : count / safeLimit
  const tone: LimitStatus['tone'] =
    count >= safeLimit ? 'full' : ratio >= 0.9 ? 'warn' : 'ok'
  return {
    count,
    limit: safeLimit,
    tone,
    isAtOrOverLimit: count >= safeLimit,
    label: `${count.toLocaleString()} / ${safeLimit.toLocaleString()}`,
  }
}

export function getWorkerLimitStatus(
  subscription: ShopSubscription | null | undefined,
  liveCount: number,
): LimitStatus {
  return buildLimitStatus(liveCount, subscription?.limits.max_workers ?? null)
}

export function getCategoryLimitStatus(
  subscription: ShopSubscription | null | undefined,
  prefix: string,
  liveCount: number,
): LimitStatus {
  const normalizedPrefix = extractItemCodePrefix(prefix)
  const effectiveCount =
    subscription?.usage.category_counts[normalizedPrefix] ?? liveCount
  return buildLimitStatus(
    Math.max(effectiveCount, liveCount),
    subscription?.limits.max_items_per_category ?? null,
  )
}

export function formatExpiryDate(value: string | null | undefined): string {
  if (!value) return 'No expiry'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '—'
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

export function formatExpirySummary(subscription: ShopSubscription | null | undefined): string {
  if (!subscription || !subscription.plan_expires_at) return 'No expiry'
  const days = subscription.days_remaining
  if (days === null || days === undefined) {
    return formatExpiryDate(subscription.plan_expires_at)
  }
  if (subscription.effective_status === 'expired' || days < 0) {
    const overdue = Math.abs(days)
    return overdue === 0 ? 'Expired today' : `Expired ${overdue} ${overdue === 1 ? 'day' : 'days'} ago`
  }
  if (days === 0) return 'Expires today'
  if (days === 1) return '1 day left'
  return `${days} days left`
}

export function toDateInputValue(iso: string | null | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}
