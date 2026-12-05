# Coding Sachet

Asisten **AI coding agent di Android** — lingkungan Ubuntu 24.04 berjalan tanpa root lewat **proot**, dengan **agent server Node.js** yang menjalankan OpenCode dan terhubung ke penyedia OpenAI-compatible:

- **APInex** — `https://api.apinex.bond/v1` ([apinex.bond](https://apinex.bond))
- **NVIDIA NIM** — `https://integrate.api.nvidia.com/v1` ([build.nvidia.com](https://build.nvidia.com))
- **100milionseek** — `https://100milionseek.top/v1`
- **NgodeAI** — `https://llm.ngodeai.net/v1`
- **XingChi** — `https://api.xingchiapi.com/v1`
- **Custom** — Base URL dan API key sendiri, di onboarding atau Pengaturan

Lingkungan (rootfs Ubuntu + Node.js) **dibundel di dalam APK** dengan kompresi ultra (xz) — first-run **tanpa unduhan apa pun**.

## Fitur

- **Pilihan penyedia AI**: key dan model Plan/Build disimpan terpisah per penyedia. Chat memakai workflow bawaan OpenCode; pilih Plan untuk merencanakan atau Build untuk implementasi, lalu kirim pesan. Dua model memerlukan dukungan pemilihan agent pada engine. XingChi muncul setelah NgodeAI; daftar model diambil dari gateway. XingChi/Custom tidak diasumsikan gratis atau memiliki API kuota.
- **Custom OpenAI-compatible**: isi Base URL lengkap, misalnya `https://gateway.example/api/v1`, dan API key. Path dipertahankan tanpa menambahkan `/v1`; kredensial dalam URL, query, dan fragmen ditolak. Mengubah endpoint menghapus pilihan model dan status verifikasi Custom sebelumnya.
- **Percakapan terpisah**: setiap chat memakai identitas sesi engine sendiri. Chat bersamaan mengantre; Stop membatalkan giliran tanpa retry otomatis. Teks parsial disimpan berkala dan dipertahankan saat koneksi terputus.
- **Environment in-APK**: Ubuntu 24.04.5 + Node.js dikompres `xz -9e` — dibongkar sekali ke penyimpanan aplikasi, tanpa unduhan berulang
- **Split ABI**: satu APK per arsitektur (arm64-v8a, x86_64) — pasang yang cocok dengan perangkatmu. Android ARM 32-bit tidak didukung oleh engine OpenCode.
- **Chat + agent coding**: streaming SSE, thinking/reasoning, *tool calling* multi-putaran — ganti model/penyedia di tengah sesi aman (riwayat lintas model di-*healing* otomatis: id tool-call disintesis, putaran terhenti dilipat rapi)
- **Dua tab per sesi chat**: **Prompt** (percakapan + composer) dan **Project tree** — pohon folder proyek yang bisa dibentangkan per folder; ketuk file untuk pratinjau, muat ulang otomatis setiap giliran selesai
- **Satu proyek per folder**: setiap chat baru dimulai dari popup nama proyek — foldernya `<folder kerja>/nama-proyek` di path default (`/sdcard/coding-sachet`), dibuat otomatis, dan tool `bash` agent berjalan di dalamnya (workdir per-request di body `/api/chat`); sesi lama tanpa proyek tetap memakai workdir utama
- **Preset tugas**: *Coding*, *Brainstorming*, *Menulis*, *Analisis* di Pengaturan → Konfigurasi JSON. Preset memakai sampling bawaan model dan instruksi tugas opsional. Editor mendukung `temperature`, `top_p`, `max_tokens`; opsi lain atau nilai tidak valid ditolak. Perubahan manual ditandai **Kustom**, preview draf dibedakan dari opsi tersimpan, dan reset konfigurasi terpisah dari reset model. Pilihan Plan/Build tetap eksplisit. Konfigurasi lama dipertahankan sampai pengguna menyimpan penggantinya atau memilih preset.

- **Effort per model**: kontrol **Effort** tersedia di chat dan Pengaturan. Level mengikuti enum atau nilai effort eksplisit di `variants` katalog gateway; nama model/variant tidak dijadikan tebakan. Katalog tanpa metadata ditandai **dukungan belum diketahui**, dengan pilihan bawaan provider. Pengaturan terpisah per provider, endpoint, model, dan engine. Opsi thinking berada di bagian tersendiri; override effort memerlukan engine 2.4.2.
- **Eksperimen delegasi native dual-model** belum aktif pada aplikasi. Lihat [audit dan probe CI terisolasi](docs/native-delegation-audit.md).
- **Sampling per engine**: opsi sampling manual didukung jalur 2.4.2. Engine 1.19.6 memakai default native dan menolak opsi sampling nonkosong dengan pesan jelas; preset bawaan tetap dapat digunakan.
- **Ramah VPN**: daftar DNS sistem Android (ikut jaringan/VPN aktif) didorong ke guest lewat `POST /api/dns` + retry koneksi singkat — perbaiki "Koneksi ke gateway gagal: fetch failed" saat VPN menyala
- **Meter token di atas kolom chat**: kanan = sisa kuota APInex sebagai **angka aktual utuh** (mis. `19.300.000`, dari satu API resmi `/v1/subscription`, tanpa fallback non-resmi), kiri = **pemakaian token sesi ini** dilaporkan gateway per putaran (`stream_options.include_usage`; bila gateway tidak mendukung, field otomatis dilepas) — keduanya diperbarui tiap akhir giliran, chip kuota bisa diketuk untuk menyegarkan
- **Ekonomi token agent**: yang dikirim ke model hanyalah jendela head+tail ±4 KB dari output tool (histori app & UI tetap lengkap), hasil tool lama dilipat jadi satu baris saat konteks membesar, ada tool `read_lines` untuk membaca bagian tengah file besar, dan giliran dihentikan otomatis bila pemakaian melewati batas sesi (100 rb token, bisa diubah `SACHET_SESSION_BUDGET_TOKENS`)
- **Kartu tool yang bisa dibentangkan**: `bash`, `read_file`, `read_lines`, `write_file`, `list_dir` — argumen + output lengkap
- **Mode root (HP rooted)**: aktifkan "Akses root perangkat" di Pengaturan — server berjalan via `su`, seluruh penyimpanan perangkat muncul sebagai folder `/device` dan bisa dijelajahi dari tab File (termasuk `/data/data`, `/system`)
- **File browser & editor** untuk workdir `/sdcard/coding-sachet` di penyimpanan bersama (fallback otomatis `/root/work` bila penyimpanan tidak tersedia) — plus folder baru, dan navigasi ke atas
- **Model otomatis** ditarik dari penyedia aktif (`/v1/models`), bisa dicari; filter *gratis saja* untuk APInex (`free/`)
- **API key milik sendiri**: diinput pengguna, disimpan di perangkat, divalidasi langsung ke penyedia (NIM: POST `/chat/completions` mini — `/v1/models`-nya publik, tidak bisa memvalidasi key)
- **Alat developer lengkap** (opsional, via apt): git, ripgrep, curl, wget, jq, tree, htop, zip/xz, python3 + pip + venv, build-essential (gcc/g++/make), sqlite3, pkg-config — dipasang sekali dari Pengaturan agar agent siap kerja
- **UI dwibahasa**: Indonesia (default) / English
- Nol dependensi npm di sisi server

## Instalasi

Ambil APK dari [Releases](https://github.com/hoshiyomiX/coding-sachet/releases) (tag **beta**, aset `coding-sachet-*.apk`), lalu pilih sesuai arsitektur perangkat:

| Aset | Perangkat | Node di dalam APK |
|---|---|---|
| `*-arm64-v8a.apk` | HP modern (praktis semua saat ini) | v26.13.0 |
| `*-x86_64.apk` | Emulator / Chromebook | v26.13.0 |

- Android 8.0+ (minSdk 26)
- `targetSdk 28` **disengaja**: Android 9+ melarang eksekusi biner dari direktori data aplikasi — syarat mutlak proot. Karena itu distribusikan sebagai file APK, bukan lewat Play Store.
- Aplikasi ini memakai applicationId dan tanda tangan baru — **uninstall aplikasi versi lamanya dulu** bila ada, lalu first-run: izinkan storage, pilih penyedia, masukkan API key (APInex: `sk-apx…` dari [apinex.bond](https://apinex.bond) · NIM: `nvapi-…` dari [build.nvidia.com](https://build.nvidia.com)), dan environment dibongkar dari APK (tanpa internet).

## Arsitektur

```
APK (Compose UI, Kotlin)
 ├─ jniLibs/<abi>/libproot*.so, libtalloc.so, libandroid-shmem.so
 ├─ assets/env/ubuntu-rootfs.tar.xz   ← CI: gunzip | xz -9e (±17 MB)
 ├─ assets/env/node-runtime.tar.xz    ← official nodejs.org
 ├─ assets/runtime-libs/libatomic-<arch>.so → dicopy ke guest /usr/lib/<triplet>
 ├─ assets/server/*.js   → dicopy ke /opt/sachet di dalam guest
 └─ RuntimeController: ekstrak env dari APK (dekoder xz pure-Java) → proot → watchdog
GUEST (proot Ubuntu): node /opt/sachet/server.js  ↔  127.0.0.1:8765
APP ↔ server lokal: /api/chat (SSE; body.workdir = folder proyek sesi), /api/models, /api/fs*   (header X-Sachet-Key + X-Sachet-Provider)
SERVER ↔ OpenCode ↔ GATEWAY: penyedia terpilih (OpenAI-compatible, function calling)
```

- Satu build pass per ABI di CI: rootfs + node tarball yang sesuai arsitektur diisi ke nama aset yang sama, lalu Gradle memaketkan jniLibs ABI itu saja (`-Pabi`). `versionCode = run_number × 10 + indeks ABI` (arm64=1, armv7=2, x64=3).
- Server lokal hanya mendengarkan `127.0.0.1`; API key dikirim via header `X-Sachet-Key` dan tidak pernah meninggalkan perangkat selain ke penyedia yang dipilih.
- Per penyedia: base URL, hint batas laju 429, `max_tokens` (NIM memintanya eksplisit; APInex memakai default gateway). Default model NIM `nvidia/nemotron-3.5-bolt-e4b`; model EOL dijawab 410 oleh NIM dengan pesan jelas.
- Daftar model: utamanya via server lokal (cache 5 menit per endpoint+key); bila jalur jaringan guest lambat/gangguan, app **fallback langsung ke penyedia** — jalur yang sama dengan validasi key. Chat selalu via guest dan OpenCode (butuh eksekusi tool). Custom mengirim endpoint lewat header `X-Sachet-Base-Url`; identitas percakapan dikirim lewat `sessionId` pada body chat.
- Semua path tool dipenjara di *allowed roots* (`/root`, `/tmp`, `/sdcard`).
- Keamanan unduhan env: sha256 rootfs & node **diverifikasi di CI** sebelum masuk APK; integritas berikutnya dijamin oleh tanda tangan APK itu sendiri.

## Format log (standar debug)

Semua baris log — sisi server (`assets/server/log.js`) maupun sisi app (`Logx.kt`) — memakai **satu format** agar mudah difilter dan dibaca saat menelusuri bug:

```
server (stdout → log aplikasi + logcat):   HH:MM:SS [LVL] [modul] pesan
app (logcat, tag CS):                      [modul] pesan        ← level & waktu dari logcat
```

- **LVL**: `DBG` (lifecycle verbos), `INF` (event kunci), `WRN` (masalah yang pulih sendiri), `ERR` (kegagalan yang terlihat user). `SACHET_QUIET=1` mematikan baris `DBG` server.
- **Modul server**: `cfg` config · `srv` HTTP/route · `agt` loop agent · `net` fetch/retry · `rlm` rate limiter · `tool` tool bash/file.
- **Modul app**: `app` boot · `api` AgentApi · `chat` ChatEngine · `rt` runtime/proot · `svc` foreground service · `store` ChatStore.
- Lihat semuanya dari PC: `adb logcat -s CS` (server ikut karena stdout-nya diteruskan ke logcat tag `CS`). Di dalam app: Pengaturan → *Log server* (30 baris terakhir).
- **Dump log di dalam app** (tanpa PC): Pengaturan → *Log debug (logcat)* → *Dump logcat*. Menjalankan `logcat -d -v threadtime,year --uid=<uid aplikasi>` — **hanya baris milik Coding Sachet** (proses app + server proot/node: log tag `CS`, `chatty`, `System.err`, crash native, dll), semua tag tanpa whitelist, lengkap dengan kolom PID+TID ala logcat sungguhan, plus header konteks (versi app, perangkat, Android, jaringan+status VPN, status server). Log aplikasi lain / sistem **difilter demi fokus**; logcat penuh semua proses tetap bisa diambil via `adb logcat` dari PC. Bila logcat OEM menolak `--uid`, otomatis mundur ke `--pid` lalu tanpa filter (header mencatat perintah yang benar-benar dipakai). Output dibatasi 10 MB terbaru (kepala terlama dibuang lebih dulu). Dump disimpan ke `/sdcard/coding-sachet/logs/logcat-<waktu>.txt` (muncul di layar Berkas) dan bisa dibagikan langsung. Sejak 1.0.26 dump juga menyisipkan **300 baris terakhir panel *Log server* in-app** di bagiannya sendiri — logcat bisa memangkas diam-diam baris milik app sendiri, panel in-app tidak.
- Aturan privasi: **tidak pernah** ada API key, isi pesan chat, atau isi file di log — hanya id sesi, nama model, hitungan, path, dan teks error.

## Status model NIM: dicek live di dalam app

Katalog `/v1/models` NIM memuat ±84 entri, tetapi mayoritas bukan endpoint chat yang terdeploy untuk key biasa (404 "Function … not found", embedding/rerank, atau timeout). Karena daftar model hidup/mati **berfluktuasi harian** (T-ML24: `minimax-m3.1-flash` mati, `google/diffusiongemma-26b-a4b-it` pulih, dalam 24 jam), titik hijau/merah di pemilih model TIDAK lagi membaca daftar yang dibakar di APK — aplikasi **memverifikasi langsung ke gateway** lewat `POST /api/verify-models` di server agent: tiap model diuji satu panggilan chat streaming mini (`max_tokens 16`, hidup begitu chunk data pertama tiba — jalur SSE yang sama dengan chat sungguhan, jadi model yang hanya menjawab via streaming pun terhitung hidup), di-pacing bucket 15 RPM yang sama dengan chat agar tidak pernah mengganggu percakapan.

Perilaku di pemilih model: saat daftar termuat dan hasil verifikasi sudah **basi (12 jam)** atau belum ada, sweep berjalan otomatis di latar belakang — titik terisi progresif (hijau = menjawab, merah = ditolak/timeout, abu-abu = belum diperiksa), ada tombol *Periksa ulang* dan *Batal*, dan waktu pemeriksaan terakhir tercatat. Hasil tersimpan di perangkat; sweep lanjut jalan walau sheet ditutup. Urutan pemeriksaan mengutamakan model yang sedang dipakai lalu model yang terakhir hijau. Di NIM model yang menjawab berlencana `free`; di APInex lencana `free` mengikuti prefiks `free/` + flag `allowFree` dari katalog publik (`apinex.bond/api/public/models`, juga dicek live — tanpa token chat). Uji ulang manual dari PC tetap bisa: `NIM_KEY=nvapi-… node tools/nim-models-probe.js` (key hanya via env, tidak pernah disimpan).

## Pengembangan

```bash
# uji server agent (mock gateway untuk kedua penyedia, tanpa perlu Android)
(cd app/src/main/assets/server && node --test test/*.test.js)

# Siapkan kedua engine untuk ABI yang akan dibuild (Node.js + curl + tar).
for version in 2.4.2 1.19.6; do
  OC_VERSION="$version" SACHET_OC_SKIP_SMOKE=1 bash scripts/vendor-opencode.sh arm64-v8a
done
# Opsional: uji engine asli + provider mock lokal + eksekusi bash (tanpa key).
SACHET_OC_BIN=/path/to/opencode node scripts/smoke-opencode.js
# build APK lokal (default arm64; Ubuntu/Node/runtime-libs juga perlu disiapkan seperti di CI)
./gradlew assembleDebug
```

CI (`.github/workflows/release.yml`): test server → per ABI { siapkan Ubuntu/Node + kedua engine OpenCode dengan checksum yang dipatok → uji engine asli x64 dengan provider mock dan tool bash → build → verifikasi arsip, manifest, checksum dan arsitektur ELF dari APK final } → verifikasi `apksigner` → Release tag **beta** + artifact. Build APK ditolak bila aset engine belum disiapkan. Engine 2.4.2 berasal dari upstream; 1.19.6 berasal dari [winmin/evil-opencode v1.19.6-unguarded](https://github.com/winmin/evil-opencode/releases/tag/v1.19.6-unguarded). Script vendor tidak memodifikasi binary dan mengemas aset sebagai `.tgz`. `/health` membedakan server hidup (`ok`) dan engine yang berhasil boot (`chatReady`); aplikasi hanya menampilkan runtime siap ketika keduanya terpenuhi. Data/cache engine dipisahkan per versi agar pergantian 2.4.2 ↔ 1.19.6 tidak mencampur database.

APK release ditandatangani **keystore stabil yang dikommit di repo privat ini** (`keystore/release.jks`, PKCS12, CN=Coding Sachet) — runner CI membangkitkan kunci debug acak per-run sehingga tanpa keystore stabil, update in-place Android akan selalu gagal.
