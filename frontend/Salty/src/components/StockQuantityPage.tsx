import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react'
import type { Category, ReceiptSettings, ShopCategory, ShopSubscription, StockItem } from '../types'
import * as api from '../api'
import type { BarcodeLabelItem } from '../utils/barcodeLabelPrint'
import {
  compareItemCodesNaturally,
  getNextBatchCode,
  getNextItemCode,
  normalizeItemCode,
  parseItemCode,
} from '../utils/itemCode'
import { extractItemCodePrefix, getCategoryLimitStatus, hasFeature } from '../utils/planAccess'
import type { BarcodeModalTarget } from './BarcodePrintModal'
import type { UpgradePromptContext } from './UpgradeModal'

const BarcodePrintModal = lazy(() => import('./BarcodePrintModal'))

interface StockQuantityPageProps {
  shopId: number
  shopName: string
  brandLogoDataUrl: string | null
  ownerName: string
  shopPhoneNumber: string
  receiptSettings?: ReceiptSettings | null
  items: StockItem[]
  categories: ShopCategory[]
  subscription?: ShopSubscription | null
  isReadOnly?: boolean
  onOpenUpgrade: (prompt: UpgradePromptContext) => void
  onRefreshCategories: () => Promise<void>
  onRefresh: () => Promise<void>
}

function localDateKey(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: 'LKR',
    maximumFractionDigits: 2,
  }).format(value)
}

function roundCurrency(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100
  return Object.is(rounded, -0) ? 0 : rounded
}

function stockLevelInfo(quantity: number): { tone: 'healthy' | 'low' | 'out'; label: string | null } {
  if (quantity <= 0) return { tone: 'out', label: 'Out' }
  if (quantity <= 20) return { tone: 'low', label: 'Low' }
  return { tone: 'healthy', label: null }
}

export default function StockQuantityPage({
  shopId,
  shopName,
  brandLogoDataUrl,
  ownerName,
  shopPhoneNumber,
  receiptSettings,
  items,
  categories,
  subscription = null,
  isReadOnly = false,
  onOpenUpgrade,
  onRefreshCategories,
  onRefresh,
}: StockQuantityPageProps) {
  const [category, setCategory] = useState<Category | ''>('')
  const [name, setName] = useState('')
  const [initialQuantity, setInitialQuantity] = useState('')
  const [buyingPrice, setBuyingPrice] = useState('')
  const [search, setSearch] = useState('')
  const [filterCategory, setFilterCategory] = useState<string | 'All categories'>(
    'All categories',
  )
  const [formError, setFormError] = useState('')
  const [successBanner, setSuccessBanner] = useState('')
  const [previewCode, setPreviewCode] = useState('')
  const [saving, setSaving] = useState(false)
  const [pdfError, setPdfError] = useState('')

  // Add Category modal
  const [categoryModalOpen, setCategoryModalOpen] = useState(false)
  const [categoryName, setCategoryName] = useState('')
  const [categoryPrefix, setCategoryPrefix] = useState('')
  const [categoryError, setCategoryError] = useState('')
  const [categoryMessage, setCategoryMessage] = useState('')
  const [savingCategory, setSavingCategory] = useState(false)

  // Edit Stock modal (Step 1: form -> Step 2: confirm + fresh sudo password)
  const [editingItem, setEditingItem] = useState<StockItem | null>(null)
  const [editStep, setEditStep] = useState<'form' | 'confirm'>('form')
  const [editName, setEditName] = useState('')
  const [editPrice, setEditPrice] = useState('')
  const [editAddQty, setEditAddQty] = useState('0')
  const [editSudoPassword, setEditSudoPassword] = useState('')
  const [editShowPassword, setEditShowPassword] = useState(false)
  const [editError, setEditError] = useState('')
  const [submittingEdit, setSubmittingEdit] = useState(false)

  // Delete Stock confirmation modal (+ fresh sudo password)
  const [deletingItem, setDeletingItem] = useState<StockItem | null>(null)
  const [deleteSudoPassword, setDeleteSudoPassword] = useState('')
  const [deleteShowPassword, setDeleteShowPassword] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [submittingDelete, setSubmittingDelete] = useState(false)

  // Barcode printing modal & batch queue (lazy-loaded)
  const [barcodeModalOpen, setBarcodeModalOpen] = useState(false)
  const [barcodeModalTab, setBarcodeModalTab] = useState<'single' | 'queue'>('single')
  const [barcodeTarget, setBarcodeTarget] = useState<BarcodeModalTarget | null>(null)
  const [printQueue, setPrintQueue] = useState<BarcodeLabelItem[]>([])
  const [postRestockPrompt, setPostRestockPrompt] = useState<BarcodeModalTarget | null>(null)

  const totalQueuedLabels = useMemo(
    () => printQueue.reduce((sum, entry) => sum + Math.max(0, Math.floor(entry.quantity)), 0),
    [printQueue],
  )

  function openBarcodeForItem(item: StockItem, initialQty = 1) {
    setBarcodeTarget({
      itemId: Number(item.id),
      code: item.code,
      name: item.name,
      stockQty: item.quantity,
      initialQty,
    })
    setBarcodeModalTab('single')
    setBarcodeModalOpen(true)
  }

  function openBarcodeQueue() {
    setBarcodeTarget(null)
    setBarcodeModalTab('queue')
    setBarcodeModalOpen(true)
  }

  const availableCategories = useMemo(
    () => [...new Set([
      ...categories.map((entry) => entry.name),
      ...items.map((item) => item.category).filter(Boolean),
    ])].sort((first, second) => first.localeCompare(second)),
    [categories, items],
  )

  useEffect(() => {
    let active = true
    setPreviewCode('')
    if (category) {
      const catRow = categories.find(
        (entry) => entry.name.toLowerCase() === category.toLowerCase(),
      )
      const fallbackCode = catRow
        ? getNextItemCode(items.map((it) => it.code), catRow.code_prefix)
        : ''
      if (fallbackCode) setPreviewCode(fallbackCode)

      api.getNextStockCode(category)
        .then((code) => { if (active) setPreviewCode(code) })
        .catch((error: unknown) => {
          if (active && !fallbackCode) {
            setFormError(error instanceof Error ? error.message : 'Could not preview the next item code.')
          }
        })
    }
    return () => { active = false }
  }, [category, categories, items])

  const closeEditModal = useCallback(() => {
    if (submittingEdit) return
    setEditingItem(null)
    setEditStep('form')
    setEditName('')
    setEditPrice('')
    setEditAddQty('0')
    setEditSudoPassword('')
    setEditShowPassword(false)
    setEditError('')
  }, [submittingEdit])

  const closeDeleteModal = useCallback(() => {
    if (submittingDelete) return
    setDeletingItem(null)
    setDeleteSudoPassword('')
    setDeleteShowPassword(false)
    setDeleteError('')
  }, [submittingDelete])

  const hasAnyModalOpen = Boolean(categoryModalOpen || editingItem || deletingItem)

  useEffect(() => {
    if (!hasAnyModalOpen) return

    const bodyOverflow = document.body.style.overflow
    const documentOverflow = document.documentElement.style.overflow
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (editingItem) {
        if (submittingEdit) return
        if (editStep === 'confirm') {
          setEditStep('form')
          setEditSudoPassword('')
          setEditError('')
        } else {
          closeEditModal()
        }
      } else if (deletingItem) {
        closeDeleteModal()
      } else if (categoryModalOpen && !savingCategory) {
        setCategoryModalOpen(false)
      }
    }

    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    window.addEventListener('keydown', handleEscape)
    return () => {
      document.body.style.overflow = bodyOverflow
      document.documentElement.style.overflow = documentOverflow
      window.removeEventListener('keydown', handleEscape)
    }
  }, [
    hasAnyModalOpen,
    editingItem,
    editStep,
    submittingEdit,
    deletingItem,
    categoryModalOpen,
    savingCategory,
    closeEditModal,
    closeDeleteModal,
  ])

  function openCategoryModal() {
    setCategoryName('')
    setCategoryPrefix('')
    setCategoryError('')
    setCategoryModalOpen(true)
    setCategoryMessage('')
  }

  function openEditModal(item: StockItem) {
    setEditingItem(item)
    setEditStep('form')
    setEditName(item.name)
    setEditPrice(String(item.buyingPrice))
    setEditAddQty('0')
    setEditSudoPassword('')
    setEditShowPassword(false)
    setEditError('')
    setSuccessBanner('')
  }

  function openDeleteModal(item: StockItem) {
    setDeletingItem(item)
    setDeleteSudoPassword('')
    setDeleteShowPassword(false)
    setDeleteError('')
    setSuccessBanner('')
  }

  async function saveCategory(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmedName = categoryName.trim()
    if (!trimmedName || trimmedName.length > 60) {
      setCategoryError('Enter a category name between 1 and 60 characters.')
      return
    }
    if (!/^[a-z]{2}$/.test(categoryPrefix)) {
      setCategoryError('Code initial must be exactly 2 English letters (e.g., ja).')
      return
    }

    setSavingCategory(true)
    setCategoryError('')
    try {
      const created = await api.createCategory({
        name: trimmedName,
        code_prefix: categoryPrefix,
      })
      await onRefreshCategories()
      setCategory(created.name)
      setCategoryMessage(`${created.name} category added. It is selected for your new stock item.`)
      setCategoryModalOpen(false)
    } catch (error) {
      setCategoryError(error instanceof Error ? error.message : 'Could not add this category.')
    } finally {
      setSavingCategory(false)
    }
  }

  const filteredItems = useMemo(() => {
    const query = normalizeItemCode(search)
    return items
      .filter((item) => {
        const matchesSearch =
          !query ||
          normalizeItemCode(item.code).includes(query) ||
          item.name.toLowerCase().includes(query)
        const matchesCategory =
          filterCategory === 'All categories' || item.category === filterCategory
        return matchesSearch && matchesCategory
      })
      .sort((first, second) => compareItemCodesNaturally(first.code, second.code))
  }, [filterCategory, items, search])

  const pdfFullSuiteAllowed = hasFeature(subscription, 'pdf_full_suite')

  const categoryCountsByPrefix = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) {
      const prefix = extractItemCodePrefix(item.code)
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
    }
    return counts
  }, [items])

  const selectedAddCategoryRow = useMemo(
    () => categories.find((entry) => entry.name.toLowerCase() === category.toLowerCase()) ?? null,
    [categories, category],
  )
  const activeFilterCategoryRow = useMemo(
    () => filterCategory === 'All categories'
      ? null
      : categories.find((entry) => entry.name.toLowerCase() === filterCategory.toLowerCase()) ?? null,
    [categories, filterCategory],
  )
  const selectedAddCategoryLimit = useMemo(() => {
    if (!selectedAddCategoryRow) return null
    const prefix = extractItemCodePrefix(selectedAddCategoryRow.code_prefix)
    const liveCount = categoryCountsByPrefix.get(prefix) ?? 0
    return { prefix, ...getCategoryLimitStatus(subscription, prefix, liveCount) }
  }, [categoryCountsByPrefix, selectedAddCategoryRow, subscription])

  const displayedCategoryLimit = useMemo(() => {
    const targetRow = selectedAddCategoryRow ?? activeFilterCategoryRow
    if (!targetRow) return null
    const prefix = extractItemCodePrefix(targetRow.code_prefix)
    const liveCount = categoryCountsByPrefix.get(prefix) ?? 0
    return { name: targetRow.name, prefix, ...getCategoryLimitStatus(subscription, prefix, liveCount) }
  }, [activeFilterCategoryRow, categoryCountsByPrefix, selectedAddCategoryRow, subscription])

  async function downloadStockPdf() {
    if (!pdfFullSuiteAllowed) {
      onOpenUpgrade({
        title: 'Stock Inventory PDF requires Medium Scale',
        description: 'Full store and stock inventory PDF exports are included in Medium Scale and Large Scale plans.',
        requiredPlan: 'medium',
      })
      return
    }
    try {
      const { generateStockInventoryPdf } = await import('../utils/pdfExport')
      generateStockInventoryPdf({
        shopName,
        brandLogoDataUrl,
        ownerName,
        shopPhoneNumber,
        filename: `${shopName}-Stock-Inventory-${localDateKey(new Date())}`,
        items,
        categories,
      })
      setPdfError('')
    } catch (error) {
      setPdfError(error instanceof Error ? error.message : 'Could not generate the stock PDF.')
    }
  }

  async function addItem(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isReadOnly) return
    if (selectedAddCategoryLimit?.isAtOrOverLimit) {
      onOpenUpgrade({
        title: `Category ${selectedAddCategoryLimit.prefix} limit reached`,
        description: `Your plan allows ${selectedAddCategoryLimit.limit?.toLocaleString() ?? 0} items in category ${selectedAddCategoryLimit.prefix}. Existing items remain editable — upgrade to add more items.`,
        requiredPlan: subscription?.plan === 'medium' ? 'large' : 'medium',
      })
      return
    }
    const quantity = Number(initialQuantity)
    const cost = Number(buyingPrice)
    if (!category || !name.trim() || !Number.isInteger(quantity) || quantity < 0 || !Number.isFinite(cost) || cost <= 0) {
      setFormError('Choose a category, enter an item name, a valid quantity, and a buying price above 0.')
      return
    }

    setSaving(true)
    setSuccessBanner('')
    try {
      const created = await api.createStockItem({
        category,
        name: name.trim(),
        buying_price: cost,
        quantity,
      })
      await onRefresh()
      setName('')
      setInitialQuantity('')
      setBuyingPrice('')
      setCategory('')
      setFormError('')
      setSuccessBanner(`Added ${created.name} (${created.code}) with ${created.quantity} units.`)
      setPostRestockPrompt(
        created.quantity > 0
          ? {
            itemId: Number(created.id),
            code: created.code,
            name: created.name,
            stockQty: created.quantity,
            initialQty: created.quantity,
          }
          : null,
      )
    } catch (error) {
      if (error instanceof api.ApiError && error.code === 'LIMIT_STOCK_CATEGORY') {
        onOpenUpgrade({
          title: 'Category item limit reached',
          description: error.message,
          requiredPlan: subscription?.plan === 'medium' ? 'large' : 'medium',
        })
      }
      setFormError(error instanceof Error ? error.message : 'Could not add the stock item.')
    } finally {
      setSaving(false)
    }
  }

  function handleEditDone(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editingItem) return
    const trimmedName = editName.trim()
    const parsedPrice = Number(editPrice)
    const parsedAddQty = editAddQty.trim() === '' ? 0 : Number(editAddQty)

    if (!trimmedName) {
      setEditError('Item name cannot be empty.')
      return
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      setEditError('Enter a buying price above 0.')
      return
    }
    if (!Number.isInteger(parsedAddQty) || parsedAddQty < 0) {
      setEditError('Additional stock must be a whole number of 0 or more.')
      return
    }

    setEditError('')
    setEditSudoPassword('')
    setEditShowPassword(false)
    setEditStep('confirm')
  }

  async function handleConfirmEdit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editingItem) return
    if (!editSudoPassword.trim()) {
      setEditError('Enter your Owner Sudo Password to save changes.')
      return
    }

    const trimmedName = editName.trim()
    const parsedPrice = Number(editPrice)
    const parsedAddQty = editAddQty.trim() === '' ? 0 : Number(editAddQty)

    setSubmittingEdit(true)
    setEditError('')
    try {
      const { owner_token } = await api.verifyOwnerSudo(editSudoPassword)
      const updated = await api.updateStockItem(
        editingItem.id,
        {
          name: trimmedName,
          buying_price: parsedPrice,
          added_quantity: parsedAddQty,
        },
        owner_token,
      )
      await onRefresh()
      if (updated.batchAction === 'created_price_batch') {
        setSuccessBanner(
          `Created new price batch ${updated.code} (${updated.name}) — ${updated.quantity} units @ ${formatMoney(updated.buyingPrice)}. ${updated.sourceItemCode ?? editingItem.code} stayed unchanged.`,
        )
      } else if (updated.batchAction === 'restocked_existing_batch') {
        setSuccessBanner(
          `Added ${parsedAddQty} units to existing batch ${updated.code} (${updated.name}) — now ${updated.quantity} units @ ${formatMoney(updated.buyingPrice)}. ${updated.sourceItemCode ?? editingItem.code} stayed unchanged.`,
        )
      } else if (updated.batchAction === 'restocked_same_price') {
        setSuccessBanner(
          `Restocked ${updated.name} (${updated.code}) — ${updated.quantity} units @ ${formatMoney(updated.buyingPrice)}.`,
        )
      } else {
        setSuccessBanner(
          `Updated ${updated.name} (${updated.code}) — Buying price: ${formatMoney(updated.buyingPrice)}, Stock: ${updated.quantity} units.`,
        )
      }
      if (
        parsedAddQty > 0 ||
        updated.batchAction === 'created_price_batch' ||
        updated.batchAction === 'restocked_existing_batch' ||
        updated.batchAction === 'restocked_same_price'
      ) {
        setPostRestockPrompt({
          itemId: Number(updated.id),
          code: updated.code,
          name: updated.name,
          stockQty: updated.quantity,
          initialQty: parsedAddQty,
        })
      }
      setEditingItem(null)
      setEditStep('form')
      setEditSudoPassword('')
      setEditShowPassword(false)
      setEditError('')
    } catch (error) {
      if (error instanceof api.ApiError && error.code === 'LIMIT_STOCK_CATEGORY') {
        onOpenUpgrade({
          title: 'Category item limit reached',
          description: error.message,
          requiredPlan: subscription?.plan === 'medium' ? 'large' : 'medium',
        })
      }
      setEditError(error instanceof Error ? error.message : 'Could not update this stock item.')
    } finally {
      setSubmittingEdit(false)
    }
  }

  async function handleConfirmDelete(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!deletingItem) return
    if (!deleteSudoPassword.trim()) {
      setDeleteError('Enter your Owner Sudo Password to delete this item.')
      return
    }

    setSubmittingDelete(true)
    setDeleteError('')
    try {
      const { owner_token } = await api.verifyOwnerSudo(deleteSudoPassword)
      await api.deleteStockItem(deletingItem.id, owner_token)
      const removedLabel = `${deletingItem.name} (${deletingItem.code})`
      await onRefresh()
      setSuccessBanner(`Deleted ${removedLabel} from Stock Quantity. Past completed bills remain intact.`)
      setDeletingItem(null)
      setDeleteSudoPassword('')
      setDeleteShowPassword(false)
      setDeleteError('')
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'Could not delete this stock item.')
    } finally {
      setSubmittingDelete(false)
    }
  }

  const parsedEditAddQty = editAddQty.trim() === '' ? 0 : Number(editAddQty)
  const validEditAddQty = Number.isInteger(parsedEditAddQty) && parsedEditAddQty >= 0 ? parsedEditAddQty : 0
  const editPreviewTotal = editingItem ? editingItem.quantity + validEditAddQty : 0
  const editPriceValue = Number(editPrice)
  const editLevel = editingItem ? stockLevelInfo(editingItem.quantity) : null

  const editOutcome = useMemo(() => {
    if (!editingItem) return null
    const existingPrice = roundCurrency(editingItem.buyingPrice)
    const hasValidPrice = Number.isFinite(editPriceValue) && editPriceValue > 0
    const nextPrice = hasValidPrice ? roundCurrency(editPriceValue) : existingPrice
    const priceChanged = hasValidPrice && nextPrice !== existingPrice

    if (validEditAddQty === 0) {
      if (priceChanged) {
        return {
          kind: 'price_correction' as const,
          oldPrice: existingPrice,
          newPrice: nextPrice,
          submitLabel: 'Update Price',
        }
      }
      return {
        kind: 'same_price' as const,
        totalQty: editingItem.quantity,
        submitLabel: 'Done',
      }
    }

    if (!priceChanged) {
      return {
        kind: 'same_price' as const,
        totalQty: editingItem.quantity + validEditAddQty,
        submitLabel: 'Done',
      }
    }

    const parsedSource = parseItemCode(editingItem.code)
    const baseCode = parsedSource ? parsedSource.baseCode : normalizeItemCode(editingItem.code)
    const matchingSibling = items.find((candidate) => {
      if (candidate.id === editingItem.id) return false
      if (candidate.category.trim().toLowerCase() !== editingItem.category.trim().toLowerCase()) {
        return false
      }
      const parsedCandidate = parseItemCode(candidate.code)
      const candBase = parsedCandidate ? parsedCandidate.baseCode : normalizeItemCode(candidate.code)
      return candBase === baseCode && roundCurrency(candidate.buyingPrice) === nextPrice
    })
    if (matchingSibling) {
      return {
        kind: 'existing_batch' as const,
        target: matchingSibling,
        targetNewQty: matchingSibling.quantity + validEditAddQty,
        newPrice: nextPrice,
        submitLabel: `Add to ${matchingSibling.code}`,
      }
    }

    const nextCode = getNextBatchCode(baseCode, items.map((entry) => entry.code))
    return {
      kind: 'new_batch' as const,
      nextCode,
      newPrice: nextPrice,
      addedQty: validEditAddQty,
      submitLabel: `Create ${nextCode}`,
    }
  }, [editPriceValue, editingItem, items, validEditAddQty])

  return (
    <div className="page-content stock-redesign">
      <div className="page-heading stock-redesign-heading">
        <div>
          <p className="eyebrow">INVENTORY</p>
          <h1>Stock quantity</h1>
          <p className="heading-subtitle">Keep your shop floor stock accurate and ready to sell.</p>
        </div>
        <div className="heading-stat">
          <span className="stat-label">Total products</span>
          <strong>{items.length.toLocaleString()}</strong>
          {displayedCategoryLimit && (
            <span className={`sub-limit-pill is-${displayedCategoryLimit.tone}`}>
              {displayedCategoryLimit.prefix}: {displayedCategoryLimit.limit === null
                ? `${displayedCategoryLimit.count.toLocaleString()} / Unlimited`
                : `${displayedCategoryLimit.count.toLocaleString()} / ${displayedCategoryLimit.limit.toLocaleString()} items`}
            </span>
          )}
        </div>
        <div className="stock-heading-actions">
          <button
            type="button"
            className={`button barcode-queue-pill ${printQueue.length > 0 ? 'has-items' : ''}`}
            onClick={openBarcodeQueue}
          >
            {printQueue.length > 0
              ? `Print Queue (${printQueue.length} ${printQueue.length === 1 ? 'item' : 'items'} • ${totalQueuedLabels} ${totalQueuedLabels === 1 ? 'label' : 'labels'})`
              : 'Print Queue'}
          </button>
          <button
            type="button"
            className={`button button-backup ${!pdfFullSuiteAllowed ? 'sub-locked-btn' : ''}`}
            onClick={downloadStockPdf}
          >
            {!pdfFullSuiteAllowed && <span className="sub-lock-tag" aria-hidden="true">🔒 Medium</span>}
            Download Stock PDF
          </button>
        </div>
      </div>
      {pdfError && <p className="form-error" role="alert">{pdfError}</p>}
      {successBanner && (
        <div className="stock-success-banner" role="status">
          <span>{successBanner}</span>
          <div className="stock-banner-actions">
            {postRestockPrompt && (postRestockPrompt.initialQty ?? 0) > 0 && (
              <button
                type="button"
                className="stock-banner-print-btn"
                onClick={() => {
                  setBarcodeTarget(postRestockPrompt)
                  setBarcodeModalTab('single')
                  setBarcodeModalOpen(true)
                  setPostRestockPrompt(null)
                }}
              >
                Print {postRestockPrompt.initialQty} {postRestockPrompt.initialQty === 1 ? 'Label' : 'Labels'} Now?
              </button>
            )}
            <button
              type="button"
              className="stock-banner-dismiss"
              aria-label="Dismiss message"
              onClick={() => {
                setSuccessBanner('')
                setPostRestockPrompt(null)
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      <section className="panel add-item-panel stock-add-panel">
        <div className="section-title">
          <div className="section-icon stock-accent-icon">+</div>
          <div>
            <h2>Add a new item</h2>
            <p>Choose a category first to generate its item code (no sudo password required).</p>
          </div>
          <button
            type="button"
            className="button stock-category-add-btn"
            onClick={openCategoryModal}
            disabled={isReadOnly}
          >
            + Add Category
          </button>
        </div>
        <form className="add-item-form stock-add-form" onSubmit={addItem}>
          <label>
            Category
            <select
              value={category}
              onChange={(event) => setCategory(event.target.value as Category | '')}
              required
            >
              <option value="">Select category</option>
              {categories.map((entry) => (
                <option key={entry.id} value={entry.name}>{entry.name}</option>
              ))}
            </select>
          </label>
          <label>
            Item name
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g., Cotton Shirt"
              required
            />
          </label>
          <label>
            Initial stock
            <input
              type="number"
              min="0"
              step="1"
              value={initialQuantity}
              onChange={(event) => setInitialQuantity(event.target.value)}
              placeholder="0"
              required
            />
          </label>
          <label>
            Buying price
            <input
              type="number"
              min="0.01"
              step="0.01"
              value={buyingPrice}
              onChange={(event) => setBuyingPrice(event.target.value)}
              placeholder="0.00"
              required
            />
          </label>
          <div className="code-preview stock-code-preview">
            <span>ITEM CODE PREVIEW</span>
            <strong>{category ? (previewCode || 'Loading code...') : 'Select category'}</strong>
            {selectedAddCategoryLimit && (
              <small className={`sub-limit-pill is-${selectedAddCategoryLimit.tone}`}>
                {selectedAddCategoryLimit.prefix}: {selectedAddCategoryLimit.limit === null
                  ? `${selectedAddCategoryLimit.count.toLocaleString()} / Unlimited`
                  : `${selectedAddCategoryLimit.count.toLocaleString()} / ${selectedAddCategoryLimit.limit.toLocaleString()}`}
              </small>
            )}
          </div>
          {!isReadOnly && selectedAddCategoryLimit?.isAtOrOverLimit ? (
            <button
              className="button add-item-submit stock-add-submit sub-locked-cta"
              type="button"
              onClick={() => onOpenUpgrade({
                title: `Category ${selectedAddCategoryLimit.prefix} limit reached`,
                description: `Your plan allows ${selectedAddCategoryLimit.limit?.toLocaleString() ?? 0} items in ${selectedAddCategoryLimit.prefix}. All existing items stay visible and editable — upgrade to add more.`,
                requiredPlan: subscription?.plan === 'medium' ? 'large' : 'medium',
              })}
            >
              🔒 Limit Reached — Upgrade
            </button>
          ) : (
            <button
              className="button button-primary add-item-submit stock-add-submit"
              type="submit"
              disabled={saving || isReadOnly}
            >
              {saving ? 'Saving...' : 'Add item'}
            </button>
          )}
        </form>
        {saving && <p className="status-message" role="status">Saving stock changes...</p>}
        {formError && <p className="form-error" role="alert">{formError}</p>}
        {categoryMessage && <p className="category-success" role="status">{categoryMessage}</p>}
      </section>

      <section className="panel stock-panel stock-list-panel">
        <div className="stock-toolbar">
          <div className="section-title">
            <div className="section-icon stock-green-icon">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5zM4 7.5l8 4.6 8-4.6M12 12v9" /></svg>
            </div>
            <div>
              <h2>All stock items</h2>
              <p>{filteredItems.length} {filteredItems.length === 1 ? 'item' : 'items'} in your inventory</p>
            </div>
          </div>
          <div className="table-filters stock-filters">
            <label className="search-field stock-search-field">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg>
              <input
                aria-label="Search by item code or name"
                placeholder="Search code or name..."
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </label>
            <select
              aria-label="Filter by category"
              className="category-filter stock-category-filter"
              value={filterCategory}
              onChange={(event) => setFilterCategory(event.target.value)}
            >
              <option>All categories</option>
              {availableCategories.map((entry) => <option key={entry}>{entry}</option>)}
            </select>
          </div>
        </div>

        <div className="table-scroll">
          <table className="data-table stock-table stock-data-table">
            <thead>
              <tr>
                <th>ITEM CODE</th>
                <th>CATEGORY</th>
                <th>ITEM NAME</th>
                <th className="align-right">BUYING PRICE</th>
                <th>AVAILABLE STOCK</th>
                <th className="align-right">ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {filteredItems.map((item) => {
                const level = stockLevelInfo(item.quantity)
                const parsedCode = parseItemCode(item.code)
                const isBatchRow = Boolean(parsedCode && parsedCode.suffix.length > 0)
                return (
                  <tr key={item.id} className={isBatchRow ? 'is-batch-row' : undefined}>
                    <td>
                      <div className="item-code-cell">
                        <span className="item-code">{item.code}</span>
                        {isBatchRow && parsedCode && (
                          <span className="batch-pill">Batch {parsedCode.suffix.toUpperCase()}</span>
                        )}
                      </div>
                    </td>
                    <td><span className="category-badge stock-cat-badge">{item.category}</span></td>
                    <td>
                      <span className="item-name-cell">{item.name}</span>
                      {item.buyingPriceMissing && (
                        <small className="field-error stock-inline-warn">Cost required before selling</small>
                      )}
                    </td>
                    <td className="align-right table-money">{formatMoney(item.buyingPrice)}</td>
                    <td>
                      <span className={`stock-qty-badge is-${level.tone}`}>
                        <span className="stock-qty-dot" />
                        {item.quantity} units
                        {level.label && <span className="stock-qty-tag">{level.label}</span>}
                      </span>
                    </td>
                    <td className="align-right">
                      <div className="stock-row-actions">
                        <button
                          type="button"
                          className="stock-action-btn is-barcode"
                          aria-label={`Print barcode for ${item.name} (${item.code})`}
                          onClick={() => openBarcodeForItem(item, 1)}
                        >
                          Print Barcode
                        </button>
                        <button
                          type="button"
                          className="stock-action-btn is-edit"
                          aria-label={`Edit ${item.name} (${item.code})`}
                          disabled={saving || isReadOnly}
                          onClick={() => openEditModal(item)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="stock-action-btn is-delete"
                          aria-label={`Delete ${item.name} (${item.code})`}
                          disabled={saving || isReadOnly}
                          onClick={() => openDeleteModal(item)}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
              {filteredItems.length === 0 && (
                <tr><td className="empty-table" colSpan={6}>No stock items match your search.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="stock-legend-bar">
          <span><i className="stock-legend-dot is-healthy" /> Healthy: 21+ units</span>
          <span><i className="stock-legend-dot is-low" /> Low: 1–20 units</span>
          <span><i className="stock-legend-dot is-out" /> Out: 0 units</span>
        </div>
      </section>

      {/* Add Category Modal */}
      {categoryModalOpen && (
        <div
          className="stock-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!savingCategory && event.target === event.currentTarget) {
              setCategoryModalOpen(false)
            }
          }}
        >
          <section
            className="stock-modal stock-modal-sm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-category-title"
          >
            <header className="stock-modal-header">
              <div>
                <p className="eyebrow">SHOP CATEGORY</p>
                <h2 id="add-category-title">Add a custom category</h2>
                <p className="stock-modal-subtitle">Choose a name and a unique 2-letter code initial for this shop.</p>
              </div>
              <button
                type="button"
                className="stock-modal-close"
                aria-label="Close category dialog"
                onClick={() => setCategoryModalOpen(false)}
                disabled={savingCategory}
              >
                ×
              </button>
            </header>
            <form className="stock-modal-body" onSubmit={saveCategory}>
              <label className="stock-modal-field">
                <span>Category Name</span>
                <input
                  value={categoryName}
                  onChange={(event) => setCategoryName(event.target.value)}
                  placeholder="e.g. Jacket"
                  maxLength={60}
                  required
                />
              </label>
              <label className="stock-modal-field">
                <span>Code Initial (2 letters only)</span>
                <input
                  value={categoryPrefix}
                  onChange={(event) => setCategoryPrefix(
                    event.target.value.replace(/[^a-z]/gi, '').toLowerCase().slice(0, 2),
                  )}
                  placeholder="e.g. ja"
                  maxLength={2}
                  inputMode="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                />
                <small className="stock-modal-hint">Use two English letters, such as ja.</small>
              </label>
              <div className="stock-preview-box" aria-live="polite">
                {categoryName.trim() && /^[a-z]{2}$/.test(categoryPrefix)
                  ? `First item code preview: ${categoryPrefix}001`
                  : 'Enter a category name and 2-letter initial to preview its first item code.'}
              </div>
              {categoryError && <p className="stock-modal-error" role="alert">{categoryError}</p>}
              <div className="stock-modal-footer">
                <button
                  type="button"
                  className="stock-modal-cancel-btn"
                  onClick={() => setCategoryModalOpen(false)}
                  disabled={savingCategory}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="stock-modal-primary-btn"
                  disabled={savingCategory}
                >
                  {savingCategory ? 'Saving...' : 'Save category'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* Edit Stock Item Modal (Form -> Confirm + Fresh Owner Sudo Password) */}
      {editingItem && (
        <div
          className="stock-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!submittingEdit && event.target === event.currentTarget) closeEditModal()
          }}
        >
          <section
            className="stock-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="stock-edit-modal-title"
          >
            <header className="stock-modal-header">
              <div>
                <div className="stock-modal-title-row">
                  <h2 id="stock-edit-modal-title">
                    {editStep === 'form' ? 'Edit Stock Item' : 'Confirm Stock Update'}
                  </h2>
                  <span className="stock-modal-code-badge">{editingItem.code}</span>
                </div>
                <p className="stock-modal-subtitle">
                  {editStep === 'form'
                    ? 'Update item details, buying price, or add newly arrived stock.'
                    : 'Review your changes and enter your Owner Sudo Password to save.'}
                </p>
              </div>
              <button
                type="button"
                className="stock-modal-close"
                aria-label="Close edit dialog"
                disabled={submittingEdit}
                onClick={closeEditModal}
              >
                ×
              </button>
            </header>

            {editStep === 'form' ? (
              <form className="stock-modal-body" onSubmit={handleEditDone}>
                <label className="stock-modal-field">
                  <span>Item Name</span>
                  <input
                    value={editName}
                    onChange={(event) => {
                      setEditName(event.target.value)
                      setEditError('')
                    }}
                    placeholder="Item name"
                    required
                  />
                </label>

                <label className="stock-modal-field">
                  <span>Buying Price (LKR)</span>
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={editPrice}
                    onChange={(event) => {
                      setEditPrice(event.target.value)
                      setEditError('')
                    }}
                    required
                  />
                </label>

                <div className="stock-modal-current-row">
                  <span>Current Stock Quantity</span>
                  <span className={`stock-qty-badge is-${editLevel?.tone ?? 'healthy'}`}>
                    <span className="stock-qty-dot" />
                    {editingItem.quantity} units
                    {editLevel?.label && <span className="stock-qty-tag">{editLevel.label}</span>}
                  </span>
                </div>

                <label className="stock-modal-field">
                  <span>Add New Arrived Stock (+)</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={editAddQty}
                    onChange={(event) => {
                      setEditAddQty(event.target.value)
                      setEditError('')
                    }}
                  />
                </label>

                <div className={`stock-preview-box ${editOutcome?.kind === 'new_batch' || editOutcome?.kind === 'existing_batch' ? 'is-batch-preview' : ''}`} aria-live="polite">
                  {editOutcome?.kind === 'price_correction' && (
                    <>
                      Price correction on <strong>{editingItem.code}</strong>: <strong>{formatMoney(editOutcome.oldPrice)}</strong> → <strong>{formatMoney(editOutcome.newPrice)}</strong> ({editingItem.quantity} units unchanged)
                    </>
                  )}
                  {editOutcome?.kind === 'existing_batch' && (
                    <>
                      Matches existing batch <strong>{editOutcome.target.code}</strong> ({formatMoney(editOutcome.newPrice)}): <strong>{editOutcome.target.quantity}</strong> + <strong>{validEditAddQty}</strong> = <strong>{editOutcome.targetNewQty} units</strong> ({editingItem.code} stays at {editingItem.quantity} units)
                    </>
                  )}
                  {editOutcome?.kind === 'new_batch' && (
                    <>
                      New price batch <strong>{editOutcome.nextCode}</strong>: <strong>{editOutcome.addedQty} units</strong> @ <strong>{formatMoney(editOutcome.newPrice)}</strong> ({editingItem.code} stays at {editingItem.quantity} units)
                    </>
                  )}
                  {(!editOutcome || editOutcome.kind === 'same_price') && (
                    <>
                      New total: <strong>{editingItem.quantity}</strong> + <strong>{validEditAddQty}</strong> = <strong>{editPreviewTotal} units</strong>
                    </>
                  )}
                </div>

                {editError && <p className="stock-modal-error" role="alert">{editError}</p>}

                <div className="stock-modal-footer">
                  <button type="button" className="stock-modal-cancel-btn" onClick={closeEditModal}>
                    Cancel
                  </button>
                  <button type="submit" className="stock-modal-primary-btn">
                    {editOutcome?.submitLabel ?? 'Done'}
                  </button>
                </div>
              </form>
            ) : (
              <form className="stock-modal-body" onSubmit={handleConfirmEdit}>
                <div className="stock-confirm-summary">
                  <div className="stock-confirm-row">
                    <span>Action</span>
                    <strong>
                      {editOutcome?.kind === 'new_batch'
                        ? `Create new price batch ${editOutcome.nextCode}`
                        : editOutcome?.kind === 'existing_batch'
                          ? `Add stock to existing batch ${editOutcome.target.code}`
                          : editOutcome?.kind === 'price_correction'
                            ? `Price correction on ${editingItem.code}`
                            : `Update ${editingItem.code}`}
                    </strong>
                  </div>
                  <div className="stock-confirm-row">
                    <span>Item</span>
                    <strong>
                      {editName.trim()} ({editOutcome?.kind === 'new_batch'
                        ? editOutcome.nextCode
                        : editOutcome?.kind === 'existing_batch'
                          ? editOutcome.target.code
                          : editingItem.code})
                    </strong>
                  </div>
                  <div className="stock-confirm-row">
                    <span>Buying Price</span>
                    <strong>
                      {editOutcome?.kind === 'new_batch'
                        ? formatMoney(editOutcome.newPrice)
                        : editOutcome?.kind === 'existing_batch'
                          ? formatMoney(editOutcome.newPrice)
                          : `${formatMoney(editingItem.buyingPrice)} → ${formatMoney(Number.isFinite(editPriceValue) ? editPriceValue : 0)}`}
                    </strong>
                  </div>
                  <div className="stock-confirm-row">
                    <span>Stock Quantity</span>
                    <strong>
                      {editOutcome?.kind === 'new_batch'
                        ? `${editOutcome.addedQty} units (${editingItem.code} stays at ${editingItem.quantity})`
                        : editOutcome?.kind === 'existing_batch'
                          ? `${editOutcome.target.quantity} + ${validEditAddQty} → ${editOutcome.targetNewQty} units (${editingItem.code} stays at ${editingItem.quantity})`
                          : `${editingItem.quantity} + ${validEditAddQty} → ${editPreviewTotal} units`}
                    </strong>
                  </div>
                </div>

                <label className="stock-modal-field">
                  <span>Owner Sudo Password</span>
                  <div className="stock-password-wrap">
                    <input
                      type={editShowPassword ? 'text' : 'password'}
                      value={editSudoPassword}
                      onChange={(event) => {
                        setEditSudoPassword(event.target.value)
                        setEditError('')
                      }}
                      placeholder="Enter Owner Sudo Password"
                      autoComplete="off"
                      required
                    />
                    <button
                      type="button"
                      className="stock-password-toggle"
                      onClick={() => setEditShowPassword((v) => !v)}
                    >
                      {editShowPassword ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </label>

                {editError && <p className="stock-modal-error" role="alert">{editError}</p>}

                <div className="stock-modal-footer">
                  <button
                    type="button"
                    className="stock-modal-cancel-btn"
                    disabled={submittingEdit}
                    onClick={() => {
                      setEditStep('form')
                      setEditSudoPassword('')
                      setEditError('')
                    }}
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    className="stock-modal-primary-btn"
                    disabled={submittingEdit || !editSudoPassword.trim()}
                  >
                    {submittingEdit ? 'Saving...' : 'Confirm Save'}
                  </button>
                </div>
              </form>
            )}
          </section>
        </div>
      )}

      {/* Delete Stock Confirmation Modal (+ Fresh Owner Sudo Password) */}
      {deletingItem && (
        <div
          className="stock-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!submittingDelete && event.target === event.currentTarget) closeDeleteModal()
          }}
        >
          <section
            className="stock-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="stock-delete-modal-title"
          >
            <header className="stock-modal-header">
              <div>
                <div className="stock-modal-title-row">
                  <h2 id="stock-delete-modal-title">Delete Stock Item</h2>
                  <span className="stock-modal-code-badge">{deletingItem.code}</span>
                </div>
                <p className="stock-modal-subtitle">
                  This removes the item from Stock Quantity. Past completed bills remain intact.
                </p>
              </div>
              <button
                type="button"
                className="stock-modal-close"
                aria-label="Close delete dialog"
                disabled={submittingDelete}
                onClick={closeDeleteModal}
              >
                ×
              </button>
            </header>

            <form className="stock-modal-body" onSubmit={handleConfirmDelete}>
              <div className="stock-confirm-summary is-danger">
                <div className="stock-confirm-row">
                  <span>Item</span>
                  <strong>{deletingItem.name} ({deletingItem.code})</strong>
                </div>
                <div className="stock-confirm-row">
                  <span>Buying Price</span>
                  <strong>{formatMoney(deletingItem.buyingPrice)}</strong>
                </div>
                <div className="stock-confirm-row">
                  <span>Current Stock</span>
                  <strong>{deletingItem.quantity} units</strong>
                </div>
              </div>

              <label className="stock-modal-field">
                <span>Owner Sudo Password</span>
                <div className="stock-password-wrap">
                  <input
                    type={deleteShowPassword ? 'text' : 'password'}
                    value={deleteSudoPassword}
                    onChange={(event) => {
                      setDeleteSudoPassword(event.target.value)
                      setDeleteError('')
                    }}
                    placeholder="Enter Owner Sudo Password"
                    autoComplete="off"
                    required
                  />
                  <button
                    type="button"
                    className="stock-password-toggle"
                    onClick={() => setDeleteShowPassword((v) => !v)}
                  >
                    {deleteShowPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </label>

              {deleteError && <p className="stock-modal-error" role="alert">{deleteError}</p>}

              <div className="stock-modal-footer">
                <button
                  type="button"
                  className="stock-modal-cancel-btn"
                  disabled={submittingDelete}
                  onClick={closeDeleteModal}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="stock-modal-danger-btn"
                  disabled={submittingDelete || !deleteSudoPassword.trim()}
                >
                  {submittingDelete ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {barcodeModalOpen && (
        <Suspense fallback={null}>
          <BarcodePrintModal
            shopId={shopId}
            shopName={shopName}
            receiptSettings={receiptSettings}
            target={barcodeTarget}
            initialTab={barcodeModalTab}
            queue={printQueue}
            onQueueChange={setPrintQueue}
            onClose={() => setBarcodeModalOpen(false)}
          />
        </Suspense>
      )}
    </div>
  )
}
