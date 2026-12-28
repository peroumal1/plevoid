import { Hono } from 'hono'
import type { Context } from 'hono'
import { PLAYLIST_LIMIT, PLAYLIST_LIMIT_ERROR, type Bindings } from '../types'
import { getTrackCount } from '../lib/db'
import { addTracks } from '../lib/track-actions'
import { extractSpotifyPlaylistId, fetchSpotifyEmbedTracks } from '../lib/spotify'
import { resolveDeezerPlaylistId, fetchDeezerPlaylistTracks } from '../lib/deezer'
import { extractYouTubePlaylistId, fetchYouTubePlaylistTracks } from '../lib/youtube'
import { parseMusicUrl } from '../lib/validate'
import { verifyToken } from '../lib/auth'

export const importRoutes = new Hono<{ Bindings: Bindings }>()

async function runImport(
  c: Context<{ Bindings: Bindings }>,
  resolveId: (url: string) => Promise<string | null>,
  fetchTracks: (id: string, max: number) => Promise<{ urls: string[]; total?: number; maybeTruncated?: boolean }>,
  errorLabel: string
) {
  const check = await verifyToken(c.env.plevoid_db, c.req.param('id')!, c.req.header('X-Edit-Token'))
  if ('err' in check) return c.json({ error: check.err }, check.status)

  let body: { playlist_url?: string }
  try { body = await c.req.json() } catch { return c.json({ error: 'invalid JSON' }, 400) }

  const playlistId = await resolveId(body.playlist_url?.trim() ?? '')
  if (!playlistId) return c.json({ error: `invalid ${errorLabel} playlist URL` }, 400)

  const count = await getTrackCount(c.env.plevoid_db, check.playlist.id)
  if (count >= PLAYLIST_LIMIT) return c.json({ error: PLAYLIST_LIMIT_ERROR }, 400)

  let urls: string[]
  let total: number
  let maybeTruncated: boolean
  try {
    const result = await fetchTracks(playlistId, PLAYLIST_LIMIT)
    urls = result.urls
    // Source playlist may be larger than what was fetched (PLAYLIST_LIMIT at most)
    total = result.total ?? urls.length
    maybeTruncated = result.maybeTruncated ?? false
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : `${errorLabel} error` }, 502)
  }

  const { imported, duplicates } = await addTracks(c.env.plevoid_db, c.env.ODESLI_QUEUE, check.playlist.id, urls)

  return c.json({ imported, skipped: Math.max(0, total - imported - duplicates), duplicates, maybe_truncated: maybeTruncated }, 201)
}

importRoutes.post('/:id/import/spotify', async (c) => {
  return runImport(
    c,
    (url) => Promise.resolve(extractSpotifyPlaylistId(url)),
    (id) => fetchSpotifyEmbedTracks(id),
    'Spotify'
  )
})

importRoutes.post('/:id/import/deezer', async (c) => {
  return runImport(
    c,
    (url) => resolveDeezerPlaylistId(url),
    (id, max) => fetchDeezerPlaylistTracks(id, max),
    'Deezer'
  )
})

importRoutes.post('/:id/import/youtube', async (c) => {
  if (!c.env.YOUTUBE_API_KEY) return c.json({ error: 'YouTube import not configured' }, 503)
  return runImport(
    c,
    (url) => Promise.resolve(extractYouTubePlaylistId(url)),
    (id, max) => fetchYouTubePlaylistTracks(id, c.env.YOUTUBE_API_KEY!, max),
    'YouTube'
  )
})

// Keeps a 100-message queue batch under the 256 KB sendBatch limit
const URL_MAX_LENGTH = 2000

// Pasted track URLs. Always queued: resolving hundreds synchronously would hammer song.link.
importRoutes.post('/:id/import/urls', async (c) => {
  const check = await verifyToken(c.env.plevoid_db, c.req.param('id'), c.req.header('X-Edit-Token'))
  if ('err' in check) return c.json({ error: check.err }, check.status)

  let body: { urls?: unknown }
  try { body = await c.req.json() } catch { return c.json({ error: 'invalid JSON' }, 400) }
  if (!Array.isArray(body.urls) || !body.urls.every(u => typeof u === 'string')) {
    return c.json({ error: 'urls must be an array of strings' }, 400)
  }

  const valid = (body.urls as string[])
    .map(u => parseMusicUrl(u.trim())?.href)
    .filter((u): u is string => u !== undefined && u.length <= URL_MAX_LENGTH)
  if (!valid.length) return c.json({ error: 'no valid track URLs' }, 400)

  const { imported, duplicates } = await addTracks(c.env.plevoid_db, c.env.ODESLI_QUEUE, check.playlist.id, valid)
  if (!imported && duplicates < valid.length) return c.json({ error: PLAYLIST_LIMIT_ERROR }, 400)

  return c.json({ imported, skipped: valid.length - imported - duplicates, duplicates, invalid: body.urls.length - valid.length }, 201)
})
