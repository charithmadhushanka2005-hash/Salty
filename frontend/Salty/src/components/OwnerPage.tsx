import { useRef, useState, type FormEvent } from 'react'
import * as api from '../api'
import type { AuthUser } from '../types'

interface OwnerPageProps {
  user: AuthUser
  isReadOnly?: boolean
  onLogoChange: (brandLogoDataUrl: string | null) => void
}

const MAX_LOGO_BYTES = 250_000
const PNG_PREFERENCE_BYTES = 150_000

function dataUrlByteLength(dataUrl: string): number {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  return atob(base64).length
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    const objectUrl = URL.createObjectURL(file)
    image.onload = () => {
      URL.revokeObjectURL(objectUrl)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error('The selected file is not a supported image.'))
    }
    image.src = objectUrl
  })
}

async function prepareBrandLogo(file: File): Promise<string> {
  const extension = file.name.split('.').pop()?.toLowerCase()
  const acceptedTypes = ['image/png', 'image/jpeg', 'image/webp']
  if (
    !['png', 'jpg', 'jpeg', 'webp'].includes(extension ?? '') ||
    (file.type !== '' && !acceptedTypes.includes(file.type.toLowerCase()))
  ) {
    throw new Error('Choose a PNG, JPG, JPEG, or WebP image. SVG and other file types are not supported.')
  }

  const image = await loadImage(file)
  if (!image.naturalWidth || !image.naturalHeight) {
    throw new Error('The selected file does not contain a valid image.')
  }

  const scale = Math.min(256 / image.naturalWidth, 256 / image.naturalHeight, 1)
  const width = Math.max(1, Math.round(image.naturalWidth * scale))
  const height = Math.max(1, Math.round(image.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Your browser could not prepare the logo image.')
  context.drawImage(image, 0, 0, width, height)

  const png = canvas.toDataURL('image/png')
  const pngBytes = dataUrlByteLength(png)
  if (pngBytes <= PNG_PREFERENCE_BYTES) return png

  for (const quality of [0.9, 0.8, 0.7, 0.6, 0.5]) {
    const jpegCanvas = document.createElement('canvas')
    jpegCanvas.width = width
    jpegCanvas.height = height
    const jpegContext = jpegCanvas.getContext('2d')
    if (!jpegContext) throw new Error('Your browser could not prepare the logo image.')
    jpegContext.fillStyle = '#ffffff'
    jpegContext.fillRect(0, 0, width, height)
    jpegContext.drawImage(image, 0, 0, width, height)
    const jpeg = jpegCanvas.toDataURL('image/jpeg', quality)
    const jpegBytes = dataUrlByteLength(jpeg)
    if (jpegBytes <= MAX_LOGO_BYTES) return jpeg
  }
  throw new Error('The compressed logo is still too large. Choose a simpler image and try again.')
}

export default function OwnerPage({ user, isReadOnly = false, onLogoChange }: OwnerPageProps) {
  const [ownerToken, setOwnerToken] = useState(
    () => api.getStoredOwnerToken(user.id)?.token ?? null,
  )
  const [sudoPassword, setSudoPassword] = useState('')
  const [currentSudoPassword, setCurrentSudoPassword] = useState('')
  const [newSudoPassword, setNewSudoPassword] = useState('')
  const [confirmSudoPassword, setConfirmSudoPassword] = useState('')
  const [normalAccountPassword, setNormalAccountPassword] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [unlocking, setUnlocking] = useState(false)
  const [savingPassword, setSavingPassword] = useState(false)
  const [savingLogo, setSavingLogo] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  function lockOwnerPage(messageText = '') {
    api.clearOwnerToken()
    setOwnerToken(null)
    setSudoPassword('')
    setCurrentSudoPassword('')
    setNewSudoPassword('')
    setConfirmSudoPassword('')
    setNormalAccountPassword('')
    setMessage(messageText)
    setError('')
  }

  function handleProtectedError(cause: unknown, fallback: string) {
    if (api.isOwnerTokenError(cause)) {
      lockOwnerPage('Your Owner Page unlock expired or is no longer valid. Enter your Owner Sudo Password to unlock it again.')
      return
    }
    setError(cause instanceof Error ? cause.message : fallback)
  }

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setUnlocking(true)
    setError('')
    setMessage('')
    try {
      const result = await api.verifyOwnerSudo(sudoPassword)
      const token = result.owner_token.trim()
      if (!token || result.expires_in_seconds <= 0) {
        throw new Error('The server returned an invalid Owner Page unlock.')
      }
      api.saveOwnerToken(user.id, token, result.expires_in_seconds)
      setOwnerToken(token)
      setSudoPassword('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not unlock the Owner Page.')
    } finally {
      setUnlocking(false)
    }
  }

  async function uploadLogo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const file = fileInput.current?.files?.[0]
    if (!file || !ownerToken) return

    setSavingLogo(true)
    setError('')
    setMessage('')
    try {
      const dataUrl = await prepareBrandLogo(file)
      if (dataUrlByteLength(dataUrl) > MAX_LOGO_BYTES) {
        throw new Error('The compressed logo must be 250 KB or smaller.')
      }
      const result = await api.uploadBrandLogo(dataUrl, ownerToken)
      onLogoChange(result.brand_logo_data_url)
      setMessage('Brand logo updated. New PDFs will use this logo.')
    } catch (cause) {
      handleProtectedError(cause, 'Could not upload the brand logo.')
    } finally {
      setSavingLogo(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }

  async function resetLogo() {
    if (!ownerToken) return
    setSavingLogo(true)
    setError('')
    setMessage('')
    try {
      const result = await api.resetBrandLogo(ownerToken)
      onLogoChange(result.brand_logo_data_url)
      setMessage('The default logo will be used on new PDFs.')
    } catch (cause) {
      handleProtectedError(cause, 'Could not reset the brand logo.')
    } finally {
      setSavingLogo(false)
    }
  }

  async function changeSudoPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ownerToken) return
    if (newSudoPassword.trim().length < 6) {
      setError('New Owner Sudo Password must be at least 6 characters long.')
      return
    }
    if (newSudoPassword !== confirmSudoPassword) {
      setError('New Owner Sudo Passwords do not match.')
      return
    }
    if (
      newSudoPassword === normalAccountPassword ||
      newSudoPassword.trim() === normalAccountPassword.trim()
    ) {
      setError('Owner Sudo Password must be different from your normal account password.')
      return
    }

    setSavingPassword(true)
    setError('')
    setMessage('')
    try {
      await api.changeOwnerSudo(currentSudoPassword, newSudoPassword, ownerToken)
      lockOwnerPage('Owner Sudo Password changed. The Owner Page is locked; unlock it with the new password.')
    } catch (cause) {
      handleProtectedError(cause, 'Could not change the Owner Sudo Password.')
    } finally {
      setSavingPassword(false)
    }
  }

  if (!ownerToken) {
    return (
      <section className="page-content owner-page owner-unlock">
        <form className="panel owner-unlock-card" onSubmit={unlock}>
          <p className="eyebrow">OWNER SETTINGS</p>
          <h1>Enter Owner Sudo Password</h1>
          <p className="heading-subtitle">Unlock the protected settings for this shop.</p>
          {message && <p className="status-message" role="status">{message}</p>}
          <label className="auth-field">
            <span>Owner Sudo Password</span>
            <input
              type="password"
              value={sudoPassword}
              onChange={(event) => setSudoPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="submit" className="button button-primary" disabled={unlocking}>
            {unlocking ? 'Unlocking...' : 'Unlock Owner Page'}
          </button>
        </form>
      </section>
    )
  }

  const logoDataUrl = user.brand_logo_data_url || null

  return (
    <div className="page-content owner-page">
      <div className="page-heading owner-page-heading">
        <div>
          <p className="eyebrow">OWNER SETTINGS</p>
          <h1>Owner Page</h1>
          <p className="heading-subtitle">Manage your shop branding and Owner Sudo Password.</p>
        </div>
        <button type="button" className="button button-secondary" onClick={() => lockOwnerPage('Owner Page locked.')}>
          Lock Owner Page
        </button>
      </div>

      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p className="status-message" role="status">{message}</p>}
      {isReadOnly && (
        <p className="sub-inline-readonly" role="status">
          Read-only mode — renew your plan to upload a logo or change your Owner Sudo Password.
        </p>
      )}

      <section className="panel owner-settings-card" aria-labelledby="owner-logo-title">
        <div>
          <p className="eyebrow">PDF BRANDING</p>
          <h2 id="owner-logo-title">Brand Logo for PDFs</h2>
          <p className="heading-subtitle">This logo appears on downloaded reports and receipts.</p>
        </div>
        <div className="owner-logo-preview">
          {logoDataUrl ? (
            <img src={logoDataUrl} alt={`${user.shop_name} logo preview`} />
          ) : (
            <span className="owner-logo-default">{user.shop_name.trim().slice(0, 1).toUpperCase() || 'S'}</span>
          )}
          <span>{logoDataUrl ? 'Custom logo active' : 'Using default logo'}</span>
        </div>
        <form className="owner-logo-form" onSubmit={uploadLogo}>
          <label className="auth-field">
            <span>Choose image (PNG, JPG, JPEG, or WebP)</span>
            <input
              ref={fileInput}
              type="file"
              accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
              required
            />
          </label>
          <div className="owner-card-actions">
            <button type="submit" className="button button-primary" disabled={savingLogo || isReadOnly}>
              {savingLogo ? 'Saving...' : 'Upload Logo'}
            </button>
            <button
              type="button"
              className="button button-secondary"
              onClick={resetLogo}
              disabled={savingLogo || !logoDataUrl || isReadOnly}
            >
              Reset to Default Logo
            </button>
          </div>
        </form>
      </section>

      <section className="panel owner-settings-card" aria-labelledby="owner-password-title">
        <div>
          <p className="eyebrow">SECURITY</p>
          <h2 id="owner-password-title">Change Owner Sudo Password</h2>
        </div>
        <form className="owner-password-form" onSubmit={changeSudoPassword}>
          <label className="auth-field">
            <span>Current Sudo Password</span>
            <input
              type="password"
              value={currentSudoPassword}
              onChange={(event) => setCurrentSudoPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
          </label>
          <label className="auth-field">
            <span>New Sudo Password</span>
            <input
              type="password"
              value={newSudoPassword}
              onChange={(event) => setNewSudoPassword(event.target.value)}
              autoComplete="new-password"
              minLength={6}
              required
            />
          </label>
          <label className="auth-field">
            <span>Confirm New Sudo Password</span>
            <input
              type="password"
              value={confirmSudoPassword}
              onChange={(event) => setConfirmSudoPassword(event.target.value)}
              autoComplete="new-password"
              minLength={6}
              required
            />
          </label>
          <label className="auth-field">
            <span>Normal Account Password</span>
            <input
              type="password"
              value={normalAccountPassword}
              onChange={(event) => setNormalAccountPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
            <small className="auth-field-hint">Used only to ensure the new sudo password is different.</small>
          </label>
          <button type="submit" className="button button-primary" disabled={savingPassword || isReadOnly}>
            {savingPassword ? 'Changing...' : 'Change Sudo Password'}
          </button>
        </form>
      </section>
    </div>
  )
}
