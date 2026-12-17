import { useEffect, useMemo, useState } from 'react'
import type { Category, ShopCategory, StockItem } from '../types'
import * as api from '../api'

interface StockQuantityPageProps {
  shopName: string
  ownerName: string
  shopPhoneNumber: string
  items: StockItem[]
  categories: ShopCategory[]
  onRefreshCategories: () => Promise<void>
  onRefresh: () => Promise<void>
}

function localDateKey(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export default function StockQuantityPage({
  shopName,
  ownerName,
  shopPhoneNumber,
  items,
  categories,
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
  const [stockInputs, setStockInputs] = useState<Record<string, string>>({})
  const [stockErrors, setStockErrors] = useState<Record<string, string>>({})
  const [priceInputs, setPriceInputs] = useState<Record<string, string>>({})
  const [priceErrors, setPriceErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState('')
  const [previewCode, setPreviewCode] = useState('')
  const [saving, setSaving] = useState(false)
  const [pdfError, setPdfError] = useState('')
  const [categoryModalOpen, setCategoryModalOpen] = useState(false)
  const [categoryName, setCategoryName] = useState('')
  const [categoryPrefix, setCategoryPrefix] = useState('')
  const [categoryError, setCategoryError] = useState('')
  const [categoryMessage, setCategoryMessage] = useState('')
  const [savingCategory, setSavingCategory] = useState(false)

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
      api.getNextStockCode(category)
        .then((code) => { if (active) setPreviewCode(code) })
        .catch((error: unknown) => {
          if (active) setFormError(error instanceof Error ? error.message : 'Could not preview the next item code.')
        })
    }
    return () => { active = false }
  }, [category, items])

  function openCategoryModal() {
    setCategoryName('')
    setCategoryPrefix('')
    setCategoryError('')
    setCategoryModalOpen(true)
    setCategoryMessage('')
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
    const query = search.trim().toLowerCase()
    return items.filter((item) => {
      const matchesSearch =
        !query ||
        item.code.toLowerCase().includes(query) ||
        item.name.toLowerCase().includes(query)
      const matchesCategory =
        filterCategory === 'All categories' || item.category === filterCategory
      return matchesSearch && matchesCategory
    })
  }, [filterCategory, items, search])

  async function downloadStockPdf() {
    try {
      const { formatPdfMoney, generateBrandedPdf } = await import('../utils/pdfExport')
      const totalUnits = items.reduce((total, item) => total + item.quantity, 0)
      const inventoryValue = items.reduce(
        (total, item) => total + item.quantity * item.buyingPrice,
        0,
      )
      generateBrandedPdf({
        shopName,
        ownerName,
        shopPhoneNumber,
        reportTitle: 'Stock Inventory',
        filename: `${shopName}-Stock-Inventory-${localDateKey(new Date())}`,
        summaryCards: [
          { label: 'Total Items', value: String(items.length) },
          { label: 'Total Units', value: String(totalUnits) },
          { label: 'Inventory Value (at cost)', value: formatPdfMoney(inventoryValue) },
        ],
        categories,
        sections: [{
          title: 'Complete Stock Inventory',
          columns: [
            { key: 'code', header: 'Code' },
            { key: 'name', header: 'Item Name' },
            { key: 'category', header: 'Category' },
            { key: 'quantity', header: 'Qty', align: 'right' },
            { key: 'buyingPrice', header: 'Buying Price (LKR)', align: 'right' },
            { key: 'totalValue', header: 'Total Value (LKR)', align: 'right' },
          ],
          rows: [...items]
            .sort((first, second) => first.code.localeCompare(second.code))
            .map((item) => ({
              code: item.code,
              name: item.name,
              category: item.category,
              quantity: item.quantity,
              buyingPrice: formatPdfMoney(item.buyingPrice),
              totalValue: formatPdfMoney(item.quantity * item.buyingPrice),
            })),
        }],
      })
      setPdfError('')
    } catch (error) {
      setPdfError(error instanceof Error ? error.message : 'Could not generate the stock PDF.')
    }
  }

  async function addItem(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const quantity = Number(initialQuantity)
    const cost = Number(buyingPrice)
    if (!category || !name.trim() || !Number.isInteger(quantity) || quantity < 0 || !Number.isFinite(cost) || cost <= 0) {
      setFormError('Choose a category, enter an item name, a valid quantity, and a buying price above 0.')
      return
    }

    setSaving(true)
    try {
      await api.createStockItem({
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
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not add the stock item.')
    } finally {
      setSaving(false)
    }
  }

  async function addStock(item: StockItem) {
    const amount = Number(stockInputs[item.id])
    if (!Number.isInteger(amount) || amount <= 0) {
      setStockErrors((current) => ({ ...current, [item.id]: 'Enter a whole quantity above 0.' }))
      return
    }
    setSaving(true)
    try {
      await api.restockItem(item.id, amount)
      await onRefresh()
      setStockInputs((current) => ({ ...current, [item.id]: '' }))
      setStockErrors((current) => ({ ...current, [item.id]: '' }))
    } catch (error) {
      setStockErrors((current) => ({
        ...current,
        [item.id]: error instanceof Error ? error.message : 'Could not restock this item.',
      }))
    } finally {
      setSaving(false)
    }
  }

  async function updateBuyingPrice(item: StockItem) {
    const value = Number(priceInputs[item.id])
    if (!Number.isFinite(value) || value <= 0) {
      setPriceErrors((current) => ({ ...current, [item.id]: 'Enter a buying price above 0.' }))
      setPriceInputs((current) => ({ ...current, [item.id]: String(item.buyingPrice) }))
      return
    }

    setSaving(true)
    try {
      await api.updateStockItem(item.id, { buying_price: value })
      await onRefresh()
      setPriceInputs((current) => ({ ...current, [item.id]: String(value) }))
      setPriceErrors((current) => ({ ...current, [item.id]: '' }))
    } catch (error) {
      setPriceErrors((current) => ({
        ...current,
        [item.id]: error instanceof Error ? error.message : 'Could not update the buying price.',
      }))
    } finally {
      setSaving(false)
    }
  }

  async function deleteItem(item: StockItem) {
    if (window.confirm(`Delete ${item.name} (${item.code}) from stock?`)) {
      setSaving(true)
      try {
        await api.deleteStockItem(item.id)
        await onRefresh()
      } catch (error) {
        setFormError(error instanceof Error ? error.message : 'Could not delete the stock item.')
      } finally {
        setSaving(false)
      }
    }
  }

  return (
    <div className="page-content">
      <div className="page-heading">
        <div>
          <p className="eyebrow">INVENTORY</p>
          <h1>Stock quantity</h1>
          <p className="heading-subtitle">Keep your shop floor stock accurate and ready to sell.</p>
        </div>
        <div className="heading-stat">
          <span className="stat-label">Total products</span>
          <strong>{items.length}</strong>
        </div>
        <button type="button" className="button button-backup" onClick={downloadStockPdf}>
          Download Stock PDF
        </button>
      </div>
      {pdfError && <p className="form-error" role="alert">{pdfError}</p>}

      <section className="panel add-item-panel">
        <div className="section-title">
          <div className="section-icon icon-purple">+</div>
          <div>
            <h2>Add a new item</h2>
            <p>Choose a category first to generate its item code.</p>
          </div>
          <button
            type="button"
            className="button button-category-add"
            onClick={openCategoryModal}
          >
            + Add Category
          </button>
        </div>
        <form className="add-item-form" onSubmit={addItem}>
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
          <div className="code-preview">
            <span>ITEM CODE PREVIEW</span>
            <strong>{category ? (previewCode || 'Loading code...') : 'Select category'}</strong>
          </div>
          <button className="button button-primary add-item-submit" type="submit" disabled={saving}>
            {saving ? 'Saving...' : 'Add item'}
          </button>
        </form>
        {saving && <p className="status-message" role="status">Saving stock changes...</p>}
        {formError && <p className="form-error" role="alert">{formError}</p>}
        {categoryMessage && <p className="category-success" role="status">{categoryMessage}</p>}
      </section>

      <section className="panel stock-panel">
        <div className="stock-toolbar">
          <div className="section-title">
            <div className="section-icon icon-green">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5zM4 7.5l8 4.6 8-4.6M12 12v9" /></svg>
            </div>
            <div>
              <h2>All stock items</h2>
              <p>{filteredItems.length} {filteredItems.length === 1 ? 'item' : 'items'} in your inventory</p>
            </div>
          </div>
          <div className="table-filters">
            <label className="search-field">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg>
              <input
                aria-label="Search by item code or name"
                placeholder="Search items..."
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <select
              aria-label="Filter by category"
              className="category-filter"
              value={filterCategory}
              onChange={(event) => setFilterCategory(event.target.value)}
            >
              <option>All categories</option>
              {availableCategories.map((entry) => <option key={entry}>{entry}</option>)}
            </select>
          </div>
        </div>
        <div className="table-scroll">
          <table className="data-table stock-table">
            <thead>
              <tr>
                <th>ITEM CODE</th>
                <th>CATEGORY</th>
                <th>ITEM NAME</th>
                <th>BUYING PRICE</th>
                <th>AVAILABLE STOCK</th>
                <th>ADD STOCK</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {filteredItems.map((item) => (
                <tr key={item.id}>
                  <td><span className="item-code">{item.code}</span></td>
                  <td><span className="category-badge">{item.category}</span></td>
                  <td className="item-name-cell">{item.name}</td>
                  <td>
                    <label className="buying-price-input">
                      <span>Rs</span>
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        aria-label={`Buying price for ${item.name}`}
                        value={priceInputs[item.id] ?? String(item.buyingPrice)}
                        onChange={(event) => setPriceInputs((current) => ({ ...current, [item.id]: event.target.value }))}
                        onBlur={() => updateBuyingPrice(item)}
                      />
                    </label>
                    {(priceErrors[item.id] || item.buyingPriceMissing) && (
                      <small className="field-error">
                        {priceErrors[item.id] || 'Cost required before selling'}
                      </small>
                    )}
                  </td>
                  <td>
                    <span className={`stock-count ${item.quantity === 0 ? 'stock-zero' : item.quantity <= 3 ? 'stock-low' : ''}`}>
                      <span className="stock-dot" />{item.quantity} units
                    </span>
                  </td>
                  <td>
                    <div className="quick-stock">
                      <input
                        type="number"
                        min="1"
                        step="1"
                        aria-label={`Quantity to add for ${item.name}`}
                        placeholder="Qty"
                        value={stockInputs[item.id] ?? ''}
                        onChange={(event) => {
                          setStockInputs((current) => ({ ...current, [item.id]: event.target.value }))
                          setStockErrors((current) => ({ ...current, [item.id]: '' }))
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            addStock(item)
                          }
                        }}
                      />
                      <button type="button" className="button button-add-stock" onClick={() => addStock(item)} disabled={saving}>+ Add</button>
                      {stockErrors[item.id] && <small className="field-error stock-input-error">{stockErrors[item.id]}</small>}
                    </div>
                  </td>
                  <td>
                    <button
                      type="button"
                      className="icon-button delete-button"
                      aria-label={`Delete ${item.name}`}
                      disabled={saving}
                      onClick={() => deleteItem(item)}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-.8 13H6.8L6 7m4 4v5m4-5v5" /></svg>
                    </button>
                  </td>
                </tr>
              ))}
              {filteredItems.length === 0 && (
                <tr><td className="empty-table" colSpan={7}>No stock items match your search.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="stock-footnote"><span className="legend-low" /> Low stock: 3 units or fewer <span className="legend-out" /> Out of stock</div>
      </section>

      {categoryModalOpen && (
        <div
          className="modal-backdrop category-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!savingCategory && event.target === event.currentTarget) {
              setCategoryModalOpen(false)
            }
          }}
        >
          <section
            className="panel category-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-category-title"
          >
            <div className="category-modal-heading">
              <div>
                <p className="eyebrow">SHOP CATEGORY</p>
                <h2 id="add-category-title">Add a custom category</h2>
                <p>Choose a name and a unique 2-letter code initial for this shop.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close category dialog"
                onClick={() => setCategoryModalOpen(false)}
                disabled={savingCategory}
              >
                ×
              </button>
            </div>
            <form className="category-modal-form" onSubmit={saveCategory}>
              <label>
                Category Name
                <input
                  value={categoryName}
                  onChange={(event) => setCategoryName(event.target.value)}
                  placeholder="e.g. Jacket"
                  maxLength={60}
                  required
                />
              </label>
              <label>
                Code Initial (2 letters only)
                <input
                  value={categoryPrefix}
                  onChange={(event) => setCategoryPrefix(
                    event.target.value.replace(/[^a-z]/gi, '').toLowerCase().slice(0, 2),
                  )}
                  placeholder="e.g. ja"
                  maxLength={2}
                  inputMode="text"
                  autoCapitalize="none"
                  required
                  aria-describedby="category-prefix-help"
                />
                <small id="category-prefix-help">Use two English letters, such as ja.</small>
              </label>
              <div className="category-code-preview" aria-live="polite">
                {categoryName.trim() && /^[a-z]{2}$/.test(categoryPrefix)
                  ? `First item code preview: ${categoryPrefix}001`
                  : 'Enter a category name and 2-letter initial to preview its first item code.'}
              </div>
              {categoryError && <p className="form-error" role="alert">{categoryError}</p>}
              <div className="category-modal-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => setCategoryModalOpen(false)}
                  disabled={savingCategory}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="button button-primary"
                  disabled={savingCategory}
                >
                  {savingCategory ? 'Saving...' : 'Save category'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  )
}
