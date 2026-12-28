/// <reference types="@cloudflare/vitest-pool-workers" />
import { env } from "cloudflare:test"
import { describe, it, expect, vi, beforeAll } from "vitest"
import worker from "../../src/index"
import { insertTracks } from "../../src/lib/db"

const db = (env as any).plevoid_db
const sendBatch = vi.fn(async (_msgs: any[]) => {})
const headers = { 'Content-Type': 'application/json', 'X-Edit-Token': 'tok' }
const url = (i: number) => `https://open.spotify.com/track/t${i}`

// Fake queue: the real one would start resolving tracks against song.link
const call = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://worker.test/api/playlists/big${path}`, init), { ...(env as any), ODESLI_QUEUE: { sendBatch } }, {} as any)
const importUrls = (urls: unknown) => call('/import/urls', { method: 'POST', headers, body: JSON.stringify({ urls }) })
const read = async () => (await (await call('')).json()) as { id: string; tracks: any[] }

beforeAll(async () => {
  const stmts = ((env as any).DB_SCHEMA as string).split(';').map(s => s.trim()).filter(Boolean)
  await db.batch(stmts.map((s: string) => db.prepare(s)))
  await db.prepare("INSERT INTO playlists (id, edit_token, title, created_at) VALUES ('big', 'tok', 'Say \"hi\"', 1)").run()
})

describe("500-track playlist", () => {
  it("rejects a bad token, a bad body and all-invalid URLs", async () => {
    expect((await call('/import/urls', { method: 'POST', headers: { ...headers, 'X-Edit-Token': 'no' }, body: '{"urls":[]}' })).status).toBe(403)
    expect((await importUrls('nope')).status).toBe(400)
    expect((await importUrls(['https://evil.example/x'])).status).toBe(400)
  })

  it("imports in order, reports invalid URLs, and stops at 500", async () => {
    const first = await importUrls([url(0), 'https://evil.example/x', url(1)])
    expect(await first.json()).toEqual({ imported: 2, skipped: 0, duplicates: 0, invalid: 1 })

    sendBatch.mockClear()
    const rest = await importUrls(Array.from({ length: 510 }, (_, i) => url(i + 2)))
    expect(await rest.json()).toEqual({ imported: 498, skipped: 12, duplicates: 0, invalid: 0 })
    expect(sendBatch.mock.calls.map(([m]) => m.length)).toEqual([100, 100, 100, 100, 98])

    const { tracks } = await read()
    expect(tracks.map(t => t.url_original)).toEqual(Array.from({ length: 500 }, (_, i) => url(i)))
    // Queued IDs must be the IDs that were inserted
    expect(sendBatch.mock.calls.flatMap(([m]) => m.map((x: any) => x.body.trackId))).toEqual(tracks.slice(2).map(t => t.id))
    expect((await importUrls([url(999)])).status).toBe(400)
  })

  it("returns stored odesli_data as JSON and never the edit token", async () => {
    const { tracks } = await read()
    await db.prepare('UPDATE tracks SET odesli_data = ? WHERE id = ?').bind('{"entityUniqueId":"a"}', tracks[0].id).run()
    const res = await read()
    expect(res).not.toHaveProperty('edit_token')
    expect(res).toMatchObject({ id: 'big', title: 'Say "hi"' })
    expect(res.tracks[0].odesli_data).toEqual({ entityUniqueId: 'a' })
    expect(res.tracks[1].odesli_data).toBeNull()
  })

  it("reorders all 500 tracks", async () => {
    const order = (await read()).tracks.map(t => t.id).reverse()
    const res = await call('/tracks/reorder', { method: 'PATCH', headers, body: JSON.stringify({ order }) })
    expect(res.status).toBe(200)
    expect((await read()).tracks.map(t => t.id)).toEqual(order)
  })

  it("ignores URLs already in the playlist or repeated in the import", async () => {
    await db.prepare("DELETE FROM tracks WHERE playlist_id = 'big'").run()
    await importUrls([url(0), url(1)])
    sendBatch.mockClear()

    const again = await importUrls([url(0), `${url(1)}?si=abc`])
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual({ imported: 0, skipped: 0, duplicates: 2, invalid: 0 })
    expect(sendBatch).not.toHaveBeenCalled()

    const mixed = await importUrls([url(0), url(2), url(2), url(3)])
    expect(await mixed.json()).toEqual({ imported: 2, skipped: 0, duplicates: 2, invalid: 0 })
    expect((await read()).tracks.map(t => t.url_original)).toEqual([0, 1, 2, 3].map(url))
  })

  it("re-importing a grown source playlist adds only the new tracks", async () => {
    await db.prepare("DELETE FROM tracks WHERE playlist_id = 'big'").run()
    await importUrls(Array.from({ length: 400 }, (_, i) => url(i)))
    const links = Array.from({ length: 450 }, (_, i) => ({ id: i, link: url(i) }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: links, total: 450 }) }))
    const res = await call('/import/deezer', { method: 'POST', headers, body: JSON.stringify({ playlist_url: 'https://www.deezer.com/playlist/1' }) })
    vi.unstubAllGlobals()
    expect(await res.json()).toMatchObject({ imported: 50, skipped: 0, duplicates: 400 })
  })

  it("does not exceed the limit under concurrent inserts", async () => {
    await db.prepare("DELETE FROM tracks WHERE playlist_id = 'big'").run()
    const batch = () => Array.from({ length: 300 }, (_, i) => ({ id: crypto.randomUUID(), url: url(i) }))
    const counts = await Promise.all([insertTracks(db, 'big', batch(), 500), insertTracks(db, 'big', batch(), 500)])
    expect(counts.sort()).toEqual([200, 300])
  })
})
