type YouTubePlaylistItemsResponse = {
  nextPageToken?: string
  pageInfo?: { totalResults: number }
  items: Array<{
    snippet: {
      resourceId: {
        kind: string
        videoId?: string
      }
    }
  }>
}

export function extractYouTubePlaylistId(url: string): string | null {
  try {
    const u = new URL(url)
    if (
      (u.hostname === 'youtube.com' || u.hostname === 'www.youtube.com' || u.hostname === 'music.youtube.com') &&
      u.pathname === '/playlist'
    ) {
      return u.searchParams.get('list')
    }
  } catch {}
  return null
}

export async function fetchYouTubePlaylistTracks(
  playlistId: string,
  apiKey: string,
  max: number
): Promise<{ urls: string[]; total?: number }> {
  const urls: string[] = []
  let total: number | undefined
  let pageToken: string | undefined

  do {
    const qs = new URLSearchParams({
      part: 'snippet',
      playlistId,
      maxResults: '50', // API maximum per page
      key: apiKey,
      ...(pageToken ? { pageToken } : {}),
    })
    const res = await fetch(
      `https://www.googleapis.com/youtube/v3/playlistItems?${qs}`,
      { headers: { Referer: 'https://plevoid.xyz' } }
    )
    if (res.status === 404) throw new Error('YouTube playlist not found or private')
    if (res.status === 403) throw new Error('YouTube playlist not accessible')
    if (!res.ok) throw new Error(`YouTube API error (${res.status})`)

    const data = await res.json() as YouTubePlaylistItemsResponse
    for (const item of data.items) {
      const id = item.snippet?.resourceId?.videoId
      if (id) urls.push(`https://www.youtube.com/watch?v=${id}`)
    }
    total = data.pageInfo?.totalResults
    pageToken = data.nextPageToken
  } while (pageToken && urls.length < max)

  return { urls: urls.slice(0, max), total }
}
