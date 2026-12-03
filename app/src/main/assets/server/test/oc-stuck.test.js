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
  OC_SYSTEM_PROMPT, OC_AGENTS, OC_AGENT_ORCH, OC_AGENT_EXEC, OC_ORCH_ROLE, OC_EXEC_ROLE, writeOpencodeConfig,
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
      '/api/session/{sessionID}/agent': {},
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
    assert.equal(caps.todoFlag, false);
    assert.notDeepEqual(_internals.engineStorageEnv('1.19.6'), _internals.engineStorageEnv('2.4.2'));
  } finally { await new Promise((r) => server.close(r)); }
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
    const t0 = Date.now();
    translate({ type: 'session.inbox.enqueued', data: { sessionID: 'ses_x' } }, st);
    translate({ type: 'session.form.created', data: { sessionID: 'ses_x' } }, st);
    translate({ type: 'session.usage.updated', data: { sessionID: 'ses_x', tokens: { input: 1 } } }, st);
    assert.ok(st.activityAt >= t0, 'activityAt terisi oleh event non-akumulator milik sesi run');
    const st2 = { msgs: new Map(), added: [], emit: () => {}, sid: 'ses_x', activityAt: 0 };
    translate({ type: 'session.usage.updated', data: { sessionID: 'ses_lain', tokens: { input: 1 } } }, st2);
    assert.strictEqual(st2.activityAt, 0, 'event sesi LAIN tidak menggeser watchdog run ini');
  });
});

describe('T-ML82 dual-model ke harness: agent config + switchAgent (bukan suntikan prompt)', () => {
  test('opencode.json membawa 2 agent harness (2.4.2); field systemPrompt legacy dihapus', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-role-'));
    try {
      writeOpencodeConfig(dir, {
        provider: { label: 'ngodeai', baseUrl: 'https://llm.ngodeai.net/v1' },
        model: 'ngodeai/ernie-5.5-flash-preview:free',
        apiKey: 'k',
        executor: 'ngodeai/glm-5.3-flash', // dual-model aktif
      });
      const spec = JSON.parse(fs.readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
      assert.strictEqual(spec.systemPrompt, undefined, 'mode harness (2.4.2): systemPrompt legacy tidak ditulis');
      assert.ok(spec.agent, 'kunci agent (AgentConfig resmi) harus ada');
      assert.ok(spec.agent[OC_AGENT_ORCH], 'agent orchestrator terdaftar');
      assert.ok(spec.agent[OC_AGENT_EXEC], 'agent executor terdaftar');
      // Prompt agent = basis netral + peran — SATU system prompt koheren per fase.
      assert.ok(spec.agent[OC_AGENT_ORCH].prompt.startsWith(OC_SYSTEM_PROMPT), 'prompt orchestrator dibangun dari basis netral');
      assert.ok(spec.agent[OC_AGENT_EXEC].prompt.startsWith(OC_SYSTEM_PROMPT), 'prompt executor dibangun dari basis netral');
      assert.ok(spec.agent[OC_AGENT_ORCH].mode === 'primary' && spec.agent[OC_AGENT_EXEC].mode === 'primary', 'kedua agent primary (bisa memimpin turn)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // (owner order 2026-11-29) Fallback 1.19.6: tanpa kunci `agent` & tanpa
  // experimental.todo → systemPrompt netral (mode single-role koheren).
  test('caps 1.19.6: tanpa agent/experimental, systemPrompt netral dipakai', () => {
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
      assert.strictEqual(spec.systemPrompt, OC_SYSTEM_PROMPT, 'systemPrompt netral (tanpa peran) untuk mode single-role');
      assert.ok(!/ORCHESTRATOR|EXECUTOR/.test(spec.systemPrompt), 'basis netral bebas klaim peran');
      assert.ok(spec.permission && spec.permission.bash === 'allow', 'permission tetap allow');
      assert.ok(spec.provider.sachet, 'provider gateway tetap ditulis');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('peran tidak pernah disuntik ke teks pesan (akar instruksi ganda dihapus)', () => {
    // promptFor kini murni: APPEND_SYSTEM + konteks — tanpa OC_ORCH_ROLE.
    const { promptFor, APPEND_SYSTEM } = _internals;
    const msgs = [{ role: 'user', content: 'kerjakan tugas X' }];
    for (const seen of [0, 1]) {
      const p = promptFor(msgs, seen, false);
      assert.ok(!p.includes('ORCHESTRATOR') && !p.includes('EXECUTOR'), 'prompt per-turn bebas klaim peran');
      assert.ok(p.startsWith(APPEND_SYSTEM), 'prompt per-turn diawali pelengkap bahasa+disiplin saja');
    }
    // Peran hidup HANYA di agent harness.
    assert.ok(!APPEND_SYSTEM.includes('ORCHESTRATOR') && !APPEND_SYSTEM.includes('EXECUTOR'), 'APPEND_SYSTEM netral peran');
    assert.ok(OC_ORCH_ROLE.includes('ORCHESTRATOR'), 'peran orchestrator di system prompt agent');
    assert.ok(OC_EXEC_ROLE.includes('EXECUTOR'), 'peran executor di system prompt agent');
  });

  test('peran orchestrator mewajibkan tool untuk tugas eksekusi (sinyal handoff deterministik)', () => {
    assert.ok(OC_ORCH_ROLE.includes('ORCHESTRATOR'), 'menyebut peran orchestrator');
    assert.ok(/MUST call at least one tool/.test(OC_ORCH_ROLE), 'aturan sinyal: wajib tool untuk tugas eksekusi');
    assert.ok(/WITHOUT tools ONLY for pure questions/.test(OC_ORCH_ROLE), 'jawab langsung tanpa tool hanya untuk tanya murni');
    assert.ok(!OC_ORCH_ROLE.trim().startsWith(' '), 'teks peran berdiri sendiri (tidak menyisakan spasi awalan)');
  });

  test('T-ML80: kontrak artefak — executor menjalankan RENCANA.md buatan orchestrator', () => {
    // Orchestrator = otak: WAJIB tulis RENCANA.md, DILARANG implementasi.
    assert.ok(/WRITE a complete numbered execution plan to RENCANA\.md/.test(OC_ORCH_ROLE), 'orchestrator wajib menulis RENCANA.md');
    assert.ok(/ONLY allowed write/.test(OC_ORCH_ROLE), 'RENCANA.md satu-satunya write orchestrator');
    assert.ok(/never implement|never edit source/.test(OC_ORCH_ROLE), 'orchestrator dilarang implementasi (akar "justru editing")');
    assert.ok(/never run bash|never commit or push/.test(OC_ORCH_ROLE), 'orchestrator dilarang bash/commit/push');
    // Executor = tangan: baca + jalankan RENCANA.md, tandai langkah.
    assert.ok(/Read RENCANA\.md/.test(OC_EXEC_ROLE), 'executor wajib membaca RENCANA.md');
    assert.ok(/via the todowrite tool/.test(OC_EXEC_ROLE), 'executor menandai langkah via tool todowrite (bukan sed/edit manual)');
    assert.ok(/never skip or reorder/.test(OC_EXEC_ROLE), 'executor tidak boleh melewat/mengubah urutan langkah');
    // Anti-lonjakan commit/push pada KEDUA peran.
    assert.ok(/Do NOT commit or push unless/.test(OC_EXEC_ROLE), 'executor: commit/push hanya bila diminta');
    assert.ok(/never\s+commit or push/.test(OC_ORCH_ROLE), 'orchestrator: push dilarang total');
    // Premise rencana tidak lagi palsu: file bisa tidak ada → derive + tulis dulu.
    assert.ok(/if it is missing/.test(OC_EXEC_ROLE), 'rencana kondisional (bukan diklaim pasti ada)');
  });

  test('T-ML81: prompt hanya menyebut tool yang benar-benar ada di engine oc (anti artefak legacy)', () => {
    // Bukti probe biner: tool `todo` (custom) tidak ada; `todoread`
    // tidak ada; `todowrite` ada tapi experimental (default OFF) pada 2.4.2.
    for (const p of [OC_SYSTEM_PROMPT, OC_ORCH_ROLE, OC_EXEC_ROLE]) {
      assert.ok(!/\btodo\b(?!write)/.test(p), 'nama tool legacy "todo" (tanpa write) tidak boleh ada di prompt');
      assert.ok(!/todoread/.test(p), 'todoread tidak ada di engine oc');
      assert.ok(!/read_file|read_lines|write_file|list_dir/.test(p), 'nama tool engine legacy tidak boleh ada');
    }
    assert.ok(OC_SYSTEM_PROMPT.includes('todowrite'), 'system prompt menyebut todowrite (tool asli engine)');
    assert.ok(/node --check \/ bash -n/.test(OC_SYSTEM_PROMPT), 'verifikasi manual menggantikan klaim gerbang sintaks otomatis (tidak ada di engine oc)');
  });

  test('nama agent harness konsisten dan tidak menabrak agent bawaan (build/plan/general)', () => {
    for (const a of [OC_AGENT_ORCH, OC_AGENT_EXEC]) {
      assert.ok(/^sachet-/.test(a), `agent ${a} ber-namespace sachet- (tidak menimpa bawaan)`);
    }
    assert.notStrictEqual(OC_AGENT_ORCH, OC_AGENT_EXEC, 'dua agent berbeda id');
  });
});
