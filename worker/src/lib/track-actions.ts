import { PLAYLIST_LIMIT, type QueueMessage } from '../types'
import { insertTrack, insertTracks } from './db'
import { fetchOdesli, type OdesliData } from './odesli'

type SearchMetadata = { title?: string; artist?: string; artwork?: string }

/** Returns null when the playlist limit was reached (insert refused atomically). */
export async function addTrack(
  db: D1Database,
  queue: Queue<QueueMessage>,
  playlistId: string,
  url: string,
  odesliApiKey?: string,
  metadata?: SearchMetadata
): Promise<{ id: string; url_original: string; odesli_data: OdesliData | { _notFound: true } | null } | null> {
  const trackId = crypto.randomUUID()

  if (metadata) {
    // Store a preview stub immediately so the track renders without a spinner.
    // Always enqueue for full Odesli resolution (platform links etc.).
    const preview = {
      entityUniqueId: 'preview',
      entitiesByUniqueId: {
        preview: {
          title: metadata.title ?? '',
          artistName: metadata.artist ?? '',
          ...(metadata.artwork ? { thumbnailUrl: metadata.artwork } : {}),
        },
      },
      _preview: true,
    }
    const inserted = await insertTrack(db, trackId, playlistId, url, JSON.stringify(preview), PLAYLIST_LIMIT)
    if (!inserted) return null
    await queue.send({ trackId, url })
    return { id: trackId, url_original: url, odesli_data: preview as unknown as OdesliData }
  }

  let odesliData: OdesliData | { _notFound: true } | null = null
  let useQueue = false
  try {
    const result = await fetchOdesli(url, odesliApiKey)
    odesliData = result ?? { _notFound: true }
  } catch {
    // Rate-limited or transient error — fall back to queue for eventual resolution
    useQueue = true
  }
  const inserted = await insertTrack(db, trackId, playlistId, url, odesliData ? JSON.stringify(odesliData) : null, PLAYLIST_LIMIT)
  if (!inserted) return null
  if (useQueue) await queue.send({ trackId, url })
  return { id: trackId, url_original: url, odesli_data: odesliData }
}

const QUEUE_BATCH_MAX = 100 // Cloudflare Queues limit per sendBatch call

export async function enqueueTracks(queue: Queue<QueueMessage>, messages: QueueMessage[]): Promise<void> {
  for (let i = 0; i < messages.length; i += QUEUE_BATCH_MAX) {
    await queue.sendBatch(messages.slice(i, i + QUEUE_BATCH_MAX).map(body => ({ body })))
  }
}

/** Returns how many tracks were added; fewer than given when the playlist limit is reached. */
export async function addTracks(
  db: D1Database,
  queue: Queue<QueueMessage>,
  playlistId: string,
  urls: string[]
): Promise<number> {
  if (!urls.length) return 0
  const tracks = urls.map(url => ({ id: crypto.randomUUID(), url }))
  const inserted = await insertTracks(db, playlistId, tracks, PLAYLIST_LIMIT)
  await enqueueTracks(queue, tracks.slice(0, inserted).map(t => ({ trackId: t.id, url: t.url })))
  return inserted
}
