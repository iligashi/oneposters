import { type APIRequestContext } from '@playwright/test'
import { expect, test, IDS, readDb, resetDb, signInAs } from './helpers'

test.beforeEach(async ({ request, context }) => {
  await resetDb(request)
  await context.clearCookies()
})

async function placeOrder(request: APIRequestContext) {
  const response = await request.post('/api/orders', {
    data: { email: 'admin-flow@example.com', name: 'Ada Flow', address: 'Rruga 3', city: 'Prizren', zip: '20000', delivery: 'standard', items: [{ productId: IDS.harbour, quantity: 1, size: 'A4' }] },
  })
  expect(response.status()).toBe(201)
  return (await response.json()).orderNumber as string
}

test.describe('access control', () => {
  test('signed-out visitors are sent to sign in', async ({ page }) => {
    await page.goto('/admin')
    await expect(page).toHaveURL(/\/auth\/login\?next=%2Fadmin|\/auth\/login\?next=\/admin/)
  })

  test('customers cannot open the admin', async ({ page, context }) => {
    await signInAs(context, 'customer')
    await page.goto('/admin')
    await expect(page).toHaveURL(/\/account/)
  })

  test('staff must finish two-factor authentication first', async ({ page, context }) => {
    await signInAs(context, 'managerWithoutMfa')
    await page.goto('/admin')
    await expect(page).toHaveURL(/\/admin\/mfa/)
    const api = await page.request.get('/api/admin/orders')
    expect(api.status()).toBe(403)
  })

  test('support staff cannot see or call owner and manager tools', async ({ page, context }) => {
    await signInAs(context, 'support')
    await page.goto('/admin')
    await expect(page.getByRole('button', { name: 'Orders' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Discounts' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Staff' })).toHaveCount(0)
    expect((await page.request.get('/api/admin/discounts')).status()).toBe(403)
    expect((await page.request.get('/api/admin/staff')).status()).toBe(403)
  })
})

test('owner fulfils an order: status, payment and tracking are saved and audited', async ({ page, context, request }) => {
  const orderNumber = await placeOrder(request)
  await signInAs(context, 'owner')
  await page.goto('/admin')
  await page.getByRole('button', { name: 'Orders' }).click()
  await page.getByRole('button', { name: new RegExp(orderNumber) }).click()

  const dialog = page.getByRole('dialog', { name: `Order ${orderNumber}` })
  await expect(dialog.getByText('Harbour Lights')).toBeVisible()
  await expect(dialog.getByText('Ada Flow')).toBeVisible()
  await dialog.getByLabel('Order status').selectOption('shipped')
  await dialog.getByLabel('Payment status').selectOption('paid')
  await dialog.getByLabel('Tracking number').fill('TRACK-123')
  await dialog.getByRole('button', { name: 'Save order' }).click()
  await expect(page.getByRole('status')).toContainText('Order updated.')

  const db = await readDb(request)
  expect(db.orders[0]).toMatchObject({ status: 'shipped', payment_status: 'paid', tracking_number: 'TRACK-123' })
  expect(db.audit_log).toEqual(expect.arrayContaining([expect.objectContaining({ actor_id: IDS.owner, entity_type: 'orders', entity_id: db.orders[0].id })]))
})

test('owner creates a promo code that customers can then use', async ({ page, context, request }) => {
  await signInAs(context, 'owner')
  await page.goto('/admin')
  await page.getByRole('button', { name: 'Discounts' }).click()
  await page.getByRole('button', { name: 'New code' }).click()
  const dialog = page.getByRole('dialog', { name: 'New promo code' })
  await dialog.getByLabel('Code').fill('spring-25')
  await dialog.getByLabel('Percent off').fill('25')
  await dialog.getByLabel('Usage limit (optional)').fill('3')
  await dialog.getByRole('button', { name: 'Save code' }).click()
  await expect(page.getByText('SPRING-25')).toBeVisible()

  const created = (await readDb(request)).discounts.find((d) => d.code === 'SPRING-25')
  expect(created).toMatchObject({ type: 'percent', value: 25, usage_limit: 3, active: true })

  const promo = await request.post('/api/promo', { data: { code: 'spring-25', subtotalCents: 4000 } })
  expect(promo.ok()).toBe(true)
})

test('admin API rejects cross-origin writes even with a valid staff session', async ({ page, context }) => {
  await signInAs(context, 'owner')
  await page.goto('/admin')
  const response = await page.request.post('/api/admin/discounts', {
    data: { code: 'EVIL', type: 'percent', value: 90 }, headers: { Origin: 'https://evil.example' },
  })
  expect(response.status()).toBe(403)
})
