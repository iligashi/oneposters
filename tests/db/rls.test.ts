import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, it } from 'vitest'
import { as, freshDatabase, rows, type Session } from './harness'

// Row-level security, grants and database functions, exercised against the schema the
// migrations build. Each session is what PostgREST would run a request as.

const ids = {
  owner: '00000000-0000-4000-8000-000000000001',
  manager: '00000000-0000-4000-8000-000000000002',
  support: '00000000-0000-4000-8000-000000000003',
  customer: '00000000-0000-4000-8000-000000000004',
}

const anon: Session = { role: 'anon' }
const service: Session = { role: 'service_role' }
const user = (who: keyof typeof ids, aal: 'aal1' | 'aal2' = 'aal2'): Session =>
  ({ role: 'authenticated', sub: ids[who], aal })

let db: PGlite
let orderId: string
let discountId: string

beforeAll(async () => {
  db = await freshDatabase()
  // Seeded as the database owner, like the SQL editor (no end-user JWT).
  for (const [who, id] of Object.entries(ids))
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [id, `${who}@example.test`])
  for (const who of ['owner', 'manager', 'support'] as const)
    await db.query(`update public.profiles set role = $1 where id = $2`, [who, ids[who]])

  await db.exec(`
    insert into public.products (id, title, slug, status) values
      ('10000000-0000-4000-8000-000000000001', 'Harbour', 'harbour', 'published'),
      ('10000000-0000-4000-8000-000000000002', 'Secret', 'secret', 'draft');
    insert into public.product_sizes (product_id, label, width_cm, height_cm, price_cents) values
      ('10000000-0000-4000-8000-000000000001', 'A4', 21, 29.7, 3200),
      ('10000000-0000-4000-8000-000000000002', 'A4', 21, 29.7, 3200);
  `)
  const customer = await rows<{ id: string }>(db,
    `insert into public.customers (email, profile_id) values ('customer@example.test', $1) returning id`, [ids.customer])
  await db.query(`insert into public.addresses (customer_id, line1, city, postal_code, country)
    values ($1, '1 Quay', 'Prishtina', '10000', 'XK')`, [customer[0].id])
  const order = await rows<{ id: string }>(db,
    `insert into public.orders (customer_id, total_cents) values ($1, 3200) returning id`, [customer[0].id])
  orderId = order[0].id
  await db.query(`insert into public.payments (order_id, amount_cents, status) values ($1, 3200, 'pending')`, [orderId])
  const discount = await rows<{ id: string }>(db,
    `insert into public.discounts (code, type, value, usage_limit) values ('ONCE', 'percent', 10, 1) returning id`)
  discountId = discount[0].id
}, 60_000)

const count = (session: Session, table: string) =>
  as(db, session, async (tx) => (await rows<{ n: number }>(tx, `select count(*)::int n from public.${table}`))[0].n)

describe('anonymous visitors (the public anon key)', () => {
  it('see only published products and their sizes', async () => {
    expect(await count(anon, 'products')).toBe(1)
    expect(await count(anon, 'product_sizes')).toBe(1)
  })

  it.each(['customers', 'orders', 'order_items', 'addresses', 'payments', 'discounts', 'audit_log', 'profiles', 'studio_designs'])(
    'cannot read %s', async (table) => {
      expect(await count(anon, table)).toBe(0)
    })

  it('cannot write orders or the catalog', async () => {
    await expect(as(db, anon, (tx) => tx.query(`insert into public.orders (total_cents) values (1)`)))
      .rejects.toThrow(/row-level security/)
    const updated = await as(db, anon, (tx) => tx.query(`update public.products set title = 'x'`))
    expect(updated.affectedRows).toBe(0)
  })

  it.each([
    [`select public.create_order('{}', '{}', '[]', '[]', null)`],
    [`select * from public.rate_limit_hit('k', 1, 60)`],
    [`select public.ops_summary(7)`],
  ])('cannot call %s', async (sql) => {
    await expect(as(db, anon, (tx) => tx.query(sql))).rejects.toThrow(/permission denied/)
  })

  it('cannot reach the rate limit or event tables', async () => {
    await expect(count(anon, 'rate_limits')).rejects.toThrow(/permission denied/)
    await expect(count(anon, 'ops_events')).rejects.toThrow(/permission denied/)
  })
})

describe('staff without two-factor (aal1)', () => {
  it.each(['orders', 'customers', 'audit_log', 'discounts'])('cannot read %s', async (table) => {
    expect(await count(user('owner', 'aal1'), table)).toBe(0)
  })

  it('cannot read addresses or payments (fixed in 20261210120000)', async () => {
    expect(await count(user('owner', 'aal1'), 'addresses')).toBe(0)
    expect(await count(user('owner', 'aal1'), 'payments')).toBe(0)
    expect(await count(user('support', 'aal1'), 'addresses')).toBe(0)
  })

  it('see draft products only as the public does', async () => {
    expect(await count(user('manager', 'aal1'), 'products')).toBe(1)
  })
})

describe('staff with two-factor (aal2)', () => {
  it('support reads orders, addresses and drafts but cannot change them', async () => {
    expect(await count(user('support'), 'orders')).toBe(1)
    expect(await count(user('support'), 'addresses')).toBe(1)
    expect(await count(user('support'), 'products')).toBe(2)
    const updated = await as(db, user('support'), (tx) =>
      tx.query(`update public.orders set status = 'shipped' where id = $1`, [orderId]))
    expect(updated.affectedRows).toBe(0)
  })

  it('a manager can fulfil an order', async () => {
    const updated = await as(db, user('manager'), (tx) =>
      tx.query(`update public.orders set status = 'printing' where id = $1`, [orderId]))
    expect(updated.affectedRows).toBe(1)
  })

  it('only an owner sees payments', async () => {
    expect(await count(user('manager'), 'payments')).toBe(0)
    expect(await count(user('owner'), 'payments')).toBe(1)
  })
})

describe('customers', () => {
  it('see their own profile and addresses only (addresses fixed in 20261210120000)', async () => {
    expect(await count(user('customer', 'aal1'), 'profiles')).toBe(1)
    expect(await count(user('customer', 'aal1'), 'addresses')).toBe(1)
    expect(await count(user('customer', 'aal1'), 'orders')).toBe(0)
    expect(await count(user('customer', 'aal1'), 'customers')).toBe(0)
  })

  it('cannot add an address to someone else’s customer record', async () => {
    const other = await rows<{ id: string }>(db, `insert into public.customers (email) values ('other@example.test') returning id`)
    await expect(as(db, user('customer', 'aal1'), (tx) => tx.query(
      `insert into public.addresses (customer_id, line1, city, postal_code, country) values ($1, 'x', 'x', 'x', 'XK')`, [other[0].id])))
      .rejects.toThrow(/row-level security/)
  })

  it('cannot promote themselves', async () => {
    await expect(as(db, user('customer', 'aal1'), (tx) =>
      tx.query(`update public.profiles set role = 'owner' where id = $1`, [ids.customer])))
      .rejects.toThrow(/Only an owner can change roles/)
  })

  it('a staff role without two-factor cannot promote anyone', async () => {
    await expect(as(db, user('owner', 'aal1'), (tx) =>
      tx.query(`update public.profiles set role = 'manager' where id = $1`, [ids.support])))
      .resolves.toMatchObject({ affectedRows: 0 })
  })
})

describe('roles and the audit log', () => {
  it('an owner can change another user’s role but not their own', async () => {
    await as(db, user('owner'), (tx) =>
      tx.query(`update public.profiles set role = 'manager' where id = $1`, [ids.support]))
    await db.query(`update public.profiles set role = 'support' where id = $1`, [ids.support])
    await expect(as(db, user('owner'), (tx) =>
      tx.query(`update public.profiles set role = 'manager' where id = $1`, [ids.owner])))
      .rejects.toThrow(/cannot change their own role/)
  })

  it('is append-only and entries carry the real actor', async () => {
    await as(db, user('support'), (tx) => tx.query(
      `insert into public.audit_log (actor_id, action, entity_type) values ($1, 'order.viewed', 'order')`, [ids.support]))
    await expect(as(db, user('support'), (tx) => tx.query(
      `insert into public.audit_log (actor_id, action, entity_type) values ($1, 'order.viewed', 'order')`, [ids.owner])))
      .rejects.toThrow(/row-level security/)
    await expect(as(db, user('owner'), (tx) => tx.query(`delete from public.audit_log`)))
      .rejects.toThrow(/permission denied/)
    await expect(as(db, user('owner'), (tx) => tx.query(`update public.audit_log set action = 'x'`)))
      .rejects.toThrow(/permission denied/)
  })
})

describe('create_order() (service role only)', () => {
  const order = () => ({ order_number: `OP-${Math.random().toString(36).slice(2, 10).toUpperCase()}`, status: 'pending', payment_status: 'pending', subtotal_cents: 3200, shipping_cents: 0, discount_cents: 0, tax_cents: 0, total_cents: 3200, currency: 'EUR' })
  const items = [{ product_id: '10000000-0000-4000-8000-000000000001', title_snapshot: 'Harbour', size_label: 'A4', unit_price_cents: 3200, quantity: 1 }]
  const place = (email: string, discount: string | null = null) => as(db, service, (tx) => tx.query<{ r: { order_number: string } }>(
    `select public.create_order($1, $2, $3, '[]', $4) r`,
    [{ email, name: 'Ada' }, order(), items, discount].map((v) => (v === null || typeof v === 'string' ? v : JSON.stringify(v)))))

  it('writes the customer, order and items in one call, reusing customers by email', async () => {
    const first = await place('New@Example.test')
    expect(first.rows[0].r.order_number).toMatch(/^OP-/)
    await place('new@example.test')
    const customers = await rows<{ n: number }>(db, `select count(*)::int n from public.customers where lower(email) = 'new@example.test'`)
    expect(customers[0].n).toBe(1)
  })

  it('enforces discount usage limits', async () => {
    await place('once@example.test', discountId)
    await expect(place('twice@example.test', discountId)).rejects.toThrow(/discount_exhausted/)
    const used = await rows<{ used_count: number }>(db, `select used_count from public.discounts where id = $1`, [discountId])
    expect(used[0].used_count).toBe(1)
  })

  it('rejects payment statuses the enum does not have', async () => {
    await expect(as(db, service, (tx) => tx.query(`select public.create_order($1, $2, $3, '[]', null)`,
      [JSON.stringify({ email: 'x@example.test' }), JSON.stringify({ ...order(), payment_status: 'bogus' }), JSON.stringify(items)])))
      .rejects.toThrow(/invalid input value for enum payment_status/)
  })
})

describe('shared rate limits and monitoring', () => {
  it('rate_limit_hit counts across calls', async () => {
    const hit = () => as(db, service, async (tx) =>
      (await rows<{ allowed: boolean }>(tx, `select * from public.rate_limit_hit('orders:203.0.113.9', 2, 600)`))[0].allowed)
    expect([await hit(), await hit(), await hit()]).toEqual([true, true, false])
  })

  it('ops_summary is for staff with two-factor only', async () => {
    await expect(as(db, user('customer', 'aal1'), (tx) => tx.query(`select public.ops_summary(7)`)))
      .rejects.toThrow(/forbidden/)
    await expect(as(db, user('support', 'aal1'), (tx) => tx.query(`select public.ops_summary(7)`)))
      .rejects.toThrow(/forbidden/)
    const summary = await as(db, user('support'), (tx) => tx.query<{ s: { funnel: unknown } }>(`select public.ops_summary(7) s`))
    expect(summary.rows[0].s.funnel).toBeDefined()
  })

  it('signed-in users cannot write events directly', async () => {
    await expect(as(db, user('owner'), (tx) => tx.query(`insert into public.ops_events (name) values ('order.created')`)))
      .rejects.toThrow(/permission denied/)
  })
})
