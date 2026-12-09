import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ getUser: vi.fn(), head: vi.fn(), rpc: vi.fn() }))

vi.mock('next/server', async (importOriginal) => ({ ...(await importOriginal<object>()), after: (fn: () => unknown) => { void fn } }))
vi.mock('@vercel/blob', () => ({ head: mocks.head }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: mocks.getUser } }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: mocks.rpc }) }))
vi.mock('@/lib/security', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  rateLimit: async () => ({ ok: true, remaining: 1, retryAfterSeconds: 0 }),
  verifyTurnstile: async () => true,
}))
vi.mock('@/lib/ops', () => ({ recordEvent: vi.fn() }))

import { POST } from '@/app/api/orders/route'

const BUYER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const artwork = (owner: string) => `studio/${owner}/33333333-3333-4333-8333-333333333333-poster.png`

const order = (artworkPath: string) => new Request('http://localhost:3000/api/orders', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', Host: 'localhost:3000' },
  body: JSON.stringify({
    email: 'buyer@example.com', name: 'Ada', address: '1 Quay', city: 'Prishtina', zip: '10000', delivery: 'standard',
    items: [{ isCustom: true, title: 'Custom poster', quantity: 1, size: 'A4', frame: 'none', paper: 'matte', artworkPath }],
  }),
})

const signedInAs = (id: string | null) => mocks.getUser.mockResolvedValue({ data: { user: id ? { id } : null } })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.head.mockResolvedValue({ pathname: 'x' })
  mocks.rpc.mockResolvedValue({ data: { order_number: 'OP-TEST' }, error: null })
})

describe('POST /api/orders with a custom print', () => {
  it('requires the buyer to be signed in', async () => {
    signedInAs(null)
    const res = await POST(order(artwork(BUYER)))
    expect(res.status).toBe(401)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it("refuses someone else's artwork without revealing it exists", async () => {
    signedInAs(OTHER)
    const res = await POST(order(artwork(BUYER)))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/could not find the artwork/)
    expect(mocks.head).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it("accepts the buyer's own artwork", async () => {
    signedInAs(BUYER)
    const res = await POST(order(artwork(BUYER)))
    expect(res.status).toBe(201)
    expect(mocks.rpc).toHaveBeenCalledWith('create_order', expect.objectContaining({
      p_designs: [expect.objectContaining({ original_image_url: artwork(BUYER) })],
    }))
  })
})
