'use strict';
// T-ML71 — perbaikan permanen stuck engine OpenCode (oc-bridge.js):
//   1. translate menandai lastAcc (tool berjalan tanpa hasil = diam sah)
//   2. silence budget terpisah: TOOL_SILENCE_MS > SILENCE_MS
//   3. isBusyRejection mengenali penolakan "sesi sibuk"
//   4. prompt busy → self-heal interrupt + retry prompt TANPA reset server
//   5. fase tanpa terminal event → interrupt zombie + error terlihat
//      (bukan done palsu yang diam-diam)
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _internals } = require('../oc-bridge');
const {
  translate, newAcc, isTerminalEvent, isRetryableError,
  isBusyRejection, SILENCE_MS, TOOL_SILENCE_MS, FIRST_EVENT_MS, silenceBudget,
  writeOpencodeConfig,
} = _internals;

test('recovery retains full message content, reasoning and tool results without duplicating latest user', () => {
  const history = [
    { role: 'user', content: 'x'.repeat(9000) + 'END-OF-LONG-MESSAGE' },
    { role: 'assistant', content: 'response', thinking: 'REASONING-EVIDENCE', toolCalls: [{ id: 'tc', name: 'bash', args: { command: 'pwd' } }] },
    { role: 'tool', toolCallId: 'tc', content: 'TOOL-EVIDENCE' },
    { role: 'user', content: 'LATEST-USER-UNIQUE' },
  ];
  const prompt = _internals.promptFor(history, 0, true);
  assert.ok(prompt.includes(history[0].content));
  assert.match(prompt, /REASONING-EVIDENCE/);
  assert.match(prompt, /TOOL-EVIDENCE/);
  assert.equal(prompt.split('LATEST-USER-UNIQUE').length - 1, 1);
});

test('engine readiness rejects HTML and capabilities discover /doc with sessionID placeholders', async () => {
  let healthy = true;
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/doc') return res.end(JSON.stringify({ paths: {
      '/api/session/{sessionID}/agent': { post: {} },
      '/api/session/{sessionID}/prompt': { post: { requestBody: { content: {
        'application/json': { schema: { properties: { prompt: { type: 'object' } } } },
      } } } },
    } }));
    if (req.url === '/api/health' && healthy) return res.end('{"healthy":true}');
    res.end('<!doctype html><html>SPA</html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    assert.equal(await _internals.engineResponds(port, 'password'), true);
    healthy = false;
    assert.equal(await _internals.engineResponds(port, 'password'), false);
    const caps = await _internals.detectCaps(port, 'password', '1.19.6');
    assert.equal(caps.promptEnvelope, true);
    assert.equal(caps.sessionAgent, true);
    assert.equal(caps.todoFlag, undefined);
    assert.notDeepEqual(_internals.engineStorageEnv('1.19.6'), _internals.engineStorageEnv('2.4.2'));
  } finally { await new Promise((r) => server.close(r)); }
});

test('capability discovery resolves refs and allOf, requires POST agent, and handles cycles', async () => {
  const spec = { paths: {
    '/api/session/{sessionID}/agent': { get: {} },
    '/api/session/{sessionID}/prompt': { post: { requestBody: { content: {
      'application/json': { schema: { $ref: '#/components/schemas/Prompt' } },
    } } } },
  }, components: { schemas: {
    Prompt: { allOf: [
      { $ref: '#/components/schemas/Envelope' },
      { properties: { resume: { $ref: '#/components/schemas/Resume' } } },
    ] },
    Envelope: { properties: { prompt: { type: 'object' } } },
    Resume: { type: 'boolean' },
  } } };
  const server = require('node:http').createServer((req, res) => res.end(JSON.stringify(spec)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    for (const version of ['2.4.2', '1.19.6']) {
      const caps = await _internals.detectCaps(port, 'password', version);
      assert.equal(caps.sessionAgent, false);
      assert.equal(caps.promptEnvelope, true);
      assert.equal(caps.promptResume, true);
    }
    spec.paths['/api/session/{sessionID}/agent'].post = {};
    spec.components.schemas.Resume = { $ref: '#/components/schemas/Resume' };
    const caps = await _internals.detectCaps(port, 'password', '1.19.6');
    assert.equal(caps.sessionAgent, true);
    assert.equal(caps.promptEnvelope, true);
    assert.equal(caps.promptResume, false);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('XingChi uses the Responses transport and refuses unsupported engine versions', () => {
  const provider = { id: 'xingchi', label: 'XingChi', baseUrl: 'https://api.xingchiapi.com/v1', apiProtocol: 'responses' };
  assert.doesNotThrow(() => _internals.validateProviderEngine(provider, '2.4.2'));
  assert.throws(() => _internals.validateProviderEngine(provider, '1.19.6'), /XingChi memerlukan OpenCode 2\.4\.2.*1\.19\.6/);
  assert.doesNotThrow(() => _internals.validateProviderEngine({ apiProtocol: 'chat' }, '1.19.6'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-responses-'));
  try {
    writeOpencodeConfig(dir, { provider, model: 'xingchi/test-model', apiKey: 'k' });
    const spec = JSON.parse(fs.readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    assert.equal(spec.provider.sachet.npm, '@opencode/ai/providers/openai-compatible/responses');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

describe('T-ML71 silence budget', () => {
  test('anggaran diam tool lebih longgar daripada diam generasi', () => {
    assert.ok(TOOL_SILENCE_MS > SILENCE_MS, `${TOOL_SILENCE_MS} harus > ${SILENCE_MS}`);
    assert.ok(TOOL_SILENCE_MS >= 300_000, 'harus menutup bash/apt panjang di proot');
  });

  test('budget first-event = FIRST_EVENT_MS (cold start + sesi raksasa, bukan 60s)', () => {
    assert.strictEqual(silenceBudget(true, false, false), FIRST_EVENT_MS);
    assert.ok(FIRST_EVENT_MS > SILENCE_MS, 'first-token boleh lebih lama dari diam generasi');
  });

  test('prioritas budget: firstEvent > openTools > pasca-compaction > default', () => {
    assert.strictEqual(silenceBudget(true, true, true), FIRST_EVENT_MS, 'firstEvent menang atas semua');
    assert.strictEqual(silenceBudget(false, true, true), TOOL_SILENCE_MS, 'openTools menang atas compaction');
    assert.strictEqual(silenceBudget(false, false, true), FIRST_EVENT_MS, 'pasca-compaction = FIRST_EVENT_MS');
    assert.strictEqual(silenceBudget(false, false, false), SILENCE_MS, 'default = SILENCE_MS');
  });
});

describe('T-ML71 translate: pelacakan tool terbuka', () => {
  test('tool.called tanpa hasil = openTools (diam sah)', () => {
    const st = { msgs: new Map(), added: [], emit: () => {} };
    translate({ type: 'session.tool.called', data: { assistantMessageID: 'm1', id: 't1', name: 'bash', input: { command: 'apt-get update' } } }, st);
    assert.strictEqual(st.lastAcc.toolCalls.length, 1);
    assert.ok(st.lastAcc.toolCalls.some((tc) => !st.lastAcc.results.has(tc.id)), 'tool t1 masih terbuka');
  });

  test('tool.succeeded menutup tool (diam panjang berikutnya = macet)', () => {
    const st = { msgs: new Map(), added: [], emit: () => {} };
    translate({ type: 'session.tool.called', data: { assistantMessageID: 'm1', id: 't1', name: 'bash', input: {} } }, st);
    translate({ type: 'session.tool.succeeded', data: { assistantMessageID: 'm1', id: 't1', output: 'ok' } }, st);
    assert.ok(!st.lastAcc.toolCalls.some((tc) => !st.lastAcc.results.has(tc.id)), 'semua tool tertutup');
  });

  test('tool.success (nama event v2.4.2) menutup tool juga', () => {
    const st = { msgs: new Map(), added: [], emit: () => {} };
    translate({ type: 'session.tool.called', data: { assistantMessageID: 'm1', id: 't1', name: 'bash', input: {} } }, st);
    translate({ type: 'session.tool.success', data: { assistantMessageID: 'm1', id: 't1', output: 'ok' } }, st);
    assert.ok(!st.lastAcc.toolCalls.some((tc) => !st.lastAcc.results.has(tc.id)), 'semua tool tertutup');
  });

  test('execution.interrupted (v2.4.2) = event terminal', () => {
    assert.ok(isTerminalEvent({ type: 'session.execution.interrupted', data: { sessionID: 's1' } }));
    assert.ok(isTerminalEvent({ type: 'session.step.failed', data: { sessionID: 's1' } }));
  });

  test('step.ended memancarkan message + toolresult dan membuang hasil tanpa pemanggil', () => {
    const ev = [];
    const st = { msgs: new Map(), added: [], emit: (e) => ev.push(e) };
    translate({ type: 'session.tool.called', data: { assistantMessageID: 'm1', id: 't1', name: 'read_file', input: { path: 'a.js' } } }, st);
    translate({ type: 'session.tool.succeeded', data: { assistantMessageID: 'm1', id: 't1', output: 'isi' } }, st);
    translate({ type: 'session.step.ended', data: { assistantMessageID: 'm1', text: 'selesai', finish: 'stop' } }, st);
    const types = ev.map((e) => e.type);
    assert.deepStrictEqual(types, ['tool', 'toolend', 'message', 'toolresult']);
    const msg = ev.find((e) => e.type === 'message').msg;
    assert.strictEqual(msg.role, 'assistant');
    assert.strictEqual(msg.content, 'selesai');
    assert.strictEqual(msg.toolCalls[0].id, 't1');
    assert.strictEqual(st.added.length, 2, 'message + toolresult masuk added');
  });
});

describe('T-ML71 sesi sibuk (self-heal, tanpa reset server)', () => {
  test('isBusyRejection mengenali 409/400 busy', () => {
    assert.ok(isBusyRejection(409, 'Session is busy'));
    assert.ok(isBusyRejection(400, 'session already running a prompt'));
    assert.ok(isBusyRejection(409, 'konflik: masih sibuk'));
    assert.ok(!isBusyRejection(404, 'not found'));
    assert.ok(!isBusyRejection(500, 'server error'));
    assert.ok(!isBusyRejection(200, 'busy?'));
  });

  test('error sesi sibuk TIDAK dianggap retryable (self-heal di sendPrompt)', () => {
    assert.ok(!isRetryableError('prompt ditolak: sesi tetap sibuk setelah interrupt'), 'busy yang tersisa = fail cepat, bukan respawn 2×15s');
  });
});

describe('T-ML71 fase macet tanpa terminal', () => {
  test('stuck-bukti: error macet TIDAK retryable-respawn (fail cepat ke app)', () => {
    assert.ok(!isRetryableError('run OpenCode macet tanpa keluaran (tidak ada terminal event) — sesi direset, coba lagi'), 'macet harus disurface ke app, bukan dua respawn 15s yang membosankan');
    assert.ok(!isRetryableError('run OpenCode berhenti di tengah (tidak ada event terminal) — tekan Lanjutkan untuk meneruskan'));
  });

  test('terminal OpenCode tetap terdeteksi (regresi kontrak lama)', () => {
    assert.ok(isTerminalEvent({ type: 'session.execution.succeeded' }));
    assert.ok(isTerminalEvent({ type: 'session.error', data: { error: 'x' } }));
    assert.ok(!isTerminalEvent({ type: 'session.text.delta' }));
    assert.ok(!isTerminalEvent({ type: 'session.step.started' }));
  });

  test('translate aman menerima event di luar sesi (tidak melempar)', () => {
    const st = { msgs: new Map(), added: [], emit: () => {} };
    assert.doesNotThrow(() => {
      translate({ type: 'server.connected' }, st);
      translate({ type: 'session.usage.updated', data: { tokens: { input: 1, output: 2 } } }, st);
      translate({ type: 'session.execution.succeeded' }, st);
    });
  });

  test('T-ML79: event run-aktivitas sesi milik run menyetel activityAt (watchdog hidup)', () => {
    const st = { msgs: new Map(), added: [], emit: () => {}, sid: 'ses_x', activityAt: 0 };
    const t0 = performance.now();
    translate({ type: 'session.inbox.enqueued', data: { sessionID: 'ses_x' } }, st);
    translate({ type: 'session.form.created', data: { sessionID: 'ses_x' } }, st);
    translate({ type: 'session.usage.updated', data: { sessionID: 'ses_x', tokens: { input: 1 } } }, st);
    assert.ok(st.activityAt >= t0, 'activityAt terisi oleh event non-akumulator milik sesi run');
    const st2 = { msgs: new Map(), added: [], emit: () => {}, sid: 'ses_x', activityAt: 0 };
    translate({ type: 'session.usage.updated', data: { sessionID: 'ses_lain', tokens: { input: 1 } } }, st2);
    assert.strictEqual(st2.activityAt, 0, 'event sesi LAIN tidak menggeser watchdog run ini');
  });
});

describe('stock OpenCode configuration', () => {
  test('fork rejects sampling overlays explicitly while upstream preserves them', () => {
    const validate = _internals.validateEngineModelSettings;
    for (const key of ['temperature', 'top_p', 'max_tokens']) {
      const options = { [key]: key === 'max_tokens' ? 2048 : 0.7 };
      assert.throws(() => validate('1.19.6', options), /1\.19\.6: opsi .*belum didukung/);
      assert.deepEqual(validate('2.4.2', options), options);
    }
    assert.deepEqual(validate('1.19.6', {}), {});
    assert.deepEqual(validate('1.19.6', undefined), {});
  });
  test('model options reject unsupported fields and invalid types without coercion', () => {
    const validate = _internals.sanitizeModelSettings;
    const valid = { temperature: 0.7, top_p: 0.85, max_tokens: 2048 };
    assert.deepEqual(validate(valid), valid);
    assert.deepEqual(validate(undefined), {});
    for (const invalid of [[], 'bad', { temperature: true }, { temperature: NaN },
      { top_p: '' }, { top_p: 1.1 }, { max_tokens: 1.9 }, { max_tokens: '12junk' },
      { max_tokens: Number.MAX_SAFE_INTEGER + 1 }, { seed: 1 }, { reasoning_effort: 'high' },
      { presence_penalty: 0.6 }, { tools: [] }]) assert.throws(() => validate(invalid));
  });

  test('provider configuration leaves built-in prompts, agents, permissions and todo defaults intact', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-role-'));
    try {
      writeOpencodeConfig(dir, {
        provider: { label: 'ngodeai', baseUrl: 'https://llm.ngodeai.net/v1' },
        model: 'ngodeai/ernie-5.5-flash-preview:free',
        apiKey: 'k',
        executor: 'ngodeai/glm-5.3-flash', // dual-model aktif
      });
      const spec = JSON.parse(fs.readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
      assert.deepStrictEqual(Object.keys(spec).sort(), ['$schema', 'provider']);
      assert.equal(Object.keys(spec.provider.sachet.models).length, 2);
      assert.equal(spec.provider.sachet.options.apiKey, 'k');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('legacy engine also retains its stock workflow', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-legacy-'));
    try {
      writeOpencodeConfig(dir, {
        provider: { label: 'ngodeai', baseUrl: 'https://llm.ngodeai.net/v1' },
        model: 'm', apiKey: 'k', executor: 'm-exec',
        caps: { sessionAgent: false, configAgent: false, todoFlag: false },
      });
      const spec = JSON.parse(fs.readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
      assert.strictEqual(spec.agent, undefined, 'kunci agent TIDAK ditulis pada engine 1.19.6');
      assert.strictEqual(spec.experimental, undefined, 'experimental.todo TIDAK ditulis pada 1.19.6');
      assert.strictEqual(spec.systemPrompt, undefined);
      assert.strictEqual(spec.permission, undefined);
      assert.ok(spec.provider.sachet, 'provider gateway tetap ditulis');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('user text stays unchanged and explicit user instructions are preserved', () => {
    const messages = [{ role: 'user', content: 'inspect the code' }];
    assert.equal(_internals.promptFor(messages, 0, true), 'inspect the code');
    assert.equal(_internals.promptFor(messages, 0, true, 'USER-CUSTOM'), 'USER-CUSTOM\n\ninspect the code');
  });
});
