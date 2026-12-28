import express from 'express'
import fetch from 'node-fetch'
import cors from 'cors'
import dotenv from 'dotenv'
import crypto from 'node:crypto'

dotenv.config()
const app = express()
app.use(cors())

// ListenBrainz: las escuchas de un usuario son públicas, no hace falta clave.
// LISTENBRAINZ_TOKEN es opcional (da un límite de peticiones más alto).
const LISTENBRAINZ_USERNAME = process.env.LISTENBRAINZ_USERNAME
const LISTENBRAINZ_TOKEN = process.env.LISTENBRAINZ_TOKEN
const LB_API = process.env.LISTENBRAINZ_API_URL || 'https://api.listenbrainz.org/1'

// Spotify (opcional): con estas tres variables la tarjeta sabe al instante qué suena,
// aunque Discord esté cerrado. Sin ellas se usa solo ListenBrainz.
const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET
let spotifyRefreshToken = process.env.SPOTIFY_REFRESH_TOKEN
const SPOTIFY_REDIRECT_URI =
  process.env.SPOTIFY_REDIRECT_URI || 'https://api-lastfm.onrender.com/spotify/callback'
const SPOTIFY_API = process.env.SPOTIFY_API_URL || 'https://api.spotify.com/v1'
const SPOTIFY_ACCOUNTS = process.env.SPOTIFY_ACCOUNTS_URL || 'https://accounts.spotify.com'
const SPOTIFY_SCOPES = 'user-read-currently-playing user-read-recently-played'
const spotifyReady = () =>
  Boolean(SPOTIFY_CLIENT_ID && SPOTIFY_CLIENT_SECRET && spotifyRefreshToken)

if (!LISTENBRAINZ_USERNAME && !spotifyReady()) {
  console.error('❌ Falta LISTENBRAINZ_USERNAME (o las variables SPOTIFY_*) en el .env')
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
// Corto para que la tarjeta se entere rápido de un cambio de canción; igual se comparte
// entre todos los visitantes, así que Spotify/ListenBrainz reciben como mucho 1 consulta cada 5 s
const RESPONSE_CACHE_TTL = 1000 * 5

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

// ---------- Spotify ----------

const spotifyBasicAuth = () =>
  'Basic ' + Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64')

const spotifyTokenRequest = async (params) => {
  const res = await fetch(`${SPOTIFY_ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: {
      Authorization: spotifyBasicAuth(),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(`Spotify token ${res.status}: ${data.error_description || data.error || ''}`)
  }
  return data
}

// El access token dura 1 hora: se guarda y se renueva un minuto antes de que venza
let spotifyAccess = { token: null, expiresAt: 0 }
const getSpotifyAccessToken = async () => {
  if (spotifyAccess.token && Date.now() < spotifyAccess.expiresAt - 60_000) {
    return spotifyAccess.token
  }
  const data = await spotifyTokenRequest({
    grant_type: 'refresh_token',
    refresh_token: spotifyRefreshToken,
  })
  // A veces Spotify entrega un refresh token nuevo: se usa desde ahora
  if (data.refresh_token) spotifyRefreshToken = data.refresh_token
  spotifyAccess = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 }
  return spotifyAccess.token
}

const spotifyGet = async (path) => {
  const token = await getSpotifyAccessToken()
  const res = await fetch(`${SPOTIFY_API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (res.status === 204) return null
  if (!res.ok) throw new Error(`Spotify ${path} respondió ${res.status}`)
  return res.json()
}

const fromSpotifyTrack = (item, isNowPlaying, playedAt) => ({
  name: item.name,
  artist: (item.artists || []).map((a) => a.name).join(', '),
  album: item.album?.name || null,
  image: item.album?.images?.[0]?.url || null,
  url: item.external_urls?.spotify || null,
  isNowPlaying,
  playedAt,
})

// Lo que suena ahora; si no hay nada (o es un podcast/anuncio), la última canción escuchada
const getSpotifyTrack = async () => {
  const current = await spotifyGet('/me/player/currently-playing')
  if (current?.item && current.currently_playing_type === 'track') {
    // En pausa, "timestamp" es cuándo cambió la reproducción por última vez
    const playedAt = current.is_playing ? new Date() : new Date(current.timestamp || Date.now())
    return fromSpotifyTrack(current.item, Boolean(current.is_playing), playedAt.toISOString())
  }
  const recent = await spotifyGet('/me/player/recently-played?limit=1')
  const last = recent?.items?.[0]
  return last ? fromSpotifyTrack(last.track, false, last.played_at) : null
}

// Configuración única: /spotify/login lleva a autorizar la cuenta y /spotify/callback
// muestra el refresh token para guardarlo en Render. Cuando ya está guardado, se apagan.
const pendingStates = new Set()

app.get('/spotify/login', (req, res) => {
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) {
    return res.status(503).send('Faltan SPOTIFY_CLIENT_ID y SPOTIFY_CLIENT_SECRET en Render.')
  }
  if (process.env.SPOTIFY_REFRESH_TOKEN) {
    return res.status(404).send('Spotify ya está configurado.')
  }
  const state = crypto.randomUUID()
  pendingStates.add(state)
  const params = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    response_type: 'code',
    redirect_uri: SPOTIFY_REDIRECT_URI,
    scope: SPOTIFY_SCOPES,
    state,
  })
  res.redirect(`${SPOTIFY_ACCOUNTS}/authorize?${params}`)
})

app.get('/spotify/callback', async (req, res) => {
  if (process.env.SPOTIFY_REFRESH_TOKEN) {
    return res.status(404).send('Spotify ya está configurado.')
  }
  const { code, state, error } = req.query
  if (error) return res.status(400).send(`Spotify canceló la autorización: ${error}`)
  if (!code || !pendingStates.has(state)) {
    return res.status(400).send('Enlace vencido. Vuelve a abrir /spotify/login.')
  }
  pendingStates.delete(state)
  try {
    const data = await spotifyTokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: SPOTIFY_REDIRECT_URI,
    })
    res.set('Cache-Control', 'no-store').send(`<!doctype html><meta charset="utf-8">
<title>Spotify conectado</title>
<body style="font-family:system-ui;max-width:720px;margin:40px auto;padding:0 16px">
<h1>✅ Spotify conectado</h1>
<p>Copia este valor y guárdalo en Render como <b>SPOTIFY_REFRESH_TOKEN</b>
(Environment → Add Environment Variable). No lo compartas con nadie.</p>
<textarea readonly rows="4" style="width:100%;font-family:monospace" onclick="this.select()">${data.refresh_token}</textarea>
</body>`)
  } catch (err) {
    console.error('❌ Error al conectar Spotify:', err.message)
    res.status(502).send('No se pudo conectar con Spotify. Vuelve a intentarlo desde /spotify/login.')
  }
})

// ---------- Canción para la tarjeta ----------

app.get('/api/last-track', async (req, res) => {
  // Si tenemos una respuesta reciente en cache, la devolvemos directo sin llamar a las APIs
  if (lastTrackCache.data && Date.now() - lastTrackCache.cachedAt < RESPONSE_CACHE_TTL) {
    if (lastTrackCache.data === 'EMPTY') return res.status(204).send()
    return res.json(lastTrackCache.data)
  }

  // Con Spotify configurado se consulta primero (es al instante); si falla, ListenBrainz
  if (spotifyReady()) {
    try {
      const track = await getSpotifyTrack()
      if (track) {
        lastTrackCache = { data: track, cachedAt: Date.now() }
        lastKnownTrack = { ...track, isNowPlaying: false }
        return res.json(track)
      }
    } catch (error) {
      console.error('⚠️ Spotify falló, se usa ListenBrainz:', error.message)
    }
  }
  if (!LISTENBRAINZ_USERNAME) {
    if (lastKnownTrack) return res.json(lastKnownTrack)
    return res.status(502).json({ error: 'No se pudo consultar Spotify.' })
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
