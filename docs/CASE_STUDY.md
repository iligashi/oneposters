# oneposters: engineering case study

**oneposters** is an online poster shop. It has a catalog, a studio where customers upload their own artwork and
order it as a custom print, and a staff admin for products, orders, discounts and the print queue. It runs on
Next.js 16 on Vercel, with Supabase (Postgres, row-level security, Auth with TOTP) and Vercel Blob for images.

This document explains how it is built, which security decisions were made and why, what went wrong in
production and what was learned from it, and what is still open. It is written for engineers reviewing the
code or picking it up. It describes the system as of December 2026, including the private artwork store (#33),
the end-to-end tests (#34) and the monitoring (#35).

---

## 1. Constraints that shaped the design

| Constraint | Consequence |
|---|---|
| Small team, no dedicated backend service | Postgres (Supabase) is the backend. Rules that must always hold live in the database (RLS, functions, triggers), not only in application code. |
| The browser holds a public Supabase key | Anything the anon key can do, anyone can do. The public can only **read published catalog data**; every write goes through a server route. |
| Serverless hosting (Vercel) | No shared memory between requests or instances. Rate limits, sessions and counters must live in the database. |
| Card data is high-risk to handle | Payment happens on Stripe's hosted checkout. The app only ever sees the outcome, through a signed webhook. Without Stripe configured, checkout records an **order request** and payment is arranged by hand. |
| Customer artwork is personal content | Uploaded artwork must not be reachable through a public or guessable URL. |

## 2. Architecture

```mermaid
flowchart LR
  subgraph Browser
    S[Storefront & Studio]
    A[Admin dashboard]
  end
  subgraph Vercel["Vercel · Next.js 16"]
    P[Pages / App Router]
    API["Route handlers<br/>orders · promo · uploads · events · admin"]
  end
  subgraph Supabase
    AUTH[Auth + TOTP]
    DB[(Postgres + RLS)]
    FN["create_order()<br/>rate_limit_hit()<br/>ops_summary()"]
  end
  PUB[(Blob store · public<br/>product images)]
  PRIV[(Blob store · private<br/>customer artwork)]

  S -- anon key: published catalog only --> DB
  S --> API
  A --> API
  API -- staff session, aal2 --> DB
  API -- service role --> FN --> DB
  API --> PUB
  API --> PRIV
  S & A --> AUTH
```

There are three trust levels, and every request uses exactly one:

1. **Anonymous browser → Supabase directly:** read-only access to published products, sizes, images and site
   content. RLS enforces this. The browser never writes to the database.
2. **Staff browser → `/api/admin/*` → Supabase as that staff user:** the route checks the role and 2FA. The
   query then runs with the user's own JWT, so RLS checks the role and 2FA a second time.
3. **Server → Supabase with the service role:** used only by `/api/orders`, `/api/promo`, rate limiting and
   event recording, and only after the request has been validated.

## 3. The checkout path

```mermaid
sequenceDiagram
  participant B as Browser
  participant O as /api/orders
  participant DB as Postgres
  B->>O: items (product id, size, frame), contact, promo
  O->>O: same-origin, size ≤ 64 KB, JSON, Turnstile (optional)
  O->>DB: rate_limit_hit('orders:<ip>', 5, 10 min)
  O->>DB: load each product + sizes (published only)
  O->>O: price = catalog size price + frame add-on (client prices ignored)
  O->>DB: re-validate promo code, compute discount + shipping
  O->>DB: create_order(customer, order, items, designs, discount)
  Note over DB: one transaction: find-or-create customer,<br/>order, items, designs, discount use (exhaustion check)
  DB-->>O: order number
  O-->>B: 201 with server totals
```

Decisions:

- **The server owns the price.** The client sends prices only for display. The route rebuilds every line from the
  database, so a tampered request pays catalog prices (an end-to-end test sends `price: 0.01` and checks this).
- **One database function writes the order.** `create_order()` is `security definer` and executable only by the
  service role. Anonymous users have no write access to `customers`, `orders` or `order_items` at all, which
  removes a whole class of RLS mistakes. The discount usage counter is incremented in the same transaction, so a
  limited code cannot be over-redeemed by concurrent checkouts.
- **Stripe reports the outcome; the browser never does.** After `create_order()` the route opens a hosted
  Checkout Session at the server's prices. The customer's return to the confirmation page changes nothing. The order
  becomes paid only when the signed webhook calls `record_payment()`, which locks the order and checks the session
  id, amount and currency. Stripe does not deliver events in order, so `record_payment()` is a small state machine:
  a refund that overtakes its payment is still recorded, and the late payment cannot mark a refunded order paid.
- **Payments fail closed.** Card payments are on only when the secret key, webhook secret and publishable key are
  all set and in the same mode (and live keys never run on preview deployments). A half-configured shop refuses
  orders with a 503 instead of taking money it could never mark paid. If Stripe cannot start a payment, the order is
  cancelled with `abandon_order()` and the customer is told nothing was charged.
- **Promo codes are given back.** Each order remembers the discount it reserved. A trigger on `orders` releases the
  reservation exactly once when payment fails or the order is cancelled, whichever code path made the change.

## 4. Security decisions

### Staff access: role and 2FA, checked twice
Staff roles are `owner`, `manager` and `support`, stored in `profiles.role`. Access to the admin needs both a
staff role **and** an `aal2` session (password plus TOTP):

- In the app, `checkStaff()` checks role and assurance level before any admin page or API renders.
- In the database, `oneposters_staff_role()` returns a role only when `auth.jwt() ->> 'aal' = 'aal2'`, and every
  staff RLS policy goes through it.

Because of this, a bug in one layer is not enough. A session that skipped TOTP cannot read orders even if a
route forgot its check. A trigger lets only an owner change `profiles.role`, which blocks self-promotion through
a direct API call. Support staff are read-only. The audit log is append-only and written only by triggers.

### Admin API: allowlists instead of passthrough
`/api/admin/[resource]` is generic, but it does not pass input through. Each resource declares its table,
**writable fields**, filterable fields, and read and write roles. Unknown resources return 404, and unknown fields
are dropped. Writes are same-origin only. Database triggers write the audit log, with the actor (`auth.uid()`), the
row before and the row after, in the same transaction as the change: a write and its audit entry commit or roll
back together, and no API caller can insert or forge entries.

### Customer artwork: private storage
Artwork is stored as a **private** Blob and served only through `/api/studio/artwork`, which:

- rejects any path that does not match `studio/<uuid>/<uuid>-<name>`, before any auth or storage call
  (traversal, encoded traversal, absolute URLs, header injection);
- serves the file to its owner (the first path segment is the uploader's user id) or to staff.

Vercel fixes a Blob store's access mode when the store is created, and the production store turned out to be
public-only (§7). Artwork therefore lives in its **own private store** (`STUDIO_BLOB_READ_WRITE_TOKEN`). If it is
misconfigured, uploads fail with 503 rather than quietly becoming public.

### Uploads
Image type is decided by the file's **first bytes** (JPEG, PNG, WebP, AVIF signatures), never by the filename or
the browser-reported type. Files are capped at 10 MB. Uploads require sign-in and are rate-limited to 20 per hour
per user.

### Rate limiting that works on serverless
The first limiter was an in-memory `Map`. On Vercel every instance and every cold start had its own counter, so
the real limit was much looser than the code suggested. The limiter now uses `rate_limit_hit()`: one
`INSERT … ON CONFLICT` per hit in a fixed window, shared by all instances and callable only by the service role.

If the database call fails, the limiter **falls back to the in-memory counter**, not to "allow everything". The
local counter is always updated too, so a burst against one instance is stopped even during a database outage.

### Browser hardening
- CSP with `default-src 'self'`, `frame-ancestors 'none'` and `object-src 'none'`. `connect-src` is limited to the
  app's own Supabase project.
- Also HSTS, `nosniff`, a strict referrer policy and `no-store` on admin, account and API routes.
- Cloudflare Turnstile is optional on checkout.

**Two script policies.** Admin, account, sign-in, checkout and studio get a fresh nonce per request with
`'strict-dynamic'`: only scripts Next.js renders with that nonce, and what they load, can run, so an injected
`<img onerror=…>` is blocked. These pages render per request anyway. The cached catalog pages keep
`'unsafe-inline'`, because a static page cannot carry a per-request nonce. **Trade-off:** nonces everywhere would
make every catalog page render on each request (slower first byte, more function invocations), to protect pages
with no session-bound actions or personal data.

## 5. Observability

The questions the shop needs answered are: did an order fail, why do shoppers leave checkout, and are uploads
broken. Each is answered by an event:

| Source | Events |
|---|---|
| `/api/orders` (recorded after the response is sent, via `after()`) | `order.created`, `order.rejected` (with the reason the shopper saw), `order.failed` |
| `/api/studio/upload` | `upload.succeeded`, `upload.rejected`, `upload.failed` |
| Storefront (`/api/events`) | `product.viewed`, `cart.added`, `checkout.started`, `checkout.step`, `checkout.error`, `order.placed` |

Each event is:

- a JSON log line, searchable in Vercel;
- a row in `ops_events`, which only the service role can write and staff can read;
- for error-level events, a webhook alert, throttled to one per event name every five minutes per instance.

The admin overview shows a 7-day funnel (sessions that viewed → added → started checkout → ordered) and failure
counts. These are computed in SQL by `ops_summary()`, so the admin never downloads raw events.

**Privacy:**

- The browser uses a random id per tab (no cookies) and respects Do Not Track.
- The server drops fields that look personal (email, name, address, IP…) and strips query strings from paths.
- Rows are deleted after 90 days.
- The privacy page describes all of this.

**Trade-off:** this is not a full analytics product. A funnel by tab session undercounts shoppers who switch
tabs, and Vercel Hobby keeps runtime logs for only one hour. That is why events are stored in the database
instead of relying on logs.

## 6. Testing strategy

| Layer | Tool | What it covers |
|---|---|---|
| Unit | Vitest | pricing, promo rules, input parsing, upload signatures, rate limiter (including store outage), artwork access rules (7 path-manipulation cases), Blob access modes, event sanitizing and alert throttling |
| Database | Vitest + PGlite | migrations rebuild the schema from nothing and match `supabase/schema.sql`; RLS, grants and functions as anon, customer and each staff role with and without 2FA; `create_order()`, `rate_limit_hit()`, `ops_summary()` |
| End-to-end | Playwright (14 tests) | real production build: catalog, purchase with size choice, promo, failed order keeps the bag, price tampering, drafts, cross-origin, rate limit; admin access by role and 2FA, fulfilling an order with audit entry, creating a promo code |
| CI | GitHub Actions | dependency audit, typecheck, unit tests, build, end-to-end job with a report on failure |

The end-to-end tests run against **`e2e/fake-supabase.mjs`**, an in-memory implementation of the small part of
the PostgREST and auth APIs the app uses: filters, embedded relations, single rows, counts, writes, the RPCs and
`/auth/v1/user`. Sessions are injected the way `@supabase/ssr` stores them, so each role can be tested without
TOTP.

**Why a fake at all?** The end-to-end tests need the HTTP APIs (PostgREST, auth), which a local Supabase in Docker
would provide. The fake is fast (about 30 s after the build), needs no Docker and no secrets, and cannot touch
production. **The cost** is that it can drift from real PostgREST behaviour. The database itself is covered
separately: `tests/db/` builds it from the migrations in PGlite (Postgres compiled to WebAssembly) and tests the
real policies, grants and functions as each role (§8).

## 7. What went wrong in production, and what changed because of it

**1. Checkout returned 500 for every order.** Logs showed
`invalid input value for enum payment_status: "pending"`. The live enum had been created by hand without the
value the code wrote. The fix added the missing values idempotently (#26).
*Lesson:* a schema that exists only in the dashboard drifts. The end-to-end fake now rejects status values
outside the expected enums. The baseline schema is now a migration, CI rebuilds the database from it on every push, and
`pnpm db:drift` compares production with the migrations. The first drift check found two migrations that had
never been applied to production and two legacy policies that skipped the two-factor check (#40).

**2. "Not available in the selected size" for 20 of 21 products.** Products created in the admin had no size rows,
but the storefront showed default sizes from the sample catalog, so shoppers could pick sizes the server then
rejected (#25).
*Fix:* standard sizes were added for unsized products, the storefront shows only database sizes, and products
without sizes are shown as unavailable instead of failing at checkout.
*Lesson:* fallback data in the UI must never offer something the server will refuse.

**3. Orders failed for returning customers.** `create_order()` used `ON CONFLICT (email)`, but `customers.email`
had no unique constraint in production (#16).
*Fix:* find the customer by email first, then insert.
*Lesson:* the same as incident 1. Code was written against an assumed schema.

**4. Customer artwork was public by default, and then could not be private at all.** Uploads defaulted to public
Blobs (#30). After the default was changed to private, a check against production (#33) found:
- the audit script scanned 0 legacy files, so nothing needed migrating;
- the production Blob store rejects private writes because it was created as a public store.

The fix was a separate private store for artwork, uploads that fail with 503 when misconfigured, and removal of
the legacy public read path, which nothing depended on.
*Lesson:* a secure default in code is not the same as a secure system. Verify against the real environment.

**5. A fix that never shipped.** A follow-up commit was pushed to a branch after its pull request had been merged,
so it never reached `main`. It was recovered as #31. Merged branches are now deleted automatically, and pull
requests are squash-merged.

## 8. Known gaps and next steps

In priority order:

1. ~~**Baseline schema in migrations.**~~ Done: baseline migration, PGlite database tests in CI, drift check.
2. ~~**Payments.**~~ Done: Stripe Checkout (hosted), outcomes only through the signed webhook and
   `record_payment()`, which checks session, amount and currency and is idempotent. Without Stripe keys the shop
   falls back to order requests. Out-of-order events, fail-closed configuration and promo release on expired
   checkouts were added afterwards.
3. ~~**Link custom-print artwork to the buyer.**~~ Done: checkout requires the uploader's session for custom prints.
4. ~~**Nonce-based CSP**~~ Done for every page with sessions or personal data; static catalog pages keep
   `'unsafe-inline'` (see §4).
5. ~~**Log drain or longer retention.**~~ Done without a paid plan: every unhandled server error is stored as a
   `server.error` event for 90 days and shown in the admin overview. A log drain (Vercel Pro) would still add full
   request logs.
6. ~~**Unique `customers.email`**~~ Done: emails are normalised by a trigger and unique by constraint;
   `create_order()` upserts on it instead of relying on an advisory lock.

## 9. Summary of trade-offs

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Where rules live | Database (RLS, functions) plus route checks | App code only | Survives a forgotten check and direct API calls with the public key |
| Order writes | One `security definer` function, service role only | RLS insert policies for anonymous users | No public write surface; atomic discount usage |
| Payments | Stripe Checkout (hosted page), added after launch; order requests only when Stripe is not configured | Card form in the app | Card data never touches the app (lowest PCI scope); a broken payment setup refuses orders instead of leaving unpaid ones |
| Rate limits | Postgres fixed window with in-memory fallback | Redis or edge middleware | No new service; fails safe; one extra round trip per limited request |
| Artwork storage | Separate private Blob store | Public store plus unguessable names | Links leak; access is checked per request |
| E2E backend | In-memory fake Supabase | Local Supabase in Docker | Schema not yet reproducible; fast and secret-free; risk of drift |
| Monitoring | Own events table and admin panel | Third-party analytics | Holds no personal data, works on Hobby, answers shop-specific questions |
