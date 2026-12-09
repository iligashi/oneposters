import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The admin API is a generic table editor. A column name that does not exist (for example sorting
// discounts by created_at) only fails at runtime with a 500, so check every name against the schema.
const route = readFileSync('app/api/admin/[resource]/route.ts', 'utf8')
const schema = readFileSync('supabase/schema.sql', 'utf8').replace(/\r\n/g, '\n')

function columns(table: string): string[] {
  const match = schema.match(new RegExp(`create table public\\.${table} \\([^\\n]*\\n([\\s\\S]*?)\\n\\);`))
  if (!match) throw new Error(`table ${table} not in supabase/schema.sql`)
  return match[1].split('\n').map(line => line.trim().split(/\s+/)[0]).filter(name => name && name !== 'constraint')
}

const resources = [...route.matchAll(/^\s+(\w+): \{ table: '(\w+)'(.*)\},?$/gm)].map(([, name, table, rest]) => {
  const list = (key: string) => (rest.match(new RegExp(`${key}: \\[([^\\]]*)\\]`))?.[1].match(/'(\w+)'/g) ?? []).map(s => s.slice(1, -1))
  return { name, table, writable: list('writable'), filters: list('filters'), orderBy: rest.match(/orderBy: '(\w+)'/)?.[1] }
})

describe('admin resources match the database schema', () => {
  it('finds the resource table', () => {
    expect(resources.map(r => r.name)).toEqual(expect.arrayContaining(['products', 'orders', 'discounts', 'social_posts']))
  })

  it.each(resources)('$name uses only existing columns', ({ table, writable, filters, orderBy }) => {
    const cols = columns(table)
    for (const name of [...writable, ...filters, ...(orderBy ? [orderBy] : [])]) expect(cols, `${table}.${name}`).toContain(name)
  })
})
