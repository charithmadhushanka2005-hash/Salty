import { useCallback, useEffect, useState } from 'react'
import * as api from '../api'
import type { YearlyReportMeta } from '../types'

interface YearlyReportBannerProps {
  variant?: 'full' | 'compact'
  onGoToDashboard?: () => void
  brandLogoDataUrl: string | null
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: 'LKR',
    maximumFractionDigits: 2,
  }).format(value)
}

export default function YearlyReportBanner({
  variant = 'full',
  onGoToDashboard,
  brandLogoDataUrl,
}: YearlyReportBannerProps) {
  const [reports, setReports] = useState<YearlyReportMeta[]>([])
  const [activeReport, setActiveReport] = useState<YearlyReportMeta | null>(null)
  const [step1Downloaded, setStep1Downloaded] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [sudoPassword, setSudoPassword] = useState('')
  const [modalError, setModalError] = useState('')
  const [confirmationToast, setConfirmationToast] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    api.getYearlyReports(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setReports(list)
      })
      .catch(() => {
        // Silent background check: render nothing if unreachable or empty.
      })
    return () => controller.abort()
  }, [])

  const closeModal = useCallback(() => {
    if (deleting || downloading) return
    setActiveReport(null)
    setStep1Downloaded(false)
    setSudoPassword('')
    setModalError('')
  }, [deleting, downloading])

  useEffect(() => {
    if (!activeReport) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeModal()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [activeReport, closeModal])

  function openReportModal(report: YearlyReportMeta) {
    setActiveReport(report)
    setStep1Downloaded(false)
    setSudoPassword('')
    setModalError('')
    setConfirmationToast('')
  }

  async function handleStep1Download() {
    if (!activeReport) return
    setDownloading(true)
    setModalError('')
    try {
      const payload = await api.getYearlyReport(activeReport.report_year)
      const { downloadYearlyArchivePdf } = await import('../utils/pdfExport')
      downloadYearlyArchivePdf(payload, brandLogoDataUrl)
      setStep1Downloaded(true)
    } catch (error) {
      setStep1Downloaded(false)
      setModalError(
        error instanceof Error
          ? error.message
          : `Could not generate the ${activeReport.report_year} Full Year PDF. The database copy was kept safe.`,
      )
    } finally {
      setDownloading(false)
    }
  }

  async function handleStep2Delete() {
    if (!activeReport || !step1Downloaded) return
    if (!sudoPassword.trim()) {
      setModalError('Enter your Owner Sudo Password to permanently delete this report.')
      return
    }
    const targetYear = activeReport.report_year
    setDeleting(true)
    setModalError('')
    try {
      const { owner_token } = await api.verifyOwnerSudo(sudoPassword)
      await api.deleteYearlyReport(targetYear, owner_token)
      let refreshed: YearlyReportMeta[] = []
      try {
        refreshed = await api.getYearlyReports()
      } catch {
        refreshed = reports.filter((entry) => entry.report_year !== targetYear)
      }
      setReports(refreshed)
      setActiveReport(null)
      setStep1Downloaded(false)
      setSudoPassword('')
      setConfirmationToast(
        `${targetYear} Full Year Report was permanently deleted from the database.`,
      )
    } catch (error) {
      setModalError(
        error instanceof Error
          ? error.message
          : `Could not delete the ${targetYear} report from the database. Please try again.`,
      )
    } finally {
      setDeleting(false)
    }
  }

  if (reports.length === 0 && !confirmationToast) {
    return null
  }

  if (variant === 'compact') {
    if (reports.length === 0) return null
    const latest = reports[0]
    return (
      <div className="yearly-archive-compact-wrap">
        <div className="yearly-archive-compact" role="region" aria-label="Year-end report ready">
          <div className="yearly-archive-compact-copy">
            <span className="yearly-archive-dot" aria-hidden="true" />
            <strong>{latest.report_year} Full Year Report is ready</strong>
            <span>
              Download your final {latest.report_year} summary PDF on the Dashboard and free up database storage.
            </span>
          </div>
          {onGoToDashboard && (
            <button
              type="button"
              className="button yearly-archive-btn"
              onClick={onGoToDashboard}
            >
              Open Dashboard →
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="yearly-archive-stack">
      {confirmationToast && (
        <div className="yearly-archive-toast" role="status">
          <span>✓ {confirmationToast}</span>
          <button
            type="button"
            className="yearly-archive-toast-dismiss"
            aria-label="Dismiss confirmation"
            onClick={() => setConfirmationToast('')}
          >
            ×
          </button>
        </div>
      )}

      {reports.map((report) => (
        <section
          key={report.id}
          className="yearly-archive-banner"
          role="region"
          aria-label={`${report.report_year} Full Year Report is ready`}
        >
          <div className="yearly-archive-banner-main">
            <div className="yearly-archive-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <path d="M14 2v6h6M12 18v-6m-3 3 3 3 3-3" />
              </svg>
            </div>
            <div className="yearly-archive-copy">
              <div className="yearly-archive-title-row">
                <h2>{report.report_year} Full Year Report is ready</h2>
                <span className="yearly-archive-pill">
                  {report.total_archived_bills}{' '}
                  {report.total_archived_bills === 1 ? 'bill' : 'bills'} • Net Profit{' '}
                  {formatMoney(report.net_profit)}
                </span>
              </div>
              <p>
                This saved summary is kept in the database until you download it. Download the PDF and then delete it from the database to save storage.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="button yearly-archive-btn"
            onClick={() => openReportModal(report)}
          >
            Download {report.report_year} Final PDF
          </button>
        </section>
      ))}

      {activeReport && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeModal()
          }}
        >
          <section
            className="yearly-archive-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="yearly-archive-modal-title"
          >
            <header className="yearly-archive-modal-header">
              <div>
                <p className="eyebrow">YEAR-END ARCHIVE &amp; STORAGE CLEANUP</p>
                <h2 id="yearly-archive-modal-title">
                  {activeReport.report_year} Final Year-End Summary PDF
                </h2>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close modal"
                disabled={deleting || downloading}
                onClick={closeModal}
              >
                ×
              </button>
            </header>

            <div className="yearly-archive-modal-body">
              <div className="yearly-archive-warning-box" role="note">
                <strong>Important — Final {activeReport.report_year} Complete Summary</strong>
                <p>
                  All old {activeReport.report_year} individual bills are archived and cleared for the new year. This PDF contains your complete {activeReport.report_year} financial, category, product, worker, returns, and year-end stock summary ({activeReport.total_archived_bills} archived bills
                  {activeReport.bill_number_from && activeReport.bill_number_to
                    ? `, ${activeReport.bill_number_from} – ${activeReport.bill_number_to}`
                    : ''}
                  ). The saved database copy is permanently deleted only after you confirm the PDF saved safely on your device.
                </p>
              </div>

              {modalError && (
                <p className="form-error yearly-archive-error" role="alert">
                  {modalError}
                </p>
              )}

              <div className={`yearly-archive-step ${step1Downloaded ? 'step-done' : ''}`}>
                <div className="yearly-archive-step-header">
                  <span className="yearly-archive-step-badge">STEP 1 OF 2</span>
                  {step1Downloaded && (
                    <span className="yearly-archive-step-status">✓ PDF Generated — Check your Downloads folder</span>
                  )}
                </div>
                <p>
                  Generate and save the 10-section {activeReport.report_year} Full Year PDF to your computer or phone first.
                </p>
                <button
                  type="button"
                  className="button button-primary yearly-archive-step1-btn"
                  disabled={downloading || deleting}
                  onClick={() => void handleStep1Download()}
                >
                  {downloading
                    ? `Generating ${activeReport.report_year} PDF...`
                    : `Download ${activeReport.report_year} PDF`}
                </button>
              </div>

              <div className={`yearly-archive-step ${!step1Downloaded ? 'step-locked' : 'step-danger'}`}>
                <div className="yearly-archive-step-header">
                  <span className="yearly-archive-step-badge">STEP 2 OF 2</span>
                  <span className="yearly-archive-step-lock">
                    {step1Downloaded
                      ? 'Unlocked — confirm your downloaded PDF opens cleanly'
                      : 'Locked until Step 1 download succeeds'}
                  </span>
                </div>
                <p>
                  Once you have verified the PDF file saved properly on your device, permanently remove this summary from the database to save cloud storage.
                </p>
                {step1Downloaded && (
                  <label className="stock-modal-field">
                    <span>Owner Sudo Password</span>
                    <input
                      type="password"
                      value={sudoPassword}
                      autoComplete="off"
                      disabled={deleting}
                      placeholder="Enter Owner Sudo Password"
                      onChange={(event) => {
                        setSudoPassword(event.target.value)
                        setModalError('')
                      }}
                    />
                  </label>
                )}
                <button
                  type="button"
                  className="button yearly-archive-delete-btn"
                  disabled={!step1Downloaded || downloading || deleting || !sudoPassword.trim()}
                  onClick={() => void handleStep2Delete()}
                >
                  {deleting
                    ? `Deleting ${activeReport.report_year} Report...`
                    : `I Saved the PDF — Delete ${activeReport.report_year} Report from Database`}
                </button>
              </div>
            </div>

            <footer className="yearly-archive-modal-footer">
              <button
                type="button"
                className="button button-secondary"
                disabled={deleting || downloading}
                onClick={closeModal}
              >
                Keep for Now / Close
              </button>
            </footer>
          </section>
        </div>
      )}
    </div>
  )
}
