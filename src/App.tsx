import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import './App.css'

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'
type AppTab = 'tester' | 'ortb-boost' | 'api-runner'

interface HeaderEntry {
  key: string
  value: string
  id: string
}

interface ApiResponse {
  requestNumber: number
  success: boolean
  status: number
  statusText: string
  duration: number
  body: unknown
  error?: string
}

interface ResponseSummary {
  total: number
  successful: number
  failed: number
  avgDuration: number
  minDuration: number
  maxDuration: number
  validBidRate: number
}

const HTTP_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const REPEAT_OPTIONS = [1, 10, 20, 50, 100]

const HTTP_ERROR_MAP: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  407: 'Proxy Authentication Required',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  417: 'Expectation Failed',
  418: "I'm a Teapot",
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported',
}

function getHttpErrorLabel(status: number): string | null {
  if (status >= 400) return HTTP_ERROR_MAP[status] ?? `HTTP Error ${status}`
  return null
}

async function compressGzip(data: string): Promise<Blob> {
  const stream = new Blob([data]).stream()
  const compressed = stream.pipeThrough(new CompressionStream('gzip'))
  return new Response(compressed).blob()
}

function getTargetHost(targetUrl: string): string | null {
  try {
    return new URL(targetUrl).host
  } catch {
    return null
  }
}

function buildProxyHeaders(targetUrl: string, userHeaders: HeaderEntry[]): Record<string, string> {
  const forwardMap: Record<string, string> = {}
  userHeaders.forEach(h => {
    if (h.key.trim()) forwardMap[h.key.trim()] = h.value
  })
  if (!forwardMap['Content-Type'] && !forwardMap['content-type']) {
    forwardMap['Content-Type'] = 'application/json'
  }
  const targetHost = getTargetHost(targetUrl)
  if (targetHost) {
    forwardMap.Host = targetHost
  }
  return {
    'X-Target-URL': targetUrl,
    'X-Forward-Headers': JSON.stringify(forwardMap),
  }
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim()
  return (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  )
}

async function parseResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return null

  const contentType = (response.headers.get('content-type') || '').toLowerCase()
  const rawText = await response.text()
  if (!rawText) return null

  const isJsonContentType =
    contentType.includes('application/json') ||
    contentType.includes('+json') ||
    contentType.includes('text/json')

  if (isJsonContentType || looksLikeJson(rawText)) {
    try {
      return JSON.parse(rawText)
    } catch {
      // Fall back to the raw body when the server labels it as JSON but sends invalid JSON.
    }
  }

  return rawText
}

type AdType = 'banner' | 'video'

interface BidInfo {
  adomain: string[]
  price: number
  width: number
  height: number
  adm: string
  crid: string
  seat: string
  mtype: number
  adType: AdType
}

function isVastXml(adm: string): boolean {
  const trimmed = adm.trimStart()
  return trimmed.startsWith('<VAST') || (trimmed.startsWith('<?xml') && trimmed.includes('<VAST'))
}

function detectAdType(mtype: number, adm: string): AdType {
  if (mtype === 2) return 'video'
  if (mtype === 1) return 'banner'
  if (isVastXml(adm)) return 'video'
  return 'banner'
}

function extractBidInfo(body: unknown): BidInfo | null {
  try {
    if (!body || typeof body !== 'object') return null
    const obj = body as Record<string, unknown>
    const seatbid = obj.seatbid
    if (!Array.isArray(seatbid) || seatbid.length === 0) return null

    const firstSeat = seatbid[0] as Record<string, unknown> | undefined
    if (!firstSeat) return null

    const bids = firstSeat.bid
    if (!Array.isArray(bids) || bids.length === 0) return null

    const b = bids[0] as Record<string, unknown>
    const adm = typeof b.adm === 'string' ? b.adm : ''
    const mtype = typeof b.mtype === 'number' ? b.mtype : 0
    return {
      adomain: Array.isArray(b.adomain) ? (b.adomain as string[]) : [],
      price: typeof b.price === 'number' ? b.price : 0,
      width: typeof b.w === 'number' ? b.w : 0,
      height: typeof b.h === 'number' ? b.h : 0,
      adm,
      crid: typeof b.crid === 'string' ? b.crid : '',
      seat: typeof firstSeat.seat === 'string' ? (firstSeat.seat as string) : '',
      mtype,
      adType: detectAdType(mtype, adm),
    }
  } catch {
    return null
  }
}

/* ── VAST parsing ── */

interface VastMedia {
  url: string
  type: string
  width: number
  height: number
}

interface VastResult {
  media: VastMedia | null
  logs: string[]
  resolvedVast: string | null
}

function parseVastMediaFiles(xml: Document): VastMedia[] {
  const mediaFiles = xml.querySelectorAll('MediaFile')
  const results: VastMedia[] = []
  mediaFiles.forEach(mf => {
    const url = (mf.textContent || '').trim()
    if (!url) return
    results.push({
      url,
      type: mf.getAttribute('type') || '',
      width: parseInt(mf.getAttribute('width') || '0', 10),
      height: parseInt(mf.getAttribute('height') || '0', 10),
    })
  })
  return results
}

function pickBestMedia(files: VastMedia[]): VastMedia | null {
  if (files.length === 0) return null
  const mp4 = files.find(f => f.type.includes('mp4'))
  const webm = files.find(f => f.type.includes('webm'))
  return mp4 || webm || files[0]
}

function hasXmlParseError(xml: Document): string | null {
  const err = xml.querySelector('parsererror')
  if (err) return err.textContent?.slice(0, 200) || 'XML parse error'
  return null
}

async function unwrapVast(adm: string, maxDepth = 5): Promise<VastResult> {
  const logs: string[] = []
  const parser = new DOMParser()
  let xml = parser.parseFromString(adm, 'text/xml')
  let currentVastText = adm

  const initialErr = hasXmlParseError(xml)
  if (initialErr) {
    logs.push(`Initial VAST parse failed: ${initialErr}`)
    return { media: null, logs, resolvedVast: null }
  }

  logs.push('Parsed initial VAST XML')

  for (let depth = 0; depth < maxDepth; depth++) {
    const mediaFiles = parseVastMediaFiles(xml)
    logs.push(`Hop ${depth}: found ${mediaFiles.length} MediaFile(s)`)

    const best = pickBestMedia(mediaFiles)
    if (best) {
      logs.push(`Selected: ${best.type || 'unknown'} ${best.width}x${best.height} → ${best.url.slice(0, 80)}...`)
      return { media: best, logs, resolvedVast: currentVastText }
    }

    const wrapperUri =
      xml.querySelector('VASTAdTagURI')?.textContent?.trim() ||
      xml.querySelector('AdTagURI')?.textContent?.trim()

    if (!wrapperUri) {
      logs.push('No MediaFiles and no wrapper URI — end of chain')
      return { media: null, logs, resolvedVast: currentVastText }
    }

    logs.push(`Following wrapper → ${wrapperUri.slice(0, 100)}...`)

    try {
      const resp = await fetch('/api-proxy', {
        headers: { 'X-Target-URL': wrapperUri },
      })

      if (!resp.ok) {
        logs.push(`Wrapper fetch failed: ${resp.status} ${resp.statusText}`)
        return { media: null, logs, resolvedVast: null }
      }

      const text = await resp.text()
      logs.push(`Wrapper response: ${text.length} bytes`)

      if (!text.includes('<VAST') && !text.includes('<vast')) {
        logs.push('Response is not VAST XML — possibly an error page or redirect')
        return { media: null, logs, resolvedVast: null }
      }

      xml = parser.parseFromString(text, 'text/xml')
      currentVastText = text

      const parseErr = hasXmlParseError(xml)
      if (parseErr) {
        logs.push(`Inner VAST parse failed: ${parseErr}`)
        return { media: null, logs, resolvedVast: null }
      }

      logs.push('Parsed inner VAST OK')
    } catch (err) {
      logs.push(`Wrapper fetch error: ${err instanceof Error ? err.message : String(err)}`)
      return { media: null, logs, resolvedVast: null }
    }
  }

  logs.push(`Reached max depth (${maxDepth}) without finding media`)
  return { media: null, logs, resolvedVast: currentVastText }
}

/* ── Ad preview components ── */

function BannerPreview({ adm, width, height, id }: { adm: string; width: number; height: number; id: number }) {
  const frameW = width || 320
  const frameH = height || 50
  const srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;overflow:hidden;background:#fff;}</style></head><body>${adm}</body></html>`

  return (
    <div className="ad-preview">
      <div className="ad-preview-header">
        <span className="ad-preview-label">Banner Preview</span>
        <span className="ad-preview-size">{frameW} &times; {frameH}</span>
      </div>
      <div className="ad-preview-container" style={{ width: frameW, height: frameH }}>
        <iframe
          srcDoc={srcdoc}
          sandbox="allow-scripts"
          style={{ width: frameW, height: frameH, border: 'none', display: 'block' }}
          title={`Banner Preview #${id}`}
        />
      </div>
    </div>
  )
}

function VastVideoPreview({ adm, width, height, id }: { adm: string; width: number; height: number; id: number }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const resolvedVastRef = useRef<string | null>(null)
  const iframeReadyRef = useRef(false)
  const [logs, setLogs] = useState<string[]>([])
  const [showLogs, setShowLogs] = useState(false)
  const [unwrapStatus, setUnwrapStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const frameW = width || 640
  const frameH = height || 360

  useEffect(() => {
    let cancelled = false
    setUnwrapStatus('loading')
    unwrapVast(adm).then(result => {
      if (cancelled) return
      setLogs(result.logs)
      resolvedVastRef.current = result.resolvedVast
      setUnwrapStatus(result.resolvedVast ? 'ready' : 'error')
      if (result.resolvedVast && iframeReadyRef.current) {
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'play-vast', vast: result.resolvedVast, w: frameW, h: frameH },
          '*',
        )
      }
    }).catch(() => {
      if (!cancelled) setUnwrapStatus('error')
    })
    return () => { cancelled = true }
  }, [adm, frameW, frameH])

  const onIframeLoad = useCallback(() => {
    iframeReadyRef.current = true
    const vast = resolvedVastRef.current
    if (vast) {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'play-vast', vast, w: frameW, h: frameH },
        '*',
      )
    }
  }, [frameW, frameH])

  return (
    <div className="ad-preview">
      <div className="ad-preview-header">
        <span className="ad-preview-label">Video Preview (VAST)</span>
        <span className="ad-preview-size">{frameW} &times; {frameH}</span>
        <span
          className="vast-logs-toggle"
          onClick={e => { e.stopPropagation(); setShowLogs(v => !v) }}
        >
          {showLogs ? 'Hide' : 'Show'} Logs ({logs.length})
        </span>
      </div>
      {showLogs && logs.length > 0 && (
        <div className="vast-logs">
          {logs.map((log, i) => (
            <div key={i} className="vast-log-line">{log}</div>
          ))}
        </div>
      )}
      {unwrapStatus === 'loading' && (
        <div className="vast-status">Unwrapping VAST through proxy...</div>
      )}
      {unwrapStatus === 'error' && (
        <div className="vast-status vast-error">Failed to resolve VAST wrapper chain. Check logs for details.</div>
      )}
      {unwrapStatus === 'ready' && (
        <div className="ad-preview-container ad-preview-video" style={{ width: Math.min(frameW, 480), height: Math.min(frameH, 360) }}>
          <iframe
            ref={iframeRef}
            src="/__vast_player__"
            onLoad={onIframeLoad}
            style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
            title={`Video Preview #${id}`}
            allow="autoplay; encrypted-media; fullscreen"
          />
        </div>
      )}
    </div>
  )
}

function AdPreview({ adm, width, height, id, adType }: { adm: string; width: number; height: number; id: number; adType: AdType }) {
  if (adType === 'video') {
    return <VastVideoPreview adm={adm} width={width} height={height} id={id} />
  }
  return <BannerPreview adm={adm} width={width} height={height} id={id} />
}

const METHOD_COLORS: Record<HttpMethod, string> = {
  GET: '#61affe',
  POST: '#49cc90',
  PUT: '#fca130',
  PATCH: '#50e3c2',
  DELETE: '#f93e3e',
  HEAD: '#9012fe',
  OPTIONS: '#0d5aa7',
}

let idCounter = 0
function generateId() {
  return `h_${++idCounter}_${Date.now()}`
}

/* ── ORTB Boost types & logic ── */

interface FieldPath {
  path: string
  displayPath: string
}

function enumerateFields(obj: unknown, prefix = ''): FieldPath[] {
  const fields: FieldPath[] = []
  if (!obj || typeof obj !== 'object') return fields

  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      const itemPath = `${prefix}[${idx}]`
      fields.push({ path: itemPath, displayPath: itemPath })
      if (item && typeof item === 'object') {
        fields.push(...enumerateFields(item, itemPath))
      }
    })
  } else {
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      const fullPath = prefix ? `${prefix}.${key}` : key
      fields.push({ path: fullPath, displayPath: fullPath })
      const val = (obj as Record<string, unknown>)[key]
      if (val && typeof val === 'object') {
        fields.push(...enumerateFields(val, fullPath))
      }
    }
  }
  return fields
}

function getValueAtPath(obj: unknown, path: string): unknown {
  const segments = parsePath(path)
  let current: unknown = obj
  for (const seg of segments) {
    if (current == null || typeof current !== 'object') return undefined
    if (typeof seg === 'number') {
      current = (current as unknown[])[seg]
    } else {
      current = (current as Record<string, unknown>)[seg]
    }
  }
  return current
}

function parsePath(path: string): (string | number)[] {
  const segments: (string | number)[] = []
  let i = 0
  while (i < path.length) {
    if (path[i] === '[') {
      const end = path.indexOf(']', i)
      segments.push(parseInt(path.slice(i + 1, end), 10))
      i = end + 1
      if (path[i] === '.') i++
    } else {
      let end = i
      while (end < path.length && path[end] !== '.' && path[end] !== '[') end++
      segments.push(path.slice(i, end))
      i = end
      if (path[i] === '.') i++
    }
  }
  return segments
}

function removeAtPath(obj: unknown, path: string): unknown {
  const clone = JSON.parse(JSON.stringify(obj))
  const segments = parsePath(path)
  if (segments.length === 0) return clone

  let current: unknown = clone
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]
    if (current == null || typeof current !== 'object') return clone
    if (typeof seg === 'number') {
      current = (current as unknown[])[seg]
    } else {
      current = (current as Record<string, unknown>)[seg]
    }
  }

  const lastSeg = segments[segments.length - 1]
  if (current == null || typeof current !== 'object') return clone
  if (typeof lastSeg === 'number' && Array.isArray(current)) {
    current.splice(lastSeg, 1)
  } else if (typeof lastSeg === 'string') {
    delete (current as Record<string, unknown>)[lastSeg]
  }
  return clone
}

type ConfidenceLevel = 'critical' | 'high' | 'medium' | 'low' | 'none' | 'boost'

function computeConfidence(baselineRate: number, fieldRate: number): number {
  if (baselineRate === 0) return fieldRate > 0 ? 100 : 0
  return Math.round(((fieldRate - baselineRate) / baselineRate) * 10000) / 100
}

function getConfidenceLevel(confidence: number): ConfidenceLevel {
  if (confidence >= 10) return 'boost'
  if (confidence > -5) return 'none'
  if (confidence > -15) return 'low'
  if (confidence > -30) return 'medium'
  if (confidence > -60) return 'high'
  return 'critical'
}

interface BoostFieldResult {
  path: string
  displayPath: string
  validBidRate: number
  validBidCount: number
  successCount: number
  errorCount: number
  totalCalls: number
  confidence: number
  confidenceLevel: ConfidenceLevel
  sampleRequest: unknown
  sampleResponse: ApiResponse | null
  valuePreview: string
}

interface BoostRunState {
  status: 'idle' | 'running' | 'done'
  baselineRate: number
  baselineValidBids: number
  baselineTotalCalls: number
  fields: BoostFieldResult[]
  currentField: string
  progress: { completed: number; total: number }
  subProgress: { completed: number; total: number }
}

const BOOST_CALL_DELAY_MS = 50

function randomizeRequestId(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload
  const clone = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
  const part1 = String(Math.floor(Math.random() * 9000000000000) + 1000000000000)
  const part2 = String(Math.floor(Math.random() * 9000000000) + 1000000000)
  const newId = `${part1}_${part2}`

  // Only top-level bid request id — never imp[].id or any nested id
  if (typeof clone.id === 'string' || typeof clone.id === 'number') {
    clone.id = newId
  }

  // Patch rid in ext.schain.nodes[]
  try {
    const ext = clone.ext as Record<string, unknown> | undefined
    const schain = ext?.schain as Record<string, unknown> | undefined
    const nodes = schain?.nodes as Record<string, unknown>[] | undefined
    if (Array.isArray(nodes)) {
      for (const node of nodes) {
        if ('rid' in node) node.rid = newId
      }
    }
  } catch { /* ignore malformed schain */ }

  return clone
}

async function runBoostField(
  url: string,
  method: HttpMethod,
  headers: HeaderEntry[],
  payload: unknown,
  gzipEnabled: boolean,
  callCount: number,
  onCallComplete?: (completed: number, total: number) => void,
): Promise<{ responses: ApiResponse[]; validBidRate: number; validBidCount: number }> {
  const results: ApiResponse[] = []
  const hasBody = ['POST', 'PUT', 'PATCH'].includes(method)

  for (let i = 0; i < callCount; i++) {
    const callPayload = randomizeRequestId(payload)
    const bodyStr = JSON.stringify(callPayload)
    const start = performance.now()
    try {
      const proxyHeaders = buildProxyHeaders(url, headers)
      if (hasBody && gzipEnabled) proxyHeaders['Content-Encoding'] = 'gzip'

      const options: RequestInit = { method, headers: proxyHeaders }

      if (hasBody) {
        if (gzipEnabled) {
          options.body = await compressGzip(bodyStr)
        } else {
          options.body = bodyStr
        }
      }

      const response = await fetch('/api-proxy', options)
      const duration = Math.round(performance.now() - start)
      let responseBody: unknown
      try {
        responseBody = await parseResponseBody(response)
      } catch { responseBody = null }

      results.push({
        requestNumber: i + 1,
        success: response.ok,
        status: response.status,
        statusText: response.statusText,
        duration,
        body: responseBody,
        error: getHttpErrorLabel(response.status) ?? undefined,
      })
    } catch (err) {
      results.push({
        requestNumber: i + 1,
        success: false,
        status: 0,
        statusText: 'Network Error',
        duration: Math.round(performance.now() - start),
        body: null,
        error: err instanceof Error ? err.message : 'Unknown error',
      })
    }

    onCallComplete?.(i + 1, callCount)

    if (i < callCount - 1) {
      await new Promise(r => setTimeout(r, BOOST_CALL_DELAY_MS))
    }
  }

  const validBidCount = results.filter(r => extractBidInfo(r.body) !== null).length
  const validBidRate = Math.round((validBidCount / results.length) * 10000) / 100
  return { responses: results, validBidRate, validBidCount }
}

function truncateValue(val: unknown, maxLen = 80): string {
  if (val === null || val === undefined) return 'null'
  if (typeof val === 'string') {
    return val.length > maxLen ? val.slice(0, maxLen) + '...' : val
  }
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  const s = JSON.stringify(val)
  return s.length > maxLen ? s.slice(0, maxLen) + '...' : s
}

/* ── ORTB Boost Component ── */

const BOOST_STORAGE_KEY = 'ortb-boost-state'

interface BoostPersistedState {
  method: HttpMethod
  url: string
  body: string
  headers: HeaderEntry[]
  gzipEnabled: boolean
  baselineCalls: number
  callsPerField: number
}

function loadBoostState(): Partial<BoostPersistedState> {
  try {
    const raw = localStorage.getItem(BOOST_STORAGE_KEY)
    if (!raw) return {}
    return JSON.parse(raw)
  } catch { return {} }
}

const CONFIDENCE_FORMULA = `Confidence = (Field_Rate − Baseline_Rate) / Baseline_Rate × 100

Where:
  Baseline_Rate = Valid Bid Rate with full (unmodified) request
  Field_Rate = Valid Bid Rate after removing that field

Result is a % change:
  Positive → removing the field IMPROVED bid rate
  Negative → removing the field HURT bid rate

Levels:
  CRITICAL: < −60%  (field is essential)
  HIGH:     −60% to −30%
  MEDIUM:   −30% to −15%
  LOW:      −15% to −5%
  NONE:     −5% to +10%  (field has no impact)
  BOOST:    > +10%  (field is hurting bid rate)`

function OrtbBoost() {
  const saved = loadBoostState()
  const [method, setMethod] = useState<HttpMethod>(saved.method ?? 'POST')
  const [url, setUrl] = useState(saved.url ?? '')
  const [body, setBody] = useState(saved.body ?? '')
  const [headers, setHeaders] = useState<HeaderEntry[]>(
    saved.headers?.length ? saved.headers : [
      { key: 'Content-Type', value: 'application/json', id: generateId() },
      { key: 'Accept-Encoding', value: 'gzip, deflate, br', id: generateId() },
      { key: 'Connection', value: 'keep-alive', id: generateId() },
    ],
  )
  const [gzipEnabled, setGzipEnabled] = useState(saved.gzipEnabled ?? false)
  const [baselineCalls, setBaselineCalls] = useState(saved.baselineCalls ?? 20)
  const [callsPerField, setCallsPerField] = useState(saved.callsPerField ?? 10)
  const [activeTab, setActiveTab] = useState<'body' | 'headers'>('body')
  const [boostState, setBoostState] = useState<BoostRunState>({
    status: 'idle',
    baselineRate: 0,
    baselineValidBids: 0,
    baselineTotalCalls: 0,
    fields: [],
    currentField: '',
    progress: { completed: 0, total: 0 },
    subProgress: { completed: 0, total: 0 },
  })
  const [expandedField, setExpandedField] = useState<string | null>(null)
  const [sortBy, setSortBy] = useState<'confidence' | 'bidrate' | 'path'>('confidence')
  const cancelRef = useRef(false)

  const hasBody = ['POST', 'PUT', 'PATCH'].includes(method)

  useEffect(() => {
    const state: BoostPersistedState = { method, url, body, headers, gzipEnabled, baselineCalls, callsPerField }
    try { localStorage.setItem(BOOST_STORAGE_KEY, JSON.stringify(state)) } catch { /* ignore */ }
  }, [method, url, body, headers, gzipEnabled, baselineCalls, callsPerField])

  const addHeader = () => setHeaders(prev => [...prev, { key: '', value: '', id: generateId() }])
  const removeHeader = (id: string) => setHeaders(prev => prev.filter(h => h.id !== id))
  const updateHeader = (id: string, field: 'key' | 'value', val: string) =>
    setHeaders(prev => prev.map(h => (h.id === id ? { ...h, [field]: val } : h)))

  const parsedBody = useMemo(() => {
    try { return JSON.parse(body) } catch { return null }
  }, [body])

  const runBoost = useCallback(async () => {
    if (!parsedBody || !url.trim()) return
    cancelRef.current = false

    const allFields = enumerateFields(parsedBody)
    const objectFields = allFields.filter(f => getValueAtPath(parsedBody, f.path) !== undefined)

    const updateSub = (completed: number, total: number) => {
      setBoostState(prev => ({ ...prev, subProgress: { completed, total } }))
    }

    setBoostState({
      status: 'running',
      baselineRate: 0,
      baselineValidBids: 0,
      baselineTotalCalls: 0,
      fields: [],
      currentField: '',
      progress: { completed: 0, total: objectFields.length + 1 },
      subProgress: { completed: 0, total: baselineCalls },
    })

    const baseline = await runBoostField(url, method, headers, parsedBody, gzipEnabled, baselineCalls, updateSub)
    if (cancelRef.current) return

    setBoostState(prev => ({
      ...prev,
      baselineRate: baseline.validBidRate,
      baselineValidBids: baseline.validBidCount,
      baselineTotalCalls: baselineCalls,
      progress: { completed: 1, total: objectFields.length + 1 },
      subProgress: { completed: 0, total: callsPerField },
    }))

    const results: BoostFieldResult[] = []

    for (let i = 0; i < objectFields.length; i++) {
      if (cancelRef.current) return
      const field = objectFields[i]
      const modified = removeAtPath(parsedBody, field.path)
      const originalVal = getValueAtPath(parsedBody, field.path)

      setBoostState(prev => ({
        ...prev,
        currentField: field.displayPath,
        progress: { completed: i + 2, total: objectFields.length + 1 },
        subProgress: { completed: 0, total: callsPerField },
      }))

      const result = await runBoostField(url, method, headers, modified, gzipEnabled, callsPerField, updateSub)
      if (cancelRef.current) return

      const validResp = result.responses.find(r => extractBidInfo(r.body) !== null)
      const conf = computeConfidence(baseline.validBidRate, result.validBidRate)

      results.push({
        path: field.path,
        displayPath: field.displayPath,
        validBidRate: result.validBidRate,
        validBidCount: result.validBidCount,
        successCount: result.responses.filter(r => r.success).length,
        errorCount: result.responses.filter(r => !r.success).length,
        totalCalls: result.responses.length,
        confidence: conf,
        confidenceLevel: getConfidenceLevel(conf),
        sampleRequest: randomizeRequestId(modified),
        sampleResponse: validResp || result.responses[0],
        valuePreview: truncateValue(originalVal),
      })

      setBoostState(prev => ({ ...prev, fields: [...results] }))
    }

    setBoostState(prev => ({ ...prev, status: 'done', currentField: '' }))
  }, [parsedBody, url, method, headers, gzipEnabled, baselineCalls, callsPerField])

  const stopBoost = useCallback(() => {
    cancelRef.current = true
    setBoostState(prev => ({ ...prev, status: 'done', currentField: '' }))
  }, [])

  const sortedFields = useMemo(() => {
    const copy = [...boostState.fields]
    if (sortBy === 'confidence') copy.sort((a, b) => a.confidence - b.confidence)
    else if (sortBy === 'bidrate') copy.sort((a, b) => a.validBidRate - b.validBidRate)
    else copy.sort((a, b) => a.path.localeCompare(b.path))
    return copy
  }, [boostState.fields, sortBy])

  const confidenceColors: Record<ConfidenceLevel, string> = {
    critical: '#f93e3e', high: '#ff6b6b', medium: '#fca130', low: '#ffd700', none: '#666', boost: '#49cc90',
  }
  const confidenceLabels: Record<ConfidenceLevel, string> = {
    critical: 'CRITICAL', high: 'HIGH', medium: 'MEDIUM', low: 'LOW', none: 'NONE', boost: 'BOOST',
  }

  return (
    <div className="boost-container">
      <div className="boost-header">
        <div className="boost-title-row">
          <h2>ORTB Boost</h2>
          <span className="boost-subtitle">
            Remove each field from the bid request and measure impact on valid bid rate
          </span>
        </div>
      </div>

      {/* ── Request configuration (same layout as API Tester) ── */}
      <section className="request-section">
        <div className="request-bar">
          <select
            className="method-select"
            value={method}
            onChange={e => setMethod(e.target.value as HttpMethod)}
            style={{ color: METHOD_COLORS[method] }}
          >
            {HTTP_METHODS.map(m => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
          <input
            className="url-input"
            type="text"
            placeholder="https://api.example.com/bid-endpoint"
            value={url}
            onChange={e => setUrl(e.target.value)}
          />
          <div className="boost-actions-inline">
            {boostState.status !== 'running' ? (
              <button
                className="send-btn"
                onClick={runBoost}
                disabled={!parsedBody || !url.trim()}
              >
                {boostState.status === 'done' ? 'Re-run' : 'Analyze'}
              </button>
            ) : (
              <button className="send-btn boost-stop-inline" onClick={stopBoost}>
                Stop
              </button>
            )}
          </div>
        </div>

        <div className="repeat-bar boost-config-bar">
          <div className="boost-config-group">
            <span className="repeat-label">Baseline calls:</span>
            {[10, 20, 50, 100].map(n => (
              <button
                key={n}
                className={`repeat-btn ${baselineCalls === n ? 'active' : ''}`}
                onClick={() => setBaselineCalls(n)}
              >
                {n}
              </button>
            ))}
            <input
              className="repeat-custom"
              type="number"
              min={1}
              max={500}
              placeholder="Custom"
              value={![10, 20, 50, 100].includes(baselineCalls) ? baselineCalls : ''}
              onChange={e => {
                const val = parseInt(e.target.value)
                if (val > 0 && val <= 500) setBaselineCalls(val)
              }}
            />
          </div>
          <div className="boost-config-divider" />
          <div className="boost-config-group">
            <span className="repeat-label">Per field:</span>
            {[5, 10, 20, 50].map(n => (
              <button
                key={n}
                className={`repeat-btn ${callsPerField === n ? 'active' : ''}`}
                onClick={() => setCallsPerField(n)}
              >
                {n}
              </button>
            ))}
            <input
              className="repeat-custom"
              type="number"
              min={1}
              max={200}
              placeholder="Custom"
              value={![5, 10, 20, 50].includes(callsPerField) ? callsPerField : ''}
              onChange={e => {
                const val = parseInt(e.target.value)
                if (val > 0 && val <= 200) setCallsPerField(val)
              }}
            />
          </div>
          <span className="boost-delay-hint">{BOOST_CALL_DELAY_MS}ms delay</span>
        </div>

        <div className="tabs">
          <button
            className={`tab ${activeTab === 'body' ? 'active' : ''}`}
            onClick={() => setActiveTab('body')}
          >
            Body
          </button>
          <button
            className={`tab ${activeTab === 'headers' ? 'active' : ''}`}
            onClick={() => setActiveTab('headers')}
          >
            Headers
            <span className="tab-badge">{headers.length}</span>
          </button>
        </div>

        <div className="tab-content">
          {activeTab === 'body' && (
            <div className="body-editor">
              {hasBody ? (
                <>
                  <div className="body-toolbar">
                    <span className="body-toolbar-label">ORTB Bid Request JSON</span>
                    <button
                      className="beautify-btn"
                      onClick={() => {
                        try { setBody(JSON.stringify(JSON.parse(body), null, 2)) } catch { /* invalid JSON */ }
                      }}
                    >
                      Beautify
                    </button>
                    <label className="gzip-toggle">
                      <input type="checkbox" checked={gzipEnabled} onChange={e => setGzipEnabled(e.target.checked)} />
                      <span className="gzip-toggle-track"><span className="gzip-toggle-thumb" /></span>
                      <span className="gzip-toggle-label">Gzip compress</span>
                    </label>
                  </div>
                  <textarea
                    className="body-textarea"
                    placeholder={'{\n  "id": "...",\n  "imp": [...]\n}'}
                    value={body}
                    onChange={e => setBody(e.target.value)}
                    spellCheck={false}
                  />
                </>
              ) : (
                <div className="body-disabled">
                  Request body is not applicable for <strong>{method}</strong> requests. Use POST for ORTB bid requests.
                </div>
              )}
            </div>
          )}

          {activeTab === 'headers' && (
            <div className="headers-editor">
              {headers.map(h => (
                <div key={h.id} className="header-row">
                  <input className="header-key" type="text" placeholder="Header name" value={h.key}
                    onChange={e => updateHeader(h.id, 'key', e.target.value)} />
                  <input className="header-value" type="text" placeholder="Value" value={h.value}
                    onChange={e => updateHeader(h.id, 'value', e.target.value)} />
                  <button className="header-remove" onClick={() => removeHeader(h.id)}>&times;</button>
                </div>
              ))}
              <button className="header-add" onClick={addHeader}>+ Add Header</button>
            </div>
          )}
        </div>
      </section>

      {/* ── Progress ── */}
      {boostState.status === 'running' && (() => {
        const pct = boostState.progress.total > 0
          ? Math.round((boostState.progress.completed / boostState.progress.total) * 100)
          : 0
        const subPct = boostState.subProgress.total > 0
          ? Math.round((boostState.subProgress.completed / boostState.subProgress.total) * 100)
          : 0
        const isBaseline = boostState.progress.completed === 0
        return (
          <div className="boost-progress">
            <div className="boost-progress-top">
              <span className="boost-progress-spinner" />
              <span className="boost-progress-pct">{pct}%</span>
              <div className="progress-bar boost-progress-bar-inline">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <span className="boost-progress-counts">
                {boostState.progress.completed}/{boostState.progress.total} fields
              </span>
            </div>
            <div className="boost-progress-bottom">
              {isBaseline ? (
                <span className="boost-progress-phase">Establishing baseline bid rate</span>
              ) : (
                <span className="boost-progress-phase">
                  Removing <code>{boostState.currentField}</code>
                </span>
              )}
              <div className="boost-sub-progress">
                <div className="boost-sub-bar">
                  <div className="boost-sub-fill" style={{ width: `${subPct}%` }} />
                </div>
                <span className="boost-sub-counts">
                  {boostState.subProgress.completed}/{boostState.subProgress.total} calls
                </span>
              </div>
            </div>
          </div>
        )
      })()}

      {/* ── Results ── */}
      {(boostState.status === 'done' || boostState.fields.length > 0) && (
        <>
          <div className="boost-baseline">
            <span className="boost-baseline-label">Baseline (full request):</span>
            <span className="boost-baseline-value">{boostState.baselineRate}%</span>
            <span className="boost-baseline-detail">
              {boostState.baselineValidBids} valid bids / {boostState.baselineTotalCalls} requests
            </span>
          </div>

          <div className="boost-sort-bar">
            <span className="boost-sort-label">Sort by:</span>
            {(['confidence', 'bidrate', 'path'] as const).map(s => (
              <button key={s} className={`boost-sort-btn ${sortBy === s ? 'active' : ''}`} onClick={() => setSortBy(s)}>
                {s === 'confidence' ? 'Confidence' : s === 'bidrate' ? 'Bid Rate' : 'Field Path'}
              </button>
            ))}
            <span className="boost-confidence-help" title={CONFIDENCE_FORMULA}>
              ? Confidence Formula
            </span>
            <span className="boost-field-count">{boostState.fields.length} fields tested</span>
          </div>

          <div className="boost-results">
            {sortedFields.map(field => (
              <div key={field.path} className={`boost-row ${expandedField === field.path ? 'expanded' : ''}`}>
                <div className="boost-row-header" onClick={() => setExpandedField(expandedField === field.path ? null : field.path)}>
                  <span
                    className="boost-confidence-badge"
                    style={{ background: `${confidenceColors[field.confidenceLevel]}20`, color: confidenceColors[field.confidenceLevel] }}
                    title={`Confidence: ${field.confidence > 0 ? '+' : ''}${field.confidence}%\n= (${field.validBidRate}% − ${boostState.baselineRate}%) / ${boostState.baselineRate}% × 100\n\n${CONFIDENCE_FORMULA}`}
                  >
                    {confidenceLabels[field.confidenceLevel]}
                  </span>
                  <span className="boost-confidence-value" style={{ color: confidenceColors[field.confidenceLevel] }}>
                    {field.confidence > 0 ? '+' : ''}{field.confidence}%
                  </span>
                  <span className="boost-field-path">{field.displayPath}</span>
                  <span className="boost-field-value-preview" title={field.valuePreview}>
                    <span className="boost-value-label">was:</span> {field.valuePreview}
                  </span>
                  <span className="boost-field-stats">
                    <span className="boost-stat boost-stat-bid" style={{
                      color: field.validBidRate < boostState.baselineRate ? '#f97171' :
                        field.validBidRate > boostState.baselineRate ? '#49cc90' : '#888'
                    }}>
                      {field.validBidRate}%
                    </span>
                    <span className="boost-stat boost-stat-bids">{field.validBidCount}/{field.totalCalls} bids</span>
                    <span className="boost-stat boost-stat-ok">{field.successCount} ok</span>
                    {field.errorCount > 0 && (
                      <span className="boost-stat boost-stat-err">{field.errorCount} err</span>
                    )}
                  </span>
                  <span className="boost-row-chevron">
                    {expandedField === field.path ? '\u25BC' : '\u25B6'}
                  </span>
                </div>

                {expandedField === field.path && (
                  <div className="boost-row-detail">
                    <div className="boost-detail-section">
                      <div className="boost-detail-header">Request (with <code>{field.displayPath}</code> removed)</div>
                      <pre className="boost-detail-json">{JSON.stringify(field.sampleRequest, null, 2)}</pre>
                    </div>
                    {field.sampleResponse && (
                      <div className="boost-detail-section">
                        <div className="boost-detail-header">
                          {extractBidInfo(field.sampleResponse.body) ? 'Valid Response' : 'Response'}
                          <span className={`boost-detail-status ${field.sampleResponse.success ? 'ok' : 'err'}`}>
                            {field.sampleResponse.status > 0 ? `${field.sampleResponse.status} ${field.sampleResponse.statusText}` : field.sampleResponse.statusText}
                          </span>
                        </div>
                        {extractBidInfo(field.sampleResponse.body) ? (
                          <pre className="boost-detail-json">{JSON.stringify(field.sampleResponse.body, null, 2)}</pre>
                        ) : (
                          <div className="boost-detail-no-bid">
                            No valid bid in response.
                            {field.sampleResponse.error && <span className="boost-detail-err-msg">{field.sampleResponse.error}</span>}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}

      {boostState.status === 'idle' && parsedBody && url.trim() && (
        <div className="boost-idle-hint">
          Click <strong>Analyze</strong> to start. First, {baselineCalls} baseline calls establish the reference bid rate,
          then each of {enumerateFields(parsedBody).length} fields is tested with {callsPerField} calls
          ({BOOST_CALL_DELAY_MS}ms delay).
        </div>
      )}
    </div>
  )
}

/* ── API Runner utilities ── */

function setAtPath(obj: unknown, path: string, value: unknown): unknown {
  const clone = JSON.parse(JSON.stringify(obj))
  const segments = parsePath(path)
  if (segments.length === 0) return value

  let current: unknown = clone
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]
    const nextSeg = segments[i + 1]
    if (current == null || typeof current !== 'object') return clone
    const rec = current as Record<string, unknown>
    if (typeof seg === 'number') {
      const arr = current as unknown[]
      if (arr[seg] === undefined || arr[seg] === null) {
        arr[seg] = typeof nextSeg === 'number' ? [] : {}
      }
      current = arr[seg]
    } else {
      if (rec[seg] === undefined || rec[seg] === null) {
        rec[seg] = typeof nextSeg === 'number' ? [] : {}
      }
      current = rec[seg]
    }
  }

  const lastSeg = segments[segments.length - 1]
  if (typeof lastSeg === 'number') {
    (current as unknown[])[lastSeg] = value
  } else {
    (current as Record<string, unknown>)[lastSeg] = value
  }
  return clone
}

function generateRange(min: number, max: number, step: number): number[] {
  const values: number[] = []
  if (step <= 0 || min > max) return values
  for (let v = min; v <= max + step * 0.001; v += step) {
    values.push(Math.round(v * 1e6) / 1e6)
    if (values.length > 10000) break
  }
  return values
}

interface SweepVar {
  id: string
  path: string
  min: number
  max: number
  step: number
}

type CombinationMode = 'cartesian' | 'parallel' | 'sequential'

function generateCombinations(
  vars: SweepVar[],
  mode: CombinationMode,
): Record<string, number>[] {
  if (vars.length === 0) return [{}]
  const ranges = vars.map(v => ({ path: v.path, values: generateRange(v.min, v.max, v.step) }))
  const nonEmpty = ranges.filter(r => r.values.length > 0)
  if (nonEmpty.length === 0) return [{}]

  if (mode === 'cartesian') {
    let combos: Record<string, number>[] = [{}]
    for (const { path, values } of nonEmpty) {
      const next: Record<string, number>[] = []
      for (const combo of combos) {
        for (const val of values) {
          next.push({ ...combo, [path]: val })
        }
      }
      combos = next
      if (combos.length > 50000) break
    }
    return combos
  }

  if (mode === 'parallel') {
    const minLen = Math.min(...nonEmpty.map(r => r.values.length))
    const combos: Record<string, number>[] = []
    for (let i = 0; i < minLen; i++) {
      const combo: Record<string, number> = {}
      for (const { path, values } of nonEmpty) {
        combo[path] = values[i]
      }
      combos.push(combo)
    }
    return combos
  }

  // sequential
  const combos: Record<string, number>[] = []
  for (const { path, values } of nonEmpty) {
    for (const val of values) {
      combos.push({ [path]: val })
    }
  }
  return combos
}

function downloadJson(data: unknown, filename: string) {
  const json = JSON.stringify(data, null, 2)
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

/* ── API Runner Component ── */

const RUNNER_STORAGE_KEY = 'api-runner-state'
const RUNNER_CALL_DELAY_MS = 50

interface RunnerPersistedState {
  method: HttpMethod
  url: string
  body: string
  headers: HeaderEntry[]
  gzipEnabled: boolean
  sweepVars: SweepVar[]
  combinationMode: CombinationMode
  callDelay: number
  repeatCount: number
}

function loadRunnerState(): Partial<RunnerPersistedState> {
  try {
    const raw = localStorage.getItem(RUNNER_STORAGE_KEY)
    if (!raw) return {}
    return JSON.parse(raw)
  } catch { return {} }
}

interface RunnerResult {
  index: number
  sweepValues: Record<string, number>
  requestUrl: string
  request: unknown
  response: {
    status: number
    statusText: string
    duration: number
    body: unknown
    error?: string
  }
}

interface ParsedCurl {
  method: HttpMethod
  url: string
  headers: HeaderEntry[]
  body: string
}

function parseCurl(input: string): ParsedCurl | null {
  const text = input.trim().replace(/\\\n/g, ' ').replace(/\\\r\n/g, ' ')
  if (!text.toLowerCase().startsWith('curl')) return null

  let method: HttpMethod = 'GET'
  const headers: HeaderEntry[] = []
  let body = ''
  let url = ''

  const tokens: string[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (i >= text.length) break
    if (text[i] === "'" || text[i] === '"') {
      const quote = text[i]
      i++
      let token = ''
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < text.length) { token += text[i + 1]; i += 2 }
        else { token += text[i]; i++ }
      }
      i++
      tokens.push(token)
    } else {
      let token = ''
      while (i < text.length && !/\s/.test(text[i])) { token += text[i]; i++ }
      tokens.push(token)
    }
  }

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]
    if (tok === 'curl') continue

    if (tok === '-X' || tok === '--request') {
      const val = tokens[++t]?.toUpperCase()
      if (val && HTTP_METHODS.includes(val as HttpMethod)) method = val as HttpMethod
    } else if (tok === '-H' || tok === '--header') {
      const hdr = tokens[++t] || ''
      const colonIdx = hdr.indexOf(':')
      if (colonIdx > 0) {
        headers.push({
          key: hdr.slice(0, colonIdx).trim(),
          value: hdr.slice(colonIdx + 1).trim(),
          id: generateId(),
        })
      }
    } else if (tok === '-d' || tok === '--data' || tok === '--data-raw' || tok === '--data-binary' || tok === '--data-urlencode') {
      body = tokens[++t] || ''
      if (method === 'GET') method = 'POST'
    } else if (tok.startsWith('http://') || tok.startsWith('https://')) {
      url = tok
    } else if (tok === '--compressed' || tok === '--location' || tok === '-L' || tok === '-k' || tok === '--insecure' || tok === '-s' || tok === '--silent' || tok === '-v' || tok === '--verbose') {
      // skip known flags
    } else if (tok === '--url') {
      url = tokens[++t] || ''
    }
  }

  if (!url) return null

  try {
    body = JSON.stringify(JSON.parse(body), null, 2)
  } catch { /* keep as-is */ }

  return { method, url, headers, body }
}

function ApiRunner() {
  const saved = loadRunnerState()
  const [method, setMethod] = useState<HttpMethod>(saved.method ?? 'POST')
  const [url, setUrl] = useState(saved.url ?? '')
  const [body, setBody] = useState(saved.body ?? '{}')
  const [headers, setHeaders] = useState<HeaderEntry[]>(
    saved.headers?.length ? saved.headers : [
      { key: 'Content-Type', value: 'application/json', id: generateId() },
    ],
  )
  const [gzipEnabled, setGzipEnabled] = useState(saved.gzipEnabled ?? false)
  const [sweepVars, setSweepVars] = useState<SweepVar[]>(saved.sweepVars ?? [])
  const [combinationMode, setCombinationMode] = useState<CombinationMode>(saved.combinationMode ?? 'cartesian')
  const [callDelay, setCallDelay] = useState(saved.callDelay ?? RUNNER_CALL_DELAY_MS)
  const [repeatCount, setRepeatCount] = useState(saved.repeatCount ?? 1)
  const [activeTab, setActiveTab] = useState<'body' | 'headers' | 'variables'>('variables')

  const [running, setRunning] = useState(false)
  const [results, setResults] = useState<RunnerResult[]>([])
  const [progress, setProgress] = useState({ completed: 0, total: 0 })
  const [expandedResult, setExpandedResult] = useState<number | null>(null)
  const [showCurlImport, setShowCurlImport] = useState(false)
  const [curlInput, setCurlInput] = useState('')
  const cancelRef = useRef(false)

  const hasBody = ['POST', 'PUT', 'PATCH'].includes(method)

  const handleCurlImport = useCallback(() => {
    const parsed = parseCurl(curlInput)
    if (!parsed) return
    setMethod(parsed.method)
    setUrl(parsed.url)
    if (parsed.headers.length > 0) setHeaders(parsed.headers)
    if (parsed.body) setBody(parsed.body)
    setCurlInput('')
    setShowCurlImport(false)
  }, [curlInput])

  useEffect(() => {
    const state: RunnerPersistedState = { method, url, body, headers, gzipEnabled, sweepVars, combinationMode, callDelay, repeatCount }
    try { localStorage.setItem(RUNNER_STORAGE_KEY, JSON.stringify(state)) } catch { /* ignore */ }
  }, [method, url, body, headers, gzipEnabled, sweepVars, combinationMode, callDelay, repeatCount])

  const addHeader = () => setHeaders(prev => [...prev, { key: '', value: '', id: generateId() }])
  const removeHeader = (id: string) => setHeaders(prev => prev.filter(h => h.id !== id))
  const updateHeader = (id: string, field: 'key' | 'value', val: string) =>
    setHeaders(prev => prev.map(h => (h.id === id ? { ...h, [field]: val } : h)))

  const addSweepVar = () => setSweepVars(prev => [...prev, { id: generateId(), path: '', min: 0, max: 100, step: 1 }])
  const removeSweepVar = (id: string) => setSweepVars(prev => prev.filter(v => v.id !== id))
  const updateSweepVar = (id: string, updates: Partial<SweepVar>) =>
    setSweepVars(prev => prev.map(v => (v.id === id ? { ...v, ...updates } : v)))

  const parsedBody = useMemo(() => {
    try { return JSON.parse(body) } catch { return null }
  }, [body])

  const combinations = useMemo(() => {
    const validVars = sweepVars.filter(v => v.path.trim())
    return generateCombinations(validVars, combinationMode)
  }, [sweepVars, combinationMode])

  const totalCalls = combinations.length * repeatCount

  const runAll = useCallback(async () => {
    if (!url.trim()) return
    const basePayload = parsedBody ?? {}
    cancelRef.current = false
    setRunning(true)
    setResults([])
    const total = combinations.length * repeatCount
    setProgress({ completed: 0, total })
    setExpandedResult(null)

    const collected: RunnerResult[] = []
    let callNum = 0

    for (let i = 0; i < combinations.length; i++) {
      if (cancelRef.current) break
      const combo = combinations[i]

      for (let r = 0; r < repeatCount; r++) {
        if (cancelRef.current) break
        callNum++

        let payload: unknown = JSON.parse(JSON.stringify(basePayload))
        let callUrl = url
        for (const [path, val] of Object.entries(combo)) {
          if (/^\{.+\}$/.test(path)) {
            callUrl = callUrl.replace(path, String(val))
          } else {
            payload = setAtPath(payload, path, val)
          }
        }
        payload = randomizeRequestId(payload)
        const bodyStr = JSON.stringify(payload)

        const start = performance.now()
        let responseData: RunnerResult['response']

        try {
          const proxyHeaders = buildProxyHeaders(callUrl, headers)
          if (hasBody && gzipEnabled) proxyHeaders['Content-Encoding'] = 'gzip'

          const options: RequestInit = { method, headers: proxyHeaders }
          if (hasBody) {
            if (gzipEnabled) {
              options.body = await compressGzip(bodyStr)
            } else {
              options.body = bodyStr
            }
          }

          const resp = await fetch('/api-proxy', options)
          const duration = Math.round(performance.now() - start)
          let respBody: unknown
          try {
            respBody = await parseResponseBody(resp)
          } catch { respBody = null }

          responseData = {
            status: resp.status,
            statusText: resp.statusText,
            duration,
            body: respBody,
            error: getHttpErrorLabel(resp.status) ?? undefined,
          }
        } catch (err) {
          responseData = {
            status: 0,
            statusText: 'Network Error',
            duration: Math.round(performance.now() - start),
            body: null,
            error: err instanceof Error ? err.message : 'Unknown error',
          }
        }

        collected.push({
          index: callNum,
          sweepValues: combo,
          requestUrl: callUrl,
          request: payload,
          response: responseData,
        })
        setResults([...collected])
        setProgress({ completed: callNum, total })

        if (callNum < total && !cancelRef.current) {
          await new Promise(resolve => setTimeout(resolve, callDelay))
        }
      }
    }

    setRunning(false)
  }, [url, parsedBody, combinations, method, headers, hasBody, gzipEnabled, callDelay, repeatCount])

  const stopRun = useCallback(() => {
    cancelRef.current = true
  }, [])

  const handleDownload = useCallback(() => {
    const validVars = sweepVars.filter(v => v.path.trim())
    const data = {
      meta: {
        url,
        method,
        timestamp: new Date().toISOString(),
        totalCalls: results.length,
        combinationMode,
        variables: validVars.map(v => ({ path: v.path, min: v.min, max: v.max, step: v.step })),
      },
      results,
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    downloadJson(data, `attributes-tester-${ts}.json`)
  }, [url, method, results, sweepVars, combinationMode])

  const summary = useMemo(() => {
    if (results.length === 0) return null
    const durations = results.map(r => r.response.duration)
    return {
      total: results.length,
      success: results.filter(r => r.response.status >= 200 && r.response.status < 300).length,
      failed: results.filter(r => r.response.status < 200 || r.response.status >= 300).length,
      avgDuration: Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
      validBids: results.filter(r => extractBidInfo(r.response.body) !== null).length,
    }
  }, [results])

  return (
    <div className="runner-container">
      <div className="boost-header">
        <div className="boost-title-row">
          <h2>Attributes Tester</h2>
          <span className="boost-subtitle">
            Sweep parameters across ranges, collect all responses, and download results
          </span>
        </div>
        <button className="curl-import-toggle" onClick={() => setShowCurlImport(v => !v)}>
          {showCurlImport ? 'Cancel' : 'Import cURL'}
        </button>
      </div>

      {showCurlImport && (
        <div className="curl-import-panel">
          <textarea
            className="curl-import-textarea"
            placeholder={"Paste a cURL command here...\n\ncurl 'https://api.example.com/bid' \\\n  -X POST \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"id\":\"123\",\"imp\":[...]}'"}
            value={curlInput}
            onChange={e => setCurlInput(e.target.value)}
            spellCheck={false}
          />
          <div className="curl-import-actions">
            <button
              className="curl-import-btn"
              onClick={handleCurlImport}
              disabled={!curlInput.trim()}
            >
              Import
            </button>
            <span className="curl-import-hint">
              Extracts method, URL, headers, and body from the cURL command
            </span>
          </div>
        </div>
      )}

      <section className="request-section">
        <div className="request-bar">
          <select
            className="method-select"
            value={method}
            onChange={e => setMethod(e.target.value as HttpMethod)}
            style={{ color: METHOD_COLORS[method] }}
          >
            {HTTP_METHODS.map(m => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
          <input
            className="url-input"
            type="text"
            placeholder="https://api.example.com/users/{id}/endpoint"
            value={url}
            onChange={e => setUrl(e.target.value)}
          />
          <div className="boost-actions-inline">
            {!running ? (
              <button
                className="send-btn"
                onClick={runAll}
                disabled={!url.trim() || combinations.length === 0}
              >
                Run ({combinations.length})
              </button>
            ) : (
              <button className="send-btn boost-stop-inline" onClick={stopRun}>Stop</button>
            )}
          </div>
        </div>

        <div className="repeat-bar">
          <span className="repeat-label">Delay:</span>
          {[0, 50, 100, 500].map(n => (
            <button
              key={n}
              className={`repeat-btn ${callDelay === n ? 'active' : ''}`}
              onClick={() => setCallDelay(n)}
            >
              {n}ms
            </button>
          ))}
          <input
            className="repeat-custom"
            type="number"
            min={0}
            max={5000}
            placeholder="Custom ms"
            value={![0, 50, 100, 500].includes(callDelay) ? callDelay : ''}
            onChange={e => {
              const val = parseInt(e.target.value)
              if (val >= 0 && val <= 5000) setCallDelay(val)
            }}
          />
          <div className="boost-config-divider" />
          <span className="repeat-label">Repeat:</span>
          {[1, 5, 10, 50, 100].map(n => (
            <button
              key={n}
              className={`repeat-btn ${repeatCount === n ? 'active' : ''}`}
              onClick={() => setRepeatCount(n)}
            >
              {n}x
            </button>
          ))}
          <input
            className="repeat-custom"
            type="number"
            min={1}
            max={10000}
            placeholder="Custom"
            value={![1, 5, 10, 50, 100].includes(repeatCount) ? repeatCount : ''}
            onChange={e => {
              const val = parseInt(e.target.value)
              if (val > 0 && val <= 10000) setRepeatCount(val)
            }}
          />
          <div className="boost-config-divider" />
          <span className="repeat-label">Mode:</span>
          {(['cartesian', 'parallel', 'sequential'] as const).map(m => (
            <button
              key={m}
              className={`repeat-btn ${combinationMode === m ? 'active' : ''}`}
              onClick={() => setCombinationMode(m)}
            >
              {m.charAt(0).toUpperCase() + m.slice(1)}
            </button>
          ))}
        </div>

        <div className="tabs">
          <button className={`tab ${activeTab === 'variables' ? 'active' : ''}`} onClick={() => setActiveTab('variables')}>
            Variables
            <span className="tab-badge">{sweepVars.length}</span>
          </button>
          <button className={`tab ${activeTab === 'body' ? 'active' : ''}`} onClick={() => setActiveTab('body')}>
            Body
          </button>
          <button className={`tab ${activeTab === 'headers' ? 'active' : ''}`} onClick={() => setActiveTab('headers')}>
            Headers
            <span className="tab-badge">{headers.length}</span>
          </button>
        </div>

        <div className="tab-content">
          {activeTab === 'variables' && (
            <div className="runner-vars-editor">
              {sweepVars.length === 0 && (
                <div className="runner-vars-empty">
                  No sweep variables defined. Add one to start generating API calls.
                </div>
              )}
              {sweepVars.map(v => {
                const count = generateRange(v.min, v.max, v.step).length
                return (
                  <div key={v.id} className="runner-var-row">
                    <input
                      className="runner-var-path"
                      type="text"
                      placeholder="JSON path or {urlVar} (e.g. imp[0].bidfloor, {id})"
                      value={v.path}
                      onChange={e => updateSweepVar(v.id, { path: e.target.value })}
                    />
                    <div className="runner-var-range">
                      <label>
                        <span className="runner-var-label">Min</span>
                        <input type="number" value={v.min} step="any"
                          onChange={e => updateSweepVar(v.id, { min: parseFloat(e.target.value) || 0 })} />
                      </label>
                      <label>
                        <span className="runner-var-label">Max</span>
                        <input type="number" value={v.max} step="any"
                          onChange={e => updateSweepVar(v.id, { max: parseFloat(e.target.value) || 0 })} />
                      </label>
                      <label>
                        <span className="runner-var-label">Step</span>
                        <input type="number" value={v.step} step="any" min="0.001"
                          onChange={e => updateSweepVar(v.id, { step: parseFloat(e.target.value) || 1 })} />
                      </label>
                    </div>
                    <span className="runner-var-count">{count} values</span>
                    <button className="header-remove" onClick={() => removeSweepVar(v.id)}>&times;</button>
                  </div>
                )
              })}
              <div className="runner-vars-footer">
                <button className="header-add" onClick={addSweepVar}>+ Add Variable</button>
                {sweepVars.length > 0 && (
                  <span className="runner-combo-count">
                    {combinations.length} total call{combinations.length !== 1 ? 's' : ''} ({combinationMode})
                  </span>
                )}
              </div>
            </div>
          )}

          {activeTab === 'body' && (
            <div className="body-editor">
              {hasBody ? (
                <>
                  <div className="body-toolbar">
                    <span className="body-toolbar-label">Base JSON Payload</span>
                    <button
                      className="beautify-btn"
                      onClick={() => {
                        try { setBody(JSON.stringify(JSON.parse(body), null, 2)) } catch { /* invalid */ }
                      }}
                    >
                      Beautify
                    </button>
                    <label className="gzip-toggle">
                      <input type="checkbox" checked={gzipEnabled} onChange={e => setGzipEnabled(e.target.checked)} />
                      <span className="gzip-toggle-track"><span className="gzip-toggle-thumb" /></span>
                      <span className="gzip-toggle-label">Gzip</span>
                    </label>
                  </div>
                  <textarea
                    className="body-textarea"
                    placeholder={'{\n  // Sweep vars: JSON paths or {urlVar} placeholders in the URL\n}'}
                    value={body}
                    onChange={e => setBody(e.target.value)}
                    spellCheck={false}
                  />
                </>
              ) : (
                <div className="body-disabled">
                  Body not applicable for <strong>{method}</strong>. Use POST for bid requests.
                </div>
              )}
            </div>
          )}

          {activeTab === 'headers' && (
            <div className="headers-editor">
              {headers.map(h => (
                <div key={h.id} className="header-row">
                  <input className="header-key" type="text" placeholder="Header name" value={h.key}
                    onChange={e => updateHeader(h.id, 'key', e.target.value)} />
                  <input className="header-value" type="text" placeholder="Value" value={h.value}
                    onChange={e => updateHeader(h.id, 'value', e.target.value)} />
                  <button className="header-remove" onClick={() => removeHeader(h.id)}>&times;</button>
                </div>
              ))}
              <button className="header-add" onClick={addHeader}>+ Add Header</button>
            </div>
          )}
        </div>
      </section>

      {/* Progress */}
      {running && (() => {
        const pct = progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0
        return (
          <div className="boost-progress">
            <div className="boost-progress-top">
              <span className="boost-progress-spinner" />
              <span className="boost-progress-pct">{pct}%</span>
              <div className="progress-bar boost-progress-bar-inline">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <span className="boost-progress-counts">{progress.completed}/{progress.total} calls</span>
            </div>
          </div>
        )
      })()}

      {/* Summary + Download */}
      {summary && (
        <div className="runner-summary-bar">
          <div className="summary runner-summary">
            <div className="summary-item">
              <span className="summary-value">{summary.total}</span>
              <span className="summary-label">Total</span>
            </div>
            <div className="summary-item success">
              <span className="summary-value">{summary.success}</span>
              <span className="summary-label">Success</span>
            </div>
            <div className="summary-item failure">
              <span className="summary-value">{summary.failed}</span>
              <span className="summary-label">Failed</span>
            </div>
            <div className="summary-item bid-rate">
              <span className="summary-value">{summary.validBids}</span>
              <span className="summary-label">Valid Bids</span>
            </div>
            <div className="summary-item">
              <span className="summary-value">{summary.avgDuration}ms</span>
              <span className="summary-label">Avg Time</span>
            </div>
          </div>
          <button className="runner-download-btn" onClick={handleDownload} disabled={results.length === 0}>
            Download JSON ({results.length} results)
          </button>
        </div>
      )}

      {/* Results */}
      {results.length > 0 && (
        <div className="runner-results">
          {results.map(r => {
            const isOk = r.response.status >= 200 && r.response.status < 300
            const hasBid = extractBidInfo(r.response.body) !== null
            return (
              <div key={r.index} className={`boost-row ${expandedResult === r.index ? 'expanded' : ''}`}>
                <div
                  className="boost-row-header"
                  onClick={() => setExpandedResult(expandedResult === r.index ? null : r.index)}
                >
                  <span className="response-number">#{r.index}</span>
                  <span className={`response-badge ${isOk ? 'badge-success' : 'badge-failure'}`}>
                    {r.response.status || 'ERR'}
                  </span>
                  {Object.entries(r.sweepValues).map(([path, val]) => (
                    <span key={path} className="runner-sweep-chip">
                      <span className="runner-sweep-path">{path}</span>={val}
                    </span>
                  ))}
                  {hasBid && <span className="bid-chip bid-chip-type bid-chip-type-banner">BID</span>}
                  <span className="response-duration">{r.response.duration}ms</span>
                  <span className="boost-row-chevron">
                    {expandedResult === r.index ? '\u25BC' : '\u25B6'}
                  </span>
                </div>
                {expandedResult === r.index && (
                  <div className="boost-row-detail">
                    <div className="boost-detail-section">
                      <div className="boost-detail-header">Request</div>
                      {r.requestUrl !== url && (
                        <div className="runner-call-url">{method} {r.requestUrl}</div>
                      )}
                      <pre className="boost-detail-json">{JSON.stringify(r.request, null, 2)}</pre>
                    </div>
                    <div className="boost-detail-section">
                      <div className="boost-detail-header">
                        Response
                        <span className={`boost-detail-status ${isOk ? 'ok' : 'err'}`}>
                          {r.response.status > 0 ? `${r.response.status} ${r.response.statusText}` : r.response.statusText}
                        </span>
                      </div>
                      <pre className="boost-detail-json">{JSON.stringify(r.response.body, null, 2)}</pre>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {!running && results.length === 0 && combinations.length > 0 && url.trim() && (
        <div className="boost-idle-hint">
          Ready to run <strong>{totalCalls}</strong> call{totalCalls !== 1 ? 's' : ''}
          {repeatCount > 1 && <> ({combinations.length} combo{combinations.length !== 1 ? 's' : ''} &times; {repeatCount})</>}
          {' '}using <strong>{combinationMode}</strong> mode. Click <strong>Run</strong> to start.
        </div>
      )}
    </div>
  )
}

const STORAGE_KEY = 'api-tester-state'
const HISTORY_KEY = 'api-tester-history'
const MAX_HISTORY = 5

interface TesterHistory {
  urls: string[]
  bodies: string[]
}

function loadHistory(): TesterHistory {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    if (!raw) return { urls: [], bodies: [] }
    const parsed = JSON.parse(raw) as Partial<TesterHistory>
    return { urls: parsed.urls ?? [], bodies: parsed.bodies ?? [] }
  } catch { return { urls: [], bodies: [] } }
}

function pushHistory(kind: 'urls' | 'bodies', value: string) {
  if (!value.trim()) return
  const h = loadHistory()
  const list = h[kind].filter(v => v !== value)
  list.unshift(value)
  h[kind] = list.slice(0, MAX_HISTORY)
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(h)) } catch { /* ignore */ }
}

interface PersistedState {
  method: HttpMethod
  url: string
  body: string
  headers: HeaderEntry[]
  gzipEnabled: boolean
  repeatCount: number
}

const DEFAULT_HEADERS: HeaderEntry[] = [
  { key: 'Content-Type', value: 'application/json', id: generateId() },
  { key: 'Accept-Encoding', value: 'gzip, deflate, br', id: generateId() },
  { key: 'Connection', value: 'keep-alive', id: generateId() },
]

function loadPersistedState(): Partial<PersistedState> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

interface BidderRow {
  Bidder_ID: string
  Bidder_Name: string
  Region: string
  Zone: string
  Endpoint: string
  Status: string
}

interface BidderInfo {
  id: string
  name: string
  label: string
}

interface BatchBidderResult {
  bidderId: string
  bidderName: string
  endpoint: string
  region: string
  zone: string
  responses: ApiResponse[]
}

function App() {
  const saved = loadPersistedState()
  const [appTab, setAppTab] = useState<AppTab>('tester')
  const [method, setMethod] = useState<HttpMethod>(saved.method ?? 'GET')
  const [url, setUrl] = useState(saved.url ?? '')
  const [body, setBody] = useState(saved.body ?? '')
  const [headers, setHeaders] = useState<HeaderEntry[]>(
    saved.headers?.length ? saved.headers : DEFAULT_HEADERS,
  )
  const [gzipEnabled, setGzipEnabled] = useState(saved.gzipEnabled ?? false)
  const [repeatCount, setRepeatCount] = useState(saved.repeatCount ?? 1)
  const [responses, setResponses] = useState<ApiResponse[]>([])
  const [loading, setLoading] = useState(false)
  const [expandedResponses, setExpandedResponses] = useState<Set<number>>(new Set())
  const [expandedJson, setExpandedJson] = useState<Set<number>>(new Set())
  const [activeTab, setActiveTab] = useState<'body' | 'headers'>('body')
  const [progress, setProgress] = useState({ completed: 0, total: 0 })
  const [urlHistory, setUrlHistory] = useState<string[]>(loadHistory().urls)
  const [bodyHistory, setBodyHistory] = useState<string[]>(loadHistory().bodies)
  const [showUrlHistory, setShowUrlHistory] = useState(false)
  const [showBodyHistory, setShowBodyHistory] = useState(false)
  const urlHistoryRef = useRef<HTMLDivElement>(null)
  const bodyHistoryRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef(false)
  const pauseRef = useRef(false)
  const [paused, setPaused] = useState(false)

  const [bidderRows, setBidderRows] = useState<BidderRow[]>([])
  const [bidderPickerOpen, setBidderPickerOpen] = useState(false)
  const [selectedBidderId, setSelectedBidderId] = useState<string>('')
  const [selectedRegion, setSelectedRegion] = useState<string>('')
  const [selectedZone, setSelectedZone] = useState<string>('')
  const [bidderSearch, setBidderSearch] = useState('')
  const [bidderDropdownOpen, setBidderDropdownOpen] = useState(false)
  const [showAllEndpoints, setShowAllEndpoints] = useState(false)
  const bidderSearchRef = useRef<HTMLDivElement>(null)

  // Batch test all bidders
  const [batchMode, setBatchMode] = useState(false)
  const [batchCalls, setBatchCalls] = useState(5)
  const [batchRegion, setBatchRegion] = useState<string>('')
  const [batchRunning, setBatchRunning] = useState(false)
  const [batchPaused, setBatchPaused] = useState(false)
  const batchPauseRef = useRef(false)
  const batchCancelRef = useRef(false)
  const [batchResults, setBatchResults] = useState<BatchBidderResult[]>([])
  const [batchProgress, setBatchProgress] = useState({ currentBidder: '', completedBidders: 0, totalBidders: 0, completedCalls: 0, totalCalls: 0 })
  const [expandedBatchBidder, setExpandedBatchBidder] = useState<number | null>(null)

  useEffect(() => {
    fetch('/__bidders__')
      .then(r => r.json())
      .then((data: BidderRow[]) => setBidderRows(data))
      .catch(() => {})
  }, [])

  const bidders = useMemo<BidderInfo[]>(() => {
    const map = new Map<string, string>()
    for (const r of bidderRows) {
      if (!map.has(r.Bidder_ID)) map.set(r.Bidder_ID, r.Bidder_Name)
    }
    return Array.from(map.entries())
      .map(([id, name]) => ({ id, name, label: `${id} - ${name}` }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [bidderRows])

  const filteredBidders = useMemo(() => {
    if (!bidderSearch.trim()) return bidders
    const q = bidderSearch.toLowerCase()
    return bidders.filter(b => b.label.toLowerCase().includes(q))
  }, [bidders, bidderSearch])

  const bidderRegions = useMemo(() => {
    if (!selectedBidderId) return []
    const set = new Set<string>()
    for (const r of bidderRows) {
      if (r.Bidder_ID === selectedBidderId) set.add(r.Region)
    }
    return Array.from(set).sort()
  }, [bidderRows, selectedBidderId])

  const bidderZones = useMemo(() => {
    if (!selectedBidderId || !selectedRegion) return []
    const set = new Set<string>()
    for (const r of bidderRows) {
      if (r.Bidder_ID === selectedBidderId && r.Region === selectedRegion) set.add(r.Zone)
    }
    return Array.from(set).sort()
  }, [bidderRows, selectedBidderId, selectedRegion])

  const bidderEndpoints = useMemo(() => {
    if (!selectedBidderId) return []
    return bidderRows.filter(r =>
      r.Bidder_ID === selectedBidderId &&
      (!selectedRegion || r.Region === selectedRegion) &&
      (!selectedZone || r.Zone === selectedZone)
    )
  }, [bidderRows, selectedBidderId, selectedRegion, selectedZone])

  const handleBidderSelect = (b: BidderInfo) => {
    setSelectedBidderId(b.id)
    setBidderSearch(b.label)
    setBidderDropdownOpen(false)
    setSelectedRegion('')
    setSelectedZone('')
    setShowAllEndpoints(false)
  }

  const handleRegionSelect = (region: string) => {
    setSelectedRegion(region)
    setSelectedZone('')
    setShowAllEndpoints(false)
  }

  const handleEndpointPick = (endpoint: string) => {
    setUrl(endpoint)
  }

  const allRegions = useMemo(() => {
    const set = new Set<string>()
    for (const r of bidderRows) set.add(r.Region)
    return Array.from(set).sort()
  }, [bidderRows])

  const batchEndpoints = useMemo(() => {
    const seen = new Set<string>()
    const result: BidderRow[] = []
    for (const r of bidderRows) {
      if (batchRegion && r.Region !== batchRegion) continue
      const key = `${r.Bidder_ID}|${r.Endpoint}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push(r)
    }
    return result
  }, [bidderRows, batchRegion])

  const hasBody = ['POST', 'PUT', 'PATCH'].includes(method)

  const parsedBody = useMemo(() => {
    try { return JSON.parse(body) } catch { return null }
  }, [body])

  const sendOneRequest = useCallback(async (targetUrl: string, requestNumber: number): Promise<ApiResponse> => {
    const payload = parsedBody != null
      ? randomizeRequestId(JSON.parse(JSON.stringify(parsedBody)))
      : null
    const bodyStr = payload != null ? JSON.stringify(payload) : body

    const start = performance.now()

    try {
      const proxyHeaders = buildProxyHeaders(targetUrl, headers)
      if (hasBody && gzipEnabled) proxyHeaders['Content-Encoding'] = 'gzip'

      const options: RequestInit = { method, headers: proxyHeaders }
      if (hasBody) {
        if (gzipEnabled) {
          options.body = await compressGzip(bodyStr)
        } else {
          options.body = bodyStr
        }
      }

      const resp = await fetch('/api-proxy', options)
      const duration = Math.round(performance.now() - start)
      let respBody: unknown = null
      try {
        respBody = await parseResponseBody(resp)
      } catch { respBody = null }

      return {
        requestNumber,
        success: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        duration,
        body: respBody,
        error: getHttpErrorLabel(resp.status) ?? undefined,
      }
    } catch (err) {
      return {
        requestNumber,
        success: false,
        status: 0,
        statusText: 'Network Error',
        duration: Math.round(performance.now() - start),
        body: null,
        error: err instanceof Error ? err.message : 'Unknown error',
      }
    }
  }, [method, body, parsedBody, headers, hasBody, gzipEnabled])

  const handleBatchSend = useCallback(async () => {
    if (batchEndpoints.length === 0) return
    batchCancelRef.current = false
    batchPauseRef.current = false
    setBatchPaused(false)
    setBatchRunning(true)
    setBatchResults([])
    setExpandedBatchBidder(null)
    const total = batchEndpoints.length * batchCalls
    setBatchProgress({ currentBidder: '', completedBidders: 0, totalBidders: batchEndpoints.length, completedCalls: 0, totalCalls: total })

    const collected: BatchBidderResult[] = []
    let callsDone = 0

    for (let i = 0; i < batchEndpoints.length; i++) {
      if (batchCancelRef.current) break
      const ep = batchEndpoints[i]
      setBatchProgress(p => ({ ...p, currentBidder: `${ep.Bidder_Name} (${ep.Region}/${ep.Zone})` }))

      const batchResponses: ApiResponse[] = []
      for (let c = 0; c < batchCalls; c++) {
        if (batchCancelRef.current) break
        while (batchPauseRef.current) {
          await new Promise(r => setTimeout(r, 200))
          if (batchCancelRef.current) break
        }
        if (batchCancelRef.current) break

        const res = await sendOneRequest(ep.Endpoint, c + 1)
        batchResponses.push(res)
        callsDone++
        setBatchProgress(p => ({ ...p, completedCalls: callsDone }))

        if (c < batchCalls - 1 && !batchCancelRef.current) {
          await new Promise(r => setTimeout(r, 100))
        }
      }

      collected.push({
        bidderId: ep.Bidder_ID,
        bidderName: ep.Bidder_Name,
        endpoint: ep.Endpoint,
        region: ep.Region,
        zone: ep.Zone,
        responses: batchResponses,
      })
      setBatchResults([...collected])
      setBatchProgress(p => ({ ...p, completedBidders: i + 1 }))
    }

    setBatchRunning(false)
    setBatchPaused(false)
  }, [batchEndpoints, batchCalls, sendOneRequest])

  const handleBatchPause = () => {
    batchPauseRef.current = !batchPauseRef.current
    setBatchPaused(batchPauseRef.current)
  }

  const handleBatchStop = () => {
    batchCancelRef.current = true
    batchPauseRef.current = false
    setBatchPaused(false)
  }

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (urlHistoryRef.current && !urlHistoryRef.current.contains(e.target as Node)) setShowUrlHistory(false)
      if (bodyHistoryRef.current && !bodyHistoryRef.current.contains(e.target as Node)) setShowBodyHistory(false)
      if (bidderSearchRef.current && !bidderSearchRef.current.contains(e.target as Node)) setBidderDropdownOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  useEffect(() => {
    const state: PersistedState = { method, url, body, headers, gzipEnabled, repeatCount }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    } catch { /* quota exceeded — ignore */ }
  }, [method, url, body, headers, gzipEnabled, repeatCount])

  const addHeader = () => {
    setHeaders(prev => [...prev, { key: '', value: '', id: generateId() }])
  }

  const removeHeader = (id: string) => {
    setHeaders(prev => prev.filter(h => h.id !== id))
  }

  const updateHeader = (id: string, field: 'key' | 'value', val: string) => {
    setHeaders(prev => prev.map(h => (h.id === id ? { ...h, [field]: val } : h)))
  }

  const toggleExpand = (index: number) => {
    setExpandedResponses(prev => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const toggleJson = (index: number) => {
    setExpandedJson(prev => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const expandAll = () => {
    setExpandedResponses(new Set(responses.map((_, i) => i)))
  }

  const collapseAll = () => {
    setExpandedResponses(new Set())
    setExpandedJson(new Set())
  }

  const handleSend = useCallback(async () => {
    if (!url.trim()) return

    pushHistory('urls', url.trim())
    if (hasBody && body.trim()) pushHistory('bodies', body.trim())
    setUrlHistory(loadHistory().urls)
    setBodyHistory(loadHistory().bodies)

    cancelRef.current = false
    pauseRef.current = false
    setPaused(false)
    setLoading(true)
    setResponses([])
    setExpandedResponses(new Set())
    setExpandedJson(new Set())
    setProgress({ completed: 0, total: repeatCount })

    const collected: ApiResponse[] = []

    for (let i = 0; i < repeatCount; i++) {
      if (cancelRef.current) break
      while (pauseRef.current) {
        await new Promise(r => setTimeout(r, 200))
        if (cancelRef.current) break
      }
      if (cancelRef.current) break

      const result = await sendOneRequest(url, i + 1)
      collected.push(result)
      setResponses([...collected])
      setProgress({ completed: collected.length, total: repeatCount })

      if (i < repeatCount - 1 && !cancelRef.current) {
        await new Promise(r => setTimeout(r, 500))
      }
    }

    setPaused(false)
    setLoading(false)
  }, [url, body, hasBody, repeatCount, sendOneRequest])

  const handlePause = () => {
    pauseRef.current = !pauseRef.current
    setPaused(pauseRef.current)
  }

  const handleStop = () => {
    cancelRef.current = true
    pauseRef.current = false
    setPaused(false)
  }

  const getSummary = (): ResponseSummary | null => {
    if (responses.length === 0) return null
    const durations = responses.map(r => r.duration)
    const validBids = responses.filter(r => extractBidInfo(r.body) !== null).length
    return {
      total: responses.length,
      successful: responses.filter(r => r.success).length,
      failed: responses.filter(r => !r.success).length,
      avgDuration: Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
      minDuration: Math.min(...durations),
      maxDuration: Math.max(...durations),
      validBidRate: Math.round((validBids / responses.length) * 10000) / 100,
    }
  }

  const summary = getSummary()

  const formatJson = (data: unknown): string => {
    if (typeof data === 'string') return data
    try {
      return JSON.stringify(data, null, 2)
    } catch {
      return String(data)
    }
  }

  const getStatusClass = (status: number): string => {
    if (status >= 200 && status < 300) return 'status-2xx'
    if (status >= 300 && status < 400) return 'status-3xx'
    if (status >= 400 && status < 500) return 'status-4xx'
    if (status >= 500) return 'status-5xx'
    return 'status-error'
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-title-row">
          <h1>API Tester</h1>
          <span className="app-subtitle">Test & benchmark your endpoints</span>
        </div>
        <nav className="app-nav">
          <button
            className={`app-nav-btn ${appTab === 'tester' ? 'active' : ''}`}
            onClick={() => setAppTab('tester')}
          >
            API Tester
          </button>
          <button
            className={`app-nav-btn ${appTab === 'ortb-boost' ? 'active' : ''}`}
            onClick={() => setAppTab('ortb-boost')}
          >
            ORTB Boost
          </button>
          <button
            className={`app-nav-btn ${appTab === 'api-runner' ? 'active' : ''}`}
            onClick={() => setAppTab('api-runner')}
          >
            Attributes Tester
          </button>
        </nav>
      </header>

      {appTab === 'ortb-boost' && <OrtbBoost />}
      {appTab === 'api-runner' && <ApiRunner />}

      {appTab === 'tester' && <>

      {bidderRows.length > 0 && (
        <section className="bidder-picker-section">
          <div className="bidder-picker-header">
            <button className="bidder-picker-toggle" onClick={() => { setBidderPickerOpen(v => !v); setBatchMode(false) }}>
              <span className="bidder-picker-icon">{bidderPickerOpen && !batchMode ? '\u25BC' : '\u25B6'}</span>
              <span>Select Bidder Endpoint</span>
              {selectedBidderId && !bidderPickerOpen && !batchMode && (
                <span className="bidder-picker-selected">
                  {bidders.find(b => b.id === selectedBidderId)?.label}
                  {selectedRegion && ` / ${selectedRegion}`}
                  {selectedZone && ` / ${selectedZone}`}
                </span>
              )}
            </button>
            <button
              className={`batch-test-toggle ${batchMode ? 'active' : ''}`}
              onClick={() => { setBatchMode(v => !v); setBidderPickerOpen(false) }}
            >
              Batch Test All Bidders
            </button>
          </div>
          {bidderPickerOpen && (
            <div className="bidder-picker-body">
              <div className="bidder-picker-row">
                <div className="bidder-picker-field bidder-search-field" ref={bidderSearchRef}>
                  <label className="bidder-picker-label">Bidder</label>
                  <input
                    className="bidder-search-input"
                    type="text"
                    placeholder="Search by name or ID..."
                    value={bidderSearch}
                    onChange={e => {
                      setBidderSearch(e.target.value)
                      setBidderDropdownOpen(true)
                      if (!e.target.value.trim()) {
                        setSelectedBidderId('')
                        setSelectedRegion('')
                        setSelectedZone('')
                      }
                    }}
                    onFocus={() => setBidderDropdownOpen(true)}
                  />
                  {bidderDropdownOpen && filteredBidders.length > 0 && (
                    <div className="bidder-search-dropdown">
                      {filteredBidders.slice(0, 50).map(b => (
                        <div
                          key={b.id}
                          className={`bidder-search-item ${b.id === selectedBidderId ? 'active' : ''}`}
                          onClick={() => handleBidderSelect(b)}
                        >
                          <span className="bidder-search-id">{b.id}</span>
                          <span className="bidder-search-name">{b.name}</span>
                        </div>
                      ))}
                      {filteredBidders.length > 50 && (
                        <div className="bidder-search-more">
                          +{filteredBidders.length - 50} more — refine your search
                        </div>
                      )}
                    </div>
                  )}
                  {bidderDropdownOpen && filteredBidders.length === 0 && bidderSearch.trim() && (
                    <div className="bidder-search-dropdown">
                      <div className="bidder-search-empty">No bidders found</div>
                    </div>
                  )}
                </div>

                {bidderRegions.length > 0 && (
                  <div className="bidder-picker-field">
                    <label className="bidder-picker-label">Region</label>
                    <select
                      className="bidder-picker-select"
                      value={selectedRegion}
                      onChange={e => handleRegionSelect(e.target.value)}
                    >
                      <option value="">All Regions</option>
                      {bidderRegions.map(r => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                  </div>
                )}

                {bidderZones.length > 0 && (
                  <div className="bidder-picker-field">
                    <label className="bidder-picker-label">Zone</label>
                    <select
                      className="bidder-picker-select"
                      value={selectedZone}
                      onChange={e => setSelectedZone(e.target.value)}
                    >
                      <option value="">All Zones</option>
                      {bidderZones.map(z => (
                        <option key={z} value={z}>{z}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {bidderEndpoints.length > 0 && (
                <div className="bidder-endpoint-list">
                  {(showAllEndpoints ? bidderEndpoints : bidderEndpoints.slice(0, 5)).map((ep, i) => (
                    <div
                      key={i}
                      className={`bidder-endpoint-item ${ep.Endpoint === url ? 'active' : ''}`}
                      onClick={() => handleEndpointPick(ep.Endpoint)}
                    >
                      <span className="bidder-ep-url">{ep.Endpoint}</span>
                      <span className="bidder-ep-tags">
                        <span className="bidder-ep-tag">{ep.Region}</span>
                        <span className="bidder-ep-tag">{ep.Zone}</span>
                      </span>
                      {ep.Endpoint === url && <span className="bidder-ep-check">{'\u2713'}</span>}
                    </div>
                  ))}
                  {!showAllEndpoints && bidderEndpoints.length > 5 && (
                    <button
                      className="bidder-ep-show-more"
                      onClick={() => setShowAllEndpoints(true)}
                    >
                      Show all {bidderEndpoints.length} endpoints (+{bidderEndpoints.length - 5} more)
                    </button>
                  )}
                  {showAllEndpoints && bidderEndpoints.length > 5 && (
                    <button
                      className="bidder-ep-show-more"
                      onClick={() => setShowAllEndpoints(false)}
                    >
                      Show less
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {batchMode && (
            <div className="batch-test-body">
              <div className="batch-config-row">
                <div className="bidder-picker-field">
                  <label className="bidder-picker-label">Region Filter</label>
                  <select className="bidder-picker-select" value={batchRegion} onChange={e => setBatchRegion(e.target.value)}>
                    <option value="">All Regions</option>
                    {allRegions.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>
                <div className="bidder-picker-field">
                  <label className="bidder-picker-label">Calls per endpoint</label>
                  <div className="batch-calls-row">
                    {[1, 5, 10, 20].map(n => (
                      <button key={n} className={`repeat-btn ${batchCalls === n ? 'active' : ''}`} onClick={() => setBatchCalls(n)}>{n}</button>
                    ))}
                    <input className="repeat-custom" type="number" min={1} max={500} placeholder="N"
                      value={![1, 5, 10, 20].includes(batchCalls) ? batchCalls : ''}
                      onChange={e => { const v = parseInt(e.target.value); if (v > 0 && v <= 500) setBatchCalls(v) }}
                    />
                  </div>
                </div>
                <div className="batch-actions">
                  {!batchRunning ? (
                    <button className="send-btn" onClick={handleBatchSend} disabled={batchEndpoints.length === 0}>
                      Run {batchEndpoints.length} bidder{batchEndpoints.length !== 1 ? 's' : ''} ({batchEndpoints.length * batchCalls} calls)
                    </button>
                  ) : (
                    <div className="tester-run-controls">
                      <span className="tester-progress">{batchProgress.completedCalls}/{batchProgress.totalCalls}</span>
                      <button className={`tester-ctrl-btn tester-pause-btn ${batchPaused ? 'is-paused' : ''}`} onClick={handleBatchPause}>
                        {batchPaused ? '\u25B6' : '\u23F8'}
                      </button>
                      <button className="tester-ctrl-btn tester-stop-btn" onClick={handleBatchStop}>{'\u25A0'}</button>
                    </div>
                  )}
                </div>
              </div>

              {batchRunning && (
                <div className="batch-progress-bar">
                  <div className="batch-progress-fill" style={{ width: `${batchProgress.totalCalls > 0 ? (batchProgress.completedCalls / batchProgress.totalCalls) * 100 : 0}%` }} />
                  <span className="batch-progress-text">
                    {batchProgress.currentBidder} — {batchProgress.completedBidders}/{batchProgress.totalBidders} bidders
                  </span>
                </div>
              )}

              {batchResults.length > 0 && (
                <div className="batch-results">
                  <div className="batch-results-header">
                    Results — {batchResults.length} bidder{batchResults.length !== 1 ? 's' : ''} tested
                  </div>
                  {batchResults.map((br, idx) => {
                    const ok = br.responses.filter(r => r.success).length
                    const validBids = br.responses.filter(r => extractBidInfo(r.body) !== null).length
                    const avgDur = br.responses.length > 0 ? Math.round(br.responses.reduce((a, r) => a + r.duration, 0) / br.responses.length) : 0
                    const bidRate = br.responses.length > 0 ? Math.round((validBids / br.responses.length) * 100) : 0
                    return (
                      <div key={idx} className={`batch-bidder-row ${expandedBatchBidder === idx ? 'expanded' : ''}`}>
                        <div className="batch-bidder-header" onClick={() => setExpandedBatchBidder(expandedBatchBidder === idx ? null : idx)}>
                          <span className="batch-bidder-name">{br.bidderName}</span>
                          <span className="batch-bidder-id">#{br.bidderId}</span>
                          <span className="bidder-ep-tag">{br.region}</span>
                          <span className={`response-badge ${ok === br.responses.length ? 'badge-success' : ok > 0 ? 'badge-partial' : 'badge-failure'}`}>
                            {ok}/{br.responses.length}
                          </span>
                          <span className={`batch-bid-rate ${bidRate > 0 ? 'has-bids' : ''}`}>{bidRate}% bids</span>
                          <span className="response-duration">{avgDur}ms avg</span>
                          <span className="boost-row-chevron">{expandedBatchBidder === idx ? '\u25BC' : '\u25B6'}</span>
                        </div>
                        {expandedBatchBidder === idx && (
                          <div className="batch-bidder-detail">
                            <div className="batch-bidder-endpoint">{br.endpoint}</div>
                            <div className="batch-bidder-calls">
                              {br.responses.map((r, ci) => (
                                <div key={ci} className={`batch-call-row ${r.success ? '' : 'batch-call-fail'}`}>
                                  <span className="batch-call-num">#{r.requestNumber}</span>
                                  <span className={`response-badge ${r.success ? 'badge-success' : 'badge-failure'}`}>{r.status || 'ERR'}</span>
                                  {r.error && <span className="batch-call-error">{r.error}</span>}
                                  <span className="response-duration">{r.duration}ms</span>
                                  {extractBidInfo(r.body) !== null && <span className="bid-chip bid-chip-type bid-chip-type-banner">BID</span>}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      <section className="request-section">
        <div className="request-bar">
          <select
            className="method-select"
            value={method}
            onChange={e => setMethod(e.target.value as HttpMethod)}
            style={{ color: METHOD_COLORS[method] }}
          >
            {HTTP_METHODS.map(m => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <div className="url-input-wrapper" ref={urlHistoryRef}>
            <input
              className="url-input"
              type="text"
              placeholder="https://api.example.com/endpoint"
              value={url}
              onChange={e => setUrl(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && !loading && handleSend()}
              onFocus={() => urlHistory.length > 0 && setShowUrlHistory(true)}
            />
            {urlHistory.length > 0 && (
              <button className="history-toggle" onClick={() => setShowUrlHistory(v => !v)} title="Recent endpoints">
                &#x25BE;
              </button>
            )}
            {showUrlHistory && urlHistory.length > 0 && (
              <div className="history-dropdown">
                <div className="history-dropdown-title">Recent Endpoints</div>
                {urlHistory.map((u, i) => (
                  <div
                    key={i}
                    className={`history-dropdown-item ${u === url ? 'active' : ''}`}
                    onClick={() => { setUrl(u); setShowUrlHistory(false) }}
                  >
                    {u}
                  </div>
                ))}
              </div>
            )}
          </div>
          {!loading ? (
            <button className="send-btn" onClick={handleSend} disabled={!url.trim()}>
              Send
            </button>
          ) : (
            <div className="tester-run-controls">
              <span className="tester-progress">{progress.completed}/{progress.total}</span>
              <button className={`tester-ctrl-btn tester-pause-btn ${paused ? 'is-paused' : ''}`} onClick={handlePause} title={paused ? 'Resume' : 'Pause'}>
                {paused ? '\u25B6' : '\u23F8'}
              </button>
              <button className="tester-ctrl-btn tester-stop-btn" onClick={handleStop} title="Stop">
                {'\u25A0'}
              </button>
            </div>
          )}
        </div>

        <div className="repeat-bar">
          <span className="repeat-label">Requests:</span>
          {REPEAT_OPTIONS.map(n => (
            <button
              key={n}
              className={`repeat-btn ${repeatCount === n ? 'active' : ''}`}
              onClick={() => setRepeatCount(n)}
            >
              {n === 1 ? '1x' : `${n}x`}
            </button>
          ))}
          <input
            className="repeat-custom"
            type="number"
            min={1}
            max={1000}
            placeholder="Custom"
            value={!REPEAT_OPTIONS.includes(repeatCount) ? repeatCount : ''}
            onChange={e => {
              const val = parseInt(e.target.value)
              if (val > 0 && val <= 1000) setRepeatCount(val)
            }}
          />
        </div>

        <div className="tabs">
          <button
            className={`tab ${activeTab === 'body' ? 'active' : ''}`}
            onClick={() => setActiveTab('body')}
          >
            Body
          </button>
          <button
            className={`tab ${activeTab === 'headers' ? 'active' : ''}`}
            onClick={() => setActiveTab('headers')}
          >
            Headers
            <span className="tab-badge">{headers.length}</span>
          </button>
        </div>

        <div className="tab-content">
          {activeTab === 'body' && (
            <div className="body-editor">
              {hasBody ? (
                <div className="body-history-wrapper" ref={bodyHistoryRef}>
                  <div className="body-toolbar">
                    <span className="body-toolbar-label">JSON Payload</span>
                    {bodyHistory.length > 0 && (
                      <button className="history-body-btn" onClick={() => setShowBodyHistory(v => !v)}>
                        Recent &#x25BE;
                      </button>
                    )}
                    <button
                      className="beautify-btn"
                      onClick={() => {
                        try { setBody(JSON.stringify(JSON.parse(body), null, 2)) } catch { /* invalid JSON */ }
                      }}
                    >
                      Beautify
                    </button>
                    <label className="gzip-toggle">
                      <input
                        type="checkbox"
                        checked={gzipEnabled}
                        onChange={e => setGzipEnabled(e.target.checked)}
                      />
                      <span className="gzip-toggle-track">
                        <span className="gzip-toggle-thumb" />
                      </span>
                      <span className="gzip-toggle-label">Gzip compress</span>
                    </label>
                  </div>
                  {showBodyHistory && bodyHistory.length > 0 && (
                    <div className="history-dropdown history-dropdown-body">
                      <div className="history-dropdown-title">Recent Payloads</div>
                      {bodyHistory.map((b, i) => {
                        let preview = b
                        try { preview = JSON.stringify(JSON.parse(b)).slice(0, 100) } catch { preview = b.slice(0, 100) }
                        if (preview.length >= 100) preview += '...'
                        return (
                          <div
                            key={i}
                            className={`history-dropdown-item ${b === body ? 'active' : ''}`}
                            onClick={() => { setBody(b); setShowBodyHistory(false) }}
                          >
                            {preview}
                          </div>
                        )
                      })}
                    </div>
                  )}
                  <textarea
                    className="body-textarea"
                    placeholder={'{\n  "key": "value"\n}'}
                    value={body}
                    onChange={e => setBody(e.target.value)}
                    spellCheck={false}
                  />
                </div>
              ) : (
                <div className="body-disabled">
                  Request body is not applicable for <strong>{method}</strong> requests.
                </div>
              )}
            </div>
          )}

          {activeTab === 'headers' && (
            <div className="headers-editor">
              {headers.map(h => (
                <div key={h.id} className="header-row">
                  <input
                    className="header-key"
                    type="text"
                    placeholder="Header name"
                    value={h.key}
                    onChange={e => updateHeader(h.id, 'key', e.target.value)}
                  />
                  <input
                    className="header-value"
                    type="text"
                    placeholder="Value"
                    value={h.value}
                    onChange={e => updateHeader(h.id, 'value', e.target.value)}
                  />
                  <button className="header-remove" onClick={() => removeHeader(h.id)}>
                    &times;
                  </button>
                </div>
              ))}
              <button className="header-add" onClick={addHeader}>
                + Add Header
              </button>
            </div>
          )}
        </div>
      </section>

      {loading && (
        <div className="progress-container">
          <div className="progress-bar">
            <div
              className="progress-fill"
              style={{ width: `${(progress.completed / progress.total) * 100}%` }}
            />
          </div>
          <span className="progress-text">
            {progress.completed} / {progress.total} completed
          </span>
        </div>
      )}

      {summary && (
        <section className="summary">
          <div className="summary-item">
            <span className="summary-value">{summary.total}</span>
            <span className="summary-label">Total</span>
          </div>
          <div className="summary-item success">
            <span className="summary-value">{summary.successful}</span>
            <span className="summary-label">Success</span>
          </div>
          <div className="summary-item failure">
            <span className="summary-value">{summary.failed}</span>
            <span className="summary-label">Failed</span>
          </div>
          <div className="summary-item bid-rate">
            <span className="summary-value">{summary.validBidRate}%</span>
            <span className="summary-label">Valid Bid Rate</span>
          </div>
          <div className="summary-item">
            <span className="summary-value">{summary.avgDuration}ms</span>
            <span className="summary-label">Avg Time</span>
          </div>
          <div className="summary-item">
            <span className="summary-value">{summary.minDuration}ms</span>
            <span className="summary-label">Min</span>
          </div>
          <div className="summary-item">
            <span className="summary-value">{summary.maxDuration}ms</span>
            <span className="summary-label">Max</span>
          </div>
        </section>
      )}

      {responses.length > 0 && (
        <section className="responses-section">
          <div className="responses-toolbar">
            <h2>Responses</h2>
            <div className="responses-actions">
              <button className="toolbar-btn" onClick={expandAll}>
                Expand All
              </button>
              <button className="toolbar-btn" onClick={collapseAll}>
                Collapse All
              </button>
            </div>
          </div>
          <div className="responses-list">
            {responses.map((res, i) => {
              const bid = (() => { try { return extractBidInfo(res.body) } catch { return null } })()
              return (
                <div key={i} className={`response-card ${res.success ? 'success' : 'failure'}`}>
                  <div className="response-header" onClick={() => toggleExpand(i)}>
                    <span className="response-number">#{res.requestNumber}</span>
                    <span
                      className={`response-badge ${res.success ? 'badge-success' : 'badge-failure'}`}
                    >
                      {res.success ? 'SUCCESS' : 'FAILURE'}
                    </span>
                    <span className={`response-status ${getStatusClass(res.status)}`}>
                      {res.status > 0 ? `${res.status} ${res.statusText}` : res.statusText}
                    </span>
                    {res.error && (
                      <span className="response-http-error">{res.error}</span>
                    )}
                    {bid && (
                      <span className="response-bid-summary">
                        <span className={`bid-chip bid-chip-type bid-chip-type-${bid.adType}`}>
                          {bid.adType === 'video' ? 'VIDEO' : 'BANNER'}
                        </span>
                        <span className="bid-chip bid-chip-adomain">
                          {bid.adomain.length > 0 ? bid.adomain.join(', ') : '—'}
                        </span>
                        <span className="bid-chip bid-chip-crid">#{bid.crid}</span>
                        <span className="bid-chip bid-chip-price">${bid.price.toFixed(4)}</span>
                        <span className="bid-chip bid-chip-size">{bid.width}&times;{bid.height}</span>
                      </span>
                    )}
                    <span className="response-duration">{res.duration}ms</span>
                    <span className="response-chevron">
                      {expandedResponses.has(i) ? '\u25BC' : '\u25B6'}
                    </span>
                  </div>

                  {expandedResponses.has(i) && (
                    <div className="response-body">
                      {res.error && (
                        <div className="response-error-detail">
                          <span className="error-label">Error</span>
                          <span className="error-code">{res.status > 0 ? res.status : '—'}</span>
                          <span className="error-message">{res.error}</span>
                        </div>
                      )}

                      {bid && (
                        <div className="bid-section">
                          <div className="bid-details">
                            <div className="bid-field">
                              <span className="bid-field-label">Advertiser Domain</span>
                              <span className="bid-field-value bid-adomain">
                                {bid.adomain.length > 0 ? bid.adomain.join(', ') : '—'}
                              </span>
                            </div>
                            <div className="bid-field">
                              <span className="bid-field-label">Bid Price</span>
                              <span className="bid-field-value bid-price">
                                ${bid.price.toFixed(6)}
                              </span>
                            </div>
                            <div className="bid-field">
                              <span className="bid-field-label">Dimensions</span>
                              <span className="bid-field-value">
                                {bid.width} &times; {bid.height}
                              </span>
                            </div>
                            {bid.crid && (
                              <div className="bid-field">
                                <span className="bid-field-label">Creative ID</span>
                                <span className="bid-field-value">{bid.crid}</span>
                              </div>
                            )}
                            {bid.seat && (
                              <div className="bid-field">
                                <span className="bid-field-label">Seat</span>
                                <span className="bid-field-value">{bid.seat}</span>
                              </div>
                            )}
                          </div>
                          {bid.adm && (
                            <AdPreview
                              adm={bid.adm}
                              width={bid.width}
                              height={bid.height}
                              id={res.requestNumber}
                              adType={bid.adType}
                            />
                          )}
                        </div>
                      )}

                      <div
                        className="json-payload-toggle"
                        onClick={e => { e.stopPropagation(); toggleJson(i) }}
                      >
                        <span className="json-payload-chevron">
                          {expandedJson.has(i) ? '\u25BC' : '\u25B6'}
                        </span>
                        <span className="json-payload-label">JSON Response Payload</span>
                      </div>
                      {expandedJson.has(i) && (
                        <pre className="response-json">{formatJson(res.body)}</pre>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </section>
      )}
      </>}
    </div>
  )
}

export default App
