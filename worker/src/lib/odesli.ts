export type OdesliData = {
  entityUniqueId: string
  pageUrl: string
  linksByPlatform: Record<string, { url: string }>
  entitiesByUniqueId: Record<string, {
    title: string
    artistName: string
    thumbnailUrl?: string
  }>
}

// A real browser UA avoids basic bot filtering on the scraped page.
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'

type SongLinkPageData = {
  entityUniqueId: string
  pageUrl: string
  entityData?: { title?: string; artistName?: string; thumbnailUrl?: string }
  sections?: Array<{ links?: Array<{ platform?: string; url?: string }> }>
}

type NextData = {
  page?: string
  props?: { pageProps?: { pageData?: SongLinkPageData; error?: { statusCode?: number } } }
}

// song.link can answer HTTP 200 with its real error (429 included) inside the page JSON:
// `status` is that error when there is one.
async function loadPage(endpoint: string): Promise<{ status: number; retryAfter?: string | null; next?: NextData }> {
  const res = await fetch(endpoint, { headers: { 'User-Agent': BROWSER_USER_AGENT } })
  if (!res.ok) return { status: res.status, retryAfter: res.headers?.get('retry-after') }

  const html = await res.text()
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  if (!match) throw new Error('Could not parse song.link page')

  const next = JSON.parse(match[1]) as NextData
  const error = next.props?.pageProps?.error
  return { status: error ? error.statusCode ?? 500 : 200, next }
}

// song.link's public REST API (api.song.link/v1-alpha.1/links) was shut down for
// anonymous access on 2026-07-31 (returns 401 PUBLIC_API_ACCESS_DEPRECATED). Its web
// frontend still resolves arbitrary source URLs though, embedding the same matched
// data as Next.js page JSON — same scraping approach as fetchSpotifyEmbedTracks.
export async function fetchOdesli(
  url: string,
  // No longer used (scraping needs no key); kept so callers don't need to change.
  _apiKey?: string,
  { waitOnRateLimit = false, maxWaitCycles = Infinity } = {}
): Promise<OdesliData | null> {
  // Spotify tracks have a direct page: one request instead of three (the URL lookup goes
  // through two redirects), and rate limiting shows up as such instead of as "not found".
  const spotifyId = url.match(/^https:\/\/open\.spotify\.com\/track\/(\w+)/)?.[1]
  const endpoint = `https://song.link/${spotifyId ? `s/${spotifyId}` : url}`

  let page = await loadPage(endpoint)
  let cycles = 0
  while (page.status === 429 && waitOnRateLimit && cycles++ < maxWaitCycles) {
    // Retry-After may be missing or an HTTP date instead of seconds: fall back to 60s
    const parsed = parseInt(page.retryAfter ?? '', 10)
    const delay = Number.isFinite(parsed) && parsed > 0 ? parsed : 60
    await new Promise(r => setTimeout(r, (delay + 5) * 1000))
    page = await loadPage(endpoint)
  }
  if (page.status !== 200) throw new Error(`Odesli ${page.status}`)

  const pageData = page.next?.props?.pageProps?.pageData
  if (!pageData?.entityUniqueId) {
    if (page.next?.page === '/not-found') return null // no match for this URL
    throw new Error(`song.link page without data (${page.next?.page})`)
  }

  const linksByPlatform: Record<string, { url: string }> = {}
  for (const section of pageData.sections ?? []) {
    for (const link of section.links ?? []) {
      if (link.platform && link.url) linksByPlatform[link.platform] = { url: link.url }
    }
  }

  return {
    entityUniqueId: pageData.entityUniqueId,
    pageUrl: pageData.pageUrl,
    linksByPlatform,
    entitiesByUniqueId: {
      [pageData.entityUniqueId]: {
        title: pageData.entityData?.title ?? '',
        artistName: pageData.entityData?.artistName ?? '',
        ...(pageData.entityData?.thumbnailUrl ? { thumbnailUrl: pageData.entityData.thumbnailUrl } : {}),
      },
    },
  }
}
