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
  OC_SYSTEM_PROMPT, OC_ORCH_ROLE, OC_CONTINUE_PROMPT, OC_FALLBACK_PROMPT, writeOpencodeConfig,
} = _internals;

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

describe('T-ML78 peran orchestrator vs executor (anti-rancu)', () => {
  test('system prompt statis TIDAK mengandung peran orchestrator (executor tak mewarisinya)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-role-'));
    try {
      writeOpencodeConfig(dir, {
        provider: { label: 'ngodeai', baseUrl: 'https://llm.ngodeai.net/v1' },
        model: 'ngodeai/ernie-5.5-flash-preview:free',
        apiKey: 'k',
        executor: 'ngodeai/glm-5.3-flash', // dual-model aktif
      });
      const spec = JSON.parse(fs.readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
      assert.strictEqual(spec.systemPrompt, OC_SYSTEM_PROMPT, 'systemPrompt = basis netral, bukan basis+peran');
      assert.ok(!spec.systemPrompt.includes('ORCHESTRATOR'), 'peran orchestrator tidak boleh ada di system prompt');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('peran orchestrator mewajibkan tool untuk tugas eksekusi (sinyal handoff deterministik)', () => {
    assert.ok(OC_ORCH_ROLE.includes('ORCHESTRATOR'), 'menyebut peran orchestrator');
    assert.ok(/MUST call at least one tool/.test(OC_ORCH_ROLE), 'aturan sinyal: wajib tool untuk tugas eksekusi');
    assert.ok(/WITHOUT tools ONLY for pure questions/.test(OC_ORCH_ROLE), 'jawab langsung tanpa tool hanya untuk tanya murni');
    assert.ok(!OC_ORCH_ROLE.trim().startsWith(' '), 'teks peran berdiri sendiri (tidak menyisakan spasi awalan)');
  });

  test('peran executor MENGGANTIKAN peran orchestrator (menutup kontaminasi riwayat)', () => {
    assert.ok(OC_CONTINUE_PROMPT.includes('EXECUTOR'), 'menyebut peran executor');
    assert.ok(/no longer applies/.test(OC_CONTINUE_PROMPT), 'menegaskan peran orchestrator tidak lagi berlaku');
  });

  test('T-ML80: kontrak artefak — executor menjalankan RENCANA.md buatan orchestrator', () => {
    // Orchestrator = otak: WAJIB tulis RENCANA.md, DILARANG implementasi.
    assert.ok(/WRITE a complete numbered execution plan to RENCANA\.md/.test(OC_ORCH_ROLE), 'orchestrator wajib menulis RENCANA.md');
    assert.ok(/ONLY allowed write/.test(OC_ORCH_ROLE), 'RENCANA.md satu-satunya write orchestrator');
    assert.ok(/never implement|never edit source/.test(OC_ORCH_ROLE), 'orchestrator dilarang implementasi (akar "justru editing")');
    assert.ok(/never run bash|never commit or push/.test(OC_ORCH_ROLE), 'orchestrator dilarang bash/commit/push');
    // Executor = tangan: baca + jalankan RENCANA.md, tandai langkah.
    assert.ok(/Read RENCANA\.md/.test(OC_CONTINUE_PROMPT), 'executor wajib membaca RENCANA.md');
    assert.ok(/via the todowrite tool/.test(OC_CONTINUE_PROMPT), 'executor menandai langkah via tool todowrite (bukan sed/edit manual)');
    assert.ok(/never skip or reorder/.test(OC_CONTINUE_PROMPT), 'executor tidak boleh melewat/mengubah urutan langkah');
    // Anti-lonjakan commit/push pada KEDUA peran.
    assert.ok(/Do NOT commit or push unless/.test(OC_CONTINUE_PROMPT), 'executor: commit/push hanya bila diminta');
    assert.ok(/never\s+commit or push/.test(OC_ORCH_ROLE), 'orchestrator: push dilarang total');
    // Prompt fallback tetap netral peran + anti-push.
    assert.ok(!OC_FALLBACK_PROMPT.includes('EXECUTOR') && !OC_FALLBACK_PROMPT.includes('ORCHESTRATOR'), 'fallback tanpa klaim peran');
    assert.ok(/do not commit or push unless/.test(OC_FALLBACK_PROMPT), 'fallback anti-push');
    // Premise rencana tidak lagi palsu: file bisa tidak ada → derive + tulis dulu.
    assert.ok(/if the file is missing/.test(OC_CONTINUE_PROMPT), 'rencana kondisional (bukan diklaim pasti ada)');
  });

  test('T-ML81: prompt hanya menyebut tool yang benar-benar ada di engine oc (anti artefak legacy)', () => {
    // Bukti probe biner v2.2.0: tool `todo` (custom) tidak ada; `todoread`
    // tidak ada; `todowrite` ada tapi experimental (default OFF).
    for (const p of [OC_SYSTEM_PROMPT, OC_ORCH_ROLE, OC_CONTINUE_PROMPT, OC_FALLBACK_PROMPT]) {
      assert.ok(!/\btodo\b(?!write)/.test(p), 'nama tool legacy "todo" (tanpa write) tidak boleh ada di prompt');
      assert.ok(!/todoread/.test(p), 'todoread tidak ada di engine v2.2.0');
      assert.ok(!/read_file|read_lines|write_file|list_dir/.test(p), 'nama tool engine legacy tidak boleh ada');
    }
    assert.ok(OC_SYSTEM_PROMPT.includes('todowrite'), 'system prompt menyebut todowrite (tool asli engine)');
    assert.ok(/node --check \/ bash -n/.test(OC_SYSTEM_PROMPT), 'verifikasi manual menggantikan klaim gerbang sintaks otomatis (tidak ada di engine oc)');
  });

  test('prompt executor tidak ber premise palsu "rencana pasti ada" (tool call ≠ rencana bernomor)', () => {
    assert.ok(/follow it if present|otherwise|if the file is missing/.test(OC_CONTINUE_PROMPT), 'rencana bersifat kondisional, tidak diklaim pasti ada');
  });

  test('prompt fallback netral — tanpa klaim peran executor (switch gagal ≠ orchestrator jadi executor)', () => {
    assert.ok(!OC_FALLBACK_PROMPT.includes('EXECUTOR'), 'tidak menyebut peran executor');
    assert.ok(!OC_FALLBACK_PROMPT.includes('ORCHESTRATOR'), 'tidak menyebut peran orchestrator');
    assert.ok(/Continue the current task/.test(OC_FALLBACK_PROMPT), 'instruksi lanjut kerja yang netral');
  });
});
