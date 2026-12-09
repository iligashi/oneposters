import { expect, test, addToBag, failNextRpc, IDS, readDb, resetDb } from './helpers'

test.beforeEach(async ({ request, context }) => {
  await resetDb(request)
  await context.clearCookies()
})

async function checkout(page: import('@playwright/test').Page, delivery: 'Standard delivery' | 'Express delivery' = 'Standard delivery') {
  await page.goto('/checkout')
  await page.getByPlaceholder('you@example.com').fill('buyer@example.com')
  await page.getByPlaceholder('Your name').fill('Bea Buyer')
  await page.getByPlaceholder('Street and number').fill('Rruga 1')
  await page.getByLabel('City').fill('Prishtina')
  await page.getByLabel('Postcode').fill('10000')
  await page.getByRole('button', { name: /^Continue/ }).click()
  await page.getByRole('button', { name: new RegExp(delivery) }).click()
  await page.getByRole('button', { name: /^Continue/ }).click()
  await page.getByRole('button', { name: /Send order request/ }).click()
}

test('shop lists published products from the database and hides drafts', async ({ page }) => {
  await page.goto('/shop')
  await expect(page.getByText('Harbour Lights').first()).toBeVisible()
  await expect(page.getByText('Quiet Meadow').first()).toBeVisible()
  await expect(page.getByText('Unreleased Draft')).toHaveCount(0)
})

test('customer buys a poster in a chosen size and the server records the real price', async ({ page, request }) => {
  await addToBag(page, 'e2e-harbour-lights', '50×70')
  await checkout(page)

  await expect(page.getByText('Order request received')).toBeVisible()
  const confirmation = await page.getByText(/Request OP-[A-Z0-9]{10} is saved for €58\.90/).textContent()
  const orderNumber = confirmation!.match(/OP-[A-Z0-9]{10}/)![0]

  const db = await readDb(request)
  const order = db.orders.find((o) => o.order_number === orderNumber)
  expect(order).toMatchObject({ status: 'pending', payment_status: 'pending', subtotal_cents: 5400, shipping_cents: 490, discount_cents: 0, total_cents: 5890, currency: 'EUR' })
  expect(order.shipping_address).toMatchObject({ email: 'buyer@example.com', name: 'Bea Buyer', city: 'Prishtina' })
  expect(db.order_items.filter((i) => i.order_id === order.id)).toEqual([
    expect.objectContaining({ product_id: IDS.harbour, size_label: '50×70', unit_price_cents: 5400, quantity: 1 }),
  ])
  expect(db.customers.map((c) => c.email)).toEqual(['buyer@example.com'])

  // The bag is emptied after a successful order
  await page.goto('/checkout')
  await expect(page.getByText('Your bag is empty')).toBeVisible()
})

test('promo code is validated on the server and its use is counted', async ({ page, request }) => {
  await addToBag(page, 'e2e-harbour-lights', '50×70')
  await page.getByPlaceholder('Promo code').fill('E2E10')
  await page.getByRole('button', { name: 'Apply' }).click()
  await expect(page.getByText(/E2E10/).first()).toBeVisible()
  await checkout(page, 'Express delivery')

  await expect(page.getByText('Order request received')).toBeVisible()
  const db = await readDb(request)
  expect(db.orders[0]).toMatchObject({ subtotal_cents: 5400, discount_cents: 540, shipping_cents: 990, total_cents: 5850, discount_code: 'E2E10' })
  expect(db.discounts[0].used_count).toBe(1)
})

test('a failed order keeps the bag and tells the customer', async ({ page, request }) => {
  await addToBag(page, 'e2e-meadow')
  await failNextRpc(request, 'create_order')
  const dialog = page.waitForEvent('dialog')
  await checkout(page)
  const alert = await dialog
  expect(alert.message()).toBe('Could not create order request')
  await alert.dismiss()

  expect((await readDb(request)).orders).toHaveLength(0)
  await page.goto('/checkout')
  await expect(page.getByText('Quiet Meadow').first()).toBeVisible()
})

test.describe('orders API', () => {
  const body = (overrides: Record<string, unknown> = {}) => ({
    email: 'api@example.com', name: 'Api Buyer', address: 'Rruga 2', city: 'Prishtina', zip: '10000', delivery: 'standard',
    items: [{ productId: IDS.meadow, title: 'Quiet Meadow', price: 0.01, quantity: 2, size: 'A3' }],
    ...overrides,
  })

  test('ignores client prices and charges catalog prices', async ({ request }) => {
    const response = await request.post('/api/orders', { data: body({ subtotalCents: 2, totalCents: 2 }) })
    expect(response.status()).toBe(201)
    expect(await response.json()).toMatchObject({ subtotalCents: 8000, shippingCents: 0, totalCents: 8000 })
  })

  test('rejects drafts, unknown sizes and cross-origin requests', async ({ request }) => {
    const draft = await request.post('/api/orders', { data: body({ items: [{ productId: IDS.draft, quantity: 1, size: 'A3' }] }) })
    expect(draft.status()).toBe(400)
    const size = await request.post('/api/orders', { data: body({ items: [{ productId: IDS.meadow, quantity: 1, size: '1×1' }] }) })
    expect(size.status()).toBe(400)
    const crossOrigin = await request.post('/api/orders', { data: body(), headers: { Origin: 'https://evil.example' } })
    expect(crossOrigin.status()).toBe(403)
    expect((await readDb(request)).orders).toHaveLength(0)
  })

  test('limits order attempts per client', async ({ request }) => {
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) statuses.push((await request.post('/api/orders', { data: body() })).status())
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429])
  })
})
