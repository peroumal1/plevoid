import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { RETENTION_SECONDS, STUCK_AFTER_SECONDS, type Bindings, type QueueMessage } from './types'
import { playlistRoutes } from './routes/playlists'
import { trackRoutes } from './routes/tracks'
import { importRoutes } from './routes/import'
import { searchRoutes } from './routes/search'
import { adminRoutes, checkAdminAuth, adminUnauthorized } from './routes/admin'
import { fetchOdesli } from './lib/odesli'
import { updateTrackOdesli, deleteOldPlaylists, getPlaylist, getTrackCount, needsResolution } from './lib/db'
import { enqueueTracks } from './lib/track-actions'
import pkg from '../package.json'

// song.link can wrongly answer 4xx or "not found" for a while (e.g. temporary blocking), so
// a failure is only recorded as final after several attempts spread over time.
const NOT_FOUND_ATTEMPTS = 3
const RETRY_DELAY_SECONDS = 10 * 60

const app = new Hono<{ Bindings: Bindings }>()

app.use('*', cors())
app.get('/api/version', (c) => c.json({ version: pkg.version }))
app.route('/api/playlists', playlistRoutes)
app.route('/api/playlists', trackRoutes)
app.route('/api/playlists', importRoutes)
app.route('/api/search', searchRoutes)
app.route('/admin/api', adminRoutes)

app.get('/admin', (c) => {
  if (!checkAdminAuth(c)) return adminUnauthorized()
  return c.env.ASSETS.fetch(new Request(new URL('/admin.html', c.req.url).toString()))
})

app.get('/p/:id', async (c) => {
  const id = c.req.param('id')
  const [htmlRes, playlist, count] = await Promise.all([
    c.env.ASSETS.fetch(new Request(new URL('/playlist.html', c.req.url).toString())),
    getPlaylist(c.env.plevoid_db, id),
    getTrackCount(c.env.plevoid_db, id),
  ])

  const title = playlist ? `${playlist.title} — Plevoid` : 'Plevoid'
  const description = playlist
    ? `${count} track${count !== 1 ? 's' : ''} · Shared anonymously on Plevoid`
    : 'Anonymous music playlist sharing'
  const canonical = new URL(c.req.url)
  canonical.pathname = `/p/${id}`
  canonical.search = ''

  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const og = [
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${esc(canonical.toString())}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Plevoid">`,
    `<meta name="twitter:card" content="summary">`,
    `<title>${esc(title)}</title>`,
  ].join('\n  ')

  const html = (await htmlRes.text()).replace('<title>Plevoid</title>', og)
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
})
app.get('/edit/:id', (c) =>
  c.env.ASSETS.fetch(new Request(new URL('/edit.html', c.req.url).toString()))
)
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw))

export default {
  fetch: app.fetch.bind(app),

  async scheduled(event: ScheduledEvent, env: Bindings): Promise<void> {
    const now = Math.floor(Date.now() / 1000)

    const cutoff = now - RETENTION_SECONDS
    const deleted = await deleteOldPlaylists(env.plevoid_db, cutoff)
    console.log(`Retention: deleted ${deleted} playlists older than 90 days`)

    // Recovery runs every 2 hours only: rate-limited tracks wait in the queue for their next
    // attempt, and re-enqueuing them every 10 minutes would pile up duplicates.
    const at = new Date(event.scheduledTime)
    if (at.getUTCHours() % 2 !== 0 || at.getUTCMinutes() >= 10) return

    // Re-enqueue tracks still unresolved (NULL or _preview stub) after STUCK_AFTER_SECONDS:
    // the queue message was probably lost. Capped at 100 per run. Random order so permanently failing tracks can't starve others.
    const stuckCutoff = now - STUCK_AFTER_SECONDS
    const { results: stuck } = await env.plevoid_db
      .prepare(
        "SELECT id, url_original FROM tracks WHERE (odesli_data IS NULL OR json_extract(odesli_data, '$._preview') = 1) AND added_at < ? ORDER BY RANDOM() LIMIT 100"
      )
      .bind(stuckCutoff)
      .all<{ id: string; url_original: string }>()
    await enqueueTracks(env.ODESLI_QUEUE, stuck.map(t => ({ trackId: t.id, url: t.url_original })))
    if (stuck.length) console.log(`Recovery: re-enqueued ${stuck.length} stuck tracks`)
  },

  async queue(batch: MessageBatch<QueueMessage>, env: Bindings): Promise<void> {
    for (const msg of batch.messages) {
      const { trackId, url } = msg.body
      // Deleted or already resolved (duplicate from the cron): skip without spending a 7s slot
      if (!(await needsResolution(env.plevoid_db, trackId))) { msg.ack(); continue }
      const retryOrMarkNotFound = async (reason: string) => {
        console.warn(`song.link failed (${reason}), attempt ${msg.attempts}: ${url}`)
        if (msg.attempts < NOT_FOUND_ATTEMPTS) {
          msg.retry({ delaySeconds: RETRY_DELAY_SECONDS })
        } else {
          await updateTrackOdesli(env.plevoid_db, trackId, JSON.stringify({ _notFound: true }))
          msg.ack()
        }
      }
      await new Promise(r => setTimeout(r, 6000))
      try {
        // maxWaitCycles: 1 — a second consecutive 429 would push past the execution timeout
        const odesli = await fetchOdesli(url, env.ODESLI_API_KEY, { waitOnRateLimit: true, maxWaitCycles: 1 })
        if (odesli) {
          await updateTrackOdesli(env.plevoid_db, trackId, JSON.stringify(odesli))
          msg.ack()
        } else {
          await retryOrMarkNotFound('not-found page')
        }
      } catch (err) {
        const match = err instanceof Error && err.message.match(/^Odesli (\d+)$/)
        const status = match ? parseInt(match[1], 10) : 0
        // 4xx (except 429): bounded retries, then mark as not found rather than looping forever
        if (status >= 400 && status < 500 && status !== 429) {
          await retryOrMarkNotFound(`status ${status}`)
        } else {
          console.warn(`song.link failed (${err}), attempt ${msg.attempts}: ${url}`)
          msg.retry({ delaySeconds: RETRY_DELAY_SECONDS })
        }
      }
    }
  },
}
