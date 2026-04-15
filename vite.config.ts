import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib'

function apiProxyPlugin(): Plugin {
  return {
    name: 'api-proxy',
    configureServer(server) {
      server.middlewares.use('/api-proxy', async (req, res) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, X-Target-URL, X-Forward-Headers, Accept-Encoding, Connection, Content-Encoding',
            'Access-Control-Max-Age': '86400',
          })
          res.end()
          return
        }

        const targetUrl = req.headers['x-target-url'] as string | undefined
        if (!targetUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Missing X-Target-URL header' }))
          return
        }

        const forwardHeaders: Record<string, string> = {}
        const fwdRaw = req.headers['x-forward-headers'] as string | undefined
        if (fwdRaw) {
          try {
            const parsed = JSON.parse(fwdRaw) as Record<string, string>
            for (const [k, v] of Object.entries(parsed)) {
              const lower = k.toLowerCase()
              if (lower !== 'connection' && lower !== 'accept-encoding') {
                forwardHeaders[k] = v
              }
            }
          } catch { /* ignore malformed */ }
        }

        let parsed: URL
        try {
          parsed = new URL(targetUrl)
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
          res.end(JSON.stringify({ error: 'Invalid target URL' }))
          return
        }

        if (!forwardHeaders['Host'] && !forwardHeaders['host']) {
          forwardHeaders['Host'] = parsed.host
        }

        console.log(`[proxy] ${req.method} ${targetUrl}`)

        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          let bodyBuffer = chunks.length > 0 ? Buffer.concat(chunks) : undefined

          const reqEncoding = (req.headers['content-encoding'] || '').toLowerCase()
          if (bodyBuffer && (reqEncoding === 'gzip' || reqEncoding === 'x-gzip')) {
            try {
              bodyBuffer = gunzipSync(bodyBuffer)
            } catch { /* forward as-is if decompression fails */ }
          } else if (bodyBuffer && reqEncoding === 'deflate') {
            try {
              bodyBuffer = inflateSync(bodyBuffer)
            } catch { /* forward as-is */ }
          }

          

          try {
            const isHttps = parsed.protocol === 'https:'
            const doRequest = isHttps ? httpsRequest : httpRequest

            const upstreamReq = doRequest(
              {
                hostname: parsed.hostname,
                port: parsed.port || (isHttps ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method: req.method || 'GET',
                headers: forwardHeaders,
              },
              (upstream) => {
                const respChunks: Buffer[] = []
                upstream.on('data', (c: Buffer) => respChunks.push(c))
                upstream.on('end', () => {
                  let responseBody = Buffer.concat(respChunks)

                  const encoding = (upstream.headers['content-encoding'] || '').trim().toLowerCase()
                  try {
                    if (encoding === 'gzip' || encoding === 'x-gzip') {
                      responseBody = gunzipSync(responseBody)
                    } else if (encoding === 'deflate') {
                      responseBody = inflateSync(responseBody)
                    } else if (encoding === 'br') {
                      responseBody = brotliDecompressSync(responseBody)
                    }
                  } catch {
                    // Decompression failed — send raw bytes as-is
                  }

                  const outHeaders: Record<string, string> = {
                    'Access-Control-Allow-Origin': '*',
                    'X-Proxy-Status': String(upstream.statusCode),
                    'X-Proxy-Status-Text': upstream.statusMessage || '',
                  }
                  const skipHeaders = new Set([
                    'transfer-encoding',
                    'connection',
                    'content-encoding',
                    'content-length',
                  ])
                  if (upstream.headers) {
                    for (const [k, v] of Object.entries(upstream.headers)) {
                      if (!skipHeaders.has(k.toLowerCase()) && v !== undefined) {
                        outHeaders[k] = Array.isArray(v) ? v.join(', ') : v
                      }
                    }
                  }

                  res.writeHead(upstream.statusCode || 502, outHeaders)
                  res.end(responseBody)
                })
              },
            )

            upstreamReq.on('error', (err) => {
              res.writeHead(502, {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
              })
              res.end(
                JSON.stringify({
                  error: 'Proxy request failed',
                  message: err instanceof Error ? err.message : String(err),
                }),
              )
            })

            if (bodyBuffer) {
              upstreamReq.write(bodyBuffer)
            }
            upstreamReq.end()
          } catch (err) {
            res.writeHead(502, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            res.end(
              JSON.stringify({
                error: 'Proxy request failed',
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          }
        })
      })
    },
  }
}

function vastPlayerPlugin(): Plugin {
  return {
    name: 'vast-player',
    configureServer(server) {
      server.middlewares.use('/__vast_player__', (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!DOCTYPE html><html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}
body{margin:0;background:#000;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
#c{position:relative;width:100vw;height:100vh}
video{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:contain}
#s{color:#888;font-size:13px;padding:20px;text-align:center;position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:90%;z-index:5}
.e{color:#f97171}
#play-btn{position:absolute;top:0;left:0;width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:pointer;z-index:20;background:rgba(0,0,0,0.75);color:#fff;border:none;font-family:inherit;transition:background 0.15s}
#play-btn:hover{background:rgba(79,70,229,0.5)}
#play-btn .icon{font-size:56px;line-height:1}
#play-btn .label{font-size:14px;margin-top:10px;opacity:0.8}
#play-btn.hidden{display:none}
#replay-btn{display:none;position:absolute;bottom:16px;left:50%;transform:translateX(-50%);z-index:25;background:rgba(79,70,229,0.85);color:#fff;border:none;padding:8px 20px;border-radius:6px;font-size:13px;cursor:pointer;font-family:inherit;transition:background 0.15s}
#replay-btn:hover{background:rgba(79,70,229,1)}
#replay-btn.show{display:block}
</style>
</head><body>
<div id="c">
  <video id="v" playsinline></video>
  <button id="play-btn"><span class="icon">&#9654;</span><span class="label">Click to Play Ad</span></button>
  <button id="replay-btn">&#8635; Replay Ad</button>
</div>
<div id="s">Loading IMA SDK...</div>
<script>
var adDisplayContainer,adsLoader,adsManager,vastXml,W=640,H=360,sdkReady=false,adContainerInitialized=false;
function status(t,isErr){var s=document.getElementById("s");s.textContent=t;s.style.display="block";s.className=isErr?"e":"";}
function showReplay(show){document.getElementById("replay-btn").className=show?"show":"";}
function requestAd(){
  if(!sdkReady||!vastXml)return;
  try{
    if(!adContainerInitialized){adDisplayContainer.initialize();adContainerInitialized=true;}
    if(adsManager){try{adsManager.destroy();}catch(e){}}
    adsManager=null;
    showReplay(false);
    status("Loading ad creative...");
    var req=new google.ima.AdsRequest();
    req.adsResponse=vastXml;
    req.linearAdSlotWidth=W;
    req.linearAdSlotHeight=H;
    req.setAdWillAutoPlay(true);
    req.setAdWillPlayMuted(false);
    adsLoader.requestAds(req);
  }catch(e){status("Request error: "+e.message,true);}
}
function initSdk(){
  try{
    var el=document.getElementById("c"),v=document.getElementById("v");
    adDisplayContainer=new google.ima.AdDisplayContainer(el,v);
    adsLoader=new google.ima.AdsLoader(adDisplayContainer);
    adsLoader.addEventListener(google.ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED,function(e){
      document.getElementById("s").style.display="none";
      adsManager=e.getAdsManager(v,{autoAlign:false});
      adsManager.addEventListener(google.ima.AdErrorEvent.Type.AD_ERROR,function(ae){status("Ad Error: "+ae.getError().getMessage(),true);showReplay(true);});
      adsManager.addEventListener(google.ima.AdEvent.Type.ALL_ADS_COMPLETED,function(){status("Ad completed");showReplay(true);});
      adsManager.addEventListener(google.ima.AdEvent.Type.STARTED,function(){document.getElementById("play-btn").className="hidden";showReplay(false);status("");});
      adsManager.addEventListener(google.ima.AdEvent.Type.LOADED,function(){status("Ad loaded, starting...");});
      try{adsManager.init(W,H,google.ima.ViewMode.NORMAL);adsManager.start();}catch(ex){status("Start error: "+ex.message,true);}
    });
    adsLoader.addEventListener(google.ima.AdErrorEvent.Type.AD_ERROR,function(e){status("Load Error: "+e.getError().getMessage(),true);showReplay(true);});
    sdkReady=true;
    if(vastXml)status("Ready \\u2014 click \\u25B6 to play");
    else status("Waiting for VAST data...");
  }catch(e){status("SDK init error: "+e.message,true);}
}
document.getElementById("play-btn").addEventListener("click",function(){requestAd();});
document.getElementById("replay-btn").addEventListener("click",function(){requestAd();});
window.addEventListener("message",function(e){
  if(e.data&&e.data.type==="play-vast"){
    vastXml=e.data.vast;
    W=e.data.w||640;H=e.data.h||360;
    if(sdkReady)status("Ready \\u2014 click \\u25B6 to play");
  }
});
window.addEventListener("resize",function(){if(adsManager)try{adsManager.resize(window.innerWidth,window.innerHeight,google.ima.ViewMode.NORMAL);}catch(e){}});
</script>
<script src="https://imasdk.googleapis.com/js/sdkloader/ima3.js" onload="initSdk()" onerror="status('Failed to load IMA SDK',true)"></script>
</body></html>`)
      })
    },
  }
}

const BIDDER_CSV_PATH = '/Users/praveer.sa/Downloads/bidderdump.csv'

function bidderDataPlugin(): Plugin {
  return {
    name: 'bidder-data',
    configureServer(server) {
      server.middlewares.use('/__bidders__', (_req, res) => {
        try {
          const raw = readFileSync(BIDDER_CSV_PATH, 'utf-8')
          const lines = raw.split('\n').filter(l => l.trim())
          const rows: Record<string, string>[] = []
          if (lines.length > 0) {
            const hdr = lines[0].split(',')
            for (let i = 1; i < lines.length; i++) {
              const cols = parseCSVLine(lines[i])
              if (cols.length < hdr.length) continue
              const row: Record<string, string> = {}
              hdr.forEach((h, idx) => { row[h.trim()] = (cols[idx] ?? '').trim() })
              if (!row.Endpoint || row.Endpoint === 'NULL' || row.Endpoint === '') continue
              if (row.Status !== 'TRUE') continue
              rows.push(row)
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
          res.end(JSON.stringify(rows))
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: String(err) }))
        }
      })
    },
  }
}

function parseCSVLine(line: string): string[] {
  const result: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ }
      else if (ch === '"') { inQuotes = false }
      else { cur += ch }
    } else {
      if (ch === '"') { inQuotes = true }
      else if (ch === ',') { result.push(cur); cur = '' }
      else { cur += ch }
    }
  }
  result.push(cur)
  return result
}

export default defineConfig({
  plugins: [
    react(),
    apiProxyPlugin(),
    vastPlayerPlugin(),
    bidderDataPlugin(),
  ],
})
