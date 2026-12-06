'use strict';
const { RunWait } = require('./run-wait');
// oc-bridge.js — engine KETIGA: jembatan OpenCode. DUA ENTITAS engine setara
// (2.4.2 & 1.19.6, dipilih via SACHET_OC_VERSION; biner di
// assets/opencode/<target>/<versi>/opencode) — lihat detectCaps.
//
// Menjalankan `opencode serve` sebagai CHILD PROCESS di dalam guest proot,
// dikendalikan lewat HTTP (Basic auth, base path /api), lalu menerjemahkan
// event SSE OpenCode menjadi event SSE yang SUDAH dipakai aplikasi —
// ChatScreen/ChatEngine TIDAK berubah sama sekali (kontrak SSE tetap sama).
//
// Kontrak API (diverifikasi live; lihat AUDIT-OPENCODE.md). 2.4.2 & 1.19.6
// adalah dua engine setara; capability diprobe dari API masing-masing,
// bukan diasumsikan dari nomor versi:
//   auth      : HTTP Basic base64("opencode:" + OPENCODE_SERVER_PASSWORD)
//   boot      : spawn `opencode serve --hostname 127.0.0.1 --port <p>`;
//               health = GET /api/config → 200
//   sesi      : POST /api/session {title, model:{providerID,id}} → {data:{id}}
//   prompt    : POST /api/session/:id/prompt {text} atau {prompt:{text}}
//               + resume:true bila didukung schema
//   model     : POST /api/session/:id/model {model:{providerID,id}} → 204 (switch)
//   agent     : POST /api/session/:id/agent {agent} → 204 bila tersedia
//   interrupt : POST /api/session/:id/interrupt
//   event     : GET /api/event  (SSE global; data:{id,type,created,data,...})
//
// Peta translasi event → SSE app (bentuk diverifikasi dari run nyata):
//   session.reasoning.delta {delta}          → {type:'think', delta}
//   session.text.delta {delta}               → {type:'text', delta}
//   session.tool.input.started {id,name}     → (ingat nama tool)
//   session.tool.called {id,input}           → {type:'tool', id, name, args}
//   session.tool.success {id,content,meta}   → {type:'toolend'} + {type:'toolresult'}
//   session.step.ended {assistantMessageID,finish,tokens}
//                                            → {type:'message', msg} + toolresult + usage
//   POST /model sukses (dual)                → {type:'model', model, role:'executor'}
//   session.execution.succeeded              → {type:'done'}
//   session.error                            → {type:'error'} + {type:'done'}
//
// Kontinuitas: SATU `opencode serve` HIDUP lintas permintaan /api/chat per
// kunci provider|model|executor|workdir|keyhash (opencode melayani banyak
// sesi dalam satu serve). Riwayat TIDAK dikirim ulang tiap turn — hanya
// prompt user baru. State sesi (sessionID + seen + prefix + gen) dipersist;
// penyimpangan history app (pesan diedit/dihapus) terdeteksi via hash prefix
// kanonik → sesi OpenCode baru (gen++), konteks lama dibuang (jelas di log).
//
// Stock workflow: the client explicitly selects plan or build. Planning uses
// the primary model, building uses the optional executor model. Tool events
// never trigger another prompt or change agents. Both models share a provider.

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { config, providerById } = require('./config');
const log = require('./log');

const OC_BIN = process.env.SACHET_OC_BIN || '/opt/sachet/opencode/bin/opencode';
const STATE_DIR = process.env.SACHET_OC_STATE_DIR || '/opt/sachet/opencode/bridge';
// Provider id di sisi OpenCode untuk gateway app (OpenAI-compatible). Satu
// serve = satu provider app, jadi id tetap "sachet" aman.
const OC_PROVIDER_ID = 'sachet';
// Deteksi versi engine (owner order 2026-11-29): DUA ENTITAS engine setara —
// 2.4.2 & 1.19.6 (biner masing-masing di assets/opencode/<target>/<versi>/).
// Keduanya dipilih eksplisit (SACHET_OC_VERSION); tidak ada fallback. Fitur
// yang beda antar engine (agent harness /api/session/:id/agent, `agent` di
// config) TIDAK diasumsikan ada — bridge memprobe
// /openapi.json + --version per instalasi dan menurunkan `caps`
// sessionAgent. Lihat detectCaps di ensureServe.
const OC_KNOWN_VERSIONS = ['2.4.2', '1.19.6'];

function envInt(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : dflt;
}
const RETRY_DELAY_MS = envInt('SACHET_OC_RETRY_DELAY_MS', 15000);
const RETRY_MAX = envInt('SACHET_OC_RETRY_MAX', 2);
// A quiet stream triggers a health check first. Silence alone is never success.
const SILENCE_MS = envInt('SACHET_OC_SILENCE_MS', 60000);
// T-ML71: saat tool masih dieksekusi (bash/apt panjang), OpenCode TIDAK
// mengirim event apa pun — diam 60s generation TIDAK boleh membunuh run di
// tengah tool. Anggaran diam terpisah untuk fase tool sebelum menyatakan
// macet; harus > bash timeout terpanjang yang wajar di proot.
const TOOL_SILENCE_MS = envInt('SACHET_OC_TOOL_SILENCE_MS', 480000);
// Bukti lapangan 2026-11-28 (engine v2.4.2, logcat-125957/-141913): sesi
// raksasa (2000+ pesan) memicu auto-compaction OpenCode; setelah
// compaction.ended model menghasilkan token pertama dari konteks hasil
// kompresi yang BISA >60s diam (LLM lambat / jaringan berpindah). Budget
// 60s salah menyatakan run macet ("diam 60002ms … openTools=false") dan
// memotong jawaban setengah jadi. Event compaction → budget
// FIRST_EVENT_MS (juga dipakai menunggu event pertama sesi baru).
const FIRST_EVENT_MS = envInt('SACHET_OC_FIRST_EVENT_MS', 240000);

/** Budget diam satu fase run. firstEvent → FIRST_EVENT_MS (cold start LLM
 *  + sesi raksasa bisa >60s tanpa token pertama — bukti logcat 2026-11-26:
 *  executor diam menit setelah handoff); openTools → TOOL_SILENCE_MS (bash/apt
 *  panjang); pasca-compaction → FIRST_EVENT_MS; sisanya → SILENCE_MS. */
function silenceBudget(firstEvent, openTools, postCompaction) {
  if (firstEvent) return FIRST_EVENT_MS;
  if (openTools) return TOOL_SILENCE_MS;
  if (postCompaction) return FIRST_EVENT_MS;
  return SILENCE_MS;
}

function runPhaseFor(rec, openTools, previous = 'waiting') {
  if (openTools) return 'tool';
  if (rec.type === 'session.retry.scheduled') return 'retry';
  if (/^session\.compaction\./.test(rec.type)) return 'waiting';
  if (rec.type === 'session.step.ended') return finishReason(rec.data) === 'tool-calls' ? 'waiting' : 'terminal';
  if (/^session\.tool\.(success|succeeded|failed)$/.test(rec.type) || rec.type === 'session.step.started') return 'waiting';
  if (/^session\.(text|reasoning)\.(started|delta)$/.test(rec.type) || rec.type === 'session.tool.input.started') return 'generating';
  return previous;
}

function retryWaitMs(data, now = Date.now()) {
  const at = Number(data?.at);
  return Number.isFinite(at) ? Math.min(FIRST_EVENT_MS, Math.max(0, at - now)) : 0;
}

function hasOpenTools(state) {
  return [...state.msgs.values()].some((a) => a.toolCalls.some((tc) => !a.results.has(tc.id)));
}

async function messageSnapshot(port, password, caps, sid, signal, cursor = null, timeoutMs = 5000) {
  if (!caps.messagesPath) return null;
  const query = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100&order=desc';
  const r = await ocRequest(port, password, 'GET', caps.messagesPath.replace(/\{[^}]+\}/, sid) + query, null, timeoutMs, signal);
  try {
    const body = JSON.parse(r.body);
    if (r.status === 200 && Array.isArray(body.data) && body.data.every((m) => m && typeof m.id === 'string')) return body;
  } catch { /* unsupported or invalid snapshots cannot prove completion */ }
  return null;
}

/** Completed durable messages repair missed volatile SSE events. Baseline IDs
 * exclude earlier app turns. Repeated snapshots reuse the event identities. */
function reconcileMessages(items, baseline, state) {
  let final = null;
  let idle = null;
  for (const m of [...items].reverse()) {
    if (baseline.has(m.id)) continue;
    if (m.type === 'idle') { idle = m; continue; }
    if (m.type !== 'assistant' || !m.time?.completed || !Array.isArray(m.content)) continue;
    const acc = state.msgs.get(m.id) || newAcc();
    acc.engineMessageId = `${state.sid}:${m.id}`;
    acc.text = m.content.filter((p) => p.type === 'text').map((p) => p.text || '').join('');
    acc.thinking = m.content.filter((p) => p.type === 'reasoning').map((p) => p.text || '').join('');
    state.msgs.set(m.id, acc);
    state.snapshotMessages ||= new Set();
    state.snapshotMessages.add(m.id);
    for (const part of m.content.filter((p) => p.type === 'tool')) {
      const tool = part.state || {};
      putTool(acc, state, part.id, part.name, tool.input);
      if (tool.status === 'completed') finishTool(acc, state, part.id, tool.content ?? tool.output, true, tool.metadata);
      if (['error', 'failed'].includes(tool.status)) finishTool(acc, state, part.id, tool.content ?? tool.error, false, tool.metadata);
    }
    emitToolMessage(acc, state);
    final = m;
  }
  if (idle && ['failed', 'interrupted'].includes(idle.outcome)) return { type: 'error', message: `OpenCode: ${idle.outcome}` };
  if (final?.error || final?.finish === 'error') return { type: 'error', message: 'OpenCode: langkah model gagal (snapshot)' };
  if (!hasOpenTools(state) && (idle?.outcome === 'succeeded' ||
      (final && ['stop', 'length', 'content-filter'].includes(finishReason(final))))) return { type: 'done' };
  return null;
}

// Keep the engine's built-in instructions and permissions intact.
const STOCK_WORKFLOW = 'stock-plan-build-v1';

/** Apakah biner opencode tersedia di guest (dipakai server.js memilih rute +
 *  /health). */
function ocBundleAvailable() {
  try {
    fs.accessSync(OC_BIN, fs.constants.X_OK);
    return fs.statSync(OC_BIN).isFile() && fs.statSync(OC_BIN).size > 0;
  } catch { return false; }
}

let healthProbe;
let healthIdentity;
let versionCache;
const versionProbes = new Map();
const capsCache = new Map();
function installationIdentity() {
  const s = fs.statSync(OC_BIN);
  return JSON.stringify([fs.realpathSync(OC_BIN), s.ino, s.size, s.mtimeMs, s.ctimeMs, process.env.SACHET_OC_VERSION || '']);
}
async function engineHealth() {
  if (!ocBundleAvailable()) return { ready: false, error: `Binary OpenCode tidak tersedia atau tidak executable: ${OC_BIN}` };
  const identity = installationIdentity();
  if (healthIdentity !== identity) { healthProbe = null; healthIdentity = identity; }
  // Liveness must not boot a disposable engine. Configured startup is shared
  // by prewarm and chat; report installation validation and live readiness apart.
  if (!healthProbe) healthProbe = cachedVersion().then((version) => ({ ready: true, version }))
    .catch((e) => ({ ready: false, error: e.message }));
  const result = await healthProbe;
  if (!result.ready) healthProbe = null;
  return { ...result, readiness: 'installation', live: !!(active?.ready && active.identity === identity &&
    active.proc.exitCode === null && active.proc.signalCode === null), pendingRuns };
}

async function cachedVersion(signal) {
  const identity = installationIdentity();
  if (versionCache?.identity === identity) return versionCache.version;
  if (!versionProbes.has(identity)) {
    const pending = probeVersion().then((version) => {
      versionCache = { identity, version };
      return version;
    }).finally(() => versionProbes.delete(identity));
    versionProbes.set(identity, pending);
  }
  const pending = versionProbes.get(identity);
  if (!signal) return pending;
  // A cancelled startup must not cancel a probe shared with /health.
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('dibatalkan'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function probeVersion(signal) {
  return new Promise((resolve, reject) => {
    const proc = spawn(OC_BIN, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('OpenCode --version timeout')); }, 15000);
    const abort = () => { proc.kill('SIGKILL'); reject(new Error('dibatalkan')); };
    if (signal) {
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    }
    proc.stdout.on('data', (s) => { output = (output + s).slice(-1000); });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      const match = /(?:opencode\s+v?)?(\d+\.\d+\.\d+)/.exec(output);
      if (code === 0 && match && OC_KNOWN_VERSIONS.includes(match[1])) {
        const requested = process.env.SACHET_OC_VERSION?.trim();
        if (requested && requested !== match[1]) reject(new Error(`Versi OpenCode tidak sesuai: diminta ${requested}, terdeteksi ${match[1]}`));
        else resolve(match[1]);
      } else if (code === 0 && match) reject(new Error(`Versi OpenCode tidak didukung: ${match[1]}`));
      else reject(new Error(`OpenCode tidak bisa berjalan (exit ${code})`));
    });
  });
}

function engineStorageEnv(version) {
  const root = path.join(STATE_DIR, 'runtime', version);
  return {
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
  };
}

async function engineResponds(port, password, signal) {
  for (const endpoint of ['/api/config', '/api/health']) {
    const r = await ocRequest(port, password, 'GET', endpoint, null, 2000, signal);
    if (r.status !== 200) continue;
    try {
      const body = JSON.parse(r.body);
      if (body && typeof body === 'object' && (endpoint === '/api/config' || body.healthy === true)) return true;
    } catch { /* SPA fallback HTML is not an API readiness response. */ }
  }
  return false;
}

// ---------------------------------------------------------------- util

function sha(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function canonicalMsg(m) {
  const calls = Array.isArray(m && m.toolCalls) ? m.toolCalls : [];
  return [
    m && m.role,
    m && m.content,
    (m && m.thinking) || '',
    calls.map((c) => `${c.id}\u001f${c.name}\u001f${JSON.stringify(c.args ?? {})}`).join('\u001e'),
    (m && m.toolCallId) || '',
    (m && m.name) || '',
  ].join('\u0000');
}

function hashPrefix(messages, n) {
  const h = crypto.createHash('sha256');
  for (let i = 0; i < n && i < messages.length; i++) h.update(canonicalMsg(messages[i]) + '\u0001');
  return h.digest('hex');
}

function resolveWorkdir(workdir) {
  if (typeof workdir !== 'string' || !workdir.trim()) return config.workdir;
  try { fs.mkdirSync(workdir, { recursive: true }); return workdir; }
  catch (e) {
    log.wrn('oc', `workdir sesi tidak terpakai (${e.message}) — fallback ${config.workdir}`);
    return config.workdir;
  }
}

/** Parse konfigurasi dual-model dari options JSON app, kunci "oc".
 *  Bentuk: {"oc":{"orchestrator":"…","executor":"…"}}. */
function parseDualConfig(options) {
  const oc = options && typeof options === 'object' && !Array.isArray(options) ? options.oc : null;
  if (!oc || typeof oc !== 'object' || Array.isArray(oc)) return null;
  const clean = (v) => (typeof v === 'string' ? v.trim().slice(0, 120) : '');
  const orchestrator = clean(oc.orchestrator);
  const executor = clean(oc.executor);
  if (!orchestrator && !executor) return null;
  if (orchestrator && executor && orchestrator === executor) return null;
  return { orchestrator: orchestrator || null, executor: executor || null };
}

function readState(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); }
  catch { return { sid: '', seen: 0, prefix: '', gen: 0 }; }
}
function writeState(dir, st) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
}

// ---------------------------------------------------------------- config

/** Tulis opencode.json untuk satu kunci: provider gateway app (OpenAI-compatible) dengan model primer + executor
 *  terdaftar. XDG_CONFIG_HOME=<dir>, file di <dir>/opencode/opencode.json.
 *  [options] = field OpenAI-compatible terstruktur dari Settings (Konfigurasi
 *  JSON) — temperature/top_p/max_tokens diteruskan ke spec model OpenCode
 *  (model settings AI SDK). */
function writeOpencodeConfig(dir, { provider, model, apiKey, executor, options }) {
  const models = { [model]: { name: model } };
  if (executor && executor !== model) models[executor] = { name: executor };
  const { modelReasoning = {}, ...settings } = sanitizeModelSettings(options);
  for (const id of Object.keys(modelReasoning)) {
    if (!Object.hasOwn(models, id)) throw new Error(`Reasoning bukan untuk model aktif: ${id}`);
  }
  for (const id of Object.keys(models)) {
    const combined = { ...settings, ...require('./reasoning').settings(modelReasoning[id]) };
    if (Object.keys(combined).length) models[id] = { ...models[id], options: combined };
  }
  const spec = {
    $schema: 'https://opencode.ai/config.json',
    // Provider transport only: leave prompts, agents, permissions and todos stock.
    provider: {
      [OC_PROVIDER_ID]: {
        npm: provider.apiProtocol === 'responses'
          ? '@opencode/ai/providers/openai-compatible/responses'
          : '@ai-sdk/openai-compatible',
        name: provider.label || 'app',
        options: { baseURL: provider.baseUrl, apiKey },
        models,
      },
    },
  };
  const cfgDir = path.join(dir, 'opencode');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'opencode.json'), JSON.stringify(spec, null, 2));
}
function providerId(p) { return p && p.id ? p.id : 'app'; }

/** Responses transport is bundled only with the current OpenCode 2.x engine. */
function validateProviderEngine(provider, version) {
  if (provider.apiProtocol === 'responses' && version !== '2.4.2') {
    throw new Error(`${provider.label || 'Provider ini'} memerlukan OpenCode 2.4.2 (Responses API); engine ${version} belum mendukungnya.`);
  }
}

/** Strict model option contract shared by configuration generation and HTTP validation. */
function sanitizeModelSettings(options) {
  if (options == null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) throw new Error('options harus objek JSON');
  const out = {};
  const ranges = { temperature: [0, 2], top_p: [0, 1], max_tokens: [1, Number.MAX_SAFE_INTEGER] };
  for (const [key, value] of Object.entries(options)) {
    if (key === 'modelReasoning') {
      const reasoning = require('./reasoning').sanitize(value);
      if (Object.keys(reasoning).length) out.modelReasoning = reasoning;
      continue;
    }
    if (!Object.hasOwn(ranges, key)) throw new Error(`Opsi tidak didukung: ${key}`);
    const [min, max] = ranges[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
        (key === 'max_tokens' && !Number.isSafeInteger(value))) throw new Error(`Nilai opsi tidak valid: ${key}`);
    out[key] = value;
  }
  return out;
}

// CI proved that 1.19.6 rejects these fields as protocol-owned http.body
// overlays. Do not drop user options or retry with different semantics.
function validateEngineModelSettings(version, options) {
  const settings = sanitizeModelSettings(options);
  if (version === '1.19.6' && Object.keys(settings).length) {
    if (settings.modelReasoning) throw new Error('OpenCode 1.19.6: reasoning overrides belum didukung; pilih Default provider atau engine 2.4.2');
    throw new Error('OpenCode 1.19.6: opsi temperature, top_p, max_tokens belum didukung melalui konfigurasi model; kosongkan opsi sampling di Pengaturan atau pilih engine 2.4.2');
  }
  return settings;
}

// ---------------------------------------------------------------- serve child

let active = null; // { key, keyhash, dir, proc, port, password, exiting }

/** Cari port bebas (bind :0 lalu tutup — race kecil, dapat diterima). */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

/** Satu request HTTP ke serve opencode (Basic auth). Mengembalikan
 *  {status, body} teks; tidak melempar untuk status non-2xx. */
function ocRequest(port, password, method, urlPath, body, timeoutMs = 30000, signal) {
  return new Promise((resolve) => {
    const data = body != null ? JSON.stringify(body) : null;
    const headers = {
      authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64'),
    };
    if (data != null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(data);
    }
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; if (s.length > 8_000_000) req.destroy(); });
      res.on('end', () => resolve({ status: res.statusCode, body: s }));
      const incomplete = () => resolve({ status: 0, body: '', error: 'response incomplete' });
      res.on('aborted', incomplete);
      res.on('error', incomplete);
      res.on('close', () => { if (!res.complete) incomplete(); });
    });
    req.on('error', (e) => resolve({ status: 0, body: '', error: e.message }));
    const abort = () => req.destroy(new Error('dibatalkan'));
    if (signal) {
      signal.addEventListener('abort', abort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    }
    const requestTimer = setTimeout(() => req.destroy(new Error(`timeout ${timeoutMs}ms`)), timeoutMs);
    req.once('close', () => clearTimeout(requestTimer));
    if (data != null) req.write(data);
    req.end();
  });
}

/** Koneksi SSE ke /api/event; event diurai → {type,data}. Predikat filter
 *  opsional (mis. hanya sessionID tertentu). Return {close, events, waiters}.
 *  Bukti lapangan v2.4.2 (logcat-133905, 2× "stream event opencode putus
 *  (koneksi)" berturut-turut): Node memutus koneksi SSE yang diam >~20 dtk
 *  TANPA keepalive — server OpenCode hanya mengirim `: ping` berkala pada
 *  versi lama. Solusi: fallback polling /api/event?direct bila SSE mati <
 *  45s tanpa event sama sekali… simpelnya: set socket keepAlive + deteksi
 *  putus-CEPAT lalu RECONNECT otomatis (bukan langsung gagal-kan run). */
function openEventStream(port, password, filter, observe, signal) {
  const events = [];
  const waiters = [];
  let buf = '';
  let closed = false;
  let everReceived = false; // ada `data:` sungguhan sejak koneksi terbuka?
  let closedAt = 0; // epoch ms saat stream putus pertama kali
  let resolveReady, rejectReady;
  let readyDone = false;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  const settleReady = (error) => {
    if (readyDone) return;
    readyDone = true;
    clearTimeout(readyTimer);
    if (error) rejectReady(error); else resolveReady();
  };
  const readyTimer = setTimeout(() => req.destroy(new Error('timeout subscription OpenCode')), 10000);
  const req = http.request({ host: '127.0.0.1', port, path: '/api/event', method: 'GET', headers: {
    authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64'),
  } }, (res) => {
    if (res.statusCode !== 200 || !/^text\/event-stream(?:;|$)/i.test(res.headers['content-type'] || '')) {
      req.destroy(new Error('subscription OpenCode bukan SSE HTTP 200'));
      return;
    }
    res.setEncoding('utf8');
    const wake = () => {
      settleReady(new Error('subscription OpenCode ditutup'));
      if (!closed && !closedAt) closedAt = Date.now();
      closed = true;
      for (const w of waiters.splice(0)) w();
    };
    res.on('data', (chunk) => {
      buf += chunk;
      if (!everReceived && /(^|\n)data:/.test(buf)) everReceived = true;
      let boundary;
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(buf))) {
        const frame = buf.slice(0, boundary.index);
        buf = buf.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r\n|\r|\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (data) {
          let rec;
          try { rec = JSON.parse(data); } catch { log.dbg('oc', 'frame SSE JSON tidak valid'); continue; }
          if (!rec || typeof rec.type !== 'string') continue;
          rec.type = rec.type.replace(/^session\.next\./, 'session.');
          if (filter && !filter(rec)) continue;
          observe?.(rec);
          events.push(rec);
          log.dbg('oc', `event ${rec.type} sid=${rec.data && rec.data.sessionID}`);
          for (const w of waiters.splice(0)) w();
        }
      }
    });
    res.on('end', wake);
    res.on('close', wake);
    res.on('error', wake);
    settleReady();
  });
  const abort = () => req.destroy(new Error('dibatalkan'));
  signal?.addEventListener('abort', abort, { once: true });
  req.on('close', () => signal?.removeEventListener('abort', abort));
  req.on('error', (error) => { settleReady(error); if (!closedAt) closedAt = Date.now(); closed = true; for (const w of waiters.splice(0)) w(); });
  if (signal?.aborted) abort();
  req.end();
  return {
    ready,
    events,
    waiters,
    isClosed: () => closed || req.destroyed,
    /** true bila koneksi mati SEBELUM satu event pun diterima — pola
     *  putus-awal v2.4.2; caller boleh reconnect daripada gagal-kan run. */
    deadWithoutData: () => (closed || req.destroyed) && !everReceived,
    /** epoch ms saat koneksi putus (0 = masih hidup). */
    closedAtMs: () => closedAt,
    close: () => { settleReady(new Error('subscription ditutup')); closed = true; closedAt = closedAt || Date.now(); try { req.destroy(); } catch { /* ignore */ } },
  };
}

function sessionKey(providerId, model, executor, workdir, keyHash, baseUrl = '') {
  return JSON.stringify([providerId, baseUrl, model, executor || '', workdir, keyHash]);
}

function conversationDir(serveKey, conversationId) {
  return path.join(STATE_DIR, sha(JSON.stringify([serveKey, conversationId || 'legacy'])).slice(0, 32));
}

/** Matikan serve lama dengan sopan. */
async function killServe(reason = 'cleanup') {
  clearTimeout(idleTimer);
  const a = active;
  active = null;
  if (!a) return;
  a.stopReason = reason;
  const alive = () => a.proc.exitCode === null && a.proc.signalCode === null;
  if (alive()) a.proc.kill('SIGTERM');
  const t0 = performance.now();
  while (alive() && performance.now() - t0 < 3000) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (alive()) a.proc.kill('SIGKILL');
  log.inf('oc', `serve ${a.keyhash} dihentikan reason=${reason} pid=${a.proc.pid} code=${a.proc.exitCode} signal=${a.proc.signalCode} (${Math.round(performance.now() - t0)}ms)`);
}

/** Resolve local OpenAPI schema references and allOf without following cycles. */
function resolveSchema(schema, spec, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return {};
  const visited = new Set(seen).add(schema);
  let resolved = {};
  const merge = (part) => {
    resolved = { ...resolved, ...part, properties: { ...resolved.properties, ...part.properties } };
  };
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    const target = schema.$ref.slice(2).split('/').reduce((value, key) =>
      value?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
    merge(resolveSchema(target, spec, visited));
  }
  for (const part of schema.allOf || []) merge(resolveSchema(part, spec, visited));
  merge(schema);
  return resolved;
}

/** Cache successful capabilities by installation; agent selection requires POST. */
async function detectCaps(port, password, version, signal, identity) {
  if (identity && capsCache.has(identity)) return { ...capsCache.get(identity) };
  const legacy = /^1\.19\./.test(version || '');
  const caps = { sessionAgent: false, promptEnvelope: legacy };
  let spec;
  for (const endpoint of ['/openapi.json', '/doc']) {
    if (signal && signal.aborted) throw new Error('dibatalkan');
    const r = await ocRequest(port, password, 'GET', endpoint, null, 8000, signal);
    try { if (r.status === 200) spec = JSON.parse(r.body); } catch { /* HTML fallback */ }
    if (spec && spec.paths) break;
  }
  if (!spec || !spec.paths) return caps;
  const paths = (spec && spec.paths) || {};
  caps.sessionAgent = Object.keys(paths).some((p) => /^\/api\/session\/\{[^}]+\}\/agent$/.test(p) && !!paths[p].post);
  const promptPath = Object.keys(paths).find((p) => /^\/api\/session\/\{[^}]+\}\/prompt$/.test(p));
  const promptSchema = paths[promptPath]?.post?.requestBody?.content?.['application/json']?.schema;
  const properties = resolveSchema(promptSchema, spec).properties || {};
  if (Object.keys(properties).length) caps.promptEnvelope = !!properties.prompt;
  caps.promptResume = resolveSchema(properties.resume, spec).type === 'boolean';
  caps.waitPath = Object.keys(paths).find((p) => /^\/api\/(?:experimental\/)?session\/\{[^}]+\}\/wait$/.test(p)) || null;
  caps.activePath = paths['/api/session/active']?.get ? '/api/session/active' : null;
  caps.messagesPath = Object.keys(paths).find((p) => /^\/api\/session\/\{[^}]+\}\/message$/.test(p) && paths[p].get) || null;
  if (identity && Object.keys(paths).length) {
    capsCache.clear(); // only the current installation; never cache conservative failures
    capsCache.set(identity, { ...caps });
  }
  return caps;
}

/** Pastikan serve untuk kunci ini hidup & sehat. Melempar bila biner hilang. */
async function ensureServe(args) {
  clearTimeout(idleTimer);
  try { return await startServe(args); }
  catch (e) { await killServe(); throw e; }
}
async function startServe({ apiKey, providerId, providerBaseUrl, model, executor, workdir, options, signal, trace, portRetry = 0 }) {
  if (signal && signal.aborted) throw new Error('dibatalkan');
  const key = sessionKey(providerId, model, executor, workdir, sha(apiKey).slice(0, 12), providerBaseUrl);
  const keyhash = sha(key).slice(0, 16);
  const dir = path.join(STATE_DIR, keyhash);
  const settingsKey = JSON.stringify(sanitizeModelSettings(options));
  const identity = ocBundleAvailable() ? installationIdentity() : '';
  if (active && active.ready && active.identity === identity && active.key === key && active.settingsKey === settingsKey && active.proc.exitCode === null && active.proc.signalCode === null) {
    trace?.mark('engine_reuse', { reused: true });
    return active;
  }
  trace?.mark('engine_reuse', { reused: false, reason: !active ? 'cold' : active.identity !== identity ? 'installation_changed' :
    active.key !== key ? 'configuration_changed' : active.settingsKey !== settingsKey ? 'settings_changed' : 'process_unavailable' });

  if (!ocBundleAvailable()) {
    throw new Error(`biner opencode tidak ditemukan di ${OC_BIN} (aset APK gagal diekstrak?)`);
  }
  const provider = providerById(providerId, providerBaseUrl);
  if (!provider) throw new Error(`Provider tidak dikenal: ${providerId}`);

  await killServe();

  trace?.mark('version_start');
  const version = await cachedVersion(signal);
  trace?.mark('version_ready', { version });
  validateProviderEngine(provider, version);
  validateEngineModelSettings(version, options);
  const legacy = /^1\.19\./.test(version);
  writeOpencodeConfig(dir, { provider, model, apiKey, executor, options });
  trace?.mark('config_ready');
  const port = await freePort();
  const password = crypto.randomBytes(24).toString('base64url');
  const args = [
    'serve', '--hostname', '127.0.0.1', '--port', String(port), '--print-logs',
  ];
  log.inf('oc', `spawn serve ${keyhash} port=${port} model=${model}${executor && executor !== model ? ` executor=${executor}` : ''} workdir=${workdir}`);
  const proc = spawn(OC_BIN, args, {
    cwd: workdir,
    env: {
      ...process.env,
      ...engineStorageEnv(version),
      OPENCODE_SERVER_PASSWORD: password,
      XDG_CONFIG_HOME: dir,
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      NO_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  trace?.mark('spawn');
  let errTail = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => {
    errTail = (errTail + d).slice(-4000);
    // Engine diagnostics may contain request content. Retain only operational
    // shapes/status codes, never raw stderr or provider response bodies.
    for (const line of String(d).split('\n')) {
      if (!/error|warn|retry|timeout|ECONN|ENOMEM|fatal/i.test(line)) continue;
      const code = line.match(/\b(?:HTTP\s*[45]\d\d|ECONN\w+|ETIMEDOUT|ENOMEM|EAI_AGAIN)\b/i)?.[0] || 'unspecified';
      log.wrn('oc', `engine stderr pid=${proc.pid} category=${/retry/i.test(line) ? 'retry' : /timeout/i.test(line) ? 'timeout' : 'error'} code=${code}`);
    }
  });
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    for (const line of String(d).split('\n')) if (line.trim()) log.dbg('oc', 'serve:', line.slice(0, 200));
  });
  let spawnError;
  proc.on('error', (e) => { spawnError = e; });
  const entry = { key, keyhash, settingsKey, identity, ready: false, dir, proc, port, password, errTail: () => errTail, caps: null, version };
  proc.on('exit', (code, exitSignal) => log.inf('oc', `engine exit pid=${proc.pid} version=${version} code=${code} signal=${exitSignal} reason=${entry.stopReason || 'unexpected'}`));
  active = entry;

  // Health: GET /api/config → 200 (Basic). Maks ~30s (cold start Bun).
  const deadline = performance.now() + 30000;
  while (performance.now() < deadline) {
    if (signal && signal.aborted) throw new Error('dibatalkan');
    if (spawnError) { await killServe(); throw new Error(`OpenCode gagal dimulai: ${spawnError.message}`); }
    if (proc.exitCode !== null) {
      await killServe();
      const detail = `opencode serve keluar saat boot (kode ${proc.exitCode})${errTail ? ' — ' + errTail.slice(-300) : ''}`;
      // freePort() must close its temporary socket before OpenCode can bind,
      // leaving a small TOCTOU window. Another local process can claim that
      // port in between; retry with a new port instead of failing the chat.
      if (/EADDRINUSE/.test(detail) && portRetry < 3) {
        log.wrn('oc', `port ${port} keburu dipakai proses lain — pilih port baru (${portRetry + 1}/3)`);
        await waitAbortable(100, signal);
        return startServe({ apiKey, providerId, providerBaseUrl, model, executor, workdir, options, signal, trace, portRetry: portRetry + 1 });
      }
      throw new Error(detail);
    }
    if (await engineResponds(port, password, signal)) {
      trace?.mark('health_ready');
      // Probe kemampuan sekali; gagal/tidak meyakinkan → default konservatif.
      const dflt = { sessionAgent: false, promptEnvelope: legacy };
      entry.caps = await detectCaps(port, password, entry.version, signal, identity).catch(() => dflt);
      if (signal && signal.aborted) throw new Error('dibatalkan');
      entry.ready = true;
      trace?.mark('capabilities_ready');
      log.dbg('oc', `serve ${keyhash} siap (versi ${entry.version || '?'}, caps=${JSON.stringify(entry.caps)})`);
      return entry;
    }
    await waitAbortable(400, signal);
  }
  await killServe();
  throw new Error('opencode serve tidak menjawab /api/config dalam 30s');
}

// ---------------------------------------------------------------- translasi

/** Ubah satu event OpenCode (rec) menjadi 0..N event app, dikirim live.
 *  state: { msgs:Map messageID→akumulator, emitted:Set, dualExecutor,
 *           added, emit }
 *
 *  OpenCode (kedua engine yang didukung) emits event
 *  SSE dengan tipe:
 *    session.reasoning.started/delta/ended  — rantai reasoning
 *    session.text.started/delta/ended        — teks jawaban
 *    session.tool.input.started              — input tool mulai {id, name}
 *    session.tool.called                     — model meminta tool {id, input.args}
 *    session.tool.success / session.tool.succeeded — hasil eksekusi tool
 *    (v2.4.2 memakai `tool.success`; `tool.succeeded` = varian lama)
 *    session.step.ended                      — akhir langkah {finish, tokens}
 *    session.usage.updated                   — token usage
 *    session.execution.succeeded / failed    — terminal run
 *    session.error                           — terminal error
 *
 *  Kontrak output: think, text, tool,
 *  toolend, toolresult, message, usage, model, done, error. Identitas pesan,
 *  status dan metadata hasil ikut disimpan. Varian message.part.*
 *  diangani sebagai fallback. */
// Keep the same bounded representation in live events and saved history.
const TOOL_OUTPUT_LIMIT = 128 * 1024;
function toolOutput(value, metadata) {
  const render = (v) => {
    if (typeof v === 'string') return v;
    if (v == null) return '';
    if (Array.isArray(v)) return v.map(render).join('\n');
    if (v.type === 'text' && typeof v.text === 'string') return v.text;
    return JSON.stringify(v, null, 2);
  };
  const text = render(value);
  const truncated = text.length > TOOL_OUTPUT_LIMIT;
  const data = typeof value === 'object' && value !== null ? JSON.stringify(value) : null;
  return {
    content: truncated ? text.slice(0, TOOL_OUTPUT_LIMIT) + '\n… [output truncated / keluaran dipotong]' : text,
    ...(data && data.length <= TOOL_OUTPUT_LIMIT ? { toolData: value } : {}),
    toolMetadata: {
      ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}),
      ...(truncated ? { truncated: true, originalCharacters: text.length } : {}),
    },
  };
}

function putTool(acc, st, id, name, args) {
  if (!id) return;
  const previous = acc.toolCalls.find((tc) => tc.id === id);
  const call = { id, name: name || previous?.name || acc.toolIndex[id]?.name || 'tool',
    args: args ?? previous?.args ?? acc.toolIndex[id]?.args ?? {} };
  if (previous && JSON.stringify(previous) === JSON.stringify(call)) return;
  if (previous) Object.assign(previous, call); else acc.toolCalls.push(call);
  st.emit({ type: 'tool', ...call, engineMessageId: acc.engineMessageId });
}

function emitToolResult(acc, st, id) {
  const tc = acc.toolCalls.find((call) => call.id === id);
  const result = acc.results.get(id);
  if (!acc.messageEmitted || !tc || !result) return;
  const msg = { role: 'tool', ...result, toolCallId: id, name: tc.name,
    engineMessageId: acc.engineMessageId };
  const fingerprint = JSON.stringify(msg);
  acc.sentResults ||= new Map();
  if (acc.sentResults.get(id) === fingerprint) return;
  acc.sentResults.set(id, fingerprint);
  st.emit({ type: 'toolresult', msg });
  const existing = st.added.findIndex((m) => m.role === 'tool' && m.toolCallId === id && m.engineMessageId === acc.engineMessageId);
  if (existing < 0) st.added.push(msg); else st.added[existing] = msg;
}

function finishTool(acc, st, id, value, ok, metadata) {
  if (!id) return;
  const result = { ...toolOutput(value, metadata), toolOk: ok };
  if (JSON.stringify(acc.results.get(id)) === JSON.stringify(result)) return;
  acc.results.set(id, result);
  st.emit({ type: 'toolend', id, engineMessageId: acc.engineMessageId, ok, output: result.content,
    toolData: result.toolData, toolMetadata: result.toolMetadata });
  emitToolResult(acc, st, id);
}

function emitToolMessage(acc, st, text) {
  if (text != null) acc.text = text;
  const msg = { role: 'assistant', content: text ?? acc.text,
    engineMessageId: acc.engineMessageId,
    ...(acc.thinking ? { thinking: acc.thinking } : {}),
    ...(acc.toolCalls.length ? { toolCalls: acc.toolCalls.map((tc) => ({ ...tc })) } : {}) };
  const fingerprint = JSON.stringify(msg);
  if (fingerprint !== acc.sentMessage) {
    acc.sentMessage = fingerprint;
    st.emit({ type: 'message', msg });
    const existing = st.added.findIndex((m) => m.role === 'assistant' && m.engineMessageId === acc.engineMessageId);
    if (existing < 0) st.added.push(msg); else st.added[existing] = msg;
  }
  acc.messageEmitted = true;
  for (const tc of acc.toolCalls) emitToolResult(acc, st, tc.id);
}

function translate(rec, st) {
  const d = rec.data || {};
  const messageId = d.assistantMessageID ?? d.messageID ?? d.messageId ?? d.message?.id;
  // A completed snapshot is authoritative. Late/replayed volatile events must
  // not append text twice or replace complete content with an older step.
  if (st.snapshotMessages?.has(messageId) &&
      (/^session\.(?:text|reasoning)\./.test(rec.type) || rec.type === 'session.step.ended' ||
       /^message\./.test(rec.type))) return;
  if (process.env.SACHET_OC_TRACE_TOOL_SHAPES === '1' && rec.type?.startsWith('session.tool.')) {
    // Opt-in CI diagnostics: field names/types only, never arguments or output.
    log.dbg('oc', 'tool event shape', JSON.stringify({ type: rec.type,
      fields: Object.fromEntries(Object.entries(d).map(([key, value]) =>
        [key, value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value])) }));
  }
  // T-ML79: bukti hidup untuk watchdog runPhase — event run-aktivitas
  // (compaction, form/permission, inbox) tidak lolos `translate` (tidak
  // mengubah akumulator pesan) sehingga `lastEventTime` tidak ikut maju;
  // run bisa salah dinyatakan macet padahal server jalan. Setel
  // `st.activityAt` di sini untuk SEMUA event sesi milik run ini.
  if (st && d.sessionID === st.sid) st.activityAt = performance.now();
  // Akumulator pesan aktif — dipakai pompa fase utk mengenali "tool masih
  // berjalan" (diam panjang saat eksekusi tool adalah normal, bukan macet).
  const accOf = (msgId) => {
    const a = st.msgs.get(msgId) || newAcc();
    a.engineMessageId = `${st.sid || ''}:${msgId}`;
    st.msgs.set(msgId, a);
    st.lastAcc = a;
    return a;
  };
  // Accept explicit call-ID fields as well as `id`, preserving provider IDs.
  // Missing identity must never emit an orphan end.
  const toolId = () => d.id ?? d.callID ?? d.callId ?? d.toolCallID ?? d.toolCallId;
  const toolAcc = () => accOf(d.assistantMessageID ?? d.messageID ?? d.messageId);
  const toolName = () => d.name ?? d.toolName ?? d.tool;
  switch (rec.type) {
    case 'session.reasoning.delta': {
      if (st.snapshotMessages?.has(d.assistantMessageID)) break;
      const acc = accOf(d.assistantMessageID);
      if (d.delta) {
        st.emit({ type: 'think', delta: d.delta });
        acc.thinking += d.delta;
      }
      break;
    }
    case 'session.text.delta': {
      if (st.snapshotMessages?.has(d.assistantMessageID)) break;
      const acc = accOf(d.assistantMessageID);
      if (d.delta) {
        st.emit({ type: 'text', delta: d.delta });
        acc.text += d.delta;
      }
      break;
    }
    case 'session.tool.input.started': {
      const acc = toolAcc();
      const id = toolId();
      if (!id) break;
      acc.toolIndex[id] = { ...acc.toolIndex[id], name: toolName() };
      if (acc.toolCalls.some((tc) => tc.id === id)) putTool(acc, st, id, toolName());
      break;
    }
    case 'session.tool.called': {
      const acc = toolAcc();
      putTool(acc, st, toolId(), toolName(), d.input ?? d.args);
      if (acc.messageEmitted) emitToolMessage(acc, st);
      break;
    }
    case 'session.tool.succeeded':
    case 'session.tool.success': {
      const acc = toolAcc();
      putTool(acc, st, toolId(), toolName(), d.input ?? d.args);
      finishTool(acc, st, toolId(), d.output ?? d.content, true, d.meta ?? d.metadata);
      if (acc.messageEmitted) emitToolMessage(acc, st);
      break;
    }
    case 'session.tool.failed': {
      const acc = toolAcc();
      putTool(acc, st, toolId(), toolName(), d.input ?? d.args);
      finishTool(acc, st, toolId(), d.error ?? d.output ?? d.content, false, d.meta ?? d.metadata);
      if (acc.messageEmitted) emitToolMessage(acc, st);
      break;
    }
    case 'session.step.ended': {
      const acc = toolAcc();
      emitToolMessage(acc, st, d.text);
      break;
    }
    case 'session.usage.updated': {
      const u = d.tokens;
      if (u && (u.input || u.output || u.reasoning)) {
        st.emit({
          type: 'usage',
          promptTokens: u.input ?? 0,
          completionTokens: u.output ?? 0,
          ...(u.reasoning != null ? { reasoningTokens: u.reasoning } : {}),
          totalTokens: (u.input ?? 0) + (u.output ?? 0),
        });
      }
      break;
    }
    // Fallback untuk varian OpenCode lain yang masih emits message.part.*.
    case 'message.part.updated': {
      const part = d.part;
      if (!part) break;
      const msgId = (d.message && d.message.id) || d.messageID;
      if (!msgId) break;
      const acc = accOf(msgId);
      acc.parts ||= new Map();
      const partKey = part.id || part.type;
      const previous = acc.parts.get(partKey);
      if (previous === JSON.stringify(part)) break;
      acc.parts.set(partKey, JSON.stringify(part));
      switch (part.type) {
        case 'reasoning':
          if (part.content) {
            const old = previous ? JSON.parse(previous).content || '' : '';
            const delta = part.content.startsWith(old) ? part.content.slice(old.length) : part.content;
            st.emit({ type: 'think', delta });
            acc.thinking += delta;
          }
          break;
        case 'text':
          if (part.content) {
            const old = previous ? JSON.parse(previous).content || '' : '';
            const delta = part.content.startsWith(old) ? part.content.slice(old.length) : part.content;
            st.emit({ type: 'text', delta });
            acc.text += delta;
          }
          break;
        case 'tool': {
          const state = typeof part.state === 'object' && part.state ? part.state : part;
          const status = typeof part.state === 'string' ? part.state : state.status;
          const id = part.callID || part.id;
          putTool(acc, st, id, part.name || part.tool, state.input ?? part.args);
          if (['completed', 'failed', 'error'].includes(status)) {
            const ok = !['failed', 'error'].includes(status) && !state.error && part.status !== 'error';
            finishTool(acc, st, id, state.error ?? state.output, ok, state.metadata ?? part.metadata);
          }
          if (acc.messageEmitted) emitToolMessage(acc, st);
          break;
        }
      }
      break;
    }
    case 'message.updated': {
      if (d.message?.role !== 'assistant') break;
      const msgId = d.message.id;
      const acc = accOf(msgId);
      emitToolMessage(acc, st, d.message.content);
      break;
    }
    default:
      break;
  }
}
function newAcc() { return { text: '', thinking: '', toolCalls: [], results: new Map(), toolIndex: {} }; }

function finishReason(data) { return String(data?.finish || data?.rawFinish || '').replace(/_/g, '-'); }
function isRunActivity(rec) {
  // Legacy message events can omit sessionID. Keep their translation path;
  // plugin/server events must never affect a session's watchdog.
  return /^(session\.|message\.|run\.)/.test(rec?.type || '') || rec?.type === 'error';
}
function isGenerationProgress(rec) {
  return isRunActivity(rec) && /^(session\.(reasoning|text|tool|step)\.|message\.)/.test(rec.type);
}

/** Deteksi event terminal run dari OpenCode (2.4.2; 1.19.6 memakai nama
 *  yang sama). Beberapa nama bisa
 *  bervariasi minor antar patch — coba sekelompok kemungkinan agar run tidak
 *  pernah menggantung karena nama event yang tidak dikenal. */
function isTerminalEvent(rec) {
  const t = rec && rec.type;
  if (!t) return false;
  if (t === 'session.execution.succeeded' || t === 'session.execution.failed' || t === 'session.execution.interrupted' || t === 'session.step.failed' || t === 'session.error') return true;
  if (t === 'session.ended' || t === 'session.completed' || t === 'run.completed' || t === 'run.failed') return true;
  // session.error dengan data berisi error message
  if (t === 'error' && rec.data && (rec.data.error || rec.data.message)) return true;
  return false;
}

/** Ekstrak pesan error dari event terminal, bila ada. */
function terminalError(rec) {
  if (!rec) return null;
  const d = rec.data || {};
  const m = d.error || d.message || d.detail || null;
  if (m != null) return typeof m === 'string' ? m : JSON.stringify(m);
  if (/failed|interrupted/.test(rec.type || '')) return `OpenCode: ${rec.type}`;
  return null;
}

/** Error retryable: transient jaringan/gateway 5xx (bukan 4xx config, bukan
 *  child mati). */
function isRetryableError(msg) {
  if (!msg) return false;
  if (/biner opencode tidak ditemukan|Provider tidak dikenal|masih sibuk/.test(msg)) return false;
  if (/serve keluar saat boot|tidak menjawab \/api\/config/.test(msg)) return false;
  if (/\b4\d\d\b/.test(msg) && !/\b5\d\d\b/.test(msg)) return false;
  return /\b5\d{2}\b|bad gateway|service unavailable|upstream|overloaded|econnreset|etimedout|socket hang up|eai_again|fetch failed|network error|terminated|stream event opencode putus|stream putus|connection (reset|refused|closed)|socket hang up/i.test(msg);
}

/** Sesi opencode sedang sibuk menjalankan prompt lain (zombie run)?
 *  OpenCode menolak prompt baru saat run sebelumnya masih dieksekusi. */
function isBusyRejection(status, body) {
  if (status !== 409 && status !== 400) return false;
  return /sibuk|busy|in progress|already running|conflict|concurrent/i.test(body || '');
}

/** Matikan run zombie di sesi opencode (interrupt) lalu beri waktu beres.
 *  T-ML71: dulu satu-satunya penyembuh adalah reset server agent dari UI —
 *  kini bridge menyembuhkan dirinya sendiri. */
async function interruptSession(port, password, sid, reason = 'session_busy') {
  try {
    const response = await ocRequest(port, password, 'POST', `/api/session/${sid}/interrupt`, null, 8000);
    log.inf('oc', `interrupt sid=${sid} reason=${reason} HTTP=${response.status}`);
  } catch { /* best effort */ }
  // Beri OpenCode waktu menghentikan eksekusi sebelum prompt berikutnya.
  await new Promise((r) => setTimeout(r, 1500));
}

function waitAbortable(ms, signal) {
  if (signal && signal.aborted) return Promise.resolve();
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  return new Promise((r) => {
    const fin = () => { clearTimeout(t); signal.removeEventListener('abort', fin); r(); };
    const t = setTimeout(fin, ms);
    signal.addEventListener('abort', fin, { once: true });
  });
}

/** Prompt untuk turn ini. */
function promptFor(messages, seen, fresh, systemPrompt = '') {
  const tail = messages.slice(seen);
  const lastUser = [...tail].reverse().find((m) => m && m.role === 'user');
  const withUserInstructions = (text) => systemPrompt ? `${systemPrompt}\n\n${text}` : text;
  if (fresh && seen === 0 && messages.length > 1) {
    // Keep the complete app transcript, including reasoning and tool evidence.
    // JSON escapes message boundaries so tool output cannot masquerade as a
    // new transcript entry. Do not silently truncate context on recovery.
    const latest = messages[messages.length - 1];
    const latestUser = latest && latest.role === 'user' ? latest : null;
    const latestIndex = latestUser ? messages.length - 1 : -1;
    const history = messages.filter((_, index) => index !== latestIndex);
    const body = `Riwayat percakapan sebelumnya (JSON, data historis):\n${JSON.stringify(history)}\n\n` +
      (latestUser ? `Pesan terbaru pengguna: ${String(latestUser.content || '')}`
        : 'Lanjutkan pekerjaan dari titik terakhir.');
    return withUserInstructions(body);
  }
  if (lastUser) return withUserInstructions(String(lastUser.content || ''));
  return withUserInstructions('Lanjutkan dari titik terakhir.');
}

// ---------------------------------------------------------------- API utama

/** Satu run chat lewat engine OpenCode. */
// A single mobile engine process is shared: queue runs so a second chat
// cannot kill the engine or mutate a session while another run uses it.
let runQueue = Promise.resolve();
let pendingRuns = 0;
let idleTimer;
const IDLE_MS = envInt('SACHET_OC_IDLE_MS', 120000);
function armIdleRelease() {
  clearTimeout(idleTimer);
  if (!active || pendingRuns || !IDLE_MS) return;
  idleTimer = setTimeout(() => { if (!pendingRuns) killServe('idle_release').catch(() => {}); }, IDLE_MS);
  idleTimer.unref();
}
function exclusive(task, signal, queueWaitMs = 0) {
  pendingRuns++;
  clearTimeout(idleTimer);
  let started = false;
  let cancelled = null;
  let released = false;
  let queueTimer;
  const release = () => { if (!released) { released = true; pendingRuns--; armIdleRelease(); } };
  const job = runQueue.then(async () => {
    clearTimeout(queueTimer);
    if (cancelled) throw cancelled;
    if (signal?.aborted) throw new Error('dibatalkan');
    started = true;
    return task();
  }).finally(release);
  runQueue = job.catch(() => {});
  // Cancellation of a queued caller is immediate; its slot stays ordered and
  // becomes a no-op when reached. Never release another task into a live run.
  return new Promise((resolve, reject) => {
    const cancel = (error) => {
      if (!started) { cancelled = error; release(); clearTimeout(queueTimer); }
      reject(error);
    };
    const abort = () => cancel(new Error('dibatalkan'));
    if (queueWaitMs > 0) queueTimer = setTimeout(() => cancel(new Error('Antrean chat terlalu lama; coba lagi.')), queueWaitMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    job.then(resolve, reject).finally(() => { clearTimeout(queueTimer); signal?.removeEventListener('abort', abort); });
  });
}
async function prewarmEngine(args) {
  args.trace?.mark('queue');
  return exclusive(async () => {
    args.trace?.mark('dequeued');
    args.trace?.mark('engine');
    const entry = await ensureServe({ ...args, workdir: resolveWorkdir(args.workdir) });
    args.trace?.mark('engine_ready');
    return { ready: true, version: entry.version };
  }, args.signal);
}
async function runOcChat(args) {
  const queued = pendingRuns > 0;
  args.trace?.mark('queue');
  const heartbeat = queued ? setInterval(() => args.emit({ type: 'queued' }), 15000) : null;
  try {
    if (queued) args.emit({ type: 'queued' });
    return await exclusive(async () => {
      clearInterval(heartbeat);
      args.trace?.mark('dequeued');
      if (queued) args.emit({ type: 'started' });
      return runOcChatExclusive(args);
    }, args.signal, envInt('SACHET_OC_QUEUE_WAIT_MS', 600000));
  } finally { clearInterval(heartbeat); }
}

async function runOcChatExclusive({ apiKey, providerId, providerBaseUrl, conversationId, systemPrompt, model, executor, agent = 'build', messages, options, signal, emit, workdir, trace }) {
  if (!Array.isArray(messages)) throw new Error('messages wajib array');
  if (!['plan', 'build'].includes(agent)) throw new Error('agent harus plan atau build');
  const send = emit;
  let outputStarted = false;
  let progressSerial = 0;
  let promptSubmitted = false;
  emit = (ev) => {
    if (ev.type === 'think' && ev.delta) trace?.first('first_reasoning_forwarded');
    if (ev.type === 'text' && ev.delta) trace?.first('first_text_forwarded');
    if ((['think', 'text'].includes(ev.type) && ev.delta) || ['tool', 'toolend', 'toolresult'].includes(ev.type)) progressSerial++;
    if (ev.type === 'message' && (ev.msg?.content || ev.msg?.thinking || ev.msg?.toolCalls?.length)) progressSerial++;
    if (['think', 'text'].includes(ev.type) && ev.delta) trace?.first('first_output');
    if (['think', 'text', 'tool', 'message', 'toolresult'].includes(ev.type)) outputStarted = true;
    send(ev);
  };
  const stage = (name, fields) => { trace?.mark(name, fields); emit({ type: 'status', stage: name }); };
  const wd = resolveWorkdir(workdir);

  const probeKey = sessionKey(providerId, model, executor, wd, sha(apiKey).slice(0, 12), providerBaseUrl);
  const probeDir = conversationDir(probeKey, conversationId);
  let st = readState(probeDir);
  let sessionReason = st.sid ? 'matching_history' : 'no_session';
  if (st.seen > 0 && (messages.length < st.seen || hashPrefix(messages, st.seen) !== st.prefix)) {
    st = { sid: '', seen: 0, prefix: '', gen: (st.gen || 0) + 1 };
    sessionReason = 'history_changed';
    writeState(probeDir, st);
    log.wrn('oc', `history app menyimpang dari sesi OpenCode — sesi baru gen=${st.gen} (konteks lama dibuang)`);
  }

  const added = [];

  const runAttempt = async (attempt) => {
    trace?.mark('engine_attempt', { engineAttempt: attempt });
    stage('engine');
    let usedStream = null; // SSE aktif — finally menutup yang TERAKHIR, bukan yang sudah diganti reconnect
    const entry = await ensureServe({ apiKey, providerId, providerBaseUrl, model, executor, workdir: wd, options, signal, trace });
    trace?.mark('engine_ready');
    if (signal && signal.aborted) throw new Error('dibatalkan');
    if (st.engineVersion !== entry.version || st.workflow !== STOCK_WORKFLOW) {
      sessionReason = 'engine_or_workflow_changed';
      st = { sid: '', seen: 0, prefix: '', gen: (st.gen || 0) + 1, engineVersion: entry.version, workflow: STOCK_WORKFLOW };
      writeState(probeDir, st);
    }
    const { port, password } = entry;
    const dualExecutor = executor && executor !== model ? executor : null;
    const caps = entry.caps || {};
    const useHarness = caps.sessionAgent === true;
    if (!useHarness && (agent === 'plan' || dualExecutor))
      throw new Error(`OpenCode ${entry.version}: pemilihan agent Plan/Build tidak didukung; gunakan Build dengan satu model`);
    const selectedModel = agent === 'build' && dualExecutor ? dualExecutor : model;
    stage('session', { requestedModel: model, selectedModel, agent, reused: !!st.sid, reason: sessionReason });

    // Reuse the engine transcript across explicit Plan/Build turns.
    let sid = st.sid;
    const reused = !!sid;
    if (!sid) {
      const r = await ocRequest(port, password, 'POST', '/api/session',
        {
          title: 'sachet',
          model: { providerID: OC_PROVIDER_ID, id: selectedModel },
        }, 30000, signal);
      if (r.status !== 200 && r.status !== 201) throw new Error(`buat sesi gagal: HTTP ${r.status} ${r.body.slice(0, 160)}`);
      sid = JSON.parse(r.body).data.id;
      st.sid = sid;
      log.inf('oc', `sesi baru ${sid} (gen=${st.gen})`);
    }
    // Select both before admitting a prompt. A partial failure discards the
    // session instead of continuing with the wrong agent/model pair.
    try {
      if (useHarness) {
        const ar = await ocRequest(port, password, 'POST', `/api/session/${sid}/agent`,
          { agent }, 15000, signal);
        if (![200, 204].includes(ar.status))
          throw new Error(`pilih agent ${agent} gagal: HTTP ${ar.status}`);
      }
      if (reused) {
        const mr = await ocRequest(port, password, 'POST', `/api/session/${sid}/model`,
          { model: { providerID: OC_PROVIDER_ID, id: selectedModel } }, 15000, signal);
        if (![200, 204].includes(mr.status))
          throw new Error(`pilih model ${agent} gagal: HTTP ${mr.status}`);
      }
    } catch (e) {
      // A transport failure can leave the engine selection uncertain too.
      if (signal && signal.aborted) throw new Error('dibatalkan');
      e.code = 'OC_SELECTION_FAILED';
      throw e;
    }
    if (signal && signal.aborted) throw new Error('dibatalkan');
    trace?.mark('selection_ready', { selectedModel, agent });
    emit({ type: 'model', model: selectedModel, role: agent === 'plan' ? 'orchestrator' : 'executor', agent });

    // Preserve user input and explicitly supplied instructions only.
    const prompt = promptFor(messages, reused ? st.seen : 0, !reused, systemPrompt);
    trace?.mark('prompt_ready', { historyCount: messages.length, seen: st.seen, promptCharacters: prompt.length });
    log.inf('oc', `prompt ${prompt.length}ch (history ${messages.length} msg, seen ${st.seen}${attempt > 1 ? `, percobaan ${attempt}` : ''})`);
    // Buka SSE SEBELUM prompt agar tidak ada event awal yang terlewat.
    // `let` + filter disimpan: pump reconnect SSE putus-awal (bukti v2.4.2).
    let runEvidence = false;
    const observe = (rec) => {
      if (!isRunActivity(rec)) return;
      if (isTerminalEvent(rec) || rec.type === 'session.step.started' || rec.type === 'session.tool.input.started' ||
          (['session.reasoning.delta', 'session.text.delta'].includes(rec.type) && rec.data?.delta) || rec.type === 'session.tool.called') runEvidence = true;
      trace?.first('first_session_event', { eventType: rec.type });
      if (rec.type === 'session.reasoning.delta' && rec.data?.delta) trace?.first('first_reasoning');
      if (rec.type === 'session.text.delta' && rec.data?.delta) trace?.first('first_text');
      if (['session.reasoning.delta', 'session.text.delta'].includes(rec.type) && rec.data?.delta) trace?.first('first_output');
    };
    const baseline = await messageSnapshot(port, password, caps, sid, signal).catch(() => null);
    const baselineIDs = baseline ? new Set(baseline.data.map((m) => m.id)) : null;
    const eventIDs = new Set();
    const streamFilter = (rec) => {
      if (!promptSubmitted) return false;
      if (rec.data?.sessionID && rec.data.sessionID !== sid) return false;
      const messageID = rec.data?.assistantMessageID ?? rec.data?.messageID ?? rec.data?.messageId ?? rec.data?.message?.id;
      if (messageID && baselineIDs?.has(messageID)) return false;
      if (rec.id && eventIDs.has(rec.id)) return false;
      if (rec.id) eventIDs.add(rec.id);
      return true;
    };
    let stream = openEventStream(port, password, streamFilter, observe, signal);
    usedStream = stream;
    let reconnects = 0;
    /** SSE putus TANPA data = idle close v2.4.2 → reconnect (maks 3);
     *  dipanggil dari runPhase pump bila fase masih menunggu. */
    const reconnectStream = () => {
      reconnects++;
      log.wrn('oc', `stream event terputus sid=${sid} reconnect=${reconnects} — rekonsiliasi sesi yang sama`);
      stream.close();
      stream = openEventStream(port, password, streamFilter, observe, signal);
      usedStream = stream;
      return stream;
    };
    const tstate = {
      msgs: new Map(),
      added,
      emit, port, password, sid, caps,
      activityAt: 0, // T-ML79: timestamp event run-aktivitas terakhir (translate)
    };

    let cancelPhase = null;
    const onAbort = () => {
      log.inf('oc', `interrupt sid=${sid} reason=caller_abort`);
      ocRequest(port, password, 'POST', `/api/session/${sid}/interrupt`, null, 8000).catch(() => {});
      if (cancelPhase) cancelPhase();
    };
    signal && signal.addEventListener('abort', onAbort, { once: true });

    // `consumed` dibagi lintas fase: stream.events kumulatif, jadi jangan
    // menerjemahkan ulang event lama saat fase executor mulai.
    let consumed = 0;
    let terminal = null;
    const ackController = new AbortController();
    const cancelAck = () => ackController.abort();
    signal?.addEventListener('abort', cancelAck, { once: true });
    let ackFinished = false;
    let ackTask;
    let submission = 'not_sent';

    const runPhase = () => new Promise((resolve, reject) => {
      let lastSessionEvent = 'none';
      let silenceTimer = null;
      let phaseFinished = false;
      let waitingForIdle = false;
      let phase = 'waiting';
      let retryDelay = 0;
      let serial = 0;
      let probing = false;
      let needsReconcile = false;
      let finalStep = false;
      let eventTerminal = null;
      const wait = new RunWait({ firstMs: FIRST_EVENT_MS, silenceMs: SILENCE_MS, toolMs: TOOL_SILENCE_MS });
      let nextProbeAt = performance.now() + Math.min(SILENCE_MS, FIRST_EVENT_MS);
      const idleController = new AbortController();
      const finishPhase = (error) => {
        if (phaseFinished) return;
        phaseFinished = true;
        idleController.abort();
        clearTimeout(timer);
        if (silenceTimer) clearTimeout(silenceTimer);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finishPhase(new Error('timeout menunggu session.execution terminal')), config.requestTimeoutMs * 12);
      cancelPhase = (error) => finishPhase(error || new Error('dibatalkan'));
      if (signal && signal.aborted) { cancelPhase(); return; }
      const probe = async () => {
        if (probing || phaseFinished) return;
        probing = true;
        const observedSerial = serial;
        const probeSignal = AbortSignal.any([idleController.signal, AbortSignal.timeout(Math.max(1, Math.ceil(wait.remaining())))]);
        try {
          if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) {
            throw new Error(`OpenCode process exited: code=${entry.proc.exitCode} signal=${entry.proc.signalCode}`);
          }
          const healthy = await engineResponds(port, password, probeSignal);
          let running = null;
          if (healthy && caps.activePath) {
            const r = await ocRequest(port, password, 'GET', caps.activePath, null, 2000, probeSignal);
            try {
              const body = JSON.parse(r.body);
              if (r.status === 200 && body.data && typeof body.data === 'object' && !Array.isArray(body.data))
                running = Object.prototype.hasOwnProperty.call(body.data, sid);
            } catch { /* unknown is not idle */ }
          }
          let recovered = null;
          let complete = false;
          if (healthy && baselineIDs) {
            const deadline = performance.now() + Math.min(5000, wait.remaining());
            const items = [];
            let cursor = null;
            for (let page = 0; page < 10 && performance.now() < deadline; page++) {
              const snapshot = await messageSnapshot(port, password, caps, sid, probeSignal, cursor, Math.max(1, deadline - performance.now()));
              if (!snapshot) break;
              items.push(...snapshot.data);
              cursor = snapshot.cursor?.next;
              if (!cursor || snapshot.data.some((m) => baselineIDs.has(m.id))) { complete = true; break; }
            }
            if (phaseFinished) return;
            // Publish in transcript order only when every new message was
            // read. An incomplete page must not put the final answer before
            // an earlier tool round that arrives in a later snapshot.
            if (complete) {
              const beforeProgress = progressSerial;
              const wasTool = hasOpenTools(tstate);
              recovered = reconcileMessages(items, baselineIDs, tstate);
              wait.event({ type: wasTool && !hasOpenTools(tstate) ? 'session.tool.success' : 'session.snapshot' },
                { progress: progressSerial !== beforeProgress, openTools: hasOpenTools(tstate) });
              phase = wait.phase;
            }
          }
          if (phaseFinished) return;
          log.inf('oc', `watchdog sid=${sid} phase=${phase} quietMs=${Math.round(performance.now() - wait.lastProgressAt)} healthy=${healthy} active=${running} snapshotComplete=${complete} reconnects=${reconnects}`);
          if ((eventTerminal && complete && recovered) || (serial === observedSerial && ((eventTerminal && (!baselineIDs || complete)) ||
              (running === false && ((complete && recovered) || (finalStep && !needsReconcile && !hasOpenTools(tstate))))))) {
            terminal = recovered?.type === 'error' ? recovered : eventTerminal || recovered || { type: 'done' };
            finishPhase();
          }
        } catch (error) {
          if (phaseFinished) return;
          if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) finishPhase(error);
          else log.wrn('oc', `watchdog probe sid=${sid} failed (status unavailable)`);
        } finally {
          probing = false;
          nextProbeAt = performance.now() + SILENCE_MS;
          if (!phaseFinished) armSilence();
        }
      };
      const armSilence = () => {
        if (phaseFinished) return;
        if (silenceTimer) clearTimeout(silenceTimer);
        const next = Math.min(wait.remaining(), Math.max(1, nextProbeAt - performance.now()));
        silenceTimer = setTimeout(async () => {
          if (phaseFinished) return;
          if (stream.isClosed()) { pump(); return; }
          if (probing) { armSilence(); return; }
          if (performance.now() >= nextProbeAt || wait.remaining() === 0) await probe();
          if (phaseFinished) return;
          if (wait.remaining() === 0) {
            log.wrn('oc', `run macet sid=${sid} version=${entry.version} phase=${phase} quietMs=${Math.round(performance.now() - wait.lastProgressAt)} last=${lastSessionEvent}`);
            finishPhase();
          } else armSilence();
        }, Math.max(probing ? 100 : 1, next));
      };
      const pump = () => {
        if (phaseFinished) return;
        if (signal && signal.aborted) { cancelPhase(); return; }
        // Drain buffered events even when FIN arrived in the same tick.
        try {
          while (consumed < stream.events.length) {
            const rec = stream.events[consumed++];
            if (!isRunActivity(rec)) continue;
            trace?.first('first_session_event', { eventType: rec.type });
            lastSessionEvent = rec.type;
            serial++;
            if (isTerminalEvent(rec)) {
              eventTerminal = rec.type === 'session.error' || rec.type === 'error' || /failed|interrupted/.test(rec.type)
                ? { type: 'error', message: terminalError(rec) || 'session error' } : { type: 'done' };
              // A terminal after reconnect can follow missing tool/text events.
              // Repair those from durable history before closing the app stream.
              if (!needsReconcile || !baselineIDs) terminal = eventTerminal;
              break;
            }
            const beforeProgress = progressSerial;
            translate(rec, tstate);
            const changed = wait.event(rec, { progress: progressSerial !== beforeProgress,
              openTools: hasOpenTools(tstate), retryDelay: retryWaitMs(rec.data) });
            phase = wait.phase;
            if (changed && phase === 'waiting') stage('waiting_next');
            if (rec.type === 'session.retry.scheduled') {
              retryDelay = retryWaitMs(rec.data);
              emit({ type: 'netretry', attempt: rec.data?.attempt || 1, waitMs: retryDelay });
              log.inf('oc', `retry sid=${sid} attempt=${rec.data?.attempt || 1} waitMs=${retryDelay} status=${Number(rec.data?.error?.status) || 'unknown'}`);
            }
            if (rec.type === 'session.step.ended') finalStep = ['stop', 'length', 'content-filter'].includes(finishReason(rec.data));
            // 1.19.x has session.next.step.* but no execution terminal.
            // Confirm that its agent loop is idle after the final model step;
            // a tool-calls step alone must never complete the app turn.
            if (caps.waitPath && !waitingForIdle && rec.type === 'session.step.ended' &&
                rec.data && finishReason(rec.data) && finishReason(rec.data) !== 'tool-calls') {
              waitingForIdle = true;
              const waitPath = caps.waitPath.replace(/\{[^}]+\}/, sid);
              const confirmIdle = async () => {
                const idleSignal = idleController.signal;
                const response = await ocRequest(port, password, 'POST', waitPath, null, Math.max(1, wait.remaining()), idleSignal);
                // Some 1.19.x builds expose /wait but return 503 because that
                // runtime service is absent. Its active snapshot still works.
                if (response.status === 503 && caps.activePath) {
                  const deadline = performance.now() + Math.min(15000, wait.remaining());
                  while (!phaseFinished && performance.now() < deadline && !idleSignal.aborted) {
                    const active = await ocRequest(port, password, 'GET', caps.activePath, null, 2000, idleSignal);
                    try {
                      const body = JSON.parse(active.body);
                      if (active.status === 200 && body.data && typeof body.data === 'object' && !Array.isArray(body.data) &&
                          !Object.prototype.hasOwnProperty.call(body.data, sid)) return { status: 204, body: '' };
                    } catch { /* invalid snapshot is not proof of idle */ }
                    await waitAbortable(200, idleSignal);
                  }
                }
                return response;
              };
              confirmIdle().catch(() => ({ status: 0, body: '' })).then((r) => {
                if (phaseFinished) return;
                stream.events.push({ type: r.status === 204 ? 'session.execution.succeeded' : 'session.execution.failed',
                  data: { sessionID: sid, message: `Konfirmasi idle OpenCode gagal: HTTP ${r.status} ${r.body.slice(0, 500)}` } });
                for (const wake of stream.waiters.splice(0)) wake();
              });
            }
          }
        } catch (err) { finishPhase(err); return; }
        if (terminal) {
          finishPhase();
          return;
        }
        if (eventTerminal) {
          void probe();
          armSilence();
          return;
        }
        if (stream.isClosed()) {
          if (reconnects >= 3) { finishPhase(new Error('stream event opencode putus (koneksi)')); return; }
          reconnectStream();
          consumed = 0;
          needsReconcile = true;
          void probe();
        }
        armSilence();
        if (!stream.waiters.includes(pump)) stream.waiters.push(pump);
      };
      pump();
    }).finally(() => {
      if (cancelPhase) cancelPhase(); // clear both phase timers on every exit
      cancelPhase = null;
    });

    // T-ML71: sesi sibuk (run zombie dari turn sebelumnya) menyembuhkan diri —
    // interrupt, tunggu, coba prompt LAGI; dulu satu-satunya obat adalah reset
    // server agent dari UI. `sendPrompt` melempar 'sesi-sibuk' agar loop retry
    // luar menangani respawn bila interrupt pun gagal.
    const sendPrompt = async (text) => {
      for (let i = 0; i < 2; i++) {
        if (signal && signal.aborted) throw new Error('dibatalkan');
        // Some APIs separate durable admission from starting the agent loop.
        // Request execution explicitly when the discovered schema supports it.
        const payload = { ...(caps.promptEnvelope ? { prompt: { text } } : { text }),
          ...(caps.promptResume ? { resume: true } : {}) };
        stage('prompt_send');
        // Once submitted, a lost acknowledgement or event stream cannot prove
        // that tools did not run. Reconnect and reconcile this session instead
        // of replaying the prompt in a replacement session.
        promptSubmitted = true;
        submission = 'pending';
        const pr = await ocRequest(port, password, 'POST', `/api/session/${sid}/prompt`, payload, 30000, ackController.signal);
        if (ackFinished) return;
        if (signal && signal.aborted) throw new Error('dibatalkan');
        if (pr.status === 200 || pr.status === 201) {
          submission = 'accepted';
          trace?.mark('prompt_ack', { status: pr.status });
          if (!outputStarted) stage('waiting');
          log.dbg('oc', `prompt terkirim sid=${sid}, status=${pr.status} envelope=${!!caps.promptEnvelope}${i ? ' (setelah self-heal)' : ''}`);
          return;
        }
        if (pr.status === 0 || pr.status >= 500 || outputStarted || runEvidence) {
          submission = 'ambiguous';
          trace?.mark('prompt_ambiguous', { status: pr.status });
          return;
        }
        if (i === 0 && isBusyRejection(pr.status, pr.body)) {
          log.wrn('oc', `prompt ditolak: sesi sibuk (HTTP ${pr.status}) — interrupt zombie lalu coba lagi`);
          await interruptSession(port, password, sid);
          continue;
        }
        submission = 'rejected';
        throw new Error(`prompt ditolak: HTTP ${pr.status}`);
      }
      throw new Error('prompt ditolak: sesi tetap sibuk setelah interrupt');
    };

    try {
      await stream.ready;
      if (signal?.aborted) throw new Error('dibatalkan');
      const phaseTask = runPhase();
      ackTask = sendPrompt(prompt).catch((error) => { if (!ackFinished) cancelPhase?.(error); });
      await phaseTask;

      // T-ML71: fase berakhir TANPA terminal event = run macet (silence/timeout
      // fase) ATAU run masih dieksekusi di server OpenCode (zombie). Dulu bridge
      // memalsukan {type:'done'} — turn "selesai bersih" dengan teks setengah
      // jadi, atau diam total saat belum ada output; user harus reset server
      // manual. Sekarang: interrupt zombie, buang sesi setengah jalan, dan
      // laporkan error TERLIHAT (app menawarkan Lanjutkan bila ada pekerjaan
      // yang sudah tersimpan) — stuck tidak lagi butuh campur tangan manusia.
      // RECONNECT menyelamatkan: bila fase memang sudah menghasilkan
      // terminal (event datang SETELAH silence resolve — bukti test F:
      // step.ended + execution.succeeded tiba saat interrupt jalan),
      // tunggu sebentar event yang masih di aliran SSE (reconnect sudah
      // dipasang) sebelum menyatakan macet.
      if (!terminal && reconnects === 0) {
        for (let i = 0; i < 12 && !terminal; i++) {
          await waitAbortable(250, signal);
          while (consumed < stream.events.length && !terminal) {
            const rec = stream.events[consumed++];
            if (isTerminalEvent(rec)) {
              terminal = rec.type === 'session.error' || rec.type === 'error' || /failed|interrupted/.test(rec.type)
                ? { type: 'error', message: terminalError(rec) || 'session error' }
                : { type: 'done' };
            } else if (!(rec.type && rec.type.startsWith('session.compaction.'))) {
              translate(rec, tstate);
            }
          }
          if (terminal) break;
        }
      }
      if (!terminal) {
        await interruptSession(port, password, sid, 'watchdog_budget_exhausted');
        st.sid = ''; // sesi setengah jalan tidak dipercaya → turn berikutnya sesi baru
        writeState(probeDir, st);
        // T-ML71: error di-EMIT (bukan throw) agar app menerima error + done
        // dalam satu stream yang rapi — throw hanya disurface server.js dan
        // membuang `added`; dengan emit, keluaran sebagian yang sudah
        // ter-persist lewat event message/toolresult tetap hidup (tombol
        // Lanjutkan), dan kasus tanpa keluaran pun berakhir tertib.
        const produced = added.some((m) => m.role === 'assistant');
        emit({
          type: 'error',
          message: produced
            ? 'run OpenCode berhenti di tengah (tidak ada event terminal) — tekan Lanjutkan untuk meneruskan'
            : 'run OpenCode macet tanpa keluaran (tidak ada terminal event) — sesi direset, coba lagi',
        });
        emit({ type: 'done' });
        return added;
      }
    } finally {
      ackFinished = true;
      ackController.abort();
      await ackTask;
      signal?.removeEventListener('abort', cancelAck);
      trace?.mark('submission_end', { submission });
      cancelPhase = null;
      signal && signal.removeEventListener('abort', onAbort);
      // Tutup SSE yang TERAKHIR dipakai (reconnect mengganti stream).
      (usedStream || stream).close();
    }

    if (signal?.aborted) throw new Error('dibatalkan');
    if (terminal && terminal.type === 'error') {
      // Sesi yang mengalami error mid-run tidak dipercaya — turn berikutnya
      // pakai sesi baru (run zombie bisa masih hidup di dalamnya).
      st.sid = '';
      // Bukan return added — server menghitung added hanya saat sukses; error
      // sudah disurface ke app lewat event.
      throw new Error(terminal.message);
    }
    emit({ type: 'done' });

    // State sesi maju hanya setelah sukses.
    const seen = messages.length + added.length;
    const combined = messages.concat(added);
    writeState(probeDir, { sid, seen, prefix: hashPrefix(combined, seen), gen: st.gen, engineVersion: entry.version, workflow: STOCK_WORKFLOW });
    return added;
  };

  for (let attempt = 1; ; attempt++) {
    try {
      return await runAttempt(attempt);
    } catch (e) {
      sessionReason = 'previous_attempt_failed';
      log.err('oc', 'run gagal — serve dibuang agar respawn bersih:', e.message);
      await killServe(signal?.aborted ? 'caller_abort' : 'run_error');
      // Sesi yang setengah jalan tidak dipercaya → buang sid agar sesi baru.
      if (st.sid) { st.sid = ''; }
      writeState(probeDir, st);
      if (e.code !== 'OC_SELECTION_FAILED' && !promptSubmitted && !outputStarted && attempt <= RETRY_MAX && !(signal && signal.aborted) && isRetryableError(e.message)) {
        log.inf('oc', `error retryable — ulang otomatis ${attempt}/${RETRY_MAX} setelah ${Math.round(RETRY_DELAY_MS / 1000)}s`);
        await waitAbortable(RETRY_DELAY_MS, signal);
        if (signal && signal.aborted) throw new Error('dibatalkan');
        continue;
      }
      throw e;
    }
  }
}

module.exports = {
  prewarmEngine,
  engineHealth,
  runOcChat,
  ocBundleAvailable,
  parseDualConfig,
  killServe,
  _internals: { canonicalMsg, hashPrefix, promptFor, writeOpencodeConfig, sanitizeModelSettings, validateEngineModelSettings, validateProviderEngine, isRetryableError, translate, newAcc, isTerminalEvent, terminalError, isBusyRejection, interruptSession, SILENCE_MS, TOOL_SILENCE_MS, FIRST_EVENT_MS, silenceBudget, runPhaseFor, retryWaitMs, hasOpenTools, reconcileMessages, openEventStream, detectCaps, engineResponds, engineStorageEnv, OC_KNOWN_VERSIONS },
};
