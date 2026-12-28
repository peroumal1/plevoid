/// <reference types="@cloudflare/vitest-pool-workers" />
import { env } from "cloudflare:test"
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest"
import worker from "../../src/index"

beforeAll(async () => {
  const schema = (env as any).DB_SCHEMA as string
  const stmts = schema
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => (env as any).plevoid_db.prepare(s))
  await (env as any).plevoid_db.batch(stmts)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// Minimal valid song.link page — mirrors what fetchOdesli scrapes from __NEXT_DATA__
const ODESLI_PAGE_DATA = {
  entityUniqueId: 'spotify_song:test',
  pageUrl: 'https://song.link/s/test',
  entityData: { title: 'Test Song', artistName: 'Test Artist' },
  sections: [{ links: [{ platform: 'spotify', url: 'https://open.spotify.com/track/test' }] }],
}
const ODESLI_OK_HTML = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { pageData: ODESLI_PAGE_DATA } } })}</script>`

// 429 mock response — Retry-After: 1 so fake timers only need to advance 6s (1+5)
const ODESLI_429 = {
  ok: false,
  status: 429,
  headers: { get: (h: string) => h === 'retry-after' ? '1' : null },
}

async function insertTrack(url = 'https://open.spotify.com/track/test'): Promise<string> {
  const playlistId = crypto.randomUUID()
  const trackId = crypto.randomUUID()
  const now = Math.floor(Date.now() / 1000)
  const db = (env as any).plevoid_db
  await db.prepare('INSERT INTO playlists (id, edit_token, title, created_at) VALUES (?, ?, ?, ?)')
    .bind(playlistId, crypto.randomUUID(), 'Test', now).run()
  await db.prepare('INSERT INTO tracks (id, playlist_id, url_original, odesli_data, added_at, position) VALUES (?, ?, ?, NULL, ?, 1)')
    .bind(trackId, playlistId, url, now).run()
  return trackId
}

function makeBatch(trackId: string, url: string, attempts = 1) {
  const ack = vi.fn()
  const retry = vi.fn()
  const batch = {
    queue: 'plevoid-odesli-queue',
    messages: [{ id: 'msg-1', timestamp: new Date(), body: { trackId, url }, attempts, ack, retry }],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  }
  return { batch, ack, retry }
}

async function runConsumer(batch: ReturnType<typeof makeBatch>['batch']) {
  vi.useRealTimers() // may still be faked by a previous run in the same test
  const realSetTimeout = setTimeout
  vi.useFakeTimers()
  let done = false
  const p = worker.queue(batch as any, env as any).finally(() => { done = true })
  // The consumer does real D1 I/O before its first sleep: keep flushing until it settles
  while (!done) {
    await vi.runAllTimersAsync()
    await new Promise(r => realSetTimeout(r, 1))
  }
  await p
}

async function getOdesliData(trackId: string) {
  const row = await (env as any).plevoid_db
    .prepare('SELECT odesli_data FROM tracks WHERE id = ?').bind(trackId).first()
  return row?.odesli_data ? JSON.parse(row.odesli_data) : null
}

describe("queue consumer", () => {
  it("acks and writes odesli_data on 200", async () => {
    const trackId = await insertTrack()
    const { batch, ack, retry } = makeBatch(trackId, 'https://open.spotify.com/track/test')

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
      ok: true, status: 200, text: async () => ODESLI_OK_HTML,
    }))

    await runConsumer(batch)

    expect(ack).toHaveBeenCalledOnce()
    expect(retry).not.toHaveBeenCalled()
    expect((await getOdesliData(trackId)).entityUniqueId).toBe('spotify_song:test')
  })

  const NOT_FOUND_PAGE = { ok: true, status: 200, text: async () => '<script id="__NEXT_DATA__" type="application/json">{"page":"/not-found","props":{"pageProps":{}}}</script>' }

  it.each([
    ['404', { ok: false, status: 404 }],
    ['403', { ok: false, status: 403 }],
    ['not-found page', NOT_FOUND_PAGE],
  ])("on %s: retries later, then stores _notFound on the third attempt", async (_name, response) => {
    const trackId = await insertTrack()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))

    for (const attempts of [1, 2]) {
      const { batch, ack, retry } = makeBatch(trackId, 'https://open.spotify.com/track/test', attempts)
      await runConsumer(batch)
      expect(retry).toHaveBeenCalledWith({ delaySeconds: 600 })
      expect(ack).not.toHaveBeenCalled()
      expect(await getOdesliData(trackId)).toBeNull()
    }

    const { batch, ack, retry } = makeBatch(trackId, 'https://open.spotify.com/track/test', 3)
    await runConsumer(batch)
    expect(ack).toHaveBeenCalledOnce()
    expect(retry).not.toHaveBeenCalled()
    expect((await getOdesliData(trackId))._notFound).toBe(true)
  })

  it("sleeps full Retry-After on 429, then acks on success", async () => {
    const trackId = await insertTrack()
    const { batch, ack, retry } = makeBatch(trackId, 'https://open.spotify.com/track/test')

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(ODESLI_429)
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => ODESLI_OK_HTML })
    )

    await runConsumer(batch)

    expect(ack).toHaveBeenCalledOnce()
    expect(retry).not.toHaveBeenCalled()
    expect((await getOdesliData(trackId)).entityUniqueId).toBe('spotify_song:test')
  })

  it.each(['resolved', 'deleted'])("acks without calling song.link when the track is already %s", async (state) => {
    const trackId = await insertTrack()
    const db = (env as any).plevoid_db
    if (state === 'resolved') await db.prepare("UPDATE tracks SET odesli_data = '{\"entityUniqueId\":\"x\"}' WHERE id = ?").bind(trackId).run()
    else await db.prepare('DELETE FROM tracks WHERE id = ?').bind(trackId).run()
    const { batch, ack } = makeBatch(trackId, 'https://open.spotify.com/track/test')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await runConsumer(batch)

    expect(ack).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("calls retry (not ack) when 429 persists after maxWaitCycles", async () => {
    const trackId = await insertTrack()
    const { batch, ack, retry } = makeBatch(trackId, 'https://open.spotify.com/track/test')

    // Always 429 — second call after the wait also rate-limited
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ODESLI_429))

    await runConsumer(batch)

    expect(retry).toHaveBeenCalledOnce()
    expect(ack).not.toHaveBeenCalled()
    expect(await getOdesliData(trackId)).toBeNull()
  })
})

describe("cron recovery", () => {
  it("re-enqueues only tracks past the stuck threshold, at most 100 per run", async () => {
    const db = (env as any).plevoid_db
    await db.prepare('DELETE FROM tracks').run()
    const now = Math.floor(Date.now() / 1000)
    const fresh = await insertTrack()
    await db.prepare('UPDATE tracks SET added_at = ? WHERE id = ?').bind(now - 60 * 60, fresh).run()
    const sent: any[] = []
    const queue = { sendBatch: vi.fn(async (msgs: any[]) => { sent.push(...msgs) }) }

    await worker.scheduled({ scheduledTime: Date.UTC(2026, 0, 1, 2, 0) } as any, { ...(env as any), ODESLI_QUEUE: queue })
    expect(sent).toHaveLength(0) // 1h old: may still be in flight

    const { playlist_id } = await db.prepare('SELECT playlist_id FROM tracks WHERE id = ?').bind(fresh).first()
    await db.prepare("INSERT INTO tracks (id, playlist_id, url_original, added_at) SELECT 'stuck-' || key, ?, 'https://youtu.be/x', ? FROM json_each(?)")
      .bind(playlist_id, now - 2 * 60 * 60, JSON.stringify(Array(150).fill(0))).run()
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 0, 1, 2, 0) } as any, { ...(env as any), ODESLI_QUEUE: queue })
    expect(sent).toHaveLength(100)
    expect(sent.every(m => m.body.trackId.startsWith('stuck-'))).toBe(true)

    sent.length = 0
    for (const [h, m] of [[2, 10], [3, 0]]) {
      await worker.scheduled({ scheduledTime: Date.UTC(2026, 0, 1, h, m) } as any, { ...(env as any), ODESLI_QUEUE: queue })
    }
    expect(sent).toHaveLength(0) // recovery only runs every 2 hours
  })
})
