import type { Instrumentation } from 'next'

/**
 * Server error monitoring. Every unhandled error in a page, server component or
 * route handler is recorded as a `server.error` event: one structured JSON line in
 * the Vercel logs (kept for one hour on Hobby), a row in public.ops_events (kept 90
 * days and shown in the admin overview), and, throttled, a POST to
 * ERROR_WEBHOOK_URL when it is set. The stack trace goes to the logs only.
 */
/** Error messages can echo input (e.g. "Key (email)=(…) already exists"); keep them free of personal data. */
export function redactMessage(message: string) {
  return message
    .replace(/[^\s@()"'=]+@[^\s@()"'=]+\.[^\s@()"'=]+/g, '[email]')
    .replace(/\+?\d[\d\s-]{7,}\d/g, '[number]')
    .slice(0, 300)
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const err = error as Error & { digest?: string }
  const props = {
    message: redactMessage(err?.message ?? String(error)),
    digest: err?.digest ?? null,
    method: request.method,
    route: context.routePath,
    route_type: context.routeType,
  }

  // The database client needs the Node.js runtime; on the edge, log only.
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    console.error(JSON.stringify({ level: 'error', service: 'oneposters', event: 'server.error', path: request.path, ...props }))
    return
  }
  console.error(JSON.stringify({ level: 'error', service: 'oneposters', event: 'server.error.stack', digest: props.digest, stack: err?.stack }))
  const { recordEvent } = await import('@/lib/ops')
  await recordEvent({ name: 'server.error', level: 'error', path: request.path, props })
}
