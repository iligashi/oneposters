/**
 * In-memory stand-in for Supabase used by the end-to-end tests.
 *
 * It implements the small part of the PostgREST and GoTrue HTTP APIs this app
 * uses (filters, embedded relations, single/maybeSingle, count, insert,
 * upsert, update, delete, the create_order and rate_limit_hit RPCs, and
 * /auth/v1/user), so the real Next.js pages and route handlers run unchanged
 * without touching a real database. Like the audit triggers in the real schema,
 * writes to audited tables append to audit_log with the caller as actor.
 *
 * Control endpoints for tests:
 *   POST /__reset   reseed every table
 *   GET  /__db      dump every table (for assertions)
 *   POST /__fail    { rpc: 'create_order' } makes that RPC fail once
 */
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { seed, SESSIONS } from './fixtures.mjs'

const PORT = Number(process.env.FAKE_SUPABASE_PORT || 54399)
const ORDER_STATUSES = ['pending', 'paid', 'printing', 'shipped', 'delivered', 'cancelled', 'refunded']
const PAYMENT_STATUSES = ['pending', 'paid', 'refunded', 'failed']

let db = seed()

// Mirrors the audit_changes triggers (supabase/migrations/20261212120000_payments_promos_audit.sql)
const AUDITED = { products: 'products', product_sizes: 'product_sizes', product_images: 'product_images', frame_options: 'frame_options',
  paper_options: 'paper_options', categories: 'categories', discounts: 'discounts', posts: 'posts', social_posts: 'social_posts',
  site_content: 'site_content', studio_designs: 'designs', customers: 'customers', orders: 'orders', profiles: 'staff' }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function actorOf(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer /, '')
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub ?? null } catch { return null }
}

function audit(req, table, action, before, after) {
  if (!AUDITED[table]) return
  const row = after ?? before
  db.audit_log.push({ id: randomUUID(), actor_id: actorOf(req), action, entity_type: AUDITED[table], entity_id: UUID.test(String(row.id)) ? row.id : null,
    before: before ?? null, after: after ?? null, created_at: new Date().toISOString() })
}
const failNext = new Set()

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,HEAD,OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Range',
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...cors, ...headers })
  res.end(body === undefined ? '' : JSON.stringify(body))
}

function pgError(res, status, code, message) {
  send(res, status, { code, message, details: null, hint: null })
}

const singular = (name) => (name.endsWith('ies') ? name.slice(0, -3) + 'y' : name.replace(/s$/, ''))

/** Splits "a, b(c, d), e" on top-level commas. */
function splitTop(select) {
  const parts = []
  let depth = 0, current = ''
  for (const ch of select) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

function project(table, row, select) {
  if (!select || select === '*') return { ...row }
  const out = {}
  for (const part of splitTop(select)) {
    const rel = part.match(/^([a-z_]+)(?:!inner)?\((.*)\)$/s)
    if (!rel) {
      if (part === '*') Object.assign(out, row)
      else out[part] = row[part]
      continue
    }
    const [, name, inner] = rel
    const fk = `${singular(table)}_id`
    if (db[name]?.some((child) => fk in child)) {
      out[name] = db[name].filter((child) => child[fk] === row.id).map((child) => project(name, child, inner))
    } else {
      const parent = db[name]?.find((p) => p.id === row[`${singular(name)}_id`])
      out[name] = parent ? project(name, parent, inner) : null
    }
  }
  return out
}

function matches(row, key, expr) {
  const [op, ...rest] = expr.split('.')
  const value = rest.join('.')
  const actual = row[key]
  switch (op) {
    case 'eq': return String(actual) === value
    case 'neq': return String(actual) !== value
    case 'in': return value.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, '')).includes(String(actual))
    case 'is': return value === 'null' ? actual == null : String(actual) === value
    case 'gte': return actual >= value
    case 'lte': return actual <= value
    default: return true
  }
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])

function filterRows(table, params) {
  let rows = db[table].filter((row) => [...params].every(([key, expr]) => RESERVED.has(key) || matches(row, key, expr)))
  const order = params.get('order')
  if (order) {
    const [col, dir] = order.split(',')[0].split('.')
    rows = [...rows].sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (dir === 'desc' ? -1 : 1))
  }
  return rows
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : null
}

function withDefaults(table, row) {
  const now = new Date().toISOString()
  return { id: row.id ?? randomUUID(), created_at: now, ...(table === 'orders' || table === 'products' ? { updated_at: now } : {}), ...row }
}

function respondRows(req, res, table, rows, params, total = rows.length) {
  const wantsObject = (req.headers.accept || '').includes('vnd.pgrst.object')
  const offset = Number(params.get('offset') || 0)
  const limit = params.has('limit') ? Number(params.get('limit')) : rows.length
  const page = rows.slice(offset, offset + limit).map((row) => project(table, row, params.get('select')))
  const headers = { 'Content-Range': `${page.length ? `${offset}-${offset + page.length - 1}` : '*'}/${total}` }
  if (req.method === 'HEAD') return send(res, 200, undefined, headers)
  if (wantsObject) {
    if (page.length !== 1) return pgError(res, 406, 'PGRST116', `JSON object requested, ${page.length} rows returned`)
    return send(res, 200, page[0], headers)
  }
  return send(res, 200, page, headers)
}

function createOrder({ p_customer, p_order, p_items, p_designs, p_discount_id }) {
  if (!ORDER_STATUSES.includes(p_order.status)) throw Object.assign(new Error(`invalid input value for enum order_status: "${p_order.status}"`), { code: '22P02' })
  if (!PAYMENT_STATUSES.includes(p_order.payment_status)) throw Object.assign(new Error(`invalid input value for enum payment_status: "${p_order.payment_status}"`), { code: '22P02' })
  let customer = db.customers.find((c) => c.email === p_customer.email)
  if (!customer) { customer = withDefaults('customers', { ...p_customer }); db.customers.push(customer) }
  if (p_discount_id) {
    const discount = db.discounts.find((d) => String(d.id) === p_discount_id)
    if (discount?.usage_limit != null && discount.used_count >= discount.usage_limit) throw new Error('discount_exhausted')
    if (discount) discount.used_count = (discount.used_count ?? 0) + 1
  }
  const order = withDefaults('orders', { ...p_order, customer_id: customer.id, tracking_number: null, notes: null })
  db.orders.push(order)
  for (const item of p_items) db.order_items.push(withDefaults('order_items', { ...item, order_id: order.id }))
  for (const design of p_designs ?? []) db.studio_designs.push(withDefaults('studio_designs', { ...design, order_id: order.id, customer_id: customer.id, status: 'received' }))
  return { order_id: order.id, order_number: order.order_number }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return send(res, 204)
    const url = new URL(req.url, `http://${req.headers.host}`)
    const params = url.searchParams

    if (url.pathname === '/__reset') { db = seed(); failNext.clear(); return send(res, 200, { ok: true }) }
    if (url.pathname === '/__db') return send(res, 200, db)
    if (url.pathname === '/__fail') { failNext.add((await readBody(req)).rpc); return send(res, 200, { ok: true }) }

    if (url.pathname.startsWith('/auth/v1/')) {
      const token = (req.headers.authorization || '').replace(/^Bearer /, '')
      const session = Object.values(SESSIONS).find((s) => s.access_token === token)
      if (url.pathname === '/auth/v1/user') return session ? send(res, 200, session.user) : send(res, 401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' })
      if (url.pathname === '/auth/v1/logout') return send(res, 204)
      return send(res, 404, { msg: 'not implemented in fake' })
    }

    const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/)
    if (rpc) {
      const body = (await readBody(req)) ?? {}
      if (failNext.delete(rpc[1])) return pgError(res, 500, 'XX000', `${rpc[1]} failed (injected by test)`)
      if (rpc[1] === 'rate_limit_hit') return send(res, 200, [{ allowed: true, remaining: 99, retry_after_seconds: 0 }])
      if (rpc[1] === 'create_order') {
        try { return send(res, 200, createOrder(body)) } catch (error) { return pgError(res, 400, error.code || 'P0001', error.message) }
      }
      return pgError(res, 404, 'PGRST202', `Unknown function ${rpc[1]}`)
    }

    const table = url.pathname.match(/^\/rest\/v1\/([a-z_]+)$/)?.[1]
    if (!table || !db[table]) return pgError(res, 404, 'PGRST205', `Could not find the table 'public.${table}'`)

    if (req.method === 'GET' || req.method === 'HEAD') {
      const rows = filterRows(table, params)
      return respondRows(req, res, table, rows, params)
    }

    if (req.method === 'POST') {
      const body = await readBody(req)
      const input = Array.isArray(body) ? body : [body]
      const upsertKey = (req.headers.prefer || '').includes('merge-duplicates') ? params.get('on_conflict') || 'id' : null
      const written = input.map((row) => {
        const existing = upsertKey && db[table].find((r) => r[upsertKey] === row[upsertKey])
        if (existing) {
          const before = { ...existing }
          Object.assign(existing, row)
          audit(req, table, 'update', before, { ...existing })
          return existing
        }
        const created = withDefaults(table, row)
        db[table].push(created)
        audit(req, table, 'insert', null, { ...created })
        return created
      })
      return respondRows(req, res, table, written, new URLSearchParams({ select: params.get('select') || '*' }))
    }

    if (req.method === 'PATCH') {
      const body = await readBody(req)
      const rows = filterRows(table, params)
      for (const row of rows) {
        const before = { ...row }
        Object.assign(row, body, row.updated_at ? { updated_at: new Date().toISOString() } : {})
        audit(req, table, 'update', before, { ...row })
      }
      return respondRows(req, res, table, rows, new URLSearchParams({ select: params.get('select') || '*' }))
    }

    if (req.method === 'DELETE') {
      const doomed = filterRows(table, params)
      db[table] = db[table].filter((row) => !doomed.includes(row))
      for (const row of doomed) audit(req, table, 'delete', { ...row }, null)
      if (!(req.headers.prefer || '').includes('return=representation')) return send(res, 204)
      return respondRows(req, res, table, doomed, new URLSearchParams({ select: params.get('select') || '*' }))
    }

    return send(res, 405, { message: 'method not allowed' })
  } catch (error) {
    console.error('[fake-supabase]', error)
    return pgError(res, 500, 'XX000', String(error?.message || error))
  }
})

server.listen(PORT, '127.0.0.1', () => console.log(`[fake-supabase] listening on http://127.0.0.1:${PORT}`))
