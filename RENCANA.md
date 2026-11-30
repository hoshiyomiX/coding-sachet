# RENCANA: Pindahkan dual-model handling (orchestrator + executor) ke harness OpenCode
# + 1.19.6 sebagai ENTITAS engine kedua & biner di tree (owner order 2026-11-29)

## Konteks & diagnosa (selesai di fase plan)

**Bug:** sesi dual-model terhenti menunggu instruksi eksekusi RENCANA.md.
Peran orchestrator disuntik ke depan prompt user (OC_ORCH_ROLE) DAN peran
executor dikirim sebagai prompt baru setelah handoff (OC_CONTINUE_PROMPT) —
kedua instruksi bertabrakan DALAM SATU histori pesan ("kamu orchestrator,
jangan eksekusi" menempel permanen vs "kamu executor, eksekusi sekarang").
Executor menolak bergerak tanpa perintah eksplisit; orchestrator-lama masih
"memegang" peran di riwayat.

**Akar tambahan (probe biner 2.4.2):** field `systemPrompt` di opencode.json
TIDAK ADA di skema Config.Info — dulu ditulis bridge tapi diabaikan engine
diam-diam. Peran hanya bisa lewat suntikan teks pesan = satu-satunya jalur
yang salah itu.

**Harness yang benar (diverifikasi live di biner 2.4.2):**
- Config kunci `agent` (AgentConfig resmi): `prompt` agent menjadi system
  prompt turn via `agent.system` (`system:[agent.system ?? buildPrompt(tools)]`).
- API `POST /api/session` menerima `agent` saat create; `POST /api/session/:id/agent`
  (session.switchAgent) mengganti agent untuk turn berikutnya (204).

## Checklist

- [x] 1. oc-bridge.js — hapus OC_CONTINUE_PROMPT & OC_FALLBACK_PROMPT
      (suntikan teks peran); tambah OC_EXEC_ROLE + OC_AGENTS (2 agent harness
      `sachet-orchestrator`/`sachet-executor`, prompt = OC_SYSTEM_PROMPT
      basis netral + peran).
- [x] 2. oc-bridge.js — writeOpencodeConfig: hapus `systemPrompt` legacy,
      tulis kunci `agent: OC_AGENTS`.
- [x] 3. oc-bridge.js — runOcChat: sesi baru dibuat dengan
      `agent: OC_AGENT_ORCH`; sesi dipakai ulang direset agent+model ke
      orchestrator; prompt per-turn MURNI (promptFor tanpa peran).
- [x] 4. oc-bridge.js — handoff: switchAgent(sachet-executor) +
      switchModel(executor); re-prompt wire-minimal "[lanjutan]"; switch
      gagal → rollback agent ke orchestrator (bukan prompt executor palsu).
- [x] 5. test/oc-stuck.test.js — suite T-ML82: config agent terdaftar,
      promptFor bebas peran, kontrak artefak RENCANA.md (T-ML80) &
      anti-legacy tool (T-ML81) dialihkan ke OC_EXEC_ROLE.
- [x] 6. test/oc-stuck-e2e.test.js — mock serve mengenal endpoint `/agent`;
      test D assert switch agent tepat 1x.
- [x] 7. Verifikasi live: /api/agent memuat kedua agent; session.create
      dengan agent OK; switchAgent 204; system prompt turn benar-benar
      basis+peran executor (bukan default OpenCode, tanpa DUAL-MODEL ROLE).
- [x] 8. Test suite penuh: 86/86 hijau.
- [x] 9. Update MEMORI.md + AUDIT-OPENCODE.md §risiko.
- [x] 10. (owner order 2026-11-29) Koreksi misinformasi "v2.2.0" → biner nyata
      = 2.4.2 (vendor default 2.4.2; 1.19.6 = ENTITAS ENGINE KEDUA yang
      setara, bukan fallback; biner DI DALAM TREE
      assets/opencode/<target>/<versi>/opencode — bisa diganti custom):
      RuntimeController (OC_VERSIONS + pilihan via SACHET_OC_VERSION +
      seedOcTree dari tree), vendor script (default 2.4.2, biner DI DALAM
      TREE assets/opencode/<target>/<versi>/opencode, SHA256SUMS opsional
      utk 1.19.6), oc-bridge (detectCaps /openapi.json + --version →
      agent/experimental.todo/systemPrompt kondisional; dual-model
      degradasi ke executor tunggal pada 1.19.6),
      MEMORI/AUDIT/RENCANA/audit-*.js/verify-translate.js diperbarui.
- [x] 11. Test: oc-stuck.test.js (caps 1.19.6) + oc-stuck-e2e.test.js
      (E2E degradasi 1.19.6) — node --test test/ = 88/88 hijau.

## Definisi selesai

- Peran orchestrator/executor hidup di system prompt harness (agent config),
  bukan di teks pesan — tidak ada lagi instruksi ganda dalam satu histori.
- Prompt per-turn bebas klaim peran; handoff = switchAgent+switchModel di
  server (deterministik), re-prompt hanya "[lanjutan] Lanjutkan…" wire-only.
- Live engine 2.4.2: agent terdaftar, session+agent diterima, switchAgent
  204, system prompt terverifikasi memuat peran executor. 1.19.6 (fallback):
  degradasi ke executor tunggal + systemPrompt netral (tanpa /agent).
- node --test test/ → 88/88 hijau (2.4.2 + 1.19.6).
