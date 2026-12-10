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

  it('is written only by the database, in the same transaction as the change', async () => {
    // Nobody can write or forge entries directly any more
    await expect(as(db, user('support'), (tx) => tx.query(
      `insert into public.audit_log (actor_id, action, entity_type) values ($1, 'order.viewed', 'order')`, [ids.support])))
      .rejects.toThrow(/permission denied/)
    await expect(as(db, user('owner'), (tx) => tx.query(`delete from public.audit_log`)))
      .rejects.toThrow(/permission denied/)
    await expect(as(db, user('owner'), (tx) => tx.query(`update public.audit_log set action = 'x'`)))
      .rejects.toThrow(/permission denied/)

    // A staff change records who made it, with before and after
    await as(db, user('manager'), (tx) => tx.query(`update public.orders set tracking_number = 'TRK-1' where id = $1`, [orderId]))
    const entries = await rows<{ actor_id: string; action: string; entity_type: string; before: { tracking_number: string | null }; after: { tracking_number: string } }>(db,
      `select actor_id, action, entity_type, before, after from public.audit_log where entity_id = $1 and action = 'update' and after ->> 'tracking_number' = 'TRK-1'`, [orderId])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actor_id: ids.manager, entity_type: 'orders', before: { tracking_number: null }, after: { tracking_number: 'TRK-1' } })

    // A change that rolls back leaves no entry behind
    const before = await rows<{ n: number }>(db, `select count(*)::int n from public.audit_log`)
    await expect(as(db, user('manager'), async (tx) => {
      await tx.query(`update public.orders set notes = 'rolled back' where id = $1`, [orderId])
      throw new Error('request failed after the write')
    })).rejects.toThrow(/request failed/)
    const after = await rows<{ n: number }>(db, `select count(*)::int n from public.audit_log`)
    expect(after[0].n).toBe(before[0].n)
  })

  it('records catalog edits, including site content keyed by text', async () => {
    await as(db, user('manager'), (tx) => tx.query(`insert into public.site_content (key, value) values ('hero', '{"title":"Hi"}')`))
    const entry = await rows<{ actor_id: string; entity_id: string | null; after: { key: string } }>(db,
      `select actor_id, entity_id, after from public.audit_log where entity_type = 'site_content' order by created_at desc limit 1`)
    expect(entry[0]).toMatchObject({ actor_id: ids.manager, entity_id: null, after: { key: 'hero' } })
  })
})

describe('customers', () => {
  it('have one record per email, however it is typed', async () => {
    await expect(as(db, service, (tx) => tx.query(`insert into public.customers (email) values ('  Customer@Example.TEST ')`)))
      .rejects.toThrow(/customers_email_key/)
    const stored = await as(db, service, async (tx) => (await rows<{ email: string }>(tx,
      `insert into public.customers (email) values ('  Fresh@Example.TEST ') returning email`))[0].email)
    expect(stored).toBe('fresh@example.test')
  })

  it('returning customers do not fill the audit log with no-op updates', async () => {
    const count = async () => (await rows<{ n: number }>(db, `select count(*)::int n from public.audit_log where entity_type = 'customers'`))[0].n
    const before = await count()
    await as(db, service, (tx) => tx.query(`insert into public.customers (email, name) values ('fresh@example.test', 'Fresh')
      on conflict (email) do update set name = coalesce(nullif(btrim(public.customers.name), ''), excluded.name)`))
    expect(await count()).toBe(before + 1) // the name was filled in
    await as(db, service, (tx) => tx.query(`insert into public.customers (email, name) values ('fresh@example.test', 'Other')
      on conflict (email) do update set name = coalesce(nullif(btrim(public.customers.name), ''), excluded.name)`))
    expect(await count()).toBe(before + 1) // nothing changed, nothing logged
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

describe('record_payment() (Stripe webhook, service role only)', () => {
  let paidOrder: string
  const record = (args: { order: string; session?: string; outcome: string; amount?: number | null; currency?: string | null; intent?: string }) =>
    as(db, service, async (tx) => (await rows<{ r: string }>(tx,
      `select public.record_payment($1, $2, $3, $4, $5, $6) r`,
      [args.order, args.session ?? 'cs_test_1', args.outcome, args.intent ?? 'pi_1', args.amount ?? null, args.currency ?? null]))[0].r)

  beforeAll(async () => {
    const order = await rows<{ id: string }>(db, `insert into public.orders (total_cents, currency, payment_status, stripe_checkout_session_id)
      values (3690, 'EUR', 'pending', 'cs_test_1') returning id`)
    paidOrder = order[0].id
  })

  it('cannot be called with the public key or a user session', async () => {
    await expect(as(db, anon, (tx) => tx.query(`select public.record_payment($1, 'cs_test_1', 'paid')`, [paidOrder])))
      .rejects.toThrow(/permission denied/)
    await expect(as(db, user('owner'), (tx) => tx.query(`select public.record_payment($1, 'cs_test_1', 'paid')`, [paidOrder])))
      .rejects.toThrow(/permission denied/)
  })

  it('refuses a session or amount that does not match the order', async () => {
    expect(await record({ order: paidOrder, session: 'cs_other', outcome: 'paid', amount: 3690, currency: 'eur' })).toBe('session_mismatch')
    expect(await record({ order: paidOrder, outcome: 'paid', amount: 100, currency: 'eur' })).toBe('amount_mismatch')
    expect(await record({ order: paidOrder, outcome: 'paid', amount: 3690, currency: 'usd' })).toBe('amount_mismatch')
  })

  it('marks the order paid once, however often Stripe retries', async () => {
    expect(await record({ order: paidOrder, outcome: 'paid', amount: 3690, currency: 'eur' })).toBe('paid')
    expect(await record({ order: paidOrder, outcome: 'paid', amount: 3690, currency: 'eur' })).toBe('duplicate')
    const order = await rows<{ status: string; payment_status: string; stripe_payment_intent_id: string }>(db,
      `select status, payment_status, stripe_payment_intent_id from public.orders where id = $1`, [paidOrder])
    expect(order[0]).toEqual({ status: 'paid', payment_status: 'paid', stripe_payment_intent_id: 'pi_1' })
    const payments = await rows<{ n: number }>(db, `select count(*)::int n from public.payments where order_id = $1`, [paidOrder])
    expect(payments[0].n).toBe(1)
  })

  it('never lets a late "expired" event undo a payment', async () => {
    expect(await record({ order: paidOrder, outcome: 'failed' })).toBe('already_paid')
  })

  it('records a full refund', async () => {
    expect(await record({ order: paidOrder, outcome: 'refunded' })).toBe('refunded')
    const order = await rows<{ status: string; payment_status: string }>(db, `select status, payment_status from public.orders where id = $1`, [paidOrder])
    expect(order[0]).toEqual({ status: 'refunded', payment_status: 'refunded' })
  })

  it('marks an abandoned checkout failed', async () => {
    const order = await rows<{ id: string }>(db, `insert into public.orders (total_cents, stripe_checkout_session_id) values (500, 'cs_test_1') returning id`)
    expect(await record({ order: order[0].id, outcome: 'failed' })).toBe('failed')
    expect(await record({ order: '30000000-0000-4000-8000-000000000009', outcome: 'failed' })).toBe('unknown_order')
  })
})

describe('Stripe events arriving out of order', () => {
  let n = 0
  const newOrder = async (discount: string | null = null) => {
    const session = `cs_ooo_${++n}`
    const order = await rows<{ id: string }>(db, `insert into public.orders (total_cents, currency, payment_status, stripe_checkout_session_id, discount_id, discount_code)
      values (3690, 'EUR', 'pending', $1, $2, $3) returning id`, [session, discount, discount ? 'PROMO' : null])
    return { id: order[0].id, session }
  }
  const record = (order: { id: string; session: string }, outcome: string, intent = `pi_${order.session}`) =>
    as(db, service, async (tx) => (await rows<{ r: string }>(tx, `select public.record_payment($1, $2, $3, $4, $5, $6) r`,
      [order.id, order.session, outcome, intent, outcome === 'paid' ? 3690 : null, outcome === 'paid' ? 'eur' : null]))[0].r)
  const state = async (id: string) => (await rows<{ status: string; payment_status: string }>(db,
    `select status, payment_status from public.orders where id = $1`, [id]))[0]

  it('records a refund that arrives before the payment, and the late payment does not undo it', async () => {
    const order = await newOrder()
    expect(await record(order, 'refunded')).toBe('refunded')
    expect(await record(order, 'paid')).toBe('already_refunded')
    expect(await state(order.id)).toEqual({ status: 'refunded', payment_status: 'refunded' })
    const payments = await rows<{ status: string }>(db, `select status from public.payments where order_id = $1`, [order.id])
    expect(payments).toEqual([{ status: 'refunded' }])
    expect(await record(order, 'refunded')).toBe('duplicate')
  })

  it('never lets an expired session undo a refund', async () => {
    const order = await newOrder()
    await record(order, 'paid')
    await record(order, 'refunded')
    expect(await record(order, 'failed')).toBe('already_paid')
    expect((await state(order.id)).payment_status).toBe('refunded')
  })

  it('needs a session id to match', async () => {
    const order = await rows<{ id: string }>(db, `insert into public.orders (total_cents, payment_status) values (500, 'pending') returning id`)
    const result = await as(db, service, async (tx) => (await rows<{ r: string }>(tx,
      `select public.record_payment($1, null, 'failed') r`, [order[0].id]))[0].r)
    expect(result).toBe('session_mismatch')
  })
})

describe('promo code reservations', () => {
  let promo: string
  const used = async () => (await rows<{ used_count: number }>(db, `select used_count from public.discounts where id = $1`, [promo]))[0].used_count
  const place = async () => {
    const r = await as(db, service, (tx) => tx.query<{ r: { order_id: string } }>(`select public.create_order($1, $2, $3, '[]', $4) r`, [
      JSON.stringify({ email: 'promo@example.test' }),
      JSON.stringify({ order_number: `OP-P${Math.random().toString(36).slice(2, 9).toUpperCase()}`, status: 'pending', payment_status: 'pending', subtotal_cents: 3200, shipping_cents: 0, tax_cents: 0, total_cents: 2880, discount_cents: 320, currency: 'EUR', discount_code: 'LIMITED' }),
      JSON.stringify([{ product_id: '10000000-0000-4000-8000-000000000001', title_snapshot: 'Harbour', size_label: 'A4', unit_price_cents: 3200, quantity: 1 }]),
      promo]))
    const id = r.rows[0].r.order_id
    await db.query(`update public.orders set stripe_checkout_session_id = $1 where id = $2`, [`cs_promo_${id}`, id])
    return id
  }
  const record = (id: string, outcome: string) => as(db, service, async (tx) => (await rows<{ r: string }>(tx,
    `select public.record_payment($1, $2, $3, $4, $5, $6) r`, [id, `cs_promo_${id}`, outcome, `pi_${id}`, outcome === 'paid' ? 2880 : null, outcome === 'paid' ? 'eur' : null]))[0].r)

  beforeAll(async () => {
    promo = (await rows<{ id: string }>(db, `insert into public.discounts (code, type, value, usage_limit) values ('LIMITED', 'percent', 10, 1) returning id`))[0].id
  })

  it('are released once when the checkout expires, so the code can be used again', async () => {
    const first = await place()
    expect(await used()).toBe(1)
    expect(await record(first, 'failed')).toBe('failed')
    expect(await used()).toBe(0)
    expect(await record(first, 'failed')).toBe('duplicate')
    expect(await used()).toBe(0)
    await place() // the single use is available again
    expect(await used()).toBe(1)
  })

  it('are released when card payment cannot start (abandon_order)', async () => {
    const order = (await rows<{ id: string }>(db, `select id from public.orders where discount_id = $1 and payment_status = 'pending'`, [promo]))[0].id
    expect(await as(db, service, async (tx) => (await rows<{ r: string }>(tx, `select public.abandon_order($1) r`, [order]))[0].r)).toBe('abandoned')
    expect(await used()).toBe(0)
    expect(await as(db, service, async (tx) => (await rows<{ r: string }>(tx, `select public.abandon_order($1) r`, [order]))[0].r)).toBe('not_pending')
    await expect(as(db, user('owner'), (tx) => tx.query(`select public.abandon_order($1)`, [order]))).rejects.toThrow(/permission denied/)
  })

  it('are taken again if a released order is paid after all', async () => {
    const order = await place()
    await record(order, 'failed')
    expect(await used()).toBe(0)
    expect(await record(order, 'paid')).toBe('paid')
    expect(await used()).toBe(1)
  })
})
