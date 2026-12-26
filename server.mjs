#!/usr/bin/env node
/**
 * CastleMap MCP server: a Model Context Protocol endpoint over the castle
 * dataset (https://thecastlemap.com/mcp).
 *
 * Zero dependencies by design: it implements the protocol directly (JSON-RPC
 * over HTTP POST and over stdio), so it needs nothing but Node 18 or newer and
 * the atlas file, castles.geojson. Read-only; no sessions, no auth, CORS open
 * (public data, CC0).
 *
 * Spec: modelcontextprotocol.io, protocol revisions 2024-11-05, 2025-03-26 and
 * 2025-06-18.
 *   POST /mcp  JSON-RPC request  → application/json response
 *   POST /mcp  notification      → 202 empty
 *   GET/DELETE /mcp              → 405 (no server-initiated streams)
 *
 * Two transports over the same dispatch (handleRpc):
 *   HTTP: the hosted endpoint the VPS runs.
 *   stdio: newline-delimited JSON-RPC on stdin/stdout, for a client that starts
 *     the server itself. Logs go to stderr there: anything on stdout that is
 *     not an MCP message corrupts the stream.
 * Which one: --http or --stdio says so. Without either it is HTTP as it always
 * was, and stdio as well when a program holds our stdin (a pipe): a client
 * that was told only "node server.mjs" then gets its answers too.
 *
 * The atlas file: CASTLES_GEOJSON names it. Without that, the copy the site's
 * deploy puts on the server, a castles.geojson beside this file, or a copy
 * fetched from the site and kept in the temp folder (since 1.3.0: a directory
 * that starts this repository to check it has no data file to give it).
 *
 * Run:  CASTLES_GEOJSON=/var/www/castlemap/castles.geojson PORT=8891 node server.mjs --http
 *       node server.mjs --stdio
 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = Number(process.env.PORT || 8891)
const HOST = process.env.HOST || '127.0.0.1'
const SITE_URL = 'https://thecastlemap.com'
const PROTOCOLS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])
const LATEST = '2025-06-18'
const VERSION = '1.3.1'

// ---- Which transport --------------------------------------------------------
// A program that started us and talks over our stdin gives us a pipe or a
// socket. A terminal, a file and the null device (what systemd gives a
// service) are not that, and they get plain HTTP as before.
function stdinIsHeld() {
  try {
    return process.stdin instanceof Socket && !process.stdin.isTTY
  } catch {
    return false
  }
}
// Trimmed: a unit file saved with Windows line ends hands over "--http\r".
const ARGS = process.argv.slice(2).map((a) => a.trim())
const ARG_STDIO = ARGS.includes('--stdio')
const ARG_HTTP = ARGS.includes('--http')
const MODE = ARG_STDIO && ARG_HTTP ? 'both' : ARG_STDIO ? 'stdio' : ARG_HTTP ? 'http' : stdinIsHeld() ? 'both' : 'http'

// Where stdio is served, stdout carries the protocol: every log line goes to stderr.
const log = (...a) => (MODE === 'http' ? console.log(...a) : console.error(...a))

// ---- The atlas file ---------------------------------------------------------
const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_DATA = '/var/www/castlemap/castles.geojson'
const DATA_URL = process.env.CASTLES_GEOJSON_URL || `${SITE_URL}/castles.geojson`
const KEEP_DAYS = 7
const DAY = 86_400_000
let dataIsFetched = false

// Fetches the public atlas file and puts it in place whole: checked first,
// written beside the target and renamed, so a reader never meets half a file.
async function fetchAtlas(to) {
  const res = await fetch(DATA_URL, {
    // connection: close, so a start that ends here is not kept alive by an idle socket.
    headers: { 'User-Agent': `castlemap-mcp/${VERSION} (+https://github.com/Flightmussy/castlemap-mcp)`, Connection: 'close' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`${DATA_URL} answered ${res.status}`)
  }
  const text = await res.text()
  let gj
  try {
    gj = JSON.parse(text)
  } catch {
    gj = null
  }
  const first = gj?.features?.[0]
  if (gj?.type !== 'FeatureCollection' || !first?.properties?.name || !Array.isArray(first?.geometry?.coordinates))
    throw new Error(`${DATA_URL} is not the atlas file`)
  mkdirSync(dirname(to), { recursive: true })
  const part = `${to}.${process.pid}.part`
  writeFileSync(part, text)
  renameSync(part, to)
  return gj.features.length
}
async function locateAtlas() {
  if (process.env.CASTLES_GEOJSON) return process.env.CASTLES_GEOJSON
  for (const p of [SERVER_DATA, join(HERE, 'castles.geojson')]) if (existsSync(p)) return p
  const kept = join(tmpdir(), 'castlemap-mcp', 'castles.geojson')
  dataIsFetched = true
  const age = existsSync(kept) ? Date.now() - statSync(kept).mtimeMs : Infinity
  if (age > KEEP_DAYS * DAY) {
    try {
      const n = await fetchAtlas(kept)
      log(`castlemap-mcp: fetched ${n} landmarks from ${DATA_URL} to ${kept}`)
    } catch (e) {
      if (!existsSync(kept)) {
        console.error(
          `castlemap-mcp: no atlas file, and fetching one failed (${e?.message || e}). ` +
            `Download ${SITE_URL}/castles.geojson and name it with CASTLES_GEOJSON=/path/to/castles.geojson.`,
        )
        // No file: nothing is started (see the end of this file) and the
        // process ends by itself with exit code 1. Not process.exit(): told
        // to exit while the connection of the failed fetch is still closing,
        // Node on Windows ends in an assertion instead of this sentence.
        return null
      }
      log(`castlemap-mcp: could not fetch a newer atlas file (${e?.message || e}); using the copy of ${new Date(statSync(kept).mtimeMs).toISOString().slice(0, 10)}`)
    }
  }
  return kept
}
const DATA = await locateAtlas()

// ---- Dataset (reload when the file changes; stat at most 1/min) -------------
let castles = []
let loadedMtime = 0
let lastStat = 0
let lastFetchTry = Date.now()
// Facts the tool descriptions quote. Derived on every load, because a hand-written
// one goes stale silently and an MCP client reads a description as ground truth:
// search_castles advertised "2,400 castles" against a dataset of 5,793, the
// instructions said 131 countries against 138, and top_castles named the Palace
// of Versailles as rank 1 after the Chinese intake had put the Great Wall above it.
let countryCount = 0
let topFamous = null
let topCountry = null
// Lookups, rebuilt with the data. The first landmark keeps a slug or a name
// that two share, as the linear search they replace did.
let bySlug = new Map()
let byName = new Map()
let byQid = new Map()
let countryByName = new Map() // normalized name → name
let countryByIso = new Map() // lowercased code → names (CY is Cyprus and Northern Cyprus)
function loadData() {
  const gj = JSON.parse(readFileSync(DATA, 'utf8'))
  const list = gj.features.map((f) => {
    const p = f.properties
    const url = p.url || ''
    return {
      slug: url.replace(/\/$/, '').split('/').pop() || null,
      name: p.name,
      category: p.category,
      country: p.country,
      iso: p.iso,
      year: p.year,
      year_approx: p.year_approx,
      century: p.century,
      lat: f.geometry.coordinates[1],
      lon: f.geometry.coordinates[0],
      fame_rank: p.fame_rank,
      wikipedia: p.wikipedia,
      image: p.image,
      // Commons photos are CC-licensed: most licences legally require reusers
      // to name the photographer. The geojson has carried these since
      // 2026-08-08; serving the photo URL without them made attribution
      // impossible even for a client that wanted to comply.
      image_by: p.image_by,
      image_licence: p.image_licence,
      sitelinks: p.sitelinks,
      pageviews: p.pageviews,
      qid: p.qid,
      url,
    }
  })
  const slugs = new Map()
  const names = new Map()
  const qids = new Map()
  const counts = new Map()
  const cNames = new Map()
  const cIsos = new Map()
  for (const c of list) {
    if (c.slug && !slugs.has(c.slug)) slugs.set(c.slug, c)
    const n = norm(c.name)
    if (!names.has(n)) names.set(n, c)
    if (c.qid && !qids.has(c.qid)) qids.set(c.qid, c)
    if (!c.country) continue
    counts.set(c.country, (counts.get(c.country) ?? 0) + 1)
    cNames.set(norm(c.country), c.country)
    if (c.iso) {
      const code = String(c.iso).toLowerCase()
      const held = cIsos.get(code) ?? []
      if (!held.includes(c.country)) cIsos.set(code, [...held, c.country])
    }
  }
  castles = list
  bySlug = slugs
  byName = names
  byQid = qids
  countryByName = cNames
  countryByIso = cIsos
  countryAsked = { want: undefined, filter: null }
  countryCount = counts.size
  topCountry = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  topFamous = castles.find((c) => c.fame_rank === 1) ?? null
  log(`castlemap-mcp: loaded ${castles.length} castles from ${DATA}`)
}
function freshData() {
  const now = Date.now()
  if (now - lastStat < 60_000) return
  lastStat = now
  try {
    const m = statSync(DATA).mtimeMs
    if (m !== loadedMtime) {
      // Load FIRST, record the mtime only on success. The other order marked a
      // failed reload (a deploy caught mid-write) as done, and the server then
      // served the previous dataset forever — the mtime never changed again,
      // so nothing ever retried. Now a failed load leaves loadedMtime alone
      // and the next minute's stat tries again.
      loadData()
      loadedMtime = m
    }
  } catch (e) {
    console.error('castlemap-mcp: stat/reload failed:', e.message)
  }
  // A copy this server fetched itself grows old with nobody deploying over
  // it: once it is a week old a newer one is fetched in the background (at
  // most one try an hour), and the stat above takes it up a minute later.
  if (dataIsFetched && now - loadedMtime > KEEP_DAYS * DAY && now - lastFetchTry > 3_600_000) {
    lastFetchTry = now
    fetchAtlas(DATA).catch((e) => log(`castlemap-mcp: could not fetch a newer atlas file (${e?.message || e})`))
  }
}

// ---- Tool helpers -----------------------------------------------------------
const CATEGORIES = ['castle', 'fortress', 'palace', 'ruin']
function norm(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
}
// Names that people and models use for a country the atlas files under
// another name, or under four: England, Scotland, Wales and Northern Ireland
// are countries of their own here.
const HOME_NATIONS = ['England', 'Scotland', 'Wales', 'Northern Ireland']
const UNITED_STATES = ['United States']
const COUNTRY_ALIASES = {
  uk: HOME_NATIONS,
  'u.k.': HOME_NATIONS,
  gb: HOME_NATIONS,
  'united kingdom': HOME_NATIONS,
  'the united kingdom': HOME_NATIONS,
  britain: HOME_NATIONS,
  'great britain': ['England', 'Scotland', 'Wales'],
  usa: UNITED_STATES,
  'u.s.': UNITED_STATES,
  'u.s.a.': UNITED_STATES,
  'united states of america': UNITED_STATES,
  'the united states': UNITED_STATES,
  czechia: ['Czech Republic'],
  turkiye: ['Turkey'],
  holland: ['Netherlands'],
  'the netherlands': ['Netherlands'],
  uae: ['United Arab Emirates'],
  burma: ['Myanmar'],
  'east timor': ['Timor-Leste'],
  'dr congo': ['Democratic Republic of the Congo'],
  drc: ['Democratic Republic of the Congo'],
}
// The countries a `country` argument stands for: null when none was asked
// for, else a set of the atlas's own country names, empty when nothing in the
// atlas answers to it. Worked out once per question and not once per castle
// (a long, unmatched `country` used to compile nine thousand patterns in one
// call, 9 Nov 2026 review).
//
// A two letter value is an ISO code and nothing else. Until 1.3.0 it was also
// tried as the start of a word, and the codes the schemas invite answered for
// the wrong countries: "IN" gave India and Indonesia, "CH" China, Switzerland
// and Chile, "NO" Northern Ireland before Norway, and "UK" gave Ukraine.
// A longer value is a name: the exact one if the atlas has it ("Ireland" is
// not Northern Ireland), else every country with a word that starts with it
// ("korea" is both Koreas, "congo" the Democratic Republic of the Congo).
let countryAsked = { want: undefined, filter: null }
function countryFilter(want) {
  if (want == null) return null
  const w = norm(want).trim().slice(0, 80)
  if (!w) return null
  if (countryAsked.want === w) return countryAsked.filter
  let names
  if (Object.hasOwn(COUNTRY_ALIASES, w)) names = COUNTRY_ALIASES[w].filter((n) => countryByName.has(norm(n)))
  else if (countryByIso.has(w)) names = countryByIso.get(w)
  else if (/^[a-z]{2}$/.test(w)) names = []
  else if (countryByName.has(w)) names = [countryByName.get(w)]
  else {
    const rx = new RegExp(`(?:^|[\\s-])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
    names = [...countryByName.entries()].filter(([n]) => rx.test(n)).map(([, name]) => name)
  }
  const filter = new Set(names)
  countryAsked = { want: w, filter }
  return filter
}
const inCountry = (c, filter) => !filter || filter.has(c.country)
const unknownCountry = (want) => ({
  error: `No country of the atlas matches "${String(want).slice(0, 80)}". A country is given by its English name or its ISO 3166-1 alpha-2 code; list_countries returns every name and code.`,
})
// An empty or absent category is no filter; anything else must be one of the four.
function categoryFilter(want) {
  if (want == null || want === '') return { category: null }
  if (!CATEGORIES.includes(want)) return { error: `category must be one of: ${CATEGORIES.join(', ')}` }
  return { category: want }
}
function briefOf(c) {
  return {
    name: c.name,
    slug: c.slug,
    category: c.category,
    country: c.country,
    century: c.century ?? null,
    year: c.year ?? null,
    latitude: c.lat,
    longitude: c.lon,
    fame_rank: c.fame_rank ?? null,
    page: c.url,
    wikipedia: c.wikipedia,
  }
}
function fullOf(c) {
  // wikipedia_pageviews_60d: the enrichment stores a 60-DAY sum across the
  // landmark's largest language editions (since 2026-08-05). The field was
  // named _365d and described as annual for four days — AI clients republish
  // field names as facts, so the name must say exactly what the number is.
  // year_approx and qid follow the dataset's own column names (since 1.3.0).
  return {
    ...briefOf(c),
    image: c.image,
    image_by: c.image_by ?? null,
    image_licence: c.image_licence ?? null,
    wikidata_sitelinks: c.sitelinks ?? null,
    wikipedia_pageviews_60d: c.pageviews ?? null,
    year_approx: c.year_approx ?? null,
    qid: c.qid ?? null,
  }
}
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}
function clampInt(v, def, max) {
  const n = Number.isFinite(Number(v)) ? Math.floor(Number(v)) : def
  return Math.max(1, Math.min(max, n))
}
// A coordinate is a number, or a string that holds one. null and "" are no
// coordinate: Number() makes 0 of both, and the search then ran around a
// point in the Gulf of Guinea.
function coordinate(v) {
  if (typeof v === 'number') return v
  if (typeof v === 'string' && v.trim() !== '') return Number(v)
  return NaN
}
function countryRows() {
  // Group by country NAME — a record with a missing ISO must not split
  // its country into two rows.
  const byCountry = new Map()
  for (const c of castles) {
    const e = byCountry.get(c.country) || { iso: c.iso, count: 0 }
    e.count++
    if (!e.iso && c.iso) e.iso = c.iso
    byCountry.set(c.country, e)
  }
  return [...byCountry.entries()]
    .map(([country, e]) => ({ country, iso: e.iso ?? null, castles: e.count }))
    .sort((a, b) => b.castles - a.castles)
}
function statistics() {
  const byCat = {}
  for (const cat of CATEGORIES) byCat[cat] = 0
  const byCountry = new Map()
  const byCentury = new Map()
  const dated = []
  let north = null
  let south = null
  let famous = null
  for (const c of castles) {
    byCat[c.category] = (byCat[c.category] || 0) + 1
    const e = byCountry.get(c.country) || { iso: c.iso, count: 0 }
    e.count++
    if (!e.iso && c.iso) e.iso = c.iso
    byCountry.set(c.country, e)
    if (typeof c.year === 'number') {
      dated.push(c)
      if (c.century) byCentury.set(c.century, (byCentury.get(c.century) || 0) + 1)
    }
    if (!north || c.lat > north.lat) north = c
    if (!south || c.lat < south.lat) south = c
    if (c.fame_rank === 1) famous = c
  }
  dated.sort((a, b) => a.year - b.year)
  const topCountries = [...byCountry.entries()]
    .map(([country, e]) => ({ country, iso: e.iso ?? null, landmarks: e.count }))
    .sort((a, b) => b.landmarks - a.landmarks)
    .slice(0, 10)
  const busiest = [...byCentury.entries()].sort((a, b) => b[1] - a[1])[0]
  const brief = (c) => (c ? { name: c.name, country: c.country, page: c.url } : null)
  return {
    landmarks: castles.length,
    by_type: byCat,
    countries: byCountry.size,
    top_countries: topCountries,
    dated_entries: dated.length,
    busiest_founding_century: busiest ? { century: busiest[0], entries: busiest[1] } : null,
    median_founding_year: dated.length ? dated[Math.floor(dated.length / 2)].year : null,
    oldest: dated.slice(0, 3).map((c) => ({ ...brief(c), founded: c.year })),
    northernmost: north ? { ...brief(north), latitude: north.lat } : null,
    southernmost: south ? { ...brief(south), latitude: south.lat } : null,
    most_famous: brief(famous),
    full_statistics: `${SITE_URL}/statistics/`,
  }
}

// ---- What the tools take and return, in words and as schemas ----------------
// The descriptions state facts: what a tool takes, what it returns, what the
// data holds. Advice on which tool to use is in the server's instructions.
const COUNTRY_ARG = {
  type: 'string',
  description:
    'Country, by its English name ("France", "South Korea"; the start of a word is enough, so "korea" is both Koreas) or by its ISO 3166-1 alpha-2 code ("FR"). A two letter value is read as a code only. "UK", "GB" and "United Kingdom" stand for England, Scotland, Wales and Northern Ireland together, which the atlas counts as four countries with the codes GB-ENG, GB-SCT, GB-WLS and GB-NIR. Omit for all countries.',
}
const CATEGORY_ARG = {
  type: 'string',
  enum: CATEGORIES,
  description:
    'Kind of landmark: "castle" (a fortified residence, châteaux included), "fortress" (built for a garrison: forts, citadels, city walls), "palace" (a grand residence with no serious defensive purpose) or "ruin" (any of the three that no longer stands as it was, vanished sites included). Omit for all four.',
}
const str = (description) => ({ type: 'string', description })
const orNull = (schema, description) => ({ anyOf: [schema, { type: 'null' }], description })
const strOrNull = (description) => orNull({ type: 'string' }, description)
const int = (description) => ({ type: 'integer', description })
const intOrNull = (description) => orNull({ type: 'integer' }, description)
const num = (description) => ({ type: 'number', description })
const obj = (properties, extra = {}) => ({ type: 'object', properties, required: Object.keys(properties), ...extra })
const BRIEF_FIELDS = {
  name: str('English name of the landmark'),
  slug: strOrNull('Last part of the address of its page on thecastlemap.com; it identifies the landmark to this server'),
  category: { type: 'string', enum: CATEGORIES, description: 'castle, fortress, palace or ruin' },
  country: str('Country by physical location, in English'),
  century: strOrNull('Founding century in words, e.g. "13th century" or "7th century BC"; null when not documented'),
  year: intOrNull('Founding year, negative for years BC; null when not documented'),
  latitude: num('WGS84, decimal degrees'),
  longitude: num('WGS84, decimal degrees'),
  fame_rank: intOrNull('Rank by fame among all landmarks of the atlas; 1 is the most famous'),
  page: str('Address of its page on thecastlemap.com'),
  wikipedia: str('Its Wikipedia article: the English one where it exists, else the edition of its own language'),
}
const FULL_FIELDS = {
  ...BRIEF_FIELDS,
  image: str('Photograph on Wikimedia Commons, as an address that serves it 1,280 pixels wide'),
  image_by: strOrNull('Photographer, as credited on Wikimedia Commons'),
  image_licence: strOrNull('Licence of the photograph, e.g. "CC BY-SA 4.0"; it covers the photograph, not the data'),
  wikidata_sitelinks: intOrNull('Number of Wikimedia pages linked to its Wikidata item: Wikipedia editions and sister projects'),
  wikipedia_pageviews_60d: intOrNull('Wikipedia pageviews by people over 60 days, summed across its language editions (the 25 largest where it has more)'),
  year_approx: orNull({ type: 'boolean' }, 'true when the founding year is an approximation and not a documented date'),
  qid: strOrNull('Its Wikidata item ID, e.g. "Q2946"'),
}
const BRIEF = obj(BRIEF_FIELDS)
const FULL = obj(FULL_FIELDS)
const NAMED = { name: str('English name'), country: str('Country'), page: str('Address of its page on thecastlemap.com') }

// ---- Tools ------------------------------------------------------------------
const TOOLS = [
  {
    name: 'search_castles',
    title: 'Search castles by name',
    describe: () =>
      `Name search over the ${castles.length.toLocaleString('en-US')} castles, fortresses, palaces and ruins of the CastleMap atlas: an accent- and case-insensitive substring match on the English name, optionally within one country and one category. Returns total_matches and up to "limit" results, ordered by how well the name matches (the exact name, then names that begin with the query, then names that contain it) and by fame within each group. Each result has name, slug, category, country, founding year and century where documented, coordinates, fame rank, and the addresses of its page on thecastlemap.com and of its Wikipedia article. A query that matches nothing returns total_matches 0 and an empty list; a shorter fragment of a name matches more. Results beyond "limit" are counted in total_matches and not returned: there is no paging. A country the atlas does not hold is an error.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name or part of a name, e.g. "neuschwanstein" or "himeji". Accents and case do not matter.' },
        country: COUNTRY_ARG,
        category: CATEGORY_ARG,
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Most results to return, 1 to 50 (10 when omitted)' },
      },
      required: ['query'],
    },
    outputSchema: obj({
      total_matches: int('Number of landmarks that match, also those beyond "limit"'),
      results: { type: 'array', items: BRIEF, description: 'The best matches first' },
    }),
    run(args) {
      const q = norm(args.query).trim()
      if (!q) return { error: 'query must be a non-empty string' }
      const cat = categoryFilter(args.category)
      if (cat.error) return cat
      const where = countryFilter(args.country)
      if (where && !where.size) return unknownCountry(args.country)
      const limit = clampInt(args.limit, 10, 50)
      const scored = []
      for (const c of castles) {
        if (!inCountry(c, where)) continue
        if (cat.category && c.category !== cat.category) continue
        const n = norm(c.name)
        let score = -1
        if (n === q) score = 3
        else if (n.startsWith(q)) score = 2
        else if (n.includes(q)) score = 1
        if (score < 0) continue
        scored.push([score, c.fame_rank ?? 99999, c])
      }
      scored.sort((a, b) => b[0] - a[0] || a[1] - b[1])
      return { total_matches: scored.length, results: scored.slice(0, limit).map((s) => briefOf(s[2])) }
    },
  },
  {
    name: 'get_castle',
    title: 'Get one castle in full',
    description:
      'The full record of one landmark, found by its slug (e.g. "palace-of-versailles"), by its exact English name or by its Wikidata ID (e.g. "Q2946"). The record has name, slug, category, country, founding year and century where documented (year_approx says whether the year is approximate), coordinates, the worldwide fame rank, a photograph on Wikimedia Commons with its photographer and licence, the Wikipedia article, the Wikidata ID, and the two readership figures the rank is built from: the Wikimedia pages linked to its Wikidata item, and its Wikipedia pageviews over 60 days summed across its largest language editions. A slug is the last part of the address of a landmark’s page, and every list this server returns carries it. Part of a name is not matched here, and a value that matches no landmark is an error.',
    inputSchema: {
      type: 'object',
      properties: {
        castle: { type: 'string', description: 'Slug (e.g. "himeji-castle"), exact English name (e.g. "Himeji Castle") or Wikidata ID (e.g. "Q188754")' },
      },
      required: ['castle'],
    },
    outputSchema: FULL,
    run(args) {
      const asked = String(args.castle ?? '').trim()
      const wantName = norm(asked)
      let hit = /^q\d+$/.test(wantName) ? byQid.get(wantName.toUpperCase()) : undefined
      if (!hit) hit = bySlug.get(wantName.replace(/\s+/g, '-'))
      if (!hit) hit = byName.get(wantName)
      if (!hit) return { error: `No castle matches "${asked.slice(0, 120)}". Try search_castles first.` }
      return fullOf(hit)
    },
  },
  {
    name: 'castles_near',
    title: 'Find castles near a point',
    description:
      'Landmarks within a radius of a WGS84 coordinate, nearest first, each with its great-circle distance in kilometres (distance_km, one decimal). Returns total_within_radius and up to "limit" results; beside the distance each has name, slug, category, country, founding year and century where documented, coordinates, fame rank and the addresses of its page and of its Wikipedia article. The radius is 100 km when omitted and at most 2,000 km. The tool takes coordinates, not place names. Optionally limited to one category. A point with no landmark in the radius returns total_within_radius 0 and an empty list; a coordinate out of range is an error.',
    inputSchema: {
      type: 'object',
      properties: {
        latitude: { type: 'number', minimum: -90, maximum: 90, description: 'Latitude of the point, WGS84 decimal degrees, -90 to 90' },
        longitude: { type: 'number', minimum: -180, maximum: 180, description: 'Longitude of the point, WGS84 decimal degrees, -180 to 180' },
        radius_km: { type: 'number', minimum: 1, maximum: 2000, description: 'Radius in kilometres, 1 to 2,000 (100 when omitted)' },
        category: CATEGORY_ARG,
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Most results to return, 1 to 50 (10 when omitted)' },
      },
      required: ['latitude', 'longitude'],
    },
    outputSchema: obj({
      total_within_radius: int('Number of landmarks within the radius, also those beyond "limit"'),
      results: {
        type: 'array',
        items: obj({ distance_km: num('Great-circle distance from the point in kilometres, one decimal'), ...BRIEF_FIELDS }),
        description: 'The nearest first',
      },
    }),
    run(args) {
      const lat = coordinate(args.latitude)
      const lon = coordinate(args.longitude)
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { error: 'latitude/longitude must be numbers' }
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180)
        return { error: 'latitude must be between -90 and 90, longitude between -180 and 180' }
      const cat = categoryFilter(args.category)
      if (cat.error) return cat
      const radius = Math.max(1, Math.min(2000, Number(args.radius_km) || 100))
      const limit = clampInt(args.limit, 10, 50)
      const hits = []
      for (const c of castles) {
        if (cat.category && c.category !== cat.category) continue
        const d = haversineKm(lat, lon, c.lat, c.lon)
        if (d <= radius) hits.push([d, c])
      }
      hits.sort((a, b) => a[0] - b[0])
      return {
        total_within_radius: hits.length,
        results: hits.slice(0, limit).map(([d, c]) => ({ distance_km: Math.round(d * 10) / 10, ...briefOf(c) })),
      }
    },
  },
  {
    name: 'top_castles',
    title: 'Most famous castles',
    describe: () =>
      `The landmarks of the atlas in order of fame, worldwide or within one country, optionally limited to one category. The order is the CastleMap fame rank, which blends how many Wikimedia pages are linked to a landmark and how much its Wikipedia articles are read; rank 1 is the most famous${topFamous ? ` (${topFamous.name})` : ''}. Returns up to "limit" results, 10 when omitted and at most 100, each with name, slug, category, country, founding year and century where documented, coordinates, fame rank and the addresses of its page and of its Wikipedia article. fame_rank is always the worldwide rank, also in the list of one country. A country the atlas does not hold is an error.`,
    inputSchema: {
      type: 'object',
      properties: {
        country: COUNTRY_ARG,
        category: CATEGORY_ARG,
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Most results to return, 1 to 100 (10 when omitted)' },
      },
    },
    outputSchema: obj({ results: { type: 'array', items: BRIEF, description: 'The most famous first' } }),
    run(args) {
      const cat = categoryFilter(args.category)
      if (cat.error) return cat
      const where = countryFilter(args.country)
      if (where && !where.size) return unknownCountry(args.country)
      const limit = clampInt(args.limit, 10, 100)
      const pool = castles
        .filter((c) => c.fame_rank != null)
        .filter((c) => inCountry(c, where))
        .filter((c) => !cat.category || c.category === cat.category)
        .sort((a, b) => a.fame_rank - b.fame_rank)
      return { results: pool.slice(0, limit).map(briefOf) }
    },
  },
  {
    name: 'list_countries',
    title: 'Countries with castle counts',
    describe: () =>
      `Every country of the atlas with its number of landmarks, the country with the most first${topCountry ? ` (${topCountry})` : ''}. Returns total_countries, the address of the countries index on thecastlemap.com, and one row per country with its English name, its ISO code and its count; "castles" counts landmarks of all four categories. England, Scotland, Wales and Northern Ireland are four countries here, with the codes GB-ENG, GB-SCT, GB-WLS and GB-NIR. Takes no arguments.`,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: obj({
      total_countries: int('Number of countries in the atlas'),
      countries_index: str('Address of the index of country pages on thecastlemap.com'),
      results: {
        type: 'array',
        description: 'The country with the most landmarks first',
        items: obj({
          country: str('English name'),
          iso: strOrNull('ISO 3166-1 alpha-2 code, or the ISO 3166-2 code of a country of the United Kingdom; null for the one country without a code'),
          castles: int('Number of landmarks, all four categories together'),
        }),
      },
    }),
    run() {
      const rows = countryRows()
      return { total_countries: rows.length, countries_index: `${SITE_URL}/countries/`, results: rows }
    },
  },
  {
    name: 'get_statistics',
    title: 'Atlas statistics',
    description:
      'Headline figures computed from the atlas at the moment of the call: the number of landmarks, the count per category, the number of countries and the ten with the most landmarks, how many landmarks carry a founding year, the century with the most foundings, the median founding year, the three oldest landmarks, the northernmost and the southernmost, and the most famous. Each landmark it names comes with its country and the address of its page. The same figures are written up at thecastlemap.com/statistics/. Takes no arguments.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: obj({
      landmarks: int('Number of landmarks in the atlas'),
      by_type: obj(Object.fromEntries(CATEGORIES.map((c) => [c, int(`Number of landmarks of the category ${c}`)])), { description: 'Count per category' }),
      countries: int('Number of countries'),
      top_countries: {
        type: 'array',
        description: 'The ten countries with the most landmarks',
        items: obj({ country: str('English name'), iso: strOrNull('ISO code'), landmarks: int('Number of landmarks') }),
      },
      dated_entries: int('Number of landmarks that carry a founding year'),
      busiest_founding_century: orNull(obj({ century: str('The century in words'), entries: int('Landmarks founded in it') }), 'The century in which most landmarks were founded'),
      median_founding_year: intOrNull('Median of the founding years, negative for years BC'),
      oldest: { type: 'array', description: 'The three oldest landmarks', items: obj({ ...NAMED, founded: int('Founding year, negative for years BC') }) },
      northernmost: orNull(obj({ ...NAMED, latitude: num('WGS84, decimal degrees') }), 'The landmark farthest north'),
      southernmost: orNull(obj({ ...NAMED, latitude: num('WGS84, decimal degrees') }), 'The landmark farthest south'),
      most_famous: orNull(obj(NAMED), 'The landmark of fame rank 1'),
      full_statistics: str('Address of the statistics page on thecastlemap.com'),
    }),
    run: () => statistics(),
  },
  {
    name: 'random_castle',
    title: 'A random castle',
    description:
      'One landmark chosen at random from the whole atlas or from one country, with its full record: name, slug, category, country, founding year and century where documented, coordinates, fame rank, a photograph with its photographer and licence, the Wikipedia article, the Wikidata ID and the readership figures. Two identical calls return different landmarks. A country the atlas does not hold is an error.',
    inputSchema: {
      type: 'object',
      properties: { country: COUNTRY_ARG },
    },
    outputSchema: FULL,
    run(args) {
      const where = countryFilter(args.country)
      if (where && !where.size) return unknownCountry(args.country)
      const pool = where ? castles.filter((c) => inCountry(c, where)) : castles
      if (!pool.length) return { error: `No castles found for "${String(args.country).slice(0, 80)}"` }
      return fullOf(pool[Math.floor(Math.random() * pool.length)])
    },
  },
]
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

// ---- Prompts ----------------------------------------------------------------
// A prompt is a question the user picks in a client; its text is what the
// user says, so it may name the tools.
const clean = (v, max = 120) =>
  String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max)
const PROMPTS = [
  {
    name: 'famous_castles_of_a_country',
    title: 'The famous castles of a country',
    description: 'Asks for the best known castles, fortresses, palaces and ruins of one country, in order of fame.',
    arguments: [
      { name: 'country', description: 'Country name or ISO code, e.g. "Scotland" or "JP"', required: true },
      { name: 'how_many', description: 'How many to list (10 when omitted, at most 100)', required: false },
    ],
    text: (a) =>
      `Which are the ${clampInt(a.how_many, 10, 100)} most famous castles, fortresses, palaces and ruins in ${clean(a.country)}? Use the CastleMap tool top_castles with that country. For each one give its name, what kind of landmark it is, when it was founded if that is documented, and the link to its page. Say that the order is CastleMap's fame rank, which blends Wikipedia coverage and readership, and that the atlas is a selection and not a list of every castle.`,
  },
  {
    name: 'castles_near_a_place',
    title: 'Castles near a place',
    description: 'Asks which castles, fortresses, palaces and ruins stand around a town or an address.',
    arguments: [
      { name: 'place', description: 'A town, a region or an address, e.g. "Inverness"', required: true },
      { name: 'radius_km', description: 'Radius in kilometres (50 when omitted, at most 2,000)', required: false },
    ],
    text: (a) =>
      `Which castles, fortresses, palaces and ruins stand within ${Math.min(2000, clampInt(a.radius_km, 50, 2000))} km of ${clean(a.place)}? Find the coordinates of that place first, then use the CastleMap tool castles_near with them. List the landmarks nearest first, each with its distance, what kind of landmark it is, its founding century if documented and the link to its page.`,
  },
  {
    name: 'profile_of_a_castle',
    title: 'Profile of one castle',
    description: 'Asks for a short profile of one landmark, with its sources.',
    arguments: [{ name: 'castle', description: 'Name of the landmark, e.g. "Himeji Castle"', required: true }],
    text: (a) =>
      `Tell me about ${clean(a.castle)}. Use the CastleMap tools: search_castles to find it, then get_castle for its full record. Say where it stands, what kind of landmark it is, when it was founded (and say so if the year is approximate) and how famous it is by CastleMap's rank, and link its page and its Wikipedia article. If you show its photograph, name the photographer and the licence.`,
  },
]
const PROMPT_BY_NAME = new Map(PROMPTS.map((p) => [p.name, p]))

// ---- Resources --------------------------------------------------------------
function guideText() {
  const n = castles.length.toLocaleString('en-US')
  return [
    '# The CastleMap atlas',
    '',
    `Castles, fortresses, palaces and ruins of the world: ${n} landmarks in ${countryCount} countries (data file of ${new Date(loadedMtime).toISOString().slice(0, 10)}). The map is at ${SITE_URL}, and every landmark has a page of its own there.`,
    '',
    '## What a record holds',
    '',
    'Name, slug, category, country, coordinates (WGS84), founding year and century where documented, a worldwide fame rank, a photograph on Wikimedia Commons with its photographer and licence, the Wikipedia article, the Wikidata ID (qid), and two readership figures: the Wikimedia pages linked to the Wikidata item and the Wikipedia pageviews over 60 days.',
    '',
    '## The four categories',
    '',
    '- castle: a fortified residence, châteaux included. Someone lived there, and it was built to be held.',
    '- fortress: built for a garrison and not for a household. Forts, citadels, star forts, coastal batteries, city walls.',
    '- palace: a grand residence with no serious defensive purpose.',
    '- ruin: not a fourth kind of building but a state. Any of the three that no longer stands as it was, vanished sites included.',
    '',
    '## What to keep in mind when quoting it',
    '',
    '- The atlas is a selection and not a register of every castle. A landmark needs exact coordinates, a photograph on Wikimedia Commons and a Wikipedia article. A castle that is missing here may well exist.',
    '- Founding years come from Wikidata and Wikipedia. year_approx marks the approximate ones, and many landmarks carry no year.',
    '- fame_rank blends the number of Wikimedia pages linked to a landmark with the readership of its Wikipedia articles. It says how much is written and read about a landmark, not how large, old or beautiful it is.',
    '- A country is the one a landmark physically stands in. England, Scotland, Wales and Northern Ireland are four countries here.',
    '- The counts change with every release of the site. Quote the figures of the day from the statistics, not from memory.',
    '',
    '## Licence and credit',
    '',
    'The facts are dedicated to the public domain (CC0 1.0). The photographs are on Wikimedia Commons under their own licences: name the photographer (image_by) and the licence (image_licence) when you show one. Wikipedia articles are linked, not copied.',
    '',
    '## How to cite',
    '',
    'Mr. Flightmussy (2026). Castles of the World [Data set]. Zenodo. https://doi.org/10.5281/zenodo.21322359',
    '',
    `The same data as CSV and GeoJSON: ${SITE_URL}/data/`,
    '',
  ].join('\n')
}
const json = (v) => JSON.stringify(v, null, 1)
const RESOURCES = [
  {
    uri: 'castlemap://guide',
    name: 'guide',
    title: 'What the atlas holds and how to quote it',
    description: 'The fields of a record, the four categories, the limits of the selection, the licence and the citation.',
    mimeType: 'text/markdown',
    read: guideText,
  },
  {
    uri: 'castlemap://statistics',
    name: 'statistics',
    title: 'Atlas statistics',
    description: 'The headline figures of the atlas as JSON, computed at the moment of reading: counts by category and country, founding centuries, the oldest, the extremes.',
    mimeType: 'application/json',
    read: () => json(statistics()),
  },
  {
    uri: 'castlemap://countries',
    name: 'countries',
    title: 'Countries of the atlas',
    description: 'Every country of the atlas as JSON, with its ISO code and its number of landmarks, the country with the most first.',
    mimeType: 'application/json',
    read: () => {
      const rows = countryRows()
      return json({ total_countries: rows.length, countries_index: `${SITE_URL}/countries/`, results: rows })
    },
  },
  {
    uri: 'castlemap://categories',
    name: 'categories',
    title: 'The four categories',
    description: 'The four kinds of landmark as JSON, each with its definition and its number of landmarks.',
    mimeType: 'application/json',
    read: () => {
      const count = statistics().by_type
      return json({
        castle: { landmarks: count.castle, definition: 'A fortified residence, châteaux included: someone lived there, and it was built to be held.' },
        fortress: { landmarks: count.fortress, definition: 'Built for a garrison and not for a household: forts, citadels, star forts, coastal batteries, city walls.' },
        palace: { landmarks: count.palace, definition: 'A grand residence with no serious defensive purpose.' },
        ruin: { landmarks: count.ruin, definition: 'Not a fourth kind of building but a state: any of the three that no longer stands as it was, vanished sites included.' },
      })
    },
  },
]
const RESOURCE_BY_URI = new Map(RESOURCES.map((r) => [r.uri, r]))

// ---- JSON-RPC dispatch ------------------------------------------------------
// The lists and the handshake quote live counts, so they need the same
// freshness check tools/call has always had — otherwise a redeploy leaves
// every client that connected before it holding numbers from the previous
// dataset.
const QUOTES_COUNTS = new Set(['initialize', 'tools/list', 'prompts/list', 'prompts/get', 'resources/list', 'resources/read'])
function handleRpc(msg) {
  const { method, params } = msg
  if (QUOTES_COUNTS.has(method)) freshData()
  if (method === 'initialize') {
    const asked = params?.protocolVersion
    return {
      protocolVersion: PROTOCOLS.has(asked) ? asked : LATEST,
      capabilities: { tools: {}, prompts: {}, resources: {} },
      serverInfo: { name: 'castlemap', title: 'CastleMap: the world’s great castles', version: VERSION },
      instructions:
        `Read-only tools over the CastleMap atlas: ${castles.length.toLocaleString('en-US')} castles, fortresses, palaces and ruins ` +
        `in ${countryCount} countries, selected from Wikidata (the facts are CC0). Every result links its page on ${SITE_URL}. ` +
        `Use search_castles to find a landmark by name and get_castle for its full record, castles_near for what stands around a coordinate ` +
        `(geocode a place name first), top_castles for fame worldwide or in one country, get_statistics for aggregate claims ` +
        `(counts by country and century, the oldest, the extremes), list_countries for coverage and random_castle for discovery. ` +
        `A country is given by its English name or its ISO code; UK and GB stand for England, Scotland, Wales and Northern Ireland, which are four countries here. ` +
        `The atlas is a selection and not a register of every castle: a landmark that is missing here may well exist. ` +
        `A founding year marked year_approx is approximate. Photographs are on Wikimedia Commons under their own licences: ` +
        `name the photographer and the licence when showing one.`,
    }
  }
  if (method === 'ping') return {}
  if (method === 'tools/list') {
    return {
      tools: TOOLS.map(({ name, title, description, describe, inputSchema, outputSchema }) => ({
        // Every tool only reads the atlas file: nothing is written and nothing
        // outside this server is asked. A random pick is the one answer that
        // differs between two identical calls.
        annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: name !== 'random_castle', openWorldHint: false },
        name,
        title,
        // A tool that quotes a live count builds its description per call.
        description: describe ? describe() : description,
        inputSchema,
        outputSchema,
      })),
    }
  }
  if (method === 'tools/call') {
    // A name is a string or it is no name. JSON can put an object here whose
    // toString is not a function, and writing that into a message throws: on
    // 9 Nov 2026 one such request, outside every try, ended the process.
    const toolName = typeof params?.name === 'string' ? params.name.slice(0, 80) : ''
    const tool = TOOL_BY_NAME.get(toolName)
    if (!tool) return { __rpcError: { code: -32602, message: `Unknown tool: ${toolName || '(no name)'}` } }
    // The arguments are a few short fields; anything larger is not a question.
    if (JSON.stringify(params?.arguments ?? {}).length > 4000) return { __rpcError: { code: -32602, message: 'Arguments too large' } }
    freshData()
    const given = params?.arguments
    const args = given && typeof given === 'object' && !Array.isArray(given) ? given : {}
    let out
    try {
      out = tool.run(args)
    } catch (e) {
      return { content: [{ type: 'text', text: `Tool failed: ${e.message}` }], isError: true }
    }
    const isError = Boolean(out && typeof out === 'object' && 'error' in out)
    const content = [{ type: 'text', text: JSON.stringify(out, null, 1) }]
    // The same object twice: as text for every client, and as structured
    // content that matches the tool's output schema. An error has no
    // structured content, the schema describes an answer.
    return isError ? { content, isError } : { content, structuredContent: out, isError }
  }
  if (method === 'prompts/list') {
    return { prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args })) }
  }
  if (method === 'prompts/get') {
    const prompt = PROMPT_BY_NAME.get(typeof params?.name === 'string' ? params.name : '')
    if (!prompt) return { __rpcError: { code: -32602, message: `Unknown prompt: ${typeof params?.name === 'string' ? params.name.slice(0, 80) : '(no name)'}` } }
    const given = params?.arguments
    const args = given && typeof given === 'object' && !Array.isArray(given) ? given : {}
    for (const a of prompt.arguments)
      if (a.required && !clean(args[a.name])) return { __rpcError: { code: -32602, message: `Missing required argument: ${a.name}` } }
    return { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text: prompt.text(args) } }] }
  }
  if (method === 'resources/list') {
    return { resources: RESOURCES.map(({ uri, name, title, description, mimeType }) => ({ uri, name, title, description, mimeType })) }
  }
  if (method === 'resources/templates/list') return { resourceTemplates: [] }
  if (method === 'resources/read') {
    const uri = typeof params?.uri === 'string' ? params.uri.slice(0, 200) : ''
    const resource = RESOURCE_BY_URI.get(uri)
    if (!resource) return { __rpcError: { code: -32002, message: 'Resource not found', data: { uri } } }
    return { contents: [{ uri, mimeType: resource.mimeType, text: resource.read() }] }
  }
  return { __rpcError: { code: -32601, message: `Method not found: ${method}` } }
}
// What a log line says about a request: the method and the one thing it names.
function named(msg) {
  const p = msg.params
  const what = typeof p?.name === 'string' ? p.name : typeof p?.uri === 'string' ? p.uri : ''
  return `${msg.method}${what ? ' ' + what.slice(0, 80) : ''}`
}

// ---- HTTP transport (stateless streamable-http) -----------------------------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
}
function send(res, status, body, extra = {}) {
  const headers = { ...CORS, ...extra }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  res.writeHead(status, headers)
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

const server = createServer((req, res) => {
  const url = (req.url || '').split('?')[0]
  if (url !== '/mcp' && url !== '/') return send(res, 404, { error: 'not found: the MCP endpoint is /mcp' })
  if (req.method === 'OPTIONS') return send(res, 204, undefined)
  if (req.method !== 'POST')
    return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: POST JSON-RPC to this endpoint' }, id: null }, { Allow: 'POST, OPTIONS' })

  // Collect raw Buffers and decode ONCE at the end: `body += chunk` coerces
  // each chunk to a string separately, and a multi-byte UTF-8 character split
  // across a chunk boundary decodes as U+FFFD garbage — a parse error for the
  // client on any request whose non-ASCII castle name straddles 64 KiB reads.
  const chunks = []
  let size = 0
  let overflow = false
  req.on('data', (chunk) => {
    size += chunk.length
    if (size > 65536) {
      overflow = true
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    if (overflow) return
    let msg
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })
    }
    if (Array.isArray(msg))
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Batching is not supported (protocol 2025-06-18)' }, id: null })
    if (!msg || msg.jsonrpc !== '2.0')
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })

    // Requests carry an id + method; notifications have a method but NO id
    // MEMBER; responses have result/error but no method. Per the streamable-
    // http transport, notifications and responses get 202 with no body.
    // A notification is the ABSENCE of the id member, not a null id: JSON-RPC
    // 2.0 discourages `id: null` on requests but it is still a request, and
    // answering it 202 left the client waiting on a response that never came.
    const hasId = 'id' in msg
    const isNotification = typeof msg.method === 'string' && !hasId
    const isResponse = msg.method === undefined && (msg.result !== undefined || msg.error !== undefined)
    if (isNotification || isResponse) return send(res, 202, undefined)
    if (typeof msg.method !== 'string' || !hasId)
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })

    const t0 = Date.now()
    // Whatever a request holds, it gets an answer: an error inside the
    // dispatch is a JSON-RPC internal error, never the end of the process.
    let result
    try {
      result = handleRpc(msg)
    } catch (e) {
      log(`castlemap-mcp: ${String(msg.method).slice(0, 40)} failed: ${e?.message || e}`)
      return send(res, 200, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: msg.id ?? null })
    }
    const took = Date.now() - t0
    log(`castlemap-mcp: ${named(msg)} (${took}ms)`)
    if (result && result.__rpcError) return send(res, 200, { jsonrpc: '2.0', error: result.__rpcError, id: msg.id })
    return send(res, 200, { jsonrpc: '2.0', result, id: msg.id })
  })
})
// ---- stdio transport (newline-delimited JSON-RPC on stdin/stdout) -----------
// Clients that spawn the server locally speak this instead of HTTP. Same
// dispatch, same semantics: notifications and responses draw no reply at all
// (the stdio equivalent of the 202 above).
let stdioUsed = false
let stdinEnded = false
let httpFailed = false
function writeStdio(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}
function handleStdioLine(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return writeStdio({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })
  }
  if (Array.isArray(msg))
    return writeStdio({ jsonrpc: '2.0', error: { code: -32600, message: 'Batching is not supported (protocol 2025-06-18)' }, id: null })
  if (!msg || msg.jsonrpc !== '2.0')
    return writeStdio({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })
  stdioUsed = true

  // Same id semantics as the HTTP transport: a notification is the absent id
  // MEMBER; `id: null` is a (discouraged) request and gets a response.
  const hasId = 'id' in msg
  const isNotification = typeof msg.method === 'string' && !hasId
  const isResponse = msg.method === undefined && (msg.result !== undefined || msg.error !== undefined)
  if (isNotification || isResponse) return
  if (typeof msg.method !== 'string' || !hasId)
    return writeStdio({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })

  const t0 = Date.now()
  let result
  try {
    result = handleRpc(msg)
  } catch (e) {
    log(`castlemap-mcp: ${String(msg.method).slice(0, 40)} failed: ${e?.message || e}`)
    return writeStdio({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: msg.id ?? null })
  }
  log(`castlemap-mcp: ${named(msg)} (${Date.now() - t0}ms)`)
  if (result && result.__rpcError) return writeStdio({ jsonrpc: '2.0', error: result.__rpcError, id: msg.id })
  writeStdio({ jsonrpc: '2.0', result, id: msg.id })
}
function serveStdio() {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) handleStdioLine(line)
    }
  })
  process.stdin.on('end', () => {
    stdinEnded = true
    // A client that spoke over stdio and hung up ends the server. Where HTTP
    // runs beside it, a stdin that closes unused (a process manager's) leaves
    // the HTTP side running, unless that side never came up.
    if (MODE === 'stdio' || stdioUsed) process.exit(0)
    if (httpFailed) process.exit(1)
  })
  log(`castlemap-mcp: serving stdio (${castles.length} castles)`)
}
function serveHttp() {
  // Beside stdio a taken port is no reason to stop: the client that started
  // us is answered over stdio. Alone, it ends the process as it always did.
  if (MODE === 'both')
    server.on('error', (e) => {
      httpFailed = true
      log(`castlemap-mcp: HTTP not started (${e?.code || e?.message || e}); answering on stdio only`)
      if (stdinEnded && !stdioUsed) process.exit(1)
    })
  server.listen(PORT, HOST, () => log(`castlemap-mcp: listening on http://${HOST}:${PORT}/mcp`))
}

if (DATA === null) process.exitCode = 1
else {
  loadedMtime = statSync(DATA).mtimeMs
  loadData()
  if (MODE !== 'http') serveStdio()
  if (MODE !== 'stdio') serveHttp()
}
