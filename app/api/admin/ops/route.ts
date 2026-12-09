import { NextResponse } from 'next/server'
import { requireStaffApi } from '@/lib/staff'

/** Operations summary (funnel, failures, recent problems) for the admin overview. */
export async function GET(request: Request) {
  const auth = await requireStaffApi()
  if (!auth.ok) return auth.response
  const days = Math.max(1, Math.min(Math.floor(Number(new URL(request.url).searchParams.get('days')) || 7), 90))
  const { data, error } = await auth.supabase.rpc('ops_summary', { p_days: days })
  if (error) {
    console.error('[oneposters] Ops summary failed:', error.message)
    const missing = error.code === 'PGRST202' || /ops_summary|ops_events/.test(error.message)
    return NextResponse.json({ error: missing ? 'Monitoring is not set up yet: apply the ops_events migration.' : 'Could not load monitoring data' }, { status: missing ? 503 : 500 })
  }
  return NextResponse.json({ data })
}
