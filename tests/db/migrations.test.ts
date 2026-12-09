import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { snapshotSchema } from '../../scripts/schema-snapshot.mjs'
import { applyMigrations, freshDatabase, migrationFiles } from './harness'

describe('migrations', () => {
  it('build a fresh database from the baseline', async () => {
    const db = await freshDatabase()
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int n from pg_tables where schemaname = 'public'`)
    expect(rows[0].n).toBeGreaterThanOrEqual(21)
  })

  it('can be re-applied after the baseline (production applies them by hand)', async () => {
    const db = await freshDatabase()
    await expect(applyMigrations(db, migrationFiles().filter((f) => !f.includes('baseline')))).resolves.toBeUndefined()
  })
})

describe('supabase/schema.sql', () => {
  it('matches the schema the migrations build (UPDATE_SCHEMA=1 pnpm test to regenerate)', async () => {
    const db = await freshDatabase()
    const snapshot = await snapshotSchema(async (sql, params) => (await db.query<Record<string, unknown>>(sql, params)).rows)
    const file = join(process.cwd(), 'supabase', 'schema.sql')
    if (process.env.UPDATE_SCHEMA === '1') writeFileSync(file, snapshot)
    expect(snapshot).toBe(readFileSync(file, 'utf8'))
  })
})
