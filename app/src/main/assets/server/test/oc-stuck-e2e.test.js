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

function mockServe(handlers, { schema, waitUnavailable = false, onWait, onSwitch, onSchema, onActive, onMessages, onEvents } = {}) {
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
      state.subscriptions = (state.subscriptions || 0) + 1;
      onEvents?.(res, state);
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url;
      if (url === '/api/session/active') {
        if (onActive) { onActive(req, res, state); return; }
        res.writeHead(200); res.end('{"data":{}}'); return;
      }
      if (req.method === 'GET' && /^\/api\/session\/[^/]+\/message\?/.test(url) && onMessages) {
        onMessages(new URL(url, 'http://localhost').searchParams, res, state); return;
      }
      if (url === '/openapi.json') {
        state.schemaRequests = (state.schemaRequests || 0) + 1;
        if (onSchema) { onSchema(req, res); return; }
        // Default mock advertises POST /agent. Capability does not depend on version.
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(schema || { openapi: '3.0.0', info: { version: '2.4.2' }, paths: { '/api/session/{id}/agent': { post: {} } } }));
        return;
      }
      if (url === '/api/config') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      if (url === '/api/session' && req.method === 'POST') {
        state.sessions = (state.sessions || 0) + 1;
        state.sid = 'ses_mock' + crypto.randomBytes(4).toString('hex');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { id: state.sid } }));
        return;
      }
      const m = url.match(/^\/api\/session\/[^/]+\/(prompt|interrupt|model|agent|wait)$/);
      if (m) {
        state.requestSid = url.split('/')[3];
        if (m[1] === 'wait') {
          state.waits = (state.waits || 0) + 1;
          if (onWait) { onWait(req, res); return; }
          res.writeHead(waitUnavailable ? 503 : 204); res.end(); return;
        }
        if (m[1] === 'interrupt') { state.interrupted++; res.writeHead(200); res.end(); return; }
        if (onSwitch && ['model', 'agent'].includes(m[1])) { onSwitch(m[1], JSON.parse(body), res); return; }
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

async function runChat(port, { messages, executor, agent, version, exercise, forcePortCollision = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-e2e-'));
  // "biner opencode" palsu: proxy HTTP yang meneruskan semua request ke mock
  // serve di `port` (bridge spawn proses ini dan memakai port dari --port).
  const proxy = [
    'const http=require("http");',
    `const target={host:"127.0.0.1",port:${port}};`,
    'if (process.argv.includes("--version")) { require("fs").appendFileSync(require("path").join(process.env.SACHET_OC_STATE_DIR,"versions.txt"),"probe\\n"); console.log("opencode v' + (version || '2.4.2') + '"); process.exit(0); }',
    'const fs=require("fs"),path=require("path");const cfg=process.env.XDG_CONFIG_HOME;fs.appendFileSync(path.join(process.env.SACHET_OC_STATE_DIR,"boots.jsonl"),fs.readFileSync(path.join(cfg,"opencode","opencode.json"),"utf8").replace(/\\n/g,"")+"\\n");',
    'const args=process.argv;const i=args.indexOf("--port");const listen=args[i+1];',
    ...(forcePortCollision ? [
      'const collision=path.join(process.env.SACHET_OC_STATE_DIR,"port-collision-once");',
      'if(!fs.existsSync(collision)){fs.writeFileSync(collision,"1");console.error("Error: listen EADDRINUSE: address already in use 127.0.0.1:"+listen);process.exit(1);}',
    ] : []),
    'http.createServer((req,res)=>{',
    ' const r=http.request({...target,path:req.url,method:req.method,headers:req.headers},(p)=>{',
    '  res.writeHead(p.statusCode,p.headers);p.pipe(res);',
    '  p.on("close",()=>res.destroy());',
    ' });',
    ' res.on("close",()=>r.destroy());',
    ' req.pipe(r);r.on("error",()=>{try{res.writeHead(502);}catch{}res.end();});',
    '}).listen(Number(listen),"127.0.0.1");',
  ].join('');
  const bin = path.join(dir, 'fake-oc.js');
  fs.writeFileSync(bin, `#!${process.execPath}\n` + proxy);
  fs.chmodSync(bin, 0o755);
  process.env.SACHET_OC_BIN = bin; // lolos ocBundleAvailable + jadi child asli
  process.env.SACHET_OC_STATE_DIR = dir;
  process.env.SACHET_OC_SILENCE_MS = '700';
  process.env.SACHET_OC_TOOL_SILENCE_MS = '1200';
  process.env.SACHET_OC_FIRST_EVENT_MS = '1800';
  delete require.cache[require.resolve('../oc-bridge')];
  const oc = require('../oc-bridge');
  const { runOcChat } = oc;
  if (exercise) {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wd-'));
    const run = (overrides = {}) => runOcChat({
      apiKey: 'k', providerId: 'ngodeai', model: 'm', workdir,
      messages: [{ role: 'user', content: 'halo' }], emit: () => {}, ...overrides,
    });
    const prewarm = (overrides = {}) => oc.prewarmEngine({
      apiKey: 'k', providerId: 'ngodeai', model: 'm', workdir, ...overrides,
    });
    const switchVersion = async (nextVersion) => {
      await oc.killServe();
      fs.writeFileSync(bin, fs.readFileSync(bin, 'utf8').replace(/opencode v\d+\.\d+\.\d+/, `opencode v${nextVersion}`));
    };
    try { return await exercise({ run, prewarm, health: oc.engineHealth, dir, workdir, switchVersion }); }
    finally { await oc.killServe(); }
  }
  const events = [];
  // Wrapper setia pada kontrak server.js: throw dari bridge (stuck, dsb.)
  // dikonversi menjadi event `error` + `done` yang terlihat di app.
  const emit = (e) => events.push(e);
  const added = await runOcChat({
    apiKey: 'k', providerId: 'ngodeai', model: 'm',
    executor, agent,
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
  for (const status of [409, 502]) test(`output survives conflicting HTTP ${status} acknowledgement without resubmission`, async () => {
    let prompts = 0;
    const { srv, port, emit, state } = await mockServe((body, st, res) => {
      prompts++;
      emit({ type: 'session.text.delta', data: { sessionID: st.sid, assistantMessageID: 'answer', delta: 'preserved' } });
      setTimeout(() => { res.writeHead(status); res.end('Session is busy'); }, 50);
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } }), 100);
    });
    try {
      const { events } = await runChat(port);
      assert.ok(events.some((event) => event.type === 'text' && event.delta === 'preserved'));
      assert.ok(!events.some((event) => event.type === 'error'));
      assert.strictEqual(prompts, 1);
      assert.strictEqual(state.interrupted, 0);
    } finally { srv.close(); }
  });

  test('partial acknowledgement body closes while the same run still produces its terminal', async () => {
    let prompts = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      prompts++;
      res.writeHead(200, { 'content-length': '100', 'content-type': 'application/json' });
      res.write('{');
      setTimeout(() => res.destroy(), 40);
      setTimeout(() => {
        emit({ type: 'session.text.delta', data: { sessionID: st.sid, assistantMessageID: 'answer', delta: 'recovered' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 100);
    });
    try {
      const { events } = await runChat(port);
      assert.ok(events.some((event) => event.type === 'text'));
      assert.ok(!events.some((event) => event.type === 'error'));
      assert.strictEqual(prompts, 1);
    } finally { srv.close(); }
  });

  test('queue timeout/cancellation never submits later or interrupts the active turn', async () => {
    let admit;
    const admitted = new Promise((resolve) => { admit = resolve; });
    let finishActive;
    let prompts = 0;
    const { srv, port, emit, state } = await mockServe((body, st, res) => {
      prompts++;
      res.end();
      const finish = () => emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      if (prompts === 1) { finishActive = finish; admit(); } else finish();
    });
    const previous = process.env.SACHET_OC_QUEUE_WAIT_MS;
    process.env.SACHET_OC_QUEUE_WAIT_MS = '100';
    try {
      await runChat(port, { exercise: async ({ run, health }) => {
        const active = run({ conversationId: 'active' });
        await admitted;
        const expired = run({ conversationId: 'expired' });
        const controller = new AbortController();
        const cancelled = run({ conversationId: 'cancelled', signal: controller.signal });
        controller.abort();
        await assert.rejects(cancelled, /dibatalkan/);
        await assert.rejects(expired, /Antrean/);
        assert.strictEqual(prompts, 1);
        assert.strictEqual(state.interrupted, 0);
        assert.strictEqual((await health()).pendingRuns, 1);
        const next = run({ conversationId: 'next' });
        finishActive();
        await active;
        await next;
        assert.strictEqual(prompts, 2);
        assert.strictEqual((await health()).pendingRuns, 0);
      } });
    } finally {
      if (previous === undefined) delete process.env.SACHET_OC_QUEUE_WAIT_MS; else process.env.SACHET_OC_QUEUE_WAIT_MS = previous;
      srv.close();
    }
  });

  test('tool completion permits follow-up output beyond generation silence', async () => {
    const { srv, port, emit } = await mockServe((body, st, res) => {
      res.end();
      emit({ type: 'session.tool.called', data: { sessionID: st.sid, assistantMessageID: 'tool', id: 't', name: 'bash', input: {} } });
      emit({ type: 'session.tool.success', data: { sessionID: st.sid, assistantMessageID: 'tool', id: 't', output: 'ok' } });
      emit({ type: 'session.step.started', data: { sessionID: st.sid } });
      setTimeout(() => {
        emit({ type: 'session.text.delta', data: { sessionID: st.sid, assistantMessageID: 'final', delta: 'after tool' } });
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'final', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 1000);
    });
    try {
      const { events } = await runChat(port);
      assert.ok(events.some((event) => event.type === 'text'));
      assert.ok(!events.some((event) => event.type === 'error'));
    } finally { srv.close(); }
  });

  test('metadata traffic and active health cannot renew the first-output deadline', async () => {
    let interval;
    let prompts = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      prompts++;
      res.end();
      interval = setInterval(() => emit({ type: 'session.audit.metadata', data: { sessionID: st.sid } }), 50);
    }, { schema: { paths: { '/api/session/active': { get: {} } } }, onActive: (req, res, st) => res.end(JSON.stringify({ data: { [st.sid]: {} } })) });
    try {
      const { events } = await runChat(port);
      assert.ok(events.some((event) => event.type === 'error'));
      assert.strictEqual(prompts, 1);
    } finally { clearInterval(interval); srv.close(); }
  });

  test('text is forwarded while prompt acknowledgement is held, terminal settles pending HTTP', async () => {
    let ack;
    let prompts = 0;
    const { srv, port, emit, state } = await mockServe((body, st, res) => {
      prompts++;
      ack = res;
      emit({ type: 'session.text.delta', data: { sessionID: st.sid, assistantMessageID: 'a', delta: 'early' } });
    });
    try {
      await runChat(port, { exercise: async ({ run }) => {
        let observed;
        const text = new Promise((resolve) => { observed = resolve; });
        const events = [];
        const job = run({ emit: (event) => { events.push(event); if (event.type === 'text') observed(); } });
        let timer;
        try {
          await Promise.race([text, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('text blocked by ack')), 3000); })]);
          assert.ok(!ack.writableEnded);
          emit({ type: 'session.step.ended', data: { sessionID: state.sid, assistantMessageID: 'a', finishReason: 'stop' } });
          emit({ type: 'session.execution.succeeded', data: { sessionID: state.sid } });
          await job;
          assert.strictEqual(events.at(-1).type, 'done');
          assert.strictEqual(events.filter((e) => e.type === 'text').length, 1);
          assert.strictEqual(prompts, 1);
          assert.strictEqual(state.sessions, 1);
        } finally { clearTimeout(timer); ack?.destroy(); await job.catch(() => {}); }
      } });
    } finally { srv.close(); }
  });

  test('lost acknowledgement before output monitors the same session without replay', async () => {
    let prompts = 0;
    const { srv, port, emit, state } = await mockServe((body, st, res) => {
      prompts++;
      res.destroy();
      setTimeout(() => {
        emit({ type: 'session.text.delta', data: { sessionID: st.sid, assistantMessageID: 'a', delta: 'recovered' } });
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'a', finishReason: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 80);
    });
    try {
      const { events, added } = await runChat(port);
      assert.ok(events.some((e) => e.type === 'text' && e.delta === 'recovered'));
      assert.ok(!events.some((e) => e.type === 'error'));
      assert.strictEqual(added[0].content, 'recovered');
      assert.strictEqual(prompts, 1);
      assert.strictEqual(state.sessions, 1);
    } finally { srv.close(); }
  });

  test('wall-clock jumps do not expire engine startup or generation budgets', async () => {
    const { srv, port, emit } = await mockServe((body, st, res) => {
      res.end();
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: st.requestSid } }), 40);
    });
    const clock = Date.now;
    let jumps = 0;
    Date.now = () => clock() + (++jumps * 3_600_000);
    try {
      await runChat(port, { exercise: async ({ run }) => { await run(); } });
    } finally { Date.now = clock; srv.close(); }
  });

  test('health and concurrent prewarm/chat share startup; warm reuse and installation invalidation', async () => {
    let prompts = 0;
    const { srv, port, emit, state } = await mockServe((body, st, res) => {
      prompts++;
      res.end();
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: st.requestSid } }), 30);
    });
    try {
      await runChat(port, { exercise: async ({ run, prewarm, health, dir, switchVersion }) => {
        const count = (file) => fs.existsSync(path.join(dir, file))
          ? fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').length : 0;
        assert.equal((await health()).live, false);
        assert.equal(count('boots.jsonl'), 0, 'health never starts a disposable serve');
        const warming = prewarm();
        const chat = run();
        await Promise.all([warming, chat, health()]);
        assert.equal(prompts, 1, 'prewarm sends no prompt');
        assert.equal(state.sessions, 1, 'prewarm creates no session');
        assert.equal(count('boots.jsonl'), 1);
        assert.equal(count('versions.txt'), 1);
        assert.equal(state.schemaRequests, 1);
        assert.equal((await health()).live, true);
        await prewarm();
        await run({ model: 'different-model' });
        assert.equal(count('boots.jsonl'), 2, 'configuration change restarts the single serve');
        assert.equal(state.schemaRequests, 1, 'successful capabilities cached by installation');
        await switchVersion('1.19.6');
        await prewarm();
        assert.equal(count('versions.txt'), 2, 'installation change invalidates version');
        assert.equal(state.schemaRequests, 2, 'installation change invalidates capabilities');
        assert.equal(prompts, 2);
      } });
    } finally { srv.close(); }
  });

  test('Stop during prewarm discovery cleans startup and the next chat succeeds', async () => {
    let discovery;
    const entered = new Promise((resolve) => { discovery = resolve; });
    let schemas = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      res.end();
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: st.requestSid } }), 30);
    }, { onSchema: (req, res) => {
      schemas++;
      if (schemas === 1) { discovery(); return; }
      res.end(JSON.stringify({ paths: { '/api/session/{id}/agent': { post: {} } } }));
    } });
    try {
      await runChat(port, { exercise: async ({ prewarm, run, dir }) => {
        const controller = new AbortController();
        const warming = prewarm({ signal: controller.signal });
        await entered;
        controller.abort();
        await assert.rejects(warming, /dibatalkan/);
        await run();
        assert.equal(fs.readFileSync(path.join(dir, 'boots.jsonl'), 'utf8').trim().split('\n').length, 2);
        assert.equal(schemas, 2, 'aborted discovery is never cached');
      } });
    } finally { srv.close(); }
  });

  test('idle release stops the process; next warmup reuses only installation metadata', async () => {
    const previous = process.env.SACHET_OC_IDLE_MS;
    process.env.SACHET_OC_IDLE_MS = '80';
    const { srv, port, state } = await mockServe(() => assert.fail('prewarm must not prompt'));
    try {
      await runChat(port, { exercise: async ({ prewarm, health, dir }) => {
        await prewarm();
        assert.equal((await health()).live, true);
        const deadline = Date.now() + 3000;
        while ((await health()).live && Date.now() < deadline) await sleep(20);
        assert.equal((await health()).live, false);
        await prewarm();
        assert.equal(state.sessions || 0, 0);
        assert.equal(fs.readFileSync(path.join(dir, 'boots.jsonl'), 'utf8').trim().split('\n').length, 2);
        assert.equal(fs.readFileSync(path.join(dir, 'versions.txt'), 'utf8').trim().split('\n').length, 1);
        assert.equal(state.schemaRequests, 1);
      } });
    } finally {
      if (previous === undefined) delete process.env.SACHET_OC_IDLE_MS;
      else process.env.SACHET_OC_IDLE_MS = previous;
      srv.close();
    }
  });

  test('first output is timed at event arrival even before a delayed prompt acknowledgement', async () => {
    const marks = [];
    const { srv, port, emit } = await mockServe((body, st, res) => {
      setTimeout(() => emit({ type: 'session.text.delta', data: {
        sessionID: st.requestSid, assistantMessageID: 'early', delta: 'early output',
      } }), 40);
      setTimeout(() => {
        res.end();
        emit({ type: 'session.step.ended', data: { sessionID: st.requestSid,
          assistantMessageID: 'early', text: 'early output', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.requestSid } });
      }, 160);
    });
    const seen = new Set();
    const trace = { mark: (stage) => marks.push(stage), first: (stage) => {
      if (!seen.has(stage)) { seen.add(stage); marks.push(stage); }
    } };
    try {
      await runChat(port, { exercise: async ({ run }) => { await run({ trace }); } });
      assert.ok(marks.indexOf('first_text') > marks.indexOf('prompt_send'));
      assert.ok(marks.indexOf('first_text') < marks.indexOf('prompt_ack'));
      assert.equal(marks.filter((stage) => stage === 'first_text').length, 1);
    } finally { srv.close(); }
  });

  test('upstream receives sampling for both models; fork rejects it before prompts and supports defaults', async () => {
    let prompts = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      prompts++;
      res.writeHead(200); res.end();
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: st.requestSid } }), 30);
    });
    try {
      for (const version of ['2.4.2', '1.19.6']) {
        await runChat(port, { version, exercise: async ({ run, dir }) => {
          const options = { temperature: 0.7, top_p: 0.85, max_tokens: 2048 };
          if (version === '1.19.6') {
            const before = prompts;
            await assert.rejects(run({ agent: 'plan', executor: 'build-model', options }), /1\.19\.6: opsi .*belum didukung/);
            assert.equal(prompts, before);
          }
          await run({ agent: 'plan', executor: 'build-model', options: version === '1.19.6' ? {} : options });
          const boots = fs.readFileSync(path.join(dir, 'boots.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
          for (const model of Object.values(boots[0].provider.sachet.models))
            assert.deepEqual(model.options, version === '1.19.6' ? undefined : options);
        } });
      }
    } finally { srv.close(); }
  });

  test('unsupported and mismatched engine versions are rejected before sending a prompt', async () => {
    let prompts = 0;
    const { srv, port } = await mockServe((body, st, res) => { prompts++; res.end(); });
    const previous = process.env.SACHET_OC_VERSION;
    try {
      delete process.env.SACHET_OC_VERSION;
      const unsupported = await runChat(port, { version: '2.2.0' });
      assert.ok(unsupported.events.some((e) => e.type === 'error' && /tidak didukung: 2\.2\.0/.test(e.message)));
      process.env.SACHET_OC_VERSION = '2.4.2';
      const mismatched = await runChat(port, { version: '1.19.6' });
      assert.ok(mismatched.events.some((e) => e.type === 'error' && /diminta 2\.4\.2, terdeteksi 1\.19\.6/.test(e.message)));
      assert.equal(prompts, 0);
    } finally {
      if (previous === undefined) delete process.env.SACHET_OC_VERSION;
      else process.env.SACHET_OC_VERSION = previous;
      srv.close();
    }
  });

  test('stock configuration does not restart or inject agents after capability detection', async () => {
    const { srv, port, emit } = await mockServe((body, st, res) => {
      res.writeHead(200); res.end();
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } }), 40);
    });
    try {
      await runChat(port, { version: '1.19.6', exercise: async ({ run, dir }) => {
        await run();
        const boots = fs.readFileSync(path.join(dir, 'boots.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(boots.length, 1);
        assert.equal(boots[0].agent, undefined);
        assert.equal(boots[0].experimental, undefined);
        assert.equal(boots[0].permission, undefined);
      } });
    } finally { srv.close(); }
  });

  test('global plugin events do not shorten the first generation budget', async () => {
    const { srv, port, emit } = await mockServe((body, st, res) => {
      res.writeHead(200); res.end();
      setTimeout(() => emit({ type: 'plugin.added', data: {} }), 20);
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'a', text: 'late answer', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 1000); // beyond the 700ms normal silence budget
    });
    try {
      const { events, added } = await runChat(port, { forcePortCollision: true });
      assert.equal(events.some((e) => e.type === 'error'), false);
      assert.equal(added[0].content, 'late answer');
    } finally { srv.close(); }
  });

  test('raw tool_calls finish never confirms idle before the final step', async () => {
    const { srv, port, emit, state } = await mockServe((body, st, res) => {
      res.writeHead(200); res.end();
      setTimeout(() => emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'tool', rawFinish: 'tool_calls' } }), 20);
      setTimeout(() => {
        assert.equal(st.waits || 0, 0);
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'final', text: 'done', finish: 'stop' } });
      }, 100);
    }, { schema: { paths: { '/api/session/{id}/agent': { post: {} }, '/api/session/{id}/wait': {} } } });
    try {
      const { added } = await runChat(port);
      assert.equal(state.waits, 1);
      assert.equal(added.at(-1).content, 'done');
    } finally { srv.close(); }
  });

  test('failed stock agent selection sends no prompt', async () => {
    const switches = [];
    let prompts = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      res.writeHead(200); res.end();
      const first = ++prompts === 1;
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: `a${prompts}`, text: first ? 'plan' : 'done', finish: first ? 'tool_calls' : 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 30);
    }, { onSwitch: (kind, body, res) => {
      switches.push({ kind, body });
      res.writeHead(switches.length === 1 ? 500 : 204); res.end();
    } });
    try {
      const { events } = await runChat(port, { executor: 'executor-model' });
      assert.ok(events.some((e) => e.type === 'error' && /pilih agent/.test(e.message)));
      assert.deepEqual(switches.map((s) => s.kind), ['agent']);
      assert.equal(prompts, 0);
    } finally { srv.close(); }
  });

  test('Stop during agent selection sends no prompt and releases the next turn', async () => {
    let selected;
    const selecting = new Promise((resolve) => { selected = resolve; });
    let switches = 0, prompts = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      prompts++;
      const sid = st.requestSid;
      res.writeHead(200); res.end();
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: sid } }), 30);
    }, { onSwitch: (kind, body, res) => {
      if (++switches === 1) { selected(); return; }
      res.writeHead(204); res.end();
    } });
    try {
      await runChat(port, { exercise: async ({ run }) => {
        const controller = new AbortController();
        const cancelled = assert.rejects(run({ conversationId: 'selection-stop', agent: 'plan', signal: controller.signal }), /dibatalkan/);
        await selecting;
        controller.abort();
        await cancelled;
        assert.equal(prompts, 0);
        await run({ conversationId: 'selection-stop', agent: 'build' });
        assert.equal(prompts, 1);
      } });
    } finally { srv.close(); }
  });

  test('legacy workflow state is rebuilt without modifying user plan or memory files', async () => {
    const prompts = [];
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      prompts.push({ sid, text: body.text });
      res.writeHead(200); res.end();
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: sid, text: 'stored answer', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      }, 30);
    });
    try {
      await runChat(port, { exercise: async ({ run, dir, workdir }) => {
        const messages = [{ role: 'user', content: 'LEGACY-HISTORY' }];
        const reply = await run({ conversationId: 'migration', messages });
        const statePath = fs.readdirSync(dir, { recursive: true }).find((p) => p.endsWith('state.json'));
        assert.ok(statePath);
        const file = path.join(dir, statePath);
        const state = JSON.parse(fs.readFileSync(file));
        delete state.workflow;
        fs.writeFileSync(file, JSON.stringify(state));
        for (const name of ['RENCANA.md', 'MEMORI.md']) fs.writeFileSync(path.join(workdir, name), 'USER-OWNED');
        // Keep the same engine/session key; user files may already be present.
        await run({ conversationId: 'migration', messages: [...messages, ...reply, { role: 'user', content: 'continue' }] });
        assert.notEqual(prompts[0].sid, prompts[1].sid);
        assert.match(prompts[1].text, /LEGACY-HISTORY/);
        assert.match(prompts[1].text, /stored answer/);
        assert.equal(JSON.parse(fs.readFileSync(file)).workflow, 'stock-plan-build-v1');
        for (const name of ['RENCANA.md', 'MEMORI.md']) assert.equal(fs.readFileSync(path.join(workdir, name), 'utf8'), 'USER-OWNED');
      } });
    } finally { srv.close(); }
  });

  test('switching engine versions rebuilds the session with complete prior history', async () => {
    const prompts = [];
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      prompts.push({ sid, text: body.prompt ? body.prompt.text : body.text });
      res.writeHead(200); res.end();
      setTimeout(() => {
        emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: sid, delta: 'stored answer' } });
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: sid, finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      }, 40);
    });
    try {
      await runChat(port, { exercise: async ({ run, switchVersion }) => {
        const initial = [{ role: 'user', content: 'VERSION-HISTORY-MARKER' }];
        const reply = await run({ conversationId: 'switch-engine', messages: initial });
        await switchVersion('1.19.6');
        await run({ conversationId: 'switch-engine', messages: [...initial, ...reply, { role: 'user', content: 'continue' }] });
        assert.notEqual(prompts[0].sid, prompts[1].sid);
        assert.match(prompts[1].text, /VERSION-HISTORY-MARKER/);
        assert.match(prompts[1].text, /stored answer/);
      } });
    } finally { srv.close(); }
  });

  test('Stop cancels an outstanding legacy idle confirmation request', async () => {
    let started, closed;
    const waitStarted = new Promise((resolve) => { started = resolve; });
    const waitClosed = new Promise((resolve) => { closed = resolve; });
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      res.writeHead(200); res.end();
      setTimeout(() => emit({ type: 'session.next.step.ended', data: { sessionID: sid, assistantMessageID: 'reply', finish: 'stop' } }), 40);
    }, {
      schema: { paths: { '/api/session/{sessionID}/wait': {} } },
      onWait: (req, res) => { res.on('close', closed); started(); },
    });
    try {
      await runChat(port, { version: '1.19.6', exercise: async ({ run }) => {
        const controller = new AbortController();
        const running = assert.rejects(run({ signal: controller.signal }), /dibatalkan/);
        await waitStarted;
        controller.abort();
        await Promise.all([running, waitClosed]);
      } });
    } finally { srv.close(); }
  });

  test('legacy prompt envelope and session.next events complete only after final step and idle confirmation', async () => {
    const { srv, port, emit, state } = await mockServe((body, st, res) => {
      assert.equal(typeof body.prompt.text, 'string');
      const sid = st.requestSid;
      res.writeHead(200); res.end();
      setTimeout(() => {
        emit({ type: 'session.next.step.ended', data: { sessionID: sid, assistantMessageID: 'tool-step', finish: 'tool-calls' } });
      }, 40);
      setTimeout(() => {
        assert.equal(st.waits || 0, 0, 'tool step must not trigger completion');
        emit({ type: 'session.next.text.delta', data: { sessionID: sid, assistantMessageID: 'reply', delta: 'legacy reply' } });
        emit({ type: 'session.next.step.ended', data: { sessionID: sid, assistantMessageID: 'reply', finish: 'stop' } });
      }, 100);
    }, { waitUnavailable: true, schema: { paths: {
      '/api/session/active': { get: {} },
      '/api/session/{sessionID}/agent': { post: {} },
      '/api/session/{sessionID}/wait': {},
      '/api/session/{sessionID}/prompt': { post: { requestBody: { content: {
        'application/json': { schema: { properties: { prompt: { type: 'object' } } } },
      } } } },
    } } });
    try {
      const result = await runChat(port, { version: '1.19.6' });
      assert.equal(state.waits, 1);
      assert.ok(result.added.some((m) => m.content === 'legacy reply'));
      assert.equal(result.events.at(-1).type, 'done');
      assert.ok(!result.events.some((e) => e.type === 'error'));
    } finally { srv.close(); }
  });

  test('prompt admission explicitly resumes execution when advertised by the engine', async () => {
    let providerTurns = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      res.writeHead(200); res.end(JSON.stringify({ data: { admittedSeq: 1 } }));
      // Admission alone need not execute a provider turn on this API.
      if (body.resume !== true) return;
      providerTurns++;
      assert.equal(body.prompt.text, 'kerjakan');
      const sid = st.requestSid;
      setTimeout(() => {
        emit({ type: 'session.next.step.ended', data: { sessionID: sid, assistantMessageID: 'reply', text: 'executed', finish: 'stop' } });
      }, 30);
    }, { schema: { paths: {
      '/api/session/{sessionID}/wait': {},
      '/api/session/{sessionID}/prompt': { post: { requestBody: { content: {
        'application/json': { schema: { properties: {
          prompt: { type: 'object' }, resume: { type: 'boolean' },
        } } },
      } } } },
    } } });
    try {
      const { events, added } = await runChat(port, { version: '1.19.6' });
      assert.equal(providerTurns, 1);
      assert.ok(added.some((m) => m.content === 'executed'));
      assert.equal(events.some((e) => e.type === 'error'), false);
      assert.equal(events.at(-1).type, 'done');
    } finally { srv.close(); }
  });

  test('Stop releases the backend queue even when engine never sends a terminal event', async () => {
    let started;
    const promptStarted = new Promise((resolve) => { started = resolve; });
    let prompts = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      prompts++;
      res.writeHead(200); res.end();
      if (prompts === 1) { started(); return; }
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: sid } }), 40);
    });
    try {
      await runChat(port, { exercise: async ({ run }) => {
        const controller = new AbortController();
        const first = assert.rejects(run({ signal: controller.signal }), /dibatalkan/);
        await promptStarted;
        const second = run({ conversationId: 'after-stop' });
        const start = Date.now();
        controller.abort();
        await Promise.all([first, second]);
        assert.ok(Date.now() - start < 2500, 'Stop must free the queue without waiting for silence timeout');
      } });
      assert.equal(prompts, 2);
    } finally { srv.close(); }
  });

  test('changed sampling options rewrite the engine configuration', async () => {
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      res.writeHead(200); res.end();
      setTimeout(() => emit({ type: 'session.execution.succeeded', data: { sessionID: sid } }), 40);
    });
    try {
      await runChat(port, { exercise: async ({ run, dir }) => {
        await run({ options: { temperature: 0.2 } });
        await run({ options: { temperature: 0.8 } });
        const files = fs.readdirSync(dir).map((name) => path.join(dir, name, 'opencode', 'opencode.json')).filter(fs.existsSync);
        assert.ok(files.some((file) => fs.readFileSync(file, 'utf8').includes('0.8')),
          'the new temperature must reach the generated configuration');
      } });
    } finally { srv.close(); }
  });

  test('failed runs preserve output without retry and a replacement session receives prior history', async () => {
    const prompts = [];
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      prompts.push(body.text);
      const turn = prompts.length;
      res.writeHead(200); res.end();
      setTimeout(() => {
        if (turn === 2) {
          emit({ type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: 'partial', delta: 'sebagian' } });
          emit({ type: 'session.execution.failed', data: { sessionID: sid, message: 'upstream 502' } });
        } else {
          emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: `a${turn}`, text: 'jawaban', finish: 'stop' } });
          emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
        }
      }, 40);
    });
    try {
      await runChat(port, { exercise: async ({ run }) => {
        const initial = [{ role: 'user', content: 'HISTORY-MARKER-UNIQUE' }];
        const first = await run({ conversationId: 'recover', messages: initial });
        const history = [...initial, ...first, { role: 'user', content: 'tahap kedua' }];
        const events = [];
        await assert.rejects(run({ conversationId: 'recover', messages: history, emit: (e) => events.push(e) }), /upstream 502/);
        assert.equal(prompts.length, 2, 'partial output must not be retried automatically');
        assert.equal(events.filter((e) => e.type === 'text').length, 1);
        await run({ conversationId: 'recover', messages: history });
        assert.match(prompts[2], /HISTORY-MARKER-UNIQUE/);
      } });
    } finally { srv.close(); }
  });

  test('conversation IDs isolate identical chats and preserve each session across turns', async () => {
    const seen = [];
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      seen.push(sid);
      res.writeHead(200); res.end();
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: `a${seen.length}`, text: 'jawaban', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      }, 40);
    });
    try {
      await runChat(port, { exercise: async ({ run }) => {
        const first = await run({ conversationId: 'chat-a' });
        await run({ conversationId: 'chat-b' });
        await run({ conversationId: 'chat-a', messages: [
          { role: 'user', content: 'halo' }, ...first, { role: 'user', content: 'lanjut' },
        ] });
      } });
      assert.notEqual(seen[0], seen[1]);
      assert.equal(seen[0], seen[2], 'chat A must resume its own engine session');
    } finally { srv.close(); }
  });

  test('concurrent chats queue engine changes; cancelled queued chat never prompts', async () => {
    let running = 0;
    let peak = 0;
    let prompts = 0;
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      prompts++;
      peak = Math.max(peak, ++running);
      res.writeHead(200); res.end();
      setTimeout(() => {
        running--;
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: `a${prompts}`, text: 'selesai', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      }, 150);
    });
    try {
      await runChat(port, { exercise: async ({ run }) => {
        const controller = new AbortController();
        const first = run({ conversationId: 'one', model: 'one' });
        const cancelled = run({ conversationId: 'cancel', signal: controller.signal });
        const second = run({ conversationId: 'two', model: 'two' });
        controller.abort();
        const rejected = assert.rejects(cancelled, /dibatalkan/);
        const results = await Promise.all([first, second, rejected]);
        assert.equal(results[0][0].content, 'selesai');
        assert.equal(results[1][0].content, 'selesai');
      } });
      assert.equal(peak, 1);
      assert.equal(prompts, 2);
    } finally { srv.close(); }
  });

  test('custom endpoint reaches engine config and scheme prompt reaches conversation', async () => {
    let prompt = '';
    const { srv, port, emit } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      prompt = body.text;
      res.writeHead(200); res.end();
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'a1', text: 'ok', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      }, 40);
    });
    try {
      await runChat(port, { exercise: async ({ run, dir }) => {
        await run({ providerId: 'custom', providerBaseUrl: 'https://example.com/gateway/v1', systemPrompt: 'SCHEME-TEST-UNIQUE' });
        const configs = fs.readdirSync(dir).map((name) => path.join(dir, name, 'opencode', 'opencode.json')).filter((p) => fs.existsSync(p));
        assert.equal(configs.length, 1);
        const config = JSON.parse(fs.readFileSync(configs[0], 'utf8'));
        assert.equal(config.provider.sachet.options.baseURL, 'https://example.com/gateway/v1');
      } });
      assert.match(prompt, /SCHEME-TEST-UNIQUE/);
    } finally { srv.close(); }
  });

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
    const types = events.filter((e) => e.type !== 'status').map((e) => e.type);
    assert.deepStrictEqual(types, ['model', 'think', 'text', 'tool', 'toolend', 'message', 'toolresult', 'text', 'message', 'usage', 'done']);
    assert.deepStrictEqual(events.filter((e) => e.type === 'status' && e.stage !== 'waiting_next').map((e) => e.stage),
      ['engine', 'session', 'prompt_send', 'waiting']);
    assert.ok(events.some((e) => e.stage === 'waiting_next'));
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
    assert.deepStrictEqual(events.filter((e) => e.type !== 'status').map((e) => e.type), ['model', 'text', 'message', 'done']);
    assert.deepStrictEqual(events.filter((e) => e.type === 'status').map((e) => e.stage),
      ['engine', 'session', 'prompt_send', 'prompt_send', 'waiting']);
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

  test('D: stock Plan tool calls never trigger Build or an automatic continuation', async () => {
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
    const { events } = await runChat(port, { executor: 'm-exec', agent: 'plan' });
    srv.close();
    assert.strictEqual(state.interrupted, 0, 'run orchestrator TIDAK di-interrupt (selesai natural)');
    assert.strictEqual(state.models || 0, 0, 'no model switch after tools');
    assert.strictEqual(state.agents, 1, 'only explicit Plan selection');
    assert.ok(events.some((e) => e.type === 'model' && e.role === 'orchestrator' && e.model === 'm'));
    const types = events.filter((e) => e.type !== 'status').map((e) => e.type);
    assert.deepStrictEqual(types, ['model', 'think', 'tool', 'toolend', 'message', 'toolresult', 'done']);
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
    assert.deepStrictEqual(events.filter((e) => e.type !== 'status').map((e) => e.type), ['model', 'text', 'message', 'done'], 'jawaban utuh sampai done');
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
    assert.deepStrictEqual(events.filter((e) => e.type !== 'status').map((e) => e.type), ['model', 'text', 'message', 'done'], 'run pulih via reconnect, tidak gagal');
  });

  test('tool completion restores the first-token budget for the following model step', async () => {
    const { srv, port, emit, state } = await mockServe((_, st, res) => {
      res.end();
      setTimeout(() => {
        const data = { sessionID: st.sid, assistantMessageID: 'tool', id: 'call', name: 'bash' };
        emit({ type: 'session.tool.called', data: { ...data, input: { command: 'true' } } });
        emit({ type: 'session.tool.success', data: { ...data, content: [{ type: 'text', text: 'ok' }] } });
        emit({ type: 'session.step.ended', data: { ...data, finish: 'tool-calls' } });
      }, 30);
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'final', text: 'after tool', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 1100);
    }, { schema: { paths: { '/api/session/active': { get: {} } } },
      onActive: (_, res, st) => res.end(JSON.stringify({ data: { [st.sid]: { type: 'running' } } })) });
    try {
      const { added, events } = await runChat(port);
      assert.equal(added.at(-1).content, 'after tool');
      assert.equal(state.interrupted, 0);
      assert.equal(events.some((e) => e.type === 'error'), false);
    } finally { srv.close(); }
  });

  test('native retry reports waiting and survives the generation silence budget', async () => {
    const { srv, port, emit, state } = await mockServe((_, st, res) => {
      res.end();
      setTimeout(() => emit({ type: 'session.retry.scheduled', data: {
        sessionID: st.sid, attempt: 2, at: Date.now() + 1000, error: { status: 503 },
      } }), 30);
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'final', text: 'retried', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 1100);
    });
    try {
      const { events } = await runChat(port);
      assert.equal(state.interrupted, 0);
      assert.equal(events.find((e) => e.type === 'netretry').attempt, 2);
      assert.equal(events.some((e) => e.type === 'error'), false);
    } finally { srv.close(); }
  });

  test('lost SSE results are reconciled from durable messages without another prompt or tool execution', async () => {
    let prompts = 0;
    const { srv, port, emit, state } = await mockServe((_, st, res) => {
      prompts++;
      res.end();
      setTimeout(() => {
        emit({ id: 'tool-start', type: 'session.tool.called', data: {
          sessionID: st.sid, assistantMessageID: 'tool', id: 'call', name: 'bash', input: { command: 'touch result' },
        } });
        // The tool and final answer finish during a gap in the event stream.
        st.messages = [
          { id: 'idle', type: 'idle', outcome: 'succeeded' },
          { id: 'final', type: 'assistant', time: { completed: 2 }, finish: 'stop', content: [{ type: 'text', text: 'recovered answer' }] },
          { id: 'tool', type: 'assistant', time: { completed: 1 }, finish: 'tool-calls', content: [
            { type: 'reasoning', text: 'saved reasoning' },
            { type: 'tool', id: 'call', name: 'bash', state: { status: 'completed', input: { command: 'touch result' },
              content: [{ type: 'text', text: 'created' }], metadata: { exit: 0 } } },
          ] },
        ];
        for (const listener of st.listeners) listener.destroy();
      }, 40);
    }, { schema: { paths: {
      '/api/session/active': { get: {} }, '/api/session/{id}/message': { get: {} },
    } }, onMessages: (_, res, st) => res.end(JSON.stringify({ data: st.messages || [], cursor: { next: null } })) });
    try {
      const { events, added } = await runChat(port);
      assert.equal(prompts, 1);
      assert.equal(state.sessions, 1);
      assert.ok(state.subscriptions >= 2);
      assert.equal(state.interrupted, 0);
      assert.equal(events.some((e) => e.type === 'error'), false);
      assert.equal(events.filter((e) => e.type === 'tool').length, 1);
      assert.equal(events.filter((e) => e.type === 'toolresult').length, 1);
      assert.equal(added.at(-1).content, 'recovered answer');
      assert.equal(added.find((m) => m.role === 'tool').content, 'created');
      assert.equal(added[0].thinking, 'saved reasoning');
    } finally { srv.close(); }
  });

  test('buffered terminal events are drained even when the SSE closes before prompt acknowledgement', async () => {
    const { srv, port, emit } = await mockServe((_, st, res) => {
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: st.sid, assistantMessageID: 'answer', text: 'buffered', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
        for (const listener of st.listeners) listener.end();
      }, 20);
      setTimeout(() => res.end(), 120);
    });
    try {
      const { added, events } = await runChat(port);
      assert.equal(added[0].content, 'buffered');
      assert.equal(events.some((e) => e.type === 'error'), false);
    } finally { srv.close(); }
  });

  test('a terminal after reconnect waits for the missing durable output and deduplicates replayed events', async () => {
    let prompts = 0;
    const { srv, port, emit, state } = await mockServe((_, st, res) => {
      prompts++;
      res.end();
      setTimeout(() => {
        const text = { id: 'delta', type: 'session.text.delta', data: {
          sessionID: st.sid, assistantMessageID: 'answer', delta: 'partial',
        } };
        st.replay = text;
        emit(text);
        st.messages = [{ id: 'answer', type: 'assistant', time: { completed: 2 }, finish: 'stop',
          content: [{ type: 'text', text: 'partial and recovered' }] }];
        for (const listener of st.listeners) listener.destroy();
      }, 40);
    }, { schema: { paths: {
      '/api/session/active': { get: {} }, '/api/session/{id}/message': { get: {} },
    } }, onMessages: (_, res, st) => {
      const snapshot = JSON.stringify({ data: st.messages || [], cursor: { next: null } });
      setTimeout(() => res.end(snapshot), st.messages ? 160 : 0);
    }, onEvents: (_, st) => {
      if (st.subscriptions > 1) setTimeout(() => {
        emit(st.replay);
        emit({ type: 'session.execution.succeeded', data: { sessionID: st.sid } });
      }, 20);
    } });
    try {
      const { events, added } = await runChat(port);
      assert.equal(prompts, 1);
      assert.equal(state.sessions, 1);
      assert.equal(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), 'partial');
      assert.equal(added.length, 1);
      assert.equal(added[0].content, 'partial and recovered');
      assert.equal(events.some((e) => e.type === 'error'), false);
      assert.equal(events.at(-1).type, 'done');
    } finally { srv.close(); }
  });

  test('exhausted SSE reconnections never replay an admitted prompt without output', async () => {
    let prompts = 0;
    const { srv, port, state } = await mockServe((_, st, res) => {
      prompts++;
      res.end();
      for (const listener of st.listeners) listener.end();
    }, { onEvents: (res) => { if (prompts) res.end(); } });
    try {
      const { events } = await runChat(port);
      assert.equal(prompts, 1, 'missing events do not prove that no tool ran');
      assert.equal(state.sessions, 1);
      assert.equal(state.subscriptions, 4);
      assert.ok(events.some((e) => e.type === 'error' && /stream event/.test(e.message)));
    } finally { srv.close(); }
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

  test('H: explicit Plan → Build preserves the session; failed model selection admits no prompt', async () => {
    const prompts = [], switches = [];
    let failModel = false;
    const { srv, emit, port } = await mockServe((body, st, res) => {
      const sid = st.requestSid;
      prompts.push({ sid, text: body.text });
      res.writeHead(200); res.end();
      setTimeout(() => {
        emit({ type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: `a${prompts.length}`, text: 'answer', finish: 'stop' } });
        emit({ type: 'session.execution.succeeded', data: { sessionID: sid } });
      }, 30);
    }, { onSwitch: (kind, body, res) => {
      switches.push({ kind, body });
      res.writeHead(kind === 'model' && failModel ? 500 : 204); res.end();
    } });
    try {
      await runChat(port, { exercise: async ({ run }) => {
        const options = { conversationId: 'stock-flow', executor: 'm-exec' };
        let messages = [{ role: 'user', content: 'design a change' }];
        const plan = await run({ ...options, agent: 'plan', messages });
        messages = [...messages, ...plan, { role: 'user', content: 'implement it' }];
        const build = await run({ ...options, agent: 'build', messages });
        assert.equal(prompts[0].sid, prompts[1].sid);
        assert.equal(prompts[1].text, 'implement it');
        assert.deepEqual(switches.map((s) => s.kind), ['agent', 'agent', 'model']);
        assert.deepEqual(switches.filter((s) => s.kind === 'agent').map((s) => s.body.agent), ['plan', 'build']);
        assert.equal(switches[2].body.model.id, 'm-exec');
        failModel = true;
        messages = [...messages, ...build, { role: 'user', content: 'review approach' }];
        await assert.rejects(run({ ...options, agent: 'plan', messages }), /pilih model plan gagal/);
        assert.equal(prompts.length, 2);
      } });
    } finally { srv.close(); }
  });

  // A mock without POST /agent must reject dual-model requests, regardless
  // of its version. There is no automatic engine or workflow fallback.
  test('I: engine without agent selection reports unsupported dual-model before prompting', async () => {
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
    // This mock deliberately omits /agent; it is not a claim about all 1.19.6 builds.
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
    assert.strictEqual(state.agents || 0, 0, 'unadvertised endpoint /agent must not be called');
    assert.strictEqual(state.models || 0, 0);
    assert.strictEqual(seenPrompts.length, 0);
    assert.ok(events.some((e) => e.type === 'error' && /tidak didukung/.test(e.message)));
    assert.deepStrictEqual(events.filter((e) => e.type !== 'status').map((e) => e.type), ['error', 'done']);
  });
});
