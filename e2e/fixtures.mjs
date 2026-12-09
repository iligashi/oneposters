/** Seed data and test sessions shared by the fake Supabase server and the specs. */

const IMAGE = '/images/admin-poster-placeholder.png'
const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString()

export const IDS = {
  catPrints: '00000000-0000-4000-8000-0000000000c1',
  harbour: '00000000-0000-4000-8000-0000000000a1',
  meadow: '00000000-0000-4000-8000-0000000000a2',
  draft: '00000000-0000-4000-8000-0000000000a3',
  owner: '00000000-0000-4000-8000-00000000f001',
  support: '00000000-0000-4000-8000-00000000f002',
  customer: '00000000-0000-4000-8000-00000000f003',
  pendingMfa: '00000000-0000-4000-8000-00000000f004',
  discount: '00000000-0000-4000-8000-0000000000d1',
}

export function seed() {
  return {
    categories: [{ id: IDS.catPrints, name: 'Art', slug: 'art', sort_order: 1 }],
    products: [
      { id: IDS.harbour, slug: 'e2e-harbour-lights', title: 'Harbour Lights', description: 'Night harbour study.', category_id: IDS.catPrints, status: 'published', tags: [], created_at: at(10) },
      { id: IDS.meadow, slug: 'e2e-meadow', title: 'Quiet Meadow', description: 'Soft botanical print.', category_id: IDS.catPrints, status: 'published', tags: [], created_at: at(20) },
      { id: IDS.draft, slug: 'e2e-unreleased', title: 'Unreleased Draft', description: 'Not public yet.', category_id: IDS.catPrints, status: 'draft', tags: [], created_at: at(5) },
    ],
    product_images: [
      { id: 'img-1', product_id: IDS.harbour, url: IMAGE, alt: 'Harbour Lights', sort_order: 0 },
      { id: 'img-2', product_id: IDS.meadow, url: IMAGE, alt: 'Quiet Meadow', sort_order: 0 },
    ],
    product_sizes: [
      { id: 'size-1', product_id: IDS.harbour, label: 'A4', width_cm: 21, height_cm: 29.7, price_cents: 3200 },
      { id: 'size-2', product_id: IDS.harbour, label: '50×70', width_cm: 50, height_cm: 70, price_cents: 5400 },
      { id: 'size-3', product_id: IDS.meadow, label: 'A3', width_cm: 29.7, height_cm: 42, price_cents: 4000 },
    ],
    frame_options: [],
    paper_options: [],
    discounts: [
      { id: IDS.discount, code: 'E2E10', type: 'percent', value: 10, min_order_cents: 0, usage_limit: 100, used_count: 0, starts_at: null, ends_at: null, active: true, created_at: at(60) },
    ],
    profiles: [
      { id: IDS.owner, full_name: 'Olive Owner', email: 'owner@e2e.test', role: 'owner' },
      { id: IDS.support, full_name: 'Sam Support', email: 'support@e2e.test', role: 'support' },
      { id: IDS.customer, full_name: 'Casey Customer', email: 'customer@e2e.test', role: 'customer' },
      { id: IDS.pendingMfa, full_name: 'Morgan Manager', email: 'manager@e2e.test', role: 'manager' },
    ],
    customers: [],
    orders: [],
    order_items: [],
    studio_designs: [],
    audit_log: [],
    site_content: [{ id: 'content-1', key: 'announcement', value: 'E2E announcement' }],
    posts: [],
    social_posts: [],
  }
}

function jwt(payload) {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}.ZTJlLXNpZ25hdHVyZQ`
}

function session(id, email, aal) {
  // Fixed so the fake server and the test process build identical tokens
  const exp = 4102444800 // 2100-01-01
  const user = {
    id, aud: 'authenticated', role: 'authenticated', email, app_metadata: { provider: 'email' }, user_metadata: {},
    factors: aal === 'aal2' || aal === 'aal1-enrolled' ? [{ id: `factor-${id}`, factor_type: 'totp', status: 'verified' }] : [],
    created_at: '2026-01-01T00:00:00Z',
  }
  const level = aal === 'aal2' ? 'aal2' : 'aal1'
  return {
    access_token: jwt({ sub: id, email, aud: 'authenticated', role: 'authenticated', aal: level, amr: [{ method: level === 'aal2' ? 'totp' : 'password', timestamp: 0 }], exp, session_id: `s-${id}` }),
    refresh_token: `refresh-${id}`, token_type: 'bearer', expires_in: exp - 1_800_000_000, expires_at: exp, user,
  }
}

export const SESSIONS = {
  owner: session(IDS.owner, 'owner@e2e.test', 'aal2'),
  support: session(IDS.support, 'support@e2e.test', 'aal2'),
  customer: session(IDS.customer, 'customer@e2e.test', 'aal1'),
  managerWithoutMfa: session(IDS.pendingMfa, 'manager@e2e.test', 'aal1-enrolled'),
}
