import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite, type Transaction } from '@electric-sql/pglite'

const MIGRATIONS = join(process.cwd(), 'supabase', 'migrations')

/**
 * The parts of a Supabase database the migrations rely on: the API roles, the auth
 * schema with auth.users / auth.uid() / auth.jwt(), and Supabase's default grants
 * (RLS, not grants, is what restricts anon and authenticated).
 */
const SUPABASE_STUB = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create schema extensions;
  create schema auth;
  grant usage on schema public, auth, extensions to anon, authenticated, service_role;

  create table auth.users (
    id uuid primary key,
    email text,
    raw_user_meta_data jsonb not null default '{}'
  );

  create function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
  $$;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(auth.jwt() ->> 'sub', '')::uuid
  $$;
  create function auth.role() returns text language sql stable as $$
    select auth.jwt() ->> 'role'
  $$;

  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
}

export async function applyMigrations(db: PGlite, files = migrationFiles()): Promise<void> {
  for (const file of files) {
    try {
      await db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'))
    } catch (error) {
      throw new Error(`${file}: ${(error as Error).message}`)
    }
  }
}

/** A fresh database with the Supabase stub and every migration applied. */
export async function freshDatabase(): Promise<PGlite> {
  const db = new PGlite()
  await db.exec(SUPABASE_STUB)
  await applyMigrations(db)
  return db
}

export type Session =
  | { role: 'anon' }
  | { role: 'service_role' }
  | { role: 'authenticated'; sub: string; aal?: 'aal1' | 'aal2' }

/**
 * Runs fn as an API caller would reach the database through PostgREST: as the
 * session's role, with its JWT claims. Rolled back when fn throws.
 */
export async function as<T>(db: PGlite, session: Session, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const claims = session.role === 'authenticated'
      ? { role: 'authenticated', sub: session.sub, aal: session.aal ?? 'aal1' }
      : { role: session.role }
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)])
    await tx.exec(`set local role ${session.role}`)
    return fn(tx)
  })
}

export async function rows<T = Record<string, unknown>>(tx: Transaction | PGlite, sql: string, params?: unknown[]): Promise<T[]> {
  return (await tx.query<T>(sql, params)).rows
}
