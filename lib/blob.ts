import { get } from '@vercel/blob'

export type BlobAccess = 'public' | 'private'

/**
 * Access mode for customer studio uploads. Customer artwork is private: it is
 * only readable through /api/studio/artwork by its owner or staff, never
 * through a guessable public URL. STUDIO_BLOB_ACCESS=public is a temporary
 * opt-out for deployments that have no private Blob store yet.
 */
export function studioBlobAccess(): BlobAccess {
  return process.env.STUDIO_BLOB_ACCESS === 'public' ? 'public' : 'private'
}

/**
 * Token for the Blob store that holds customer artwork. Vercel fixes a store's
 * access mode when it is created, so private artwork needs its own private
 * store next to the public one for product images. Falls back to the default
 * store when no separate studio store is configured.
 */
export function studioBlobToken(): string | undefined {
  return process.env.STUDIO_BLOB_READ_WRITE_TOKEN?.trim() || process.env.BLOB_READ_WRITE_TOKEN
}

/**
 * Reads a studio artwork blob from the studio store. Only the configured
 * access mode is used, plus private storage when running with the public
 * opt-out (private is never weaker). There is no public fallback: the audit
 * of 2026-12-09 found no legacy public artwork in production.
 */
export async function getStudioArtwork(pathname: string, fetchBlob: typeof get = get) {
  const primary = studioBlobAccess()
  const modes: BlobAccess[] = primary === 'public' ? ['public', 'private'] : ['private']
  const token = studioBlobToken()

  for (const access of modes) {
    try {
      const blob = await fetchBlob(pathname, { access, token })
      if (blob && blob.statusCode === 200) return blob
    } catch {
      // try the next access mode
    }
  }
  return null
}

/** True when a Blob error means the store cannot hold private files. */
export function isPublicOnlyStoreError(error: unknown) {
  return error instanceof Error && /private access on a public store/i.test(error.message)
}

export const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif'])
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

export function safeFileName(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 80) || 'image'
}
