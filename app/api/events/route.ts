import { NextResponse } from 'next/server'
import { isClientEvent, recordEvent, sanitizePath, sanitizeProps, sanitizeSessionId } from '@/lib/ops'
import { clientIp, crossOriginResponse, isSameOrigin, rateLimit, rateLimitResponse } from '@/lib/security'

const MAX_BATCH = 10

/**
 * Anonymous storefront events (funnel steps and checkout errors shown to the
 * shopper). Unknown event names and personal-looking fields are dropped.
 */
export async function POST(request: Request) {
  if (!isSameOrigin(request)) return crossOriginResponse()
  if (Number(request.headers.get('content-length') || 0) > 16 * 1024) return NextResponse.json({ error: 'Too large' }, { status: 413 })
  const limited = await rateLimit(`events:${clientIp(request)}`, 120, 10 * 60 * 1000)
  if (!limited.ok) return rateLimitResponse(limited.retryAfterSeconds)

  let body: unknown
  try { body = await request.json() } catch { return NextResponse.json({ error: 'Invalid request body' }, { status: 400 }) }
  const events = (Array.isArray((body as { events?: unknown })?.events) ? (body as { events: unknown[] }).events : []).slice(0, MAX_BATCH)

  const accepted = events.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && isClientEvent((e as { name?: unknown }).name))
  await Promise.all(accepted.map((e) => recordEvent({
    name: e.name as Parameters<typeof recordEvent>[0]['name'],
    level: e.name === 'checkout.error' ? 'warn' : 'info',
    sessionId: sanitizeSessionId(e.sessionId),
    path: sanitizePath(e.path),
    props: sanitizeProps(e.props),
  })))
  return new NextResponse(null, { status: 204 })
}
