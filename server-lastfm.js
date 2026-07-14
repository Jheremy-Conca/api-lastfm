import express from 'express'
import fetch from 'node-fetch'
import cors from 'cors'
import dotenv from 'dotenv'

dotenv.config()
const app = express()
app.use(cors())

const LASTFM_API_KEY = process.env.LASTFM_API_KEY
const LASTFM_USERNAME = process.env.LASTFM_USERNAME

if (!LASTFM_API_KEY || !LASTFM_USERNAME) {
  console.error('❌ Falta LASTFM_API_KEY o LASTFM_USERNAME en el .env')
  process.exit(1)
}

// Cache de carátulas: evita volver a pedir a iTunes la misma canción una y otra vez
const artworkCache = new Map() // key: "artist|track" -> { url, cachedAt }
const ARTWORK_CACHE_TTL = 1000 * 60 * 60 * 24 // 24h, una carátula no cambia

// Cache de la respuesta completa: evita golpear Last.fm en cada poll del front
let lastTrackCache = { data: null, cachedAt: 0 }
const RESPONSE_CACHE_TTL = 1000 * 15 // 15 segundos

// Busca una carátula en alta resolución en iTunes (Last.fm entrega imágenes muy pequeñas/pixeladas)
const getHighResArtwork = async (artist, trackName) => {
  const cacheKey = `${artist}|${trackName}`.toLowerCase()
  const cached = artworkCache.get(cacheKey)

  if (cached && Date.now() - cached.cachedAt < ARTWORK_CACHE_TTL) {
    return cached.url
  }

  try {
    const term = encodeURIComponent(`${artist} ${trackName}`)
    const url = `https://itunes.apple.com/search?term=${term}&entity=song&limit=1`
    const res = await fetch(url)
    if (!res.ok) return null

    const data = await res.json()
    const result = data?.results?.[0]
    if (!result?.artworkUrl100) return null

    // iTunes permite pedir resoluciones más grandes reemplazando el tamaño en la URL
    const hiRes = result.artworkUrl100.replace('100x100bb', '600x600bb')
    artworkCache.set(cacheKey, { url: hiRes, cachedAt: Date.now() })
    return hiRes
  } catch (error) {
    console.error('⚠️ No se pudo obtener carátula de iTunes:', error)
    return null
  }
}

app.get('/api/last-track', async (req, res) => {
  // Si tenemos una respuesta reciente en cache, la devolvemos directo sin llamar a las APIs
  if (lastTrackCache.data && Date.now() - lastTrackCache.cachedAt < RESPONSE_CACHE_TTL) {
    if (lastTrackCache.data === 'EMPTY') return res.status(204).send()
    return res.json(lastTrackCache.data)
  }

  try {
    const url = `https://ws.audioscrobbler.com/2.0/` +
      `?method=user.getrecenttracks` +
      `&user=${encodeURIComponent(LASTFM_USERNAME)}` +
      `&api_key=${LASTFM_API_KEY}` +
      `&format=json&limit=1`

    const response = await fetch(url)

    if (!response.ok) {
      const text = await response.text()
      console.error(`❌ Last.fm respondió ${response.status}:`, text)
      return res.status(response.status).json({ error: text })
    }

    const data = await response.json()
    const track = data?.recenttracks?.track?.[0]

    if (!track) {
      lastTrackCache = { data: 'EMPTY', cachedAt: Date.now() }
      return res.status(204).send()
    }

    const isNowPlaying = track['@attr']?.nowplaying === 'true'
    const artistName = track.artist['#text']
    const lastfmImage = track.image?.find(img => img.size === 'extralarge')?.['#text'] || null

    // Intenta traer una carátula en mejor calidad; si falla, usa la de Last.fm como respaldo
    const hiResImage = await getHighResArtwork(artistName, track.name)

    const trackData = {
      name: track.name,
      artist: artistName,
      album: track.album?.['#text'] || null,
      image: hiResImage || lastfmImage,
      url: track.url,
      isNowPlaying,
      // Last.fm no da fecha si está sonando ahora mismo
      playedAt: track.date?.['#text'] || null
    }

    lastTrackCache = { data: trackData, cachedAt: Date.now() }
    res.json(trackData)
  } catch (error) {
    console.error('❌ Error al obtener la canción desde Last.fm:', error)
    res.status(500).json({ error: 'Error interno del servidor al consultar Last.fm.' })
  }
})

const PORT = process.env.PORT || 4000
app.listen(PORT, () => console.log(`🚀 Server on http://localhost:${PORT}`))