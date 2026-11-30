'use strict';
// T-ML71 E2E: runOcChat melawan mock `opencode serve` — memverifikasi flow
// lengkap prompt >> thinking >> tool call >> hasil TANPA reset server manual:
//   A. flow normal: prompt → reasoning delta → text delta → tool → toolend →
//      step.ended → execution.succeeded → event app kontrak (done di akhir)
//   B. sesi sibuk: prompt pertama ditolak 409 → interrupt otomatis →
//      prompt kedua sukses (self-heal, tanpa reset server)
//   C. run macet: OpenCode berhenti mengirim event tanpa terminal → bridge
//      membatalkan zombie + memancarkan error TERLIHAT (bukan done palsu)
const { test, describe } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function mockServe(handlers) {
  const state = { events: [], listeners: new Set(), sid: null, interrupted: 0 };
  const srv = http.createServer((req, res) => {
    // SSE HARUS di-attach sinkron di level request, BUKAN di dalam
    // `req.on('end')`: untuk GET tanpa body, 'end' (dan 'close'
    // IncomingMessage) menyala segera setelah header diparse, sehingga
    // listener yang didaftarkan di situ langsung terhapus → event tidak
    // pernah sampai ke bridge → watchdog silence salah menyala.
    if (req.url === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': hi\n\n');
      state.listeners.add(res);
      res.on('close', () => state.listeners.delete(res));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url;
      if (url === '/openapi.json') {
        // Default (2.4.2): endpoint /agent ADA → caps penuh. Test yang
        // mensimulasikan 1.19.6 mengganti listener ini (lihat test I).
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ openapi: '3.0.0', info: { version: '2.4.2' }, paths: { '/api/session/{id}/agent': {} } }));
        return;
      }
      if (url === '/api/config') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      if (url === '/api/session' && req.method === 'POST') {
        state.sid = 'ses_mock' + crypto.randomBytes(4).toString('hex');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { id: state.sid } }));
        return;
      }
      const m = url.match(/^\/api\/session\/[^/]+\/(prompt|interrupt|model|agent)$/);
      if (m) {
        if (m[1] === 'interrupt') { state.interrupted++; res.writeHead(200); res.end(); return; }
        if (m[1] === 'model') { state.models = (state.models || 0) + 1; res.writeHead(204); res.end(); return; }
        if (m[1] === 'agent') { state.agents = (state.agents || 0) + 1; res.writeHead(204); res.end(); return; }
        handlers(JSON.parse(body || '{}'), state, res);
        return;
      }
      res.writeHead(404); res.end();
    });
  });
  const emit = (rec) => {
    state.events.push(rec);
    const frame = `data: ${JSON.stringify(rec)}\n\n`;
    for (const r of state.listeners) r.write(frame);
  };
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, emit, state, port: srv.address().port })));
}

async function runChat(port, { messages, executor, version } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-e2e-'));
  // "biner opencode" palsu: proxy HTTP yang meneruskan semua request ke mock
  // serve di `port` (bridge spawn proses ini dan memakai port dari --port).
  const proxy = [
    'const http=require("http");',
    `const target={host:"127.0.0.1",port:${port}};`,
    'if (process.argv.includes("--version")) { console.log("opencode v' + (version || '2.4.2') + '"); process.exit(0); }',
    'const args=process.argv;const i=args.indexOf("--port");const listen=args[i+1];',
    'http.createServer((req,res)=>{',
    ' const r=http.request({...target,path:req.url,method:req.method,headers:req.headers},(p)=>{',
    '  res.writeHead(p.statusCode,p.headers);p.pipe(res);',
    '  p.on("close",()=>res.destroy());',
    ' });',
    ' req.pipe(r);r.on("error",()=>{try{res.writeHead(502);}catch{}res.end();});',
    '}).listen(Number(listen),"127.0.0.1");',
  ].join('');
  const bin = path.join(dir, 'fake-oc.js');
  fs.writeFileSync(bin, '#!/usr/bin/env node\n' + proxy);
  fs.chmodSync(bin, 0o755);
  process.env.SACHET_OC_BIN = bin; // lolos ocBundleAvailable + jadi child asli
  process.env.SACHET_OC_STATE_DIR = dir;
  process.env.SACHET_OC_SILENCE_MS = '700';
  process.env.SACHET_OC_TOOL_SILENCE_MS = '1200';
  delete require.cache[require.resolve('../oc-bridge')];
  const oc = require('../oc-bridge');
  const { runOcChat } = oc;
  const events = [];
  // Wrapper setia pada kontrak server.js: throw dari bridge (stuck, dsb.)
  // dikonversi menjadi event `error` + `done` yang terlihat di app.
  const emit = (e) => events.push(e);
  const added = await runOcChat({
    apiKey: 'k', providerId: 'ngodeai', model: 'm',
    executor,
    messages: messages || [{ role: 'user', content: 'kerjakan' }],
    emit,
    workdir: fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wd-')),
  }).catch((e) => { emit({ type: 'error', message: e.message || String(e) }); emit({ type: 'done' }); return []; });
  // Bersihkan child serve (proxy) agar test tidak menggantung event loop.
  await oc.killServe();
  return { events, added, dir };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('T-ML71 E2E flow', () => {
  test('A: flow normal — prompt→think→text→tool→toolend→message→done', async () => {
    const { srv, emit, state, port } = await mockServe((_, st, res) => {
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(60);
        emit({ type: 'session.reasoning.delta', data: { sessionID: sid, assistantMessageID: 'a1', delta: 'berpikir…' } });
        emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'a1', delta: 'mulai' } });
        emit({ type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', name: 'bash', input: { command: 'ls' } } });
        emit({ type: 'session.tool.succeeded', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', output: 'file.txt' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'mulai selesai', finish: 'tool-calls' } });
        emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'a2', delta: 'jawab akhir' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a2', text: 'jawab akhir', finish: 'stop' } });
        emit({ type: 'session.usage.updated', data: { sessionID: sid, tokens: { input: 10, output: 5 } } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      })();
    });
    const { events, added } = await runChat(port);
    srv.close();
    const types = events.map((e) => e.type);
    assert.deepStrictEqual(types, ['think', 'text', 'tool', 'toolend', 'message', 'toolresult', 'text', 'message', 'usage', 'done']);
    assert.strictEqual(added.filter((m) => m.role === 'assistant').length, 2);
    assert.ok(state.interrupted === 0, 'flow normal tidak perlu interrupt');
  });

  test('B: sesi sibuk → interrupt self-heal → prompt sukses (tanpa reset server)', async () => {
    let first = true;
    const { srv, emit, state, port } = await mockServe((_, st, res) => {
      if (first) {
        first = false;
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Session is busy' }));
        return;
      }
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'a1', delta: 'pulih sendiri' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'pulih sendiri', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      })();
    });
    const { events } = await runChat(port);
    srv.close();
    assert.strictEqual(state.interrupted, 1, 'interrupt zombie terkirim otomatis');
    assert.deepStrictEqual(events.map((e) => e.type), ['text', 'message', 'done']);
  });


  test('C: run macet (tool tanpa akhir, tanpa terminal) → interrupt + error terlihat', async () => {
    const { srv, emit, state, port } = await mockServe((_, st, res) => {
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        emit({ type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', name: 'bash', input: { command: 'apt-get install' } } });
        // TIDAK ADA toolend/step.ended/terminal — run menggantung selamanya
      })();
    });
    const { events } = await runChat(port);
    srv.close();
    assert.strictEqual(state.interrupted, 1, 'run zombie di-interrupt (bukan dibiarkan hidup)');
    const err = events.find((e) => e.type === 'error');
    assert.ok(err, 'error TERLIHAT ke app (bukan done palsu)');
    assert.match(err.message, /macet|berhenti di tengah/);
    assert.ok(events[events.length - 1].type === 'done', 'stream tetap ditutup rapi');
  });

  test('D: dual-model — rencana orchestrator pakai tool → run natural → switch executor → eksekusi tanpa interrupt', async () => {
    let phase = 0; // 0 = fase orchestrator, 1 = fase executor
    const { srv, emit, state, port } = await mockServe((body, st, res) => {
      const isExec = phase === 1;
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        if (!isExec) {
          phase = 1;
          // Orchestrator: berpikir + rencana memakai tool (baca konteks).
          emit({ type: 'session.reasoning.delta', data: { sessionID: sid, assistantMessageID: 'a1', delta: 'analisis…' } });
          emit({ type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', name: 'read_file', input: { path: 'a.js' } } });
          emit({ type: 'session.tool.succeeded', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', output: 'isi' } });
          emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'rencana siap', finish: 'tool-calls' } });
          emit({ type: 'session.execution.succeeded', data: { sessionID: sid } }); // run natural
        } else {
          // Executor: menjalankan seluruh rencana (tool + selesai).
          emit({ type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: 'a2', id: 't2', name: 'bash', input: { command: 'make' } } });
          emit({ type: 'session.tool.succeeded', data: { sessionID: sid, assistantMessageID: 'a2', id: 't2', output: 'ok' } });
          emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a2', text: 'rencana tuntas', finish: 'stop' } });
          emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
        }
      })();
    });
    const { events } = await runChat(port, { executor: 'm-exec' });
    srv.close();
    assert.strictEqual(state.interrupted, 0, 'run orchestrator TIDAK di-interrupt (selesai natural)');
    assert.strictEqual(state.models, 1, 'switch model ke executor tepat 1x setelah run selesai');
    assert.strictEqual(state.agents, 1, 'switch agent ke executor tepat 1x setelah run selesai (T-ML82)');
    assert.ok(events.some((e) => e.type === 'model' && e.role === 'executor'), 'event model/executor ter-emit');
    const types = events.map((e) => e.type);
    assert.deepStrictEqual(types, ['think', 'tool', 'toolend', 'message', 'toolresult', 'model', 'tool', 'toolend', 'message', 'toolresult', 'done']);
  });

  // Bukti lapangan 2026-11-28 (logcat-125957/-141913, engine v2.4.2): sesi
  // raksasa auto-compaction → compaction.ended → diam 60s+ (LLM lambat
  // menghasilkan token pertama) → salah "macet". Budget pasca-compaction
  // kini FIRST_EVENT_MS (default 240s) — compaction menyelamatkan run.
  test('E: diam pasca-compaction >SILENCE_MS TIDAK dinyatakan macet (budget FIRST_EVENT_MS)', async () => {
    const { srv, emit, state, port } = await mockServe((_, st, res) => {
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        emit({ type: 'session.compaction.started', data: { sessionID: sid } });
        emit({ type: 'session.compaction.ended', data: { sessionID: sid } });
        // Diam ~1,2s (melewati SILENCE_MS=700ms test) lalu jawaban — dengan
        // budget lama run salah macet; kini FIRST_EVENT_MS menyelamatkan.
        await sleep(1200);
        emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'a1', delta: 'jawaban pasca-compaction' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'jawaban pasca-compaction', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      })();
    });
    const { events } = await runChat(port);
    srv.close();
    assert.strictEqual(state.interrupted, 0, 'run TIDAK salah di-interrupt');
    assert.deepStrictEqual(events.map((e) => e.type), ['text', 'message', 'done'], 'jawaban utuh sampai done');
  });

  // Bukti lapangan v2.4.2 (logcat-133905): SSE putus tanpa data → dulu
  // "stream event opencode putus (koneksi)" menggagalkan run 2× berturut-
  // turut. Kini pump RECONNECT (maks 3) — run tetap hidup.
  test('F: SSE putus tanpa data → reconnect otomatis, run tetap selesai', async () => {
    const { srv, emit, state, port } = await mockServe((_, st, res) => {
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        // Putuskan SEMUA listener SSE (simulasi idle close v2.4.2). Event
        // dikirim SETELAH reconnect — jadwal: destroy t+40ms, kirim ulang
        // t+1000ms (reconnect biasanya terpasang saat silence timer 700ms
        // memicu putus-deteksi).
        for (const r of Array.from(st.listeners)) r.destroy();
        await sleep(960);
        // …lalu kirim event: reconnect sudah terbuka, event tetap sampai.
        emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'a1', delta: 'selamat pasca-reconnect' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'selamat pasca-reconnect', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      })();
    });
    const { events } = await runChat(port);
    srv.close();
    assert.deepStrictEqual(events.map((e) => e.type), ['text', 'message', 'done'], 'run pulih via reconnect, tidak gagal');
  });

  // (Audit rancu 2026-11-29, pola hang logcat 144758/151104): orchestrator
  // memakai tool (handoff tersimpan) lalu MACET tanpa terminal — dulu blok
  // stuck dilewati karena syarat `!handoffPending` → done PALSU. Kini error
  // terlihat + interrupt zombie.
  test('G: stuck ber-handoff (finish=tool-calls lalu diam) → error terlihat, BUKAN done palsu', async () => {
    const { srv, emit, state, port } = await mockServe((_, st, res) => {
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        emit({ type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', name: 'read', input: { path: 'a.js' } } });
        emit({ type: 'session.tool.succeeded', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', output: 'isi' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'rencana siap', finish: 'tool-calls' } });
        // TIDAK ADA terminal — orchestrator macet setelah rencana.
      })();
    });
    const { events } = await runChat(port, { executor: 'm-exec' });
    srv.close();
    assert.strictEqual(state.interrupted, 1, 'run zombie orchestrator di-interrupt');
    const err = events.find((e) => e.type === 'error');
    assert.ok(err, 'error TERLIHAT (dulu: done palsu, fase executor tak pernah jalan)');
    assert.match(err.message, /macet|berhenti di tengah/);
    assert.strictEqual(state.models || 0, 0, 'switch executor TIDAK dijalankan saat run macet');
    assert.ok(events[events.length - 1].type === 'done', 'stream tetap ditutup rapi');
  });

  // (Audit rancu 2026-11-29) Switch model ke executor GAGAL → run dilanjutkan
  // orchestrator; prompt fase eksekusi harus NETRAL (bukan "kamu EXECUTOR"
  // yang bertolak belakang dengan peran orchestrator di riwayat sesi).
  test('H: switch executor gagal → fase eksekusi jalan dengan prompt NETRAL (bukan prompt executor)', async () => {
    const seenPrompts = [];
    let phase = 0;
    let failModel = true; // endpoint /model selalu 500 → switch gagal
    const { srv, emit, state, port } = await mockServe((body, st, res) => {
      const isExec = phase === 1;
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        if (!isExec) {
          phase = 1;
          seenPrompts.push(body.text || '');
          emit({ type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', name: 'read', input: {} } });
          emit({ type: 'session.tool.succeeded', data: { sessionID: sid, assistantMessageID: 'a1', id: 't1', output: 'isi' } });
          emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'rencana siap', finish: 'tool-calls' } });
          emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
        } else {
          seenPrompts.push(body.text || '');
          emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'a2', delta: 'tuntas' } });
          emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a2', text: 'tuntas', finish: 'stop' } });
          emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
        }
      })();
    });
    // Sisipkan penanganan /model 500 di depan listener asli server.
    const listeners = srv.listeners('request').slice();
    srv.removeAllListeners('request');
    srv.on('request', (req, res) => {
      if (failModel && req.method === 'POST' && req.url.match(/\/api\/session\/[^/]+\/model$/)) {
        res.writeHead(500); res.end('boom'); return;
      }
      for (const l of listeners) l(req, res);
    });
    const { events } = await runChat(port, { executor: 'm-exec' });
    srv.close();
    assert.strictEqual(events.filter((e) => e.type === 'model').length, 0, 'tanpa event model/executor (switch gagal)');
    assert.ok(seenPrompts.length >= 2, 'fase eksekusi tetap berjalan (degradasi, bukan gagal)');
    const execPrompt = seenPrompts[seenPrompts.length - 1];
    assert.ok(!execPrompt.includes('EXECUTOR'), 'prompt fase eksekusi NETRAL saat orchestrator yang jalan');
    assert.ok(!events.some((e) => e.type === 'error'), 'degradasi bukan kegagalan run');
    assert.deepStrictEqual(events[events.length - 1].type, 'done');
  });

  // (owner order 2026-11-29) Fallback biner 1.19.6: /openapi.json TANPA
  // endpoint /agent → bridge TIDAK memakai agent harness; dual-model
  // degradasi ke executor tunggal (switch model saja, tanpa fase orchestrator
  // yang akan menunggu instruksi selamanya).
  test('I: engine 1.19.6 (tanpa /agent) → dual-model degradasi ke executor tunggal', async () => {
    const seenPrompts = [];
    const { srv, emit, state, port } = await mockServe((body, st, res) => {
      res.writeHead(200); res.end();
      (async () => {
        const sid = st.sid;
        await sleep(40);
        seenPrompts.push(body.text || '');
        emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'a1', delta: 'satu peran' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'satu peran', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      })();
    });
    // 1.19.6: openapi tanpa /agent → caps.sessionAgent=false.
    const listeners = srv.listeners('request').slice();
    srv.removeAllListeners('request');
    srv.on('request', (req, res) => {
      if (req.url === '/openapi.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ openapi: '3.0.0', info: { version: '1.19.6' }, paths: {} }));
        return;
      }
      for (const l of listeners) l(req, res);
    });
    const { events } = await runChat(port, { executor: 'm-exec', version: '1.19.6' });
    srv.close();
    assert.strictEqual(state.agents || 0, 0, 'endpoint /agent TIDAK dipanggil pada 1.19.6');
    assert.strictEqual(state.models, 1, 'switch model ke executor tetap 1x (tanpa fase orchestrator)');
    assert.ok(events.some((e) => e.type === 'model' && e.role === 'executor'), 'event model/executor ter-emit');
    assert.strictEqual(seenPrompts.length, 1, 'HANYA satu prompt (tanpa re-prompt fase eksekusi)');
    assert.ok(!events.some((e) => e.type === 'error'), 'degradasi bukan kegagalan');
    assert.deepStrictEqual(events.map((e) => e.type), ['model', 'text', 'message', 'done']);
  });
});
