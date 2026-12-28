import { Hono } from 'hono'
import { TITLE_MAX_LENGTH, TITLE_LENGTH_ERROR, type Bindings } from '../types'
import { createPlaylist, getPlaylist, getTracks, updatePlaylistTitle, updateLastAccessed } from '../lib/db'
import { tracksToCSV } from '../lib/export'
import { verifyToken } from '../lib/auth'

export const playlistRoutes = new Hono<{ Bindings: Bindings }>()

playlistRoutes.post('/', async (c) => {
  let body: { title?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid JSON' }, 400)
  }

  const title = body.title?.trim()
  if (!title) return c.json({ error: 'title required' }, 400)
  if (title.length > TITLE_MAX_LENGTH) return c.json({ error: TITLE_LENGTH_ERROR }, 400)

  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
  const edit_token = crypto.randomUUID()

  await createPlaylist(c.env.plevoid_db, id, edit_token, title)

  const origin = new URL(c.req.url).origin
  return c.json(
    {
      id,
      edit_token,
      public_url: `${origin}/p/${id}`,
      edit_url: `${origin}/edit/${id}#token=${edit_token}`,
    },
    201
  )
})

playlistRoutes.get('/:id/export.csv', async (c) => {
  const id = c.req.param('id')
  const [playlist, tracks] = await Promise.all([
    getPlaylist(c.env.plevoid_db, id),
    getTracks(c.env.plevoid_db, id),
  ])
  if (!playlist) return c.json({ error: 'not found' }, 404)
  const { csv, skipped } = tracksToCSV(tracks)
  const safeTitle = playlist.title.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '_') || 'playlist'

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeTitle}.csv"`,
      'X-Skipped-Tracks': String(skipped),
    },
  })
})

playlistRoutes.get('/:id', async (c) => {
  const playlist = await getPlaylist(c.env.plevoid_db, c.req.param('id'))
  if (!playlist) return c.json({ error: 'not found' }, 404)

  await updateLastAccessed(c.env.plevoid_db, playlist.id)
  const tracks = await getTracks(c.env.plevoid_db, playlist.id)
  // odesli_data is already JSON: splice it in as is rather than parse and re-serialise up
  // to 500 blobs per request (free plan allows 10ms CPU)
  const tracksJson = tracks.map((t) => {
    const { id, url_original, added_at } = t
    return `${JSON.stringify({ id, url_original, added_at }).slice(0, -1)},"odesli_data":${t.odesli_data || 'null'}}`
  })
  const body = `${JSON.stringify(playlist).slice(0, -1)},"tracks":[${tracksJson.join(',')}]}`
  return c.body(body, 200, { 'Content-Type': 'application/json' })
})

playlistRoutes.patch('/:id', async (c) => {
  const check = await verifyToken(c.env.plevoid_db, c.req.param('id'), c.req.header('X-Edit-Token'))
  if ('err' in check) return c.json({ error: check.err }, check.status)

  let body: { title?: string }
  try { body = await c.req.json() } catch { return c.json({ error: 'invalid JSON' }, 400) }

  const title = body.title?.trim()
  if (!title) return c.json({ error: 'title required' }, 400)
  if (title.length > TITLE_MAX_LENGTH) return c.json({ error: TITLE_LENGTH_ERROR }, 400)

  await updatePlaylistTitle(c.env.plevoid_db, check.playlist.id, title)
  return c.json({ id: check.playlist.id, title })
})
