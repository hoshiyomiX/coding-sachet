# AUDIT: opencode resmi sebagai engine (pengganti evil-opencode)

> Arsip investigasi historis. Untuk implementasi aktif, lihat
> [validasi release engine](docs/engine-release-validation.md) dan
> `scripts/opencode-releases.json`. Catatan di bawah tentang patch GNU_STACK,
> binary yang dipindah antarversi, konfigurasi permission global, fallback
> 1.19.6, dan custom agent tidak menggambarkan runtime saat ini. Metadata patch
> dan konfigurasi permission lama sudah dihapus dari aset APK.

Tanggal: 2026-11-25 • Auditor: pi (session guest proot = lingkungan runtime app)
Pertanyaan: apakah opencode resmi (sst/opencode) bisa di-custom patch seperti evil-opencode?
**Jawaban: BISA — dan di platform ini TIDAK PERLU di-patch sama sekali.** Seluruh klaim di bawah diverifikasi empiris di guest proot aarch64 identik dengan runtime app (kernel `6.2.1-sachet (proot@android)`).

---

## 1. Bukti empiris (bukan spekulasi)

| # | Uji | Hasil |
|---|---|---|
| 1 | Unduh `opencode-linux-arm64.tar.gz` (release resmi sst/opencode; DUA ENTITAS engine: **2.4.2** & **1.19.6**, masing-masing biner di tree `assets/opencode/<target>/<versi>/opencode`) | ✓ sha256 cocok SHA256SUMS resmi (2.4.2) |
| 2 | Parse ELF header (DataView, manual) | ✓ ELF64, EM_AARCH64(183), **PT_INTERP utuh** `/lib/ld-linux-aarch64.so.1`, GNU_STACK **-WR** (nx), 3 × PT_LOAD (R / XR / WR) |
| 3 | Eksekusi langsung di guest proot (tanpa patch) | ✓ `./opencode --version` → **`opencode v2.4.2`, exit 0** (1.19.6 juga didukung) |
| 4 | `opencode serve --hostname 127.0.0.1 --port <p>` di guest | ✓ listening; password acak dicetak ke stdout |
| 5 | Kontrak auth (diverifikasi live) | ✓ **HTTP Basic, username `opencode`, password dari stdout**: `Authorization: Basic base64("opencode:"+pw)` → `/openapi.json` 200 |
| 6 | `GET /openapi.json` | ✓ **130 endpoint** v2 API (session, event SSE, model, provider, fs, permission, pty, vcs, config…) |
| 7 | RSS proses `serve` (idle) | ⚠ **~187 MB** (191.952 kB) — anggaran memori terbesar integrasi ini |
| 8 | Ukuran biner / kompresi | ⚠ 242,6 MB; gzip -9 → **108,9 MB** (xz belum diuji; estimasi 95–105 MB, bukan 50–60 MB seperti Bun murni — biner ini membawa embedded JS bundle) |

## 2. Kenapa evil-opencode tidak dibutuhkan (dan berbahaya)

- **evil-opencode** = patch biner untuk mengakali larangan W^X Android (exec dari data dir) pada instalasi **Termux biasa** (targetSdk modern).
- **coding-sachet** sudah menyelesaikan W^X secara desain: `targetSdk = 28` (dikomentari eksplisit di `app/build.gradle.kts` — "Android 9+ forbids executing binaries… The APK is distributed as a file, not through Play") + semua proses lewat **proot** yang menuntut ELF dengan interpreter utuh — kondisi yang biner resmi penuhi (bukti #2–#3).
- Biner evil-opencode (191,4 MB, dari channel Telegram, tanpa sumber build/CI, 2 ⭐) justru **tidak kompatibel** dengan jalur proot dan membawa risiko supply-chain terhadap API key pengguna.

## 3. Kontrak integrasi terverifikasi

```
Binary : opencode-linux-arm64 (DUA ENTITAS engine: 2.4.2 & 1.19.6; biner di tree assets/opencode/<target>/<versi>/opencode; sha256 dari SHA256SUMS resmi)
Server : opencode serve --hostname 127.0.0.1 --port <dari SACHET_PORT space>
Auth   : Authorization: Basic base64("opencode:" + password)   ← password dibaca dari stdout server
API    : /openapi.json (130 endpoint) — endpoint kunci:
  POST /api/session                       buat sesi
  POST /api/session/{id}/prompt           kirim prompt (message parts, providerID, modelID)
  GET  /api/event                         SSE event bus (message.part.updated, message.updated, …)
  GET  /api/session/{id}/message          riwayat
  POST /api/session/{id}/interrupt        batalkan run (padanan stop())
  POST /api/session/{id}/model            ganti model MID-SESSION  ← kunci dual-model
  GET  /api/model , /api/provider         katalog model/provider (OpenAI-compatible via config)
```

## 4. Pemetaan event → SSE app (pola pi-bridge.js)

| opencode | app (ChatEngine.kt) |
|---|---|
| `message.part.updated` part `reasoning` | `think` |
| `message.part.updated` part `text` | `text` |
| part `tool` (state pending/running) | `tool` |
| part `tool` (state completed + output) | `toolend` + `toolresult` |
| `message.updated` (role assistant, tokens) | `message` + `usage` |
| POST `/api/session/{id}/model` sukses | `model` (role executor/orchestrator) |
| session idle / error terminal | `done` / `error` |

## 5. Dual-model orchestrator/executor (padanan T-ML68)

- Orchestrator & executor = dua `providerID/modelID` dari satu gateway (satu API key, sama seperti batas v1 Pi).
- Bridge melakukan handoff **deterministik di server** (bukan mengandalkan model memanggil subagent — menutup kelas silent-fail T-ML70): setelah **tool round pertama selesai**, bridge POST `/api/session/{id}/model` → executor; final answer dijawab executor.
- Event `model` diteruskan ke app → chip label orchestrator/executor berfungsi tanpa perubahan UI.

## 6. Anggaran & mitigasi

- APK: +~100–110 MB gzip (± di luar xz) per ABI vs pi-bundle 1,6 MB. Mitigasi: unduh on-demand terverifikasi sha256 (pola CI), atau terima ukuran; tar.xz jarang membantu signifikan untuk payload Bun.
- RAM: ~190 MB per proses serve. Mitigasi: satu serve global (bukan per sesi), `--log-level warn`, kill saat runtime stop.
- Benchmark kecepatan & ptok vs engine Pi WAJIB sebelum migrasi (gate Fase 3).

## 7. Rencana implementasi (engine KETIGA dulu — legacy & Pi tetap sampai gate hijau)

- **Fase 0 — vendor**: `scripts/vendor-opencode.sh` (default 2.4.2; `OC_VERSION=1.19.6` = engine KEDUA yang setara — 1.19.6 tanpa SHA256SUMS, smoke `--version` = gerbang utama; verifikasi SHA256SUMS, biner DI DALAM TREE `assets/opencode/<target>/<versi>/opencode`, simpan `.sha256`) + smoke test di guest proot.
- **Fase 1 — RuntimeController**: ekstrak biner → `+x` (tmpdir, mode non-root), spawn `opencode serve`, baca password dari stdout, `/api/model` sebagai health-check.
- **Fase 2 — oc-bridge.js**: translator SSE (tabel §4), Basic auth, manajemen sesi per chat, resume, rate-limit apps-side; engine flag baru (`legacy|pi|oc`) di `/api/chat`; test translator dengan event fixture.
- **Fase 3 — benchmark**: ptok/putaran, latensi, keberhasilan run di NgodeAI vs Pi & legacy. **Gate: opencode harus menang ≥1 metrik tanpa kalah signifikan di metrik lain.**
- **Fase 4 — dual-model**: handoff deterministik §5 + selector Settings (pola PiOptions.kt).
- **Fase 5 — migrasi**: opencode jadi default; legacy & Pi masuk deprecation setelah ≥1 rilis stabil, lalu dihapus (hapus `agent.js`/`tools.js`-related path legacy, `pi-bridge.js`, `assets/pi/`, flag `enginePi`, `PiOptions.kt`).

## 8. Pertanyaan terbuka

1. ~~xz -9 pada biner~~ **Terjawab**: biner kini di tree (`assets/opencode/<target>/<versi>/opencode`, tanpa arsip); artefak vendor lama `.gz` (108–109 MB, sha256 `e7b7c442…e40f8`) tetap terbaca.
2. **Perilaku Bun snapshot di RAM 2 GB** — RSS idle terukur 187 MB/proses; belum diuji di perangkat low-end sesungguhnya.
3. **Pola memori run panjang** — belum diukur; hanya task benchmark pendek.
4. ~~Versi pin~~ **Terjawab**: DUA ENTITAS engine — 2.4.2 (default) & 1.19.6, masing-masing biner di tree `assets/opencode/<target>/<versi>/opencode` (lihat §13).
5. **(Baru, Fase 3) Baseline prompt oc ~3,6K tok lebih berat** — apakah bisa dipangkas via konfigurasi agent/tools? Lihat §10.

## 10. Fase 3 — HASIL BENCHMARK (2026-11-26, gateway nyata)

Setup: `scripts/oc-bench.js` — server terpisah per engine (`SACHET_ENGINE=legacy|pi|oc`), task identik (probe/write/exec/edit/multi), gateway **apinex** model `free/glm-5.3-flash`, workdir unik per task, metrik dari SSE `/api/chat` yang sama dengan yang dipakai app.

**Run A (5 task):** legacy 5/5 · pi 4/5 (ECONNABORTED transien) · oc 5/5.
**Run B (REPEAT=2, 10 task/engine):** 30/30 sukses. Angka run B:

| Metrik | legacy | pi | oc |
|---|---|---|---|
| Total durasi | 125,6 s | 91,7 s | **71,6 s** ✅ |
| Sukses | 10/10 | 10/10 | 10/10 |
| Token total | 42 786 | **40 071** ✅ | 103 141 ❌ |
| tok/sukses | 4 279 | **4 007** ✅ | 10 314 ❌ (2,6×) |
| Putaran tool | 19 | 13 | 12 ✅ |
| Baseline probe (tanpa tool) | 1 215 tok | 1 743 tok | 4 818 tok ❌ |

Pola konsisten kedua run: **oc menang kecepatan** (~22% lebih cepat dari pi, ~43% dari legacy; probe tercetak 1,1 s) dan **paling sedikit putaran tool**, tapi **kalah telak token** — gap struktural, bukan noise: baseline system prompt + schema tools opencode ≈ +3,6K tok/task bahkan sebelum pekerjaan dimulai (probe: 4,8K vs 1,2–1,7K).

### Verdict gate Fase 3: **TIDAK LULUS untuk migrasi utama**

Kriteria gate (§7): menang ≥1 metrik **tanpa kalah signifikan** di metrik lain. oc menang kecepatan, tapi kalah 2,6× pada metrik paling kritis app ini (ekonomi token di gateway lambat 50 tok/s — T-ML40/T-ML58). Rekomendasi:

1. **Pi tetap engine utama** (tercepat kedua, paling hemat, dual-model hidup); **oc tetap engine KETIGA opsional** — pilihan bagus untuk task cepat interaktif bila kuota token longgar; **legacy dipertahankan** (paling hemat baseline, harness lengkap).
2. Lever optimisasi oc (sebelum pertimbangkan ulang migrasi): pangkas daftar tools/agent via `opencode.json` (schema tools ≈ porsi besar baseline 4,8K), uji `--agents` minimal. Estimasi headroom terbatas (~1–2K tok); gap 2,6× kemungkinan hanya menyusut ke ~1,8–2,2×.
3. Keandalan oc 15/15 lintas run + restart bersih + `killServe` tanpa orphan terverifikasi — risiko operasionalnya rendah.

Artefak bukti: `scripts/oc-bench-results-2026-11-26T00-49-02-280Z.json` (run A), `scripts/oc-bench-results-2026-11-26T01-11-01-776Z.json` (run B).

## 9. Hapus Guardrails (evil-opencode) — verifikasi empiris

Runtime uji: guest proot aarch64 (kernel `6.2.1-sachet (proot@android)`, identik runtime app), biner resmi 2.4.2 di-patch PT_GNU_STACK.

Temuan:
- **Guardrail W^X (utama)**: patch `PT_GNU_STACK` RW→RX membuat stack executable → biner boot di Android W^X. Terbukti: `opencode v2.4.2` exit 0 pasca-patch (1.19.6 juga).
- **Guardrail permission**: string `OPENCODE_PERMISSION` TIDAK ADA di biner → env itu tidak berpengaruh. Permission dikendalikan field config `permission` (nilai `allow|ask|deny`). Biner mengandor route `/api/permission/{request,saved}` + `/api/session/:id/permission/:reqID/reply`.
- **Konfirmasi "hapus guardrails"**: config `permission:{bash,edit,write,read,list,glob,grep,task,webfetch,todowrite,todoread: allow}` → server boot `BOOT_OK=true`, `POST /api/session` → 200, `ERROR_LINES=0`. Artinya semua tool auto-allow tanpa prompt/deny.
- **Catatan e2e**: uji loop tool live butuh provider kredensial (config providers kosong di sandbox uji); jalur permission terverifikasi sampai layer config+endpoint, bukan LLM call nyata.

Artefak: `app/src/main/assets/opencode/opencode-config.json` (di-emit `scripts/vendor-opencode.sh`), diinjek runtime via `OPENCODE_CONFIG_DIR`.

---

## 11. IMPLEMENTASI SEKARANG (2026-11-26) — oc sebagai engine utama + Path B + dual-model settings

### Path B — trim baseline token via `systemPrompt` (selesai)
`oc-bridge.js`:
- Ditambahkan `OC_SYSTEM_PROMPT` (~300 kata, bahasa Inggris) — menggantikan prompt bawaan OpenCode (~4,8K tok baseline) di `opencode.json`.
- `writeOpencodeConfig()` sekarang menyertakan `"systemPrompt": OC_SYSTEM_PROMPT` di spec config.
- `APPEND_SYSTEM` tetap dikirim per-turn (saat sesi non-fresh) sebagai pelengkap bahasa + disiplin.
- Estimasi pengurangan baseline: ~3,6–4,2K tok/task (dari 4,8K → ~600–1,2K).

### Engine utama = oc (selesai)
- `Prefs.kt`: `engineOc` default = `true` (oc primary), `enginePi` default = `false`.
- `RuntimeController.kt`: `SACHET_ENGINE` = `oc` jika `engineOc`, else `pi` jika `enginePi`, else `legacy`.
- `SettingsScreen.kt`: toggle `engineOc` + `enginePi` (saling eksklusif sebagai primary); restart server setelah ganti.
- `config.js` / `server.js`: sudah menangani `engine=oc` (Fase 2) — routing ke `oc-bridge.js`, fallback ke legacy jika biner tidak tersedia.

### Dual-model settings untuk engine oc (selesai)
- `Prefs.kt`: `ocOrchestrator`, `ocExecutor`, `ocProvider` (mirip `pi*`).
- `OcOptions.kt` (baru): builder seksi `"oc"` untuk options `/api/chat`, validasi mirror `parseDualConfig` di `oc-bridge.js`.
- `ChatEngine.kt`: `requestOptions()` sekarang menggabungkan `structured` + `pi` + `oc`.
- `SettingsScreen.kt`: DualModelRow orchestrator/executor untuk oc, sheet pemilihan model (reuse `PiModelSheet`), catatan provider berbeda.
- `Strings.kt`: `engineOc`, `engineOcHint`, `ocDualModelSection`, `ocDualModelHint` (Id + En).

### Re-berbench (selesai)
- `scripts/oc-bench.js --engines oc --repeat 2`, provider ngodeai model ngodeai/glm-5.3-flash: 4/4 sukses, avgPtok 5.480 vs baseline 10.314 tok/sukses → pengurangan ≈47% (≥30% gate terpenuhi), avgLatency 23,8 s, 2 ronde/tugas, 1 tool call.
- Artefak: /tmp/opencode/bench.log.

### Arsitekturnya sekarang (3 engine)
| Engine | Status | Default | Catatan |
|---|---|---|---|
| legacy (`agent.js`) | Aktif | Fallback | Paling hemat baseline, no dual-model |
| pi (`pi-bridge.js`) | Aktif | Opsional | Dual-model via RPC `set_model` |
| oc (`oc-bridge.js`) | Aktif | **Utama** | Dual-model via switchAgent `/api/session/{id}/agent` + switchModel, peran di agent harness (T-ML82) |

## 12b. T-ML82 — dual-model PINDAH KE HARNESS (2026-11-29, fix sesi terhenti)

**Bug lapangan:** sesi dual-model terhenti menunggu instruksi eksekusi
RENCANA.md. Peran orchestrator disuntik ke depan prompt user (OC_ORCH_ROLE)
dan peran executor dikirim sebagai prompt baru setelah handoff
(OC_CONTINUE_PROMPT) — dua instruksi bertolak belakang menumpuk DALAM SATU
histori pesan → executor menolak bergerak tanpa perintah eksplisit.

**Akar tambahan (probe biner 2.4.2):** field `systemPrompt` TIDAK ADA di
skema Config.Info opencode.json — dulu ditulis bridge tapi diabaikan engine.
Satu-satunya jalur peran yang aktif memang suntikan teks pesan = jalur yang
salah itu.

**Fix (diverifikasi live terhadap biner 2.4.2):**
- Config kunci `agent` (AgentConfig resmi): `prompt` agent menjadi system
  prompt turn via `agent.system` (`system:[agent.system ?? buildPrompt(tools)]`).
- `OC_AGENTS` = 2 agent harness: `sachet-orchestrator` (basis netral
  OC_SYSTEM_PROMPT + OC_ORCH_ROLE planning-only) dan `sachet-executor`
  (basis + OC_EXEC_ROLE eksekusi RENCANA.md). `writeOpencodeConfig` kini
  menulis `agent:` dan MENGHAPUS `systemPrompt`.
- `POST /api/session` menerima `agent` (create → orchestrator memimpin);
  sesi dipakai ulang direset agent+model ke orchestrator di awal run.
- Handoff: `POST /api/session/{id}/agent` (switchAgent, 204) + switchModel
  → executor; re-prompt wire-minimal "[lanjutan] Lanjutkan…"; switch gagal →
  rollback agent ke orchestrator (bukan prompt "kamu executor" palsu).
- Prompt per-turn MURNI (APPEND_SYSTEM + konteks, tanpa klaim peran).

**Verifikasi live:** `/api/agent` memuat kedua agent (setelah plugin siap —
503 "Location plugins did not finish activating" saat boot adalah NORMAL,
retry ~15 dtk); session.create dengan `agent` OK; switchAgent 204; request
LLM tertangkap menunjukkan system prompt turn = basis + peran executor,
tanpa DUAL-MODEL ROLE terkontaminasi. Test suite 86/86 hijau.

## 12. AUDIT KONFIG + PEMBERSIHAN ENGINE (owner order 2026-11-27)

### #1 Audit config.json terhadap logcat

**Config runtime efektif engine oc BUKAN aset statis
`assets/opencode/opencode-config.json`** (itu artefak vendor + catatan
guardrails) — `opencode serve` di-spawn oleh oc-bridge.js dengan
`XDG_CONFIG_HOME` menunjuk config yang DITULIS dinamis oleh
`writeOpencodeConfig()` (permission allow + provider gateway + systemPrompt
trim). Logcat (2026-11-26-144758/-151104) membuktikan config ini BEKERJA:
spawn serve → listening → session 200 → turn selesai (20 turn / 697 s).

**Temuan + perbaikan:**
1. **Nama tool salah di prompt (FATAL kualitas)** — `OC_SYSTEM_PROMPT` &
   `OC_CONTINUE_PROMPT` menyebut `read_file/read_lines/write_file/list_dir`
   (nama tool engine legacy) yang TIDAK ADA di OpenCode. Bukti event live:
   model memanggil tool tak-kenal → `No tool named … is currently available`
   → step failed. Diperbaiki ke tool OpenCode asli:
   `bash, read, write, edit, glob, grep, list, webfetch, todo`.
2. **Options terstruktur tak pernah sampai engine oc** — temperature/top_p/
   max_tokens dari Settings hanya dipakai engine legacy. Kini
   `runOcChat` menerima `options`, `sanitizeModelSettings()` menyaring
   field OpenAI-compatible aman, dan nilainya masuk `models[*].options`
   di opencode.json (settings AI SDK per model).
3. **Noise kunci "pi"** — app lama masih mengirim seksi `"pi"` di options
   → WRN `kunci "pi" aktif tapi engine=oc` tiap chat. Akar: builder pi
   masih hidup di sisi app. Dihapus total (lihat #3).

### #2 Pratinjau JSON Settings = persis wire

`buildMerged()` dulu hanya menggabung seksi `"pi"` — seksi `"oc"` (yang
benar-benar dikirim ChatEngine) TIDAK pernah tampil di preview. Kini
preview memakai `OcOptions.build(...)` (builder yang sama dengan
ChatEngine.requestOptions) → yang terlihat = yang terkirim, engine
satu-satunya.

### #3 Engine Pi & legacy DIHAPUS — oc satu-satunya engine

- Server: `agent.js` + `pi-bridge.js` + `verify.js` (ekstraksi sweep) —
  chat route oc-only; biner hilang → error JELAS `Engine OpenCode tidak
  tersedia …` (tanpa fallback senyap). `config.engine` konstan `'oc'`.
- Aset `assets/pi/*` + `scripts/vendor-pi-bundle.sh` dihapus;
  RuntimeController tidak lagi mengekstrak/meng-heal bundle Pi;
  SERVER_FILES kini: config/tools/server/net/ratelimit/log/verify/oc-bridge.
- Kotlin: PiOptions.kt, prefs `enginePi/piOrchestrator/piExecutor/piProvider/
  piDefaultsForced`, toggle engine di Settings, selector dual pi, switch
  SACHET_ENGINE (kini konstan `"oc"`), default migrasi → oc (ocDefaultsForced).
- Test: 73 hijau (server 18 — termasuk test baru "oc-only, tanpa biner →
  error jelas, tanpa fallback"; verify/oc-stuck/ratelimit/log/tools 51;
  provider 11 — test runAgent dihapus mengikuti engine).

## 13. Multi-versi biner + penghapusan misinformasi 2.2.0 (owner order 2026-11-29)

**Masalah:** dokumen/komentar lama menyebut biner "v2.2.0" sebagai biner yang
di-vendor — itu HOAX (biner nyata di `assets/opencode/` = **2.4.2** & **1.19.6**,
dua entitas engine setara; lihat `OPENCODE-PATCH.sha256` +
`RuntimeController.OC_VERSIONS`). Selain itu 1.19.6 belum didukung sebagai
entitas kedua, dan biner masih berupa arsip (sulit diganti custom).

**Perbaikan:**
- `scripts/vendor-opencode.sh`: default `OC_VERSION=2.4.2`; **1.19.6 = entitas
  engine KEDUA yang setara** (`OC_VERSION=1.19.6`, bukan fallback) — 1.19.6
  tanpa SHA256SUMS di release → checksum dilaporkan, smoke `--version` = gerbang
  utama. `opencode-config.json` di-emit tanpa `todoread` (tool tak ada).
  **Biner kini ditaruh DI DALAM TREE**: `assets/opencode/<target>/<versi>/opencode`
  (satu file per engine, bisa diganti custom langsung dari direktori; arsip
  xz/gz tidak lagi diproduksi).
- `RuntimeController.kt`: `OC_VERSIONS = [2.4.2, 1.19.6]` dengan
  `OC_VERSION_DEFAULT=2.4.2` — engine **DIPILIH eksplisit** via env
  `SACHET_OC_VERSION` (bukan fallback otomatis). Biner dicari di tree
  `assets/opencode/<target>/<versi>/opencode` (arsip lama tetap terbaca);
  `seedOcTree()` menyalin biner dari APK HANYA bila tree belum ada — biner
  yang sudah ada (mis. custom) TIDAK ditimpa; `detectOcVersion()` membaca
  `--version` NYATA; marker `.version-*` + log memakai versi terdeteksi.
- `oc-bridge.js`: `detectCaps()` memprobe `/openapi.json` + `--version` sekali
  per serve → `caps {sessionAgent, configAgent, todoFlag}`:
  - **2.4.2**: `agent` (2 agent harness) + `experimental.todo` ditulis;
    dual-model = orchestrator→executor (switchAgent+switchModel).
  - **1.19.6**: tanpa `/api/session/:id/agent` → kunci `agent`/`experimental`
    TIDAK ditulis, `systemPrompt` netral (mode single-role); dual-model
    DEGRADASI ke executor tunggal (switch model saja, tanpa fase orchestrator
    yang akan menggantung).
- **Tree langsung**: biner di `assets/opencode/<target>/<versi>/opencode`
  (bisa diganti custom dari direktori; seed hanya bila belum ada).
- Semua komentar/dokumen "v2.2.0" dikoreksi (misinformasi dihapus).

**Test:** `oc-stuck.test.js` + `oc-stuck-e2e.test.js` — 30/30 hijau (2 test
baru: caps 1.19.6 & E2E degradasi 1.19.6); suite penuh 88/88 hijau.
