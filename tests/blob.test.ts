import { afterEach, describe, expect, it } from 'vitest'
import { getStudioArtwork, isPublicOnlyStoreError, studioBlobAccess, studioBlobToken, type BlobAccess } from '@/lib/blob'

const original = { access: process.env.STUDIO_BLOB_ACCESS, studio: process.env.STUDIO_BLOB_READ_WRITE_TOKEN, main: process.env.BLOB_READ_WRITE_TOKEN }
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
afterEach(() => {
  restore('STUDIO_BLOB_ACCESS', original.access)
  restore('STUDIO_BLOB_READ_WRITE_TOKEN', original.studio)
  restore('BLOB_READ_WRITE_TOKEN', original.main)
})

describe('studioBlobAccess', () => {
  it('keeps customer artwork private by default', () => {
    delete process.env.STUDIO_BLOB_ACCESS
    expect(studioBlobAccess()).toBe('private')
  })

  it('treats anything but an explicit "public" as private', () => {
    for (const value of ['', 'private', 'PUBLIC', 'yes']) {
      process.env.STUDIO_BLOB_ACCESS = value
      expect(studioBlobAccess()).toBe('private')
    }
  })

  it('allows an explicit public opt-out', () => {
    process.env.STUDIO_BLOB_ACCESS = 'public'
    expect(studioBlobAccess()).toBe('public')
  })
})

describe('getStudioArtwork', () => {
  // Fake blob store holding one file per access mode
  const store = (files: Partial<Record<BlobAccess, string>>) => {
    const calls: BlobAccess[] = []
    const tokens: (string | undefined)[] = []
    const fetchBlob = (async (pathname: string, { access, token }: { access: BlobAccess; token?: string }) => {
      calls.push(access)
      tokens.push(token)
      if (files[access] !== pathname) throw new Error('not found')
      return { statusCode: 200, stream: null, blob: { contentType: 'image/png' } }
    }) as unknown as Parameters<typeof getStudioArtwork>[1]
    return { calls, tokens, fetchBlob }
  }

  it('reads private artwork without touching public storage', async () => {
    delete process.env.STUDIO_BLOB_ACCESS
    const { calls, fetchBlob } = store({ private: 'studio/u1/a.png' })
    expect(await getStudioArtwork('studio/u1/a.png', fetchBlob)).not.toBeNull()
    expect(calls).toEqual(['private'])
  })

  it('never serves public artwork when artwork is private', async () => {
    delete process.env.STUDIO_BLOB_ACCESS
    const { calls, fetchBlob } = store({ public: 'studio/u1/old.png' })
    expect(await getStudioArtwork('studio/u1/old.png', fetchBlob)).toBeNull()
    expect(calls).toEqual(['private'])
  })

  it('reads from the dedicated studio store when one is configured', async () => {
    delete process.env.STUDIO_BLOB_ACCESS
    process.env.BLOB_READ_WRITE_TOKEN = 'main-store'
    process.env.STUDIO_BLOB_READ_WRITE_TOKEN = 'studio-store'
    const { tokens, fetchBlob } = store({ private: 'studio/u1/a.png' })
    await getStudioArtwork('studio/u1/a.png', fetchBlob)
    expect(tokens).toEqual(['studio-store'])
  })

  it('always allows falling back from public to private storage', async () => {
    process.env.STUDIO_BLOB_ACCESS = 'public'
    const { calls, fetchBlob } = store({ private: 'studio/u1/a.png' })
    expect(await getStudioArtwork('studio/u1/a.png', fetchBlob)).not.toBeNull()
    expect(calls).toEqual(['public', 'private'])
  })

  it('returns null when the file does not exist', async () => {
    const { fetchBlob } = store({})
    expect(await getStudioArtwork('studio/u1/missing.png', fetchBlob)).toBeNull()
  })
})

describe('studioBlobToken', () => {
  it('prefers the studio store and falls back to the default store', () => {
    process.env.BLOB_READ_WRITE_TOKEN = 'main-store'
    delete process.env.STUDIO_BLOB_READ_WRITE_TOKEN
    expect(studioBlobToken()).toBe('main-store')
    process.env.STUDIO_BLOB_READ_WRITE_TOKEN = '  '
    expect(studioBlobToken()).toBe('main-store')
    process.env.STUDIO_BLOB_READ_WRITE_TOKEN = 'studio-store'
    expect(studioBlobToken()).toBe('studio-store')
  })
})

describe('isPublicOnlyStoreError', () => {
  it('recognises the Blob error for private writes to a public store', () => {
    expect(isPublicOnlyStoreError(new Error('Vercel Blob: Cannot use private access on a public store. The store must be configured with private access.'))).toBe(true)
    expect(isPublicOnlyStoreError(new Error('network down'))).toBe(false)
    expect(isPublicOnlyStoreError('private access on a public store')).toBe(false)
  })
})
