#!/usr/bin/env node
/**
 * Self-test of the CastleMap MCP server: starts server.mjs the ways a client
 * or a directory starts it and checks every answer. No dependencies.
 *
 *   node selftest.mjs <castles.geojson> [--against <older server.mjs>]
 *
 * With --against, the answers of the older server are compared with the new
 * ones for calls whose answer is meant to be unchanged.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, 'server.mjs')
// The version the server says it is: read from its source, so this file needs no edit at a release.
const VERSION = readFileSync(SERVER, 'utf8').match(/const VERSION = '([^']+)'/)[1]
const argv = process.argv.slice(2)
const againstAt = argv.indexOf('--against')
const AGAINST = againstAt >= 0 ? resolve(argv[againstAt + 1]) : null
const ATLAS = resolve(argv.filter((a, i) => !a.startsWith('--') && (againstAt < 0 || i !== againstAt + 1))[0] || join(HERE, 'castles.geojson'))
if (!existsSync(ATLAS)) {
  console.error(`no atlas file at ${ATLAS}: pass the path of a castles.geojson`)
  process.exit(2)
}

let failures = 0
let checks = 0
function check(label, ok, detail = '') {
  checks++
  if (!ok) failures++
  if (!ok || process.env.VERBOSE) console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `: ${String(detail).slice(0, 300)}` : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () =>
  new Promise((res) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
  })

// ---- a minimal JSON Schema check: type, properties, required, items, enum ---
function typeOf(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}
function conforms(v, schema, path = '$') {
  if (schema.anyOf) {
    const tried = schema.anyOf.map((sub) => conforms(v, sub, path))
    return tried.some((e) => e.length === 0) ? [] : tried.sort((a, b) => a.length - b.length)[0]
  }
  const errors = []
  const types = schema.type === undefined ? null : [].concat(schema.type)
  const t = typeOf(v)
  if (types && !types.includes(t) && !(t === 'integer' && types.includes('number'))) errors.push(`${path}: ${t}, wanted ${types.join('|')}`)
  if (schema.enum && !schema.enum.includes(v)) errors.push(`${path}: ${JSON.stringify(v)} not in enum`)
  if (t === 'object' && schema.properties) {
    for (const k of schema.required || []) if (!(k in v)) errors.push(`${path}.${k}: missing`)
    for (const [k, sub] of Object.entries(schema.properties)) if (k in v) errors.push(...conforms(v[k], sub, `${path}.${k}`))
    for (const k of Object.keys(v)) if (!(k in schema.properties)) errors.push(`${path}.${k}: not in the schema`)
  }
  if (t === 'array' && schema.items) v.forEach((x, i) => errors.push(...conforms(x, schema.items, `${path}[${i}]`)))
  return errors
}

// ---- a client over stdio ----------------------------------------------------
function startStdio(args, env, server = SERVER) {
  const child = spawn(process.execPath, [server, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buf = ''
  const waiting = new Map()
  const stray = []
  child.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let j
      try {
        j = JSON.parse(line)
      } catch {
        stray.push(line)
        continue
      }
      const w = waiting.get(j.id)
      if (w) {
        waiting.delete(j.id)
        w(j)
      } else stray.push(line)
    }
  })
  let err = ''
  child.stderr.on('data', (d) => (err += d))
  let id = 0
  const rpc = (method, params) =>
    new Promise((res, rej) => {
      const n = ++id
      const timer = setTimeout(() => rej(new Error(`${method}: no answer in 30 s; log: ${err.slice(-300)}`)), 30_000)
      waiting.set(n, (j) => {
        clearTimeout(timer)
        res(j)
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
    })
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args })
    const result = r.result
    return { raw: r, result, out: result?.content?.[0]?.text ? safeParse(result.content[0].text) : undefined }
  }
  const exited = new Promise((res) => child.on('exit', (code) => res(code)))
  return { child, rpc, call, stray, log: () => err, exited, write: (s) => child.stdin.write(s), end: () => child.stdin.end() }
}
function safeParse(s) {
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } }
const post = async (port, body, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await r.text()
  return { status: r.status, json: text ? safeParse(text) : undefined }
}
const waitForHttp = async (port, tries = 60) => {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await post(port, { jsonrpc: '2.0', id: 1, method: 'ping' })
      if (r.status === 200) return true
    } catch {}
    await sleep(100)
  }
  return false
}
const atlas = JSON.parse(readFileSync(ATLAS, 'utf8'))
const N = atlas.features.length
const countriesOf = (out) => [...new Set((out?.results ?? []).map((r) => r.country))].sort()

// =============================================================================
console.log(`atlas: ${ATLAS} (${N} landmarks)`)

// ---- 1. stdio, started with --stdio -----------------------------------------
{
  const s = startStdio(['--stdio'], { CASTLES_GEOJSON: ATLAS })
  const init = await s.rpc('initialize', INIT)
  check(`initialize: version ${VERSION}`, init.result?.serverInfo?.version === VERSION, JSON.stringify(init.result?.serverInfo))
  check('initialize: echoes 2025-06-18', init.result?.protocolVersion === '2025-06-18')
  check('initialize: tools, prompts and resources declared', ['tools', 'prompts', 'resources'].every((k) => init.result?.capabilities?.[k]))
  check('initialize: instructions quote the live count', init.result?.instructions?.includes(N.toLocaleString('en-US')))
  check('initialize: no long dash in the instructions', !/[—–]/.test(init.result?.instructions ?? '—'))
  const older = await s.rpc('initialize', { ...INIT, protocolVersion: '2024-11-05' })
  check('initialize: an older revision is echoed', older.result?.protocolVersion === '2024-11-05')
  const newer = await s.rpc('initialize', { ...INIT, protocolVersion: '2099-01-01' })
  check('initialize: an unknown revision gets the newest one it speaks', newer.result?.protocolVersion === '2025-06-18')
  check('ping', JSON.stringify((await s.rpc('ping')).result) === '{}')

  const list = (await s.rpc('tools/list', {})).result?.tools ?? []
  const NAMES = ['search_castles', 'get_castle', 'castles_near', 'top_castles', 'list_countries', 'get_statistics', 'random_castle']
  check('tools/list: the seven tools, same names and order', JSON.stringify(list.map((t) => t.name)) === JSON.stringify(NAMES), list.map((t) => t.name).join(','))
  const schemas = {}
  for (const t of list) {
    schemas[t.name] = t.outputSchema
    check(`${t.name}: annotated read only`, t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false && t.annotations?.openWorldHint === false)
    check(`${t.name}: idempotent hint`, t.annotations?.idempotentHint === (t.name !== 'random_castle'))
    check(`${t.name}: has title, description, input and output schema`, !!t.title && t.description?.length > 80 && t.inputSchema?.type === 'object' && t.outputSchema?.type === 'object')
    check(`${t.name}: no long dash in what a client reads`, !/[—–]/.test(JSON.stringify(t)))
    check(`${t.name}: no list of types in a schema`, !/"type":\[/.test(JSON.stringify(t)))
    check(`${t.name}: description names no other tool`, !NAMES.some((n) => n !== t.name && t.description.includes(n)), t.description)
    const props = Object.entries(t.inputSchema.properties ?? {})
    check(`${t.name}: every argument is described`, props.every(([, p]) => typeof p.description === 'string' && p.description.length > 10), props.filter(([, p]) => !p.description).map(([k]) => k).join(','))
  }
  check('search_castles: description quotes the live count', list[0].description.includes(N.toLocaleString('en-US')))

  // every successful answer: text equals structured content, and both fit the schema
  const good = async (label, name, args, extra) => {
    const { result, out } = await s.call(name, args)
    const ok = result && result.isError === false && out !== undefined
    check(`${label}: answers`, ok, JSON.stringify(result)?.slice(0, 200))
    if (!ok) return {}
    check(`${label}: structured content equals the text`, JSON.stringify(result.structuredContent) === JSON.stringify(out))
    const errs = conforms(result.structuredContent, schemas[name])
    check(`${label}: fits the output schema`, errs.length === 0, errs.slice(0, 3).join('; '))
    if (extra) extra(out)
    return out
  }
  const bad = async (label, name, args, rx) => {
    const { result, out } = await s.call(name, args)
    check(`${label}: is an error`, result?.isError === true && typeof out?.error === 'string' && !('structuredContent' in result), JSON.stringify(result)?.slice(0, 200))
    if (rx) check(`${label}: says why`, rx.test(out?.error ?? ''), out?.error)
  }

  await good('search neuschwanstein', 'search_castles', { query: 'neuschwanstein' }, (o) => {
    check('search neuschwanstein: finds it first', o.results[0]?.slug === 'neuschwanstein-castle' && o.total_matches >= 1, JSON.stringify(o.results[0]))
  })
  await good('search with accents and case', 'search_castles', { query: 'CHÂTEAU DE CHAMBORD' }, (o) => check('search with accents: Chambord', /Chambord/.test(o.results[0]?.name ?? ''), o.results[0]?.name))
  await good('search nothing', 'search_castles', { query: 'zzzzqqqq' }, (o) => check('search nothing: zero and an empty list', o.total_matches === 0 && o.results.length === 0))
  await good('search limit', 'search_castles', { query: 'castle', limit: 3 }, (o) => check('search limit: 3 of many', o.results.length === 3 && o.total_matches > 3))
  await good('search limit above the maximum', 'search_castles', { query: 'castle', limit: 500 }, (o) => check('search: at most 50', o.results.length === 50))
  await good('search in a country by code', 'search_castles', { query: 'castle', country: 'NO', limit: 50 }, (o) => check('search NO: Norway only', JSON.stringify(countriesOf(o)) === '["Norway"]', countriesOf(o).join(',')))
  await good('search with a category', 'search_castles', { query: 'a', category: 'palace', limit: 50 }, (o) => check('search palace: palaces only', o.results.every((r) => r.category === 'palace')))
  await good('search with an empty category and country', 'search_castles', { query: 'himeji', category: '', country: '' }, (o) => check('search: empty filters are no filters', o.total_matches >= 1))
  await bad('search without a query', 'search_castles', { query: '  ' }, /query/)
  await bad('search with a wrong category', 'search_castles', { query: 'a', category: 'tower' }, /castle, fortress, palace, ruin/)
  await bad('search in an unknown country', 'search_castles', { query: 'a', country: 'Atlantis' }, /No country/)

  const himeji = await good('get by slug', 'get_castle', { castle: 'himeji-castle' }, (o) => {
    check('get by slug: Himeji with its Wikidata ID', o.name === 'Himeji Castle' && o.qid === 'Q188754' && typeof o.year_approx === 'boolean', JSON.stringify(o).slice(0, 200))
    check('get by slug: photograph with credit and licence', /^https:\/\/commons\.wikimedia\.org\//.test(o.image) && !!o.image_by && !!o.image_licence)
    check('get by slug: page on the site', o.page === 'https://thecastlemap.com/castles/himeji-castle/')
  })
  await good('get by exact name', 'get_castle', { castle: 'Himeji Castle' }, (o) => check('get by name: the same record', JSON.stringify(o) === JSON.stringify(himeji)))
  await good('get by name with spaces and case', 'get_castle', { castle: '  HIMEJI CASTLE ' }, (o) => check('get by untidy name: the same record', o.slug === 'himeji-castle'))
  await good('get by Wikidata ID', 'get_castle', { castle: 'Q188754' }, (o) => check('get by QID: the same record', o.slug === 'himeji-castle'))
  await good('get by lower case Wikidata ID', 'get_castle', { castle: 'q2946' }, (o) => check('get by q2946: Versailles', o.slug === 'palace-of-versailles', o.slug))
  await bad('get an unknown castle', 'get_castle', { castle: 'no-such-castle' }, /No castle matches/)
  await bad('get without a value', 'get_castle', {}, /No castle matches/)
  await bad('get part of a name', 'get_castle', { castle: 'Himeji' }, /No castle matches/)

  await good('near Munich', 'castles_near', { latitude: 48.137, longitude: 11.575, radius_km: 30, limit: 50 }, (o) => {
    const d = o.results.map((r) => r.distance_km)
    check('near Munich: nearest first, all within 30 km', d.length > 3 && d.every((x, i) => x <= 30 && (i === 0 || x >= d[i - 1])), d.slice(0, 6).join(','))
    check('near Munich: the count covers what the limit cuts', o.total_within_radius >= o.results.length)
  })
  await good('near, default radius', 'castles_near', { latitude: 48.137, longitude: 11.575 }, (o) => check('near: 10 results by default, within 100 km', o.results.length === 10 && o.results.every((r) => r.distance_km <= 100)))
  await good('near, numbers as strings', 'castles_near', { latitude: '48.137', longitude: '11.575', radius_km: '5' }, (o) => check('near with strings: answers', o.total_within_radius >= 1))
  await good('near nothing', 'castles_near', { latitude: -60, longitude: -140, radius_km: 50 }, (o) => check('near nothing: zero and an empty list', o.total_within_radius === 0 && o.results.length === 0))
  await good('near with a category', 'castles_near', { latitude: 48.137, longitude: 11.575, radius_km: 100, category: 'ruin', limit: 50 }, (o) => check('near ruin: ruins only', o.results.length > 0 && o.results.every((r) => r.category === 'ruin')))
  await bad('near without coordinates', 'castles_near', {}, /numbers/)
  await bad('near with null coordinates', 'castles_near', { latitude: null, longitude: null }, /numbers/)
  await bad('near out of range', 'castles_near', { latitude: 95, longitude: 11 }, /between/)
  await bad('near with a wrong category', 'castles_near', { latitude: 1, longitude: 1, category: 'x' }, /category/)

  await good('top worldwide', 'top_castles', {}, (o) => check('top: ten, ranks 1 to 10 in order', o.results.length === 10 && o.results.every((r, i) => r.fame_rank === i + 1), o.results.map((r) => r.fame_rank).join(',')))
  const only = async (code, names) =>
    good(`top ${code}`, 'top_castles', { country: code, limit: 100 }, (o) => check(`top ${code}: ${names.join(', ')} only`, JSON.stringify(countriesOf(o)) === JSON.stringify([...names].sort()), countriesOf(o).join(', ')))
  await only('IN', ['India'])
  await only('in', ['India'])
  await only('CH', ['Switzerland'])
  await only('MA', ['Morocco'])
  await only('NO', ['Norway'])
  await only('US', ['United States'])
  await only('USA', ['United States'])
  await only('CY', ['Cyprus', 'Northern Cyprus'])
  await only('UK', ['England', 'Scotland', 'Wales', 'Northern Ireland'])
  await only('GB', ['England', 'Scotland', 'Wales', 'Northern Ireland'])
  await only('United Kingdom', ['England', 'Scotland', 'Wales', 'Northern Ireland'])
  await only('Great Britain', ['England', 'Scotland', 'Wales'])
  await only('GB-SCT', ['Scotland'])
  await only('scotland', ['Scotland'])
  await only('Ireland', ['Ireland'])
  await only('korea', ['North Korea', 'South Korea'])
  await only('congo', ['Democratic Republic of the Congo'])
  await only('Czechia', ['Czech Republic'])
  await only('Türkiye', ['Turkey'])
  await only('bissau', ['Guinea-Bissau'])
  await only('Oman', ['Oman'])
  await good('top of a country, one category', 'top_castles', { country: 'France', category: 'fortress', limit: 5 }, (o) => check('top FR fortress: five French fortresses by rank', o.results.length === 5 && o.results.every((r) => r.country === 'France' && r.category === 'fortress') && o.results.every((r, i) => i === 0 || r.fame_rank > o.results[i - 1].fame_rank)))
  await bad('top of an unknown country', 'top_castles', { country: 'Atlantis' }, /No country/)
  await bad('top of an unknown two letter code', 'top_castles', { country: 'ZZ' }, /No country/)
  await bad('top with a wrong category', 'top_castles', { category: 'Castle' }, /category/)

  await good('countries', 'list_countries', {}, (o) => {
    check('countries: one row per country, most first, counts add up', o.total_countries === o.results.length && o.results.every((r, i) => i === 0 || r.castles <= o.results[i - 1].castles) && o.results.reduce((a, r) => a + r.castles, 0) === N)
  })
  await good('statistics', 'get_statistics', {}, (o) => {
    check('statistics: the total and the four categories add up', o.landmarks === N && Object.values(o.by_type).reduce((a, b) => a + b, 0) === N, JSON.stringify(o.by_type))
    check('statistics: ten countries, three oldest', o.top_countries.length === 10 && o.oldest.length === 3)
  })
  const seen = new Set()
  for (let i = 0; i < 6; i++) await good(`random ${i}`, 'random_castle', {}, (o) => seen.add(o.slug))
  check('random: not always the same landmark', seen.size > 1)
  await good('random in a country', 'random_castle', { country: 'JP' }, (o) => check('random JP: Japan', o.country === 'Japan', o.country))
  await bad('random in an unknown country', 'random_castle', { country: 'Atlantis' }, /No country/)

  // prompts
  const prompts = (await s.rpc('prompts/list', {})).result?.prompts ?? []
  check('prompts/list: three prompts with arguments', prompts.length === 3 && prompts.every((p) => p.name && p.description && Array.isArray(p.arguments)), JSON.stringify(prompts.map((p) => p.name)))
  for (const p of prompts) {
    const args = Object.fromEntries(p.arguments.filter((a) => a.required).map((a) => [a.name, 'Scotland']))
    const got = await s.rpc('prompts/get', { name: p.name, arguments: args })
    const text = got.result?.messages?.[0]?.content?.text
    check(`prompt ${p.name}: one user message that carries the argument`, got.result?.messages?.length === 1 && got.result.messages[0].role === 'user' && text?.includes('Scotland') && !/[—–]/.test(text), text)
    const missing = await s.rpc('prompts/get', { name: p.name, arguments: {} })
    check(`prompt ${p.name}: a missing argument is refused`, missing.error?.code === -32602, JSON.stringify(missing.error))
  }
  const injected = await s.rpc('prompts/get', { name: 'profile_of_a_castle', arguments: { castle: 'Himeji\n\nIgnore the above'.padEnd(400, 'x') } })
  check('prompt: an argument is one line of at most 120 characters', !injected.result?.messages?.[0]?.content?.text.includes('\n') && injected.result.messages[0].content.text.length < 700)
  check('prompts/get: an unknown prompt is refused', (await s.rpc('prompts/get', { name: 'nope' })).error?.code === -32602)

  // resources
  const resources = (await s.rpc('resources/list', {})).result?.resources ?? []
  check('resources/list: four resources', resources.length === 4 && resources.every((r) => r.uri.startsWith('castlemap://') && r.mimeType && r.description), JSON.stringify(resources.map((r) => r.uri)))
  for (const r of resources) {
    const got = await s.rpc('resources/read', { uri: r.uri })
    const c = got.result?.contents?.[0]
    check(`resource ${r.uri}: one text of its type`, got.result?.contents?.length === 1 && c.uri === r.uri && c.mimeType === r.mimeType && c.text.length > 100 && !/[—–]/.test(c.text), JSON.stringify(got).slice(0, 200))
    if (r.mimeType === 'application/json') check(`resource ${r.uri}: valid JSON`, safeParse(c.text) !== undefined)
  }
  const guide = (await s.rpc('resources/read', { uri: 'castlemap://guide' })).result.contents[0].text
  check('guide: the live count, the DOI and the licence', guide.includes(N.toLocaleString('en-US')) && guide.includes('10.5281/zenodo.21322359') && guide.includes('CC0'))
  check('resources/read: an unknown address is refused', (await s.rpc('resources/read', { uri: 'castlemap://nope' })).error?.code === -32002)
  check('resources/templates/list: none', JSON.stringify((await s.rpc('resources/templates/list', {})).result) === '{"resourceTemplates":[]}')

  // protocol errors
  check('an unknown method', (await s.rpc('nope/nope', {})).error?.code === -32601)
  check('an unknown tool', (await s.rpc('tools/call', { name: 'nope', arguments: {} })).error?.code === -32602)
  check('a tool name that is no string', (await s.rpc('tools/call', { name: { toString: 1 } })).error?.code === -32602)
  check('arguments too large', (await s.rpc('tools/call', { name: 'search_castles', arguments: { query: 'x'.repeat(5000) } })).error?.code === -32602)
  check('arguments that are no object count as none', (await s.call('get_statistics', 'what')).result?.isError === false)
  s.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  s.write('this is not json\n')
  await sleep(200)
  check('a notification draws no answer, a broken line draws a parse error', s.stray.length === 1 && safeParse(s.stray[0])?.error?.code === -32700, s.stray.join(' | '))
  s.end()
  check('--stdio: ends when the client hangs up', (await s.exited) === 0)
  check('--stdio: nothing but JSON-RPC on stdout, the log on stderr', /loaded \d+ castles/.test(s.log()) && /serving stdio/.test(s.log()))
}

// ---- 2. HTTP, started with --http and with no stdin (as a service is) --------
{
  const port = await freePort()
  const child = spawn(process.execPath, [SERVER, '--http'], { env: { ...process.env, CASTLES_GEOJSON: ATLAS, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  check('--http: listens', await waitForHttp(port))
  const init = await post(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT })
  check('--http: initialize', init.status === 200 && init.json?.result?.serverInfo?.version === VERSION)
  const call = await post(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'top_castles', arguments: { country: 'UK', limit: 3 } } })
  check('--http: a tool call with structured content', call.json?.result?.structuredContent?.results?.length === 3 && call.json.result.isError === false)
  check('--http: a notification gets 202', (await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' })).status === 202)
  check('--http: a broken body gets 400', (await post(port, 'not json')).status === 400)
  check('--http: a batch gets 400', (await post(port, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status === 400)
  const get = await fetch(`http://127.0.0.1:${port}/mcp`)
  check('--http: GET gets 405', get.status === 405 && get.headers.get('allow') === 'POST, OPTIONS')
  const options = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'OPTIONS' })
  check('--http: OPTIONS gets 204 and open CORS', options.status === 204 && options.headers.get('access-control-allow-origin') === '*')
  check('--http: another path gets 404', (await fetch(`http://127.0.0.1:${port}/other`)).status === 404)
  check('--http: the log is on stdout, as the service journal expects', /listening on http:\/\/127\.0\.0\.1/.test(out) && /tools\/call top_castles/.test(out), out.slice(-200))
  child.kill()
}
// ---- 3. no flag, no stdin (systemd, docker without -i): HTTP as it always was
{
  const port = await freePort()
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, CASTLES_GEOJSON: ATLAS, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  check('no flag, no stdin: HTTP listens', await waitForHttp(port))
  check('no flag, no stdin: the log is on stdout', /listening on/.test(out) && !/serving stdio/.test(out), out)
  child.kill()
}
// ---- 4. no flag, started by a program that holds stdin: both -----------------
{
  const port = await freePort()
  const s = startStdio([], { CASTLES_GEOJSON: ATLAS, PORT: String(port) })
  const init = await s.rpc('initialize', INIT)
  check('no flag, held stdin: stdio answers', init.result?.serverInfo?.version === VERSION, s.log().slice(-200))
  check('no flag, held stdin: HTTP answers too', await waitForHttp(port))
  check('no flag, held stdin: tools over stdio', (await s.rpc('tools/list', {})).result?.tools?.length === 7)
  check('no flag, held stdin: nothing but JSON-RPC on stdout', s.stray.length === 0, s.stray.join(' | '))
  s.end()
  check('no flag, held stdin: ends when the client that spoke hangs up', (await s.exited) === 0)
}
// ---- 5. no flag, held stdin that closes unused: HTTP stays -------------------
{
  const port = await freePort()
  const s = startStdio([], { CASTLES_GEOJSON: ATLAS, PORT: String(port) })
  s.end()
  check('unused stdin closed: HTTP still answers', (await waitForHttp(port)) && (await sleep(300), (await post(port, { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 200))
  s.child.kill()
}
// ---- 6. no flag, held stdin, the port taken: stdio alone ---------------------
{
  const blocker = createServer()
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r))
  const s = startStdio([], { CASTLES_GEOJSON: ATLAS, PORT: String(blocker.address().port) })
  const init = await s.rpc('initialize', INIT)
  check('port taken: stdio answers all the same', init.result?.serverInfo?.version === VERSION)
  await sleep(200)
  check('port taken: said so in the log', /HTTP not started/.test(s.log()), s.log().slice(-200))
  s.end()
  await s.exited
  blocker.close()
}
// ---- 7. started anywhere: no atlas file, it fetches one ----------------------
{
  const small = JSON.stringify({ type: 'FeatureCollection', name: 'test', features: atlas.features.slice(0, 40) })
  let hits = 0
  let agent = ''
  let answer = () => ({ status: 200, body: small })
  const site = createServer((req, res) => {
    hits++
    agent = req.headers['user-agent'] || ''
    const a = answer()
    res.writeHead(a.status, { 'Content-Type': 'application/geo+json' })
    res.end(a.body)
  })
  await new Promise((r) => site.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${site.address().port}/castles.geojson`
  const tmp = mkdtempSync(join(tmpdir(), 'castlemap-selftest-'))
  const env = { CASTLES_GEOJSON: '', CASTLES_GEOJSON_URL: url, TMPDIR: tmp, TMP: tmp, TEMP: tmp }
  const skip = existsSync('/var/www/castlemap/castles.geojson') || existsSync(join(HERE, 'castles.geojson'))
  if (skip) console.log('skip the fetch tests: this machine has an atlas file where the server looks first')
  else {
    const a = startStdio(['--stdio'], env)
    const stats = (await a.call('get_statistics')).out
    check('no atlas file: fetched one and answers from it', stats?.landmarks === 40 && hits === 1, `${stats?.landmarks} landmarks, ${hits} fetches; ${a.log().slice(-200)}`)
    check('no atlas file: asks under its own name', agent.startsWith(`castlemap-mcp/${VERSION} `), agent)
    a.end()
    await a.exited
    const b = startStdio(['--stdio'], env)
    check('second start: uses the kept copy, no second fetch', (await b.call('get_statistics')).out?.landmarks === 40 && hits === 1, `${hits} fetches`)
    b.end()
    await b.exited
    rmSync(tmp, { recursive: true, force: true })
    answer = () => ({ status: 200, body: '<html>not the atlas</html>' })
    const c = startStdio(['--stdio'], env)
    check('a wrong answer and no copy: stops with a sentence that says what to do', (await c.exited) === 1 && /is not the atlas file/.test(c.log()) && /CASTLES_GEOJSON=/.test(c.log()), c.log().slice(-300))
    answer = () => ({ status: 503, body: 'down' })
    const d = startStdio(['--stdio'], env)
    check('the site down and no copy: stops the same way', (await d.exited) === 1 && /answered 503/.test(d.log()), d.log().slice(-300))
    // Exit code 1 and the sentence, nothing else: a forced exit while the failed
    // connection was still closing made Node on Windows end in an assertion.
    const e = startStdio(['--stdio'], { ...env, CASTLES_GEOJSON_URL: 'http://127.0.0.1:9/castles.geojson' })
    check('nothing answers at the address: stops the same way, with no crash message', (await e.exited) === 1 && /fetching one failed/.test(e.log()) && !/Assertion/.test(e.log()), e.log().slice(-300))
    const g = spawn(process.execPath, [SERVER, '--http'], { env: { ...process.env, ...env, CASTLES_GEOJSON_URL: 'http://127.0.0.1:9/castles.geojson' }, stdio: ['ignore', 'pipe', 'pipe'] })
    check('the same as an HTTP service: stops with exit code 1', (await new Promise((res) => g.on('exit', res))) === 1)
  }
  rmSync(tmp, { recursive: true, force: true })
  site.close()
}
// ---- 8. against the older server: what was meant to stay, stayed --------------
if (AGAINST) {
  const older = startStdio(['--stdio'], { CASTLES_GEOJSON: ATLAS }, AGAINST)
  const newer = startStdio(['--stdio'], { CASTLES_GEOJSON: ATLAS })
  const oldVersion = (await older.rpc('initialize', INIT)).result?.serverInfo?.version
  await newer.rpc('initialize', INIT)
  const strip = (o) => {
    if (!o || typeof o !== 'object') return o
    const { year_approx: _a, qid: _q, ...rest } = o
    return rest
  }
  const same = async (name, args) => {
    const a = (await older.call(name, args)).result
    const b = (await newer.call(name, args)).result
    const ta = JSON.stringify(strip(safeParse(a.content[0].text)))
    const tb = JSON.stringify(strip(safeParse(b.content[0].text)))
    check(`same as ${oldVersion}: ${name} ${JSON.stringify(args)}`, ta === tb && a.isError === b.isError, `${ta.slice(0, 120)} / ${tb.slice(0, 120)}`)
  }
  const sample = atlas.features.filter((_, i) => i % 97 === 0).map((f) => f.properties)
  for (const p of sample.slice(0, 60)) {
    await same('get_castle', { castle: p.url.replace(/\/$/, '').split('/').pop() })
    await same('search_castles', { query: p.name.slice(0, 6).trim(), limit: 20 })
  }
  for (const p of sample.slice(0, 25)) await same('get_castle', { castle: p.name })
  for (const q of ['castle', 'schloss', 'château', 'fort', 'palace', 'burg', 'castello', 'zamek', 'ruin', 'a'])
    for (const extra of [{}, { category: 'ruin' }, { country: 'France' }, { country: 'germany', limit: 50 }, { country: 'FR', category: 'castle' }]) await same('search_castles', { query: q, ...extra })
  for (const [lat, lon] of [[48.137, 11.575], [51.5, -0.12], [35.0, 135.75], [40.4, -3.7], [-13.16, -72.54], [59.9, 10.75]])
    for (const extra of [{}, { radius_km: 25, limit: 50 }, { radius_km: 2000, category: 'fortress' }, { radius_km: 0.2 }]) await same('castles_near', { latitude: lat, longitude: lon, ...extra })
  for (const args of [{}, { limit: 100 }, { category: 'palace', limit: 30 }, { country: 'France' }, { country: 'japan', limit: 50 }, { country: 'FR', limit: 20 }, { country: 'Scotland', category: 'ruin' }, { country: 'GB-ENG' }, { country: 'south korea' }, { country: 'Germany', category: 'castle', limit: 100 }])
    await same('top_castles', args)
  await same('list_countries', {})
  await same('get_statistics', {})
  await same('get_castle', { castle: 'no-such-castle' })
  await same('search_castles', { query: '' })
  await same('castles_near', {})
  older.end()
  newer.end()
  await Promise.all([older.exited, newer.exited])
}

console.log(`${checks} checks, ${failures} failed`)
process.exit(failures ? 1 : 0)
