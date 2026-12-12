import type { Bill, BillLineItem, StockItem, Worker } from '../types'

function getBillNumberStart(bills: Bill[]) {
  return bills.reduce((highest, bill) => {
    const match = /^BILL-(\d+)$/.exec(bill.billNumber)
    return match ? Math.max(highest, Number(match[1])) : highest
  }, 1000) + 1
}

export function createSampleSalesHistory(
  existingBills: Bill[],
  stock: StockItem[],
  workers: Worker[],
): Bill[] {
  if (stock.length === 0) return []

  const now = new Date()
  const year = now.getFullYear()
  const month = now.getMonth()
  const schedule: Date[] = []

  const sampleHours = [
    Math.min(10, Math.max(0, now.getHours() - 3)),
    Math.min(13, Math.max(0, now.getHours() - 2)),
    Math.min(17, Math.max(0, now.getHours() - 1)),
  ]
  for (const hour of sampleHours) {
    schedule.push(new Date(year, month, now.getDate(), hour, Math.min(15, now.getMinutes())))
  }

  if (now.getDate() > 1) {
    schedule.push(new Date(year, month, 1, 11, 30))
    if (now.getDate() > 8) schedule.push(new Date(year, month, Math.min(7, now.getDate() - 1), 15, 5))
  }

  for (let monthIndex = 0; monthIndex < month; monthIndex += 1) {
    if (monthIndex === month - 1) {
      for (const day of [5, 14, 23]) {
        schedule.push(new Date(year, monthIndex, day, 10 + (day % 7), 20))
      }
    } else {
      schedule.push(new Date(year, monthIndex, 12, 12, 10))
    }
  }

  const startNumber = getBillNumberStart(existingBills)
  return schedule.map((createdAt, index) => {
    const firstItem = stock[index % stock.length]
    const quantity = (index % 3) + 1
    const worker = workers[index % workers.length]
    const lines: BillLineItem[] = [
      createLine(firstItem, quantity, worker?.id, worker?.name ?? 'Sales associate', index),
    ]

    if (index % 3 === 0 && stock.length > 1) {
      const secondItem = stock[(index + 1) % stock.length]
      const secondWorker = workers[(index + 1) % workers.length]
      lines.push(createLine(secondItem, 1, secondWorker?.id, secondWorker?.name ?? 'Sales associate', index + 1))
    }

    return {
      billNumber: `BILL-${startNumber + index}`,
      createdAt: createdAt.toISOString(),
      customerName: `Sample customer ${index + 1}`,
      items: lines,
      grandTotal: lines.reduce((total, item) => total + item.rowTotal, 0),
    }
  })
}

function createLine(item: StockItem, quantity: number, workerId: string | undefined, workerName: string, index: number): BillLineItem {
  const buyingPrice = item.buyingPrice
  const sellingPrice = Math.round((buyingPrice > 0 ? buyingPrice * (1.35 + (index % 4) * 0.1) : 1500) / 50) * 50
  return {
    code: item.code,
    name: item.name,
    category: item.category,
    quantity,
    sellingPrice,
    buyingPrice,
    workerId,
    workerName,
    rowTotal: quantity * sellingPrice,
  }
}
