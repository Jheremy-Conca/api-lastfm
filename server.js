import express from 'express'
import fetch from 'node-fetch'
import cors from 'cors'
import dotenv from 'dotenv'

dotenv.config()
const app = express()
app.use(cors())

// ListenBrainz: las escuchas de un usuario son públicas, no hace falta clave.
// LISTENBRAINZ_TOKEN es opcional (da un límite de peticiones más alto).
const LISTENBRAINZ_USERNAME = process.env.LISTENBRAINZ_USERNAME
const LISTENBRAINZ_TOKEN = process.env.LISTENBRAINZ_TOKEN
const LB_API = process.env.LISTENBRAINZ_API_URL || 'https://api.listenbrainz.org/1'

if (!LISTENBRAINZ_USERNAME) {
  console.error('❌ Falta LISTENBRAINZ_USERNAME en el .env')
  process.exit(1)
}

const lbHeaders = LISTENBRAINZ_TOKEN
  ? { Authorization: `Token ${LISTENBRAINZ_TOKEN}` }
  : {}

// Cache de carátulas: evita volver a pedir a iTunes la misma canción una y otra vez
const artworkCache = new Map() // key: "artist|track" -> { url, cachedAt }
const ARTWORK_CACHE_TTL = 1000 * 60 * 60 * 24 // 24h, una carátula no cambia

// Cache de la respuesta completa: evita golpear ListenBrainz en cada poll del front
let lastTrackCache = { data: null, cachedAt: 0 }

// Última canción vista. ListenBrainz solo recibe de Spotify cada pocos minutos,
// así que entre una lectura y otra puede no haber nada "sonando ahora": en ese
// hueco se muestra la última canción conocida en lugar de dejar la tarjeta vacía.
let lastKnownTrack = null
const RESPONSE_CACHE_TTL = 1000 * 15 // 15 segundos

// Quita comillas tipográficas y etiquetas como "- Radio Mix" o "(feat. X)" para buscar mejor
const cleanTerm = (text) =>
  text
    .replace(/[’‘]/g, "'")
    .replace(/\s+-\s+.*$/, '')
    .replace(/\s*[([](feat|ft|with)\.?[^)\]]*[)\]]/gi, '')
    .trim()

// Respaldo: Deezer también da carátulas grandes sin clave
const getDeezerArtwork = async (artist, trackName) => {
  try {
    const q = encodeURIComponent(`artist:"${cleanTerm(artist)}" track:"${cleanTerm(trackName)}"`)
    const res = await fetch(`https://api.deezer.com/search?q=${q}&limit=1`)
    if (!res.ok) return null
    const data = await res.json()
    return data?.data?.[0]?.album?.cover_xl || null
  } catch (error) {
    console.error('⚠️ No se pudo obtener carátula de Deezer:', error.message)
    return null
  }
}

// Busca una carátula en alta resolución: primero iTunes, si no hay, Deezer
const getHighResArtwork = async (artist, trackName) => {
  const cacheKey = `${artist}|${trackName}`.toLowerCase()
  const cached = artworkCache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < ARTWORK_CACHE_TTL) return cached.url

  const url =
    (await getItunesArtwork(artist, trackName)) || (await getDeezerArtwork(artist, trackName))
  if (url) artworkCache.set(cacheKey, { url, cachedAt: Date.now() })
  return url
}

const getItunesArtwork = async (artist, trackName) => {
  try {
    const term = encodeURIComponent(`${cleanTerm(artist)} ${cleanTerm(trackName)}`)
    const url = `https://itunes.apple.com/search?term=${term}&entity=song&limit=1`
    const res = await fetch(url)
    if (!res.ok) return null

    const data = await res.json()
    const result = data?.results?.[0]
    if (!result?.artworkUrl100) return null

    // iTunes permite pedir resoluciones más grandes reemplazando el tamaño en la URL
    return result.artworkUrl100.replace('100x100bb', '600x600bb')
  } catch (error) {
    console.error('⚠️ No se pudo obtener carátula de iTunes:', error)
    return null
  }
}

// Carátula de respaldo desde Cover Art Archive, si ListenBrainz trae el MBID del disco
const coverArtArchive = (meta) => {
  const mbid =
    meta?.mbid_mapping?.caa_release_mbid ||
    meta?.additional_info?.release_mbid ||
    meta?.mbid_mapping?.release_mbid
  return mbid ? `https://coverartarchive.org/release/${mbid}/front-500` : null
}

// Enlace a la canción: el de Spotify si vino desde ahí; si no, MusicBrainz o el perfil
const trackLink = (meta) => {
  const info = meta?.additional_info ?? {}
  if (info.origin_url) return info.origin_url
  if (info.spotify_id) return info.spotify_id
  const recording = meta?.mbid_mapping?.recording_mbid || info.recording_mbid
  if (recording) return `https://musicbrainz.org/recording/${recording}`
  return `https://listenbrainz.org/user/${encodeURIComponent(LISTENBRAINZ_USERNAME)}/`
}

const getListens = async (path) => {
  const res = await fetch(`${LB_API}/user/${encodeURIComponent(LISTENBRAINZ_USERNAME)}/${path}`, {
    headers: lbHeaders,
  })
  if (!res.ok) {
    const text = await res.text()
    const error = new Error(`ListenBrainz respondió ${res.status}: ${text}`)
    error.status = res.status
    throw error
  }
  const data = await res.json()
  return data?.payload?.listens ?? []
}

app.get('/api/last-track', async (req, res) => {
  // Si tenemos una respuesta reciente en cache, la devolvemos directo sin llamar a las APIs
  if (lastTrackCache.data && Date.now() - lastTrackCache.cachedAt < RESPONSE_CACHE_TTL) {
    if (lastTrackCache.data === 'EMPTY') return res.status(204).send()
    return res.json(lastTrackCache.data)
  }

  try {
    // 1) Lo que suena ahora mismo; 2) si no hay, la última escucha guardada
    let listen = (await getListens('playing-now'))[0]
    const isNowPlaying = Boolean(listen)
    if (!listen) listen = (await getListens('listens?count=1'))[0]

    if (!listen) {
      if (lastKnownTrack) {
        const data = { ...lastKnownTrack, isNowPlaying: false }
        lastTrackCache = { data, cachedAt: Date.now() }
        return res.json(data)
      }
      lastTrackCache = { data: 'EMPTY', cachedAt: Date.now() }
      return res.status(204).send()
    }

    const meta = listen.track_metadata ?? {}
    const artistName = meta.artist_name ?? ''
    const trackName = meta.track_name ?? ''

    // Intenta traer una carátula en buena calidad; si falla, usa Cover Art Archive
    const image = (await getHighResArtwork(artistName, trackName)) || coverArtArchive(meta)

    const trackData = {
      name: trackName,
      artist: artistName,
      album: meta.release_name || null,
      image,
      url: trackLink(meta),
      isNowPlaying,
      // ListenBrainz no da fecha si está sonando ahora mismo
      playedAt: listen.listened_at ? new Date(listen.listened_at * 1000).toISOString() : null,
    }

    lastTrackCache = { data: trackData, cachedAt: Date.now() }
    lastKnownTrack = {
      ...trackData,
      // Si sonaba ahora, se guarda la hora en que se vio por última vez
      playedAt: trackData.playedAt || new Date().toISOString(),
    }
    res.json(trackData)
  } catch (error) {
    console.error('❌ Error al obtener la canción desde ListenBrainz:', error.message)
    // Si ListenBrainz falla un momento, se sigue mostrando la última canción conocida
    if (lastKnownTrack) return res.json({ ...lastKnownTrack, isNowPlaying: false })
    const status = error.status === 404 ? 404 : 502
    res.status(status).json({ error: 'No se pudo consultar ListenBrainz.' })
  }
})

const PORT = process.env.PORT || 4000
app.listen(PORT, () => console.log(`🚀 Server on http://localhost:${PORT}`))
