# Validasi release engine chat

Release hanya mendukung `arm64-v8a` dan `x86_64`. Kedua versi engine wajib
disiapkan lewat `scripts/vendor-opencode.sh` sebelum merge assets. Pin SHA256
ada di `scripts/opencode-releases.json`: arsip upstream untuk 2.4.2 dan binary
langsung dari rilis `winmin/evil-opencode v1.19.6-unguarded` untuk 1.19.6.
Binary tidak dipatch oleh script vendor. Arsip APK memakai ekstensi `.tgz`
agar merger aset Android tidak membuka wrapper `.gz` dan mengubah nama file.
Gradle menolak aset hilang. CI memeriksa arsip, manifest, ukuran, SHA256 dan
machine ELF langsung dari APK release/debug dengan `verify-engine-apk.py`.
Validator juga menolak aset tambahan/duplikat, termasuk arsip versi lama dan
metadata patch. `OPENCODE-PATCH.sha256` dan konfigurasi blanket permission lama
tidak lagi disertakan dalam APK; sumber pin aktif hanya `opencode-releases.json`.
Pin 1.19.6 disalin dari metadata aset GitHub rilis yang dipilih; binary fork
tersebut belum diunduh atau diuji lokal pada perubahan source ini.

`scripts/smoke-opencode.js` memakai binary asli dan provider HTTP mock lokal.
Ia mengharuskan dua request provider: tool bash benar-benar dieksekusi,
hasilnya dikirim kembali ke provider, lalu jawaban akhir mencapai pesan app.
CI menjalankan smoke test ini pada kedua engine x64 dalam job matrix terpisah
sebelum build Android. Setiap versi memakai runner bersih; kegagalan salah satu
versi tidak membatalkan pemeriksaan versi lainnya. Tes ini tidak membutuhkan
API key eksternal. Tes proxy di suite server tetap meliputi error, Stop,
antrean, isolasi percakapan, pemulihan konteks dan perubahan opsi.

Runtime mengekstrak binary ke staging, memvalidasi sebelum publikasi atomik,
dan menguji versi di guest. Aset terkompresi dibaca dengan `AssetManager.open()`.
`/health` membedakan server hidup dengan `chatReady` (executable dan versi
tervalidasi), serta `engineLive` (proses konfigurasi aktif siap). Health tidak
menyalakan serve sementara. Prewarm/chat menguji boot API yang mengembalikan
JSON; HTML fallback halaman web tidak dianggap bukti API sehat. Lihat
[pengukuran latensi](chat-latency.md) untuk trace, cache dan siklus prewarm.
Bridge menolak versi selain 2.4.2/1.19.6 dan versi yang berbeda dari pilihan
runtime. Jalur marker instalasi yang sudah cocok tetap memeriksa versi binary.

Database/cache engine dipisahkan per versi. Pergantian versi membangun ulang
sesi dari seluruh transcript app, termasuk reasoning dan hasil tool. Payload
prompt dan event disesuaikan dengan API engine yang terdeteksi.
Pada 1.19.6, event `session.next.*` dinormalisasi dan prompt dibungkus sebagai
`{prompt:{text}}`. Jawaban final menunggu konfirmasi idle; bila endpoint
`/wait` mengembalikan 503 karena belum diimplementasikan, bridge memeriksa
snapshot sesi aktif. Selesainya langkah tool tidak dianggap selesainya turn.
Stop maupun berakhirnya fase menutup request konfirmasi idle yang tertunda.
Jika skema prompt menyediakan `resume`, bridge mengirim `resume: true` secara
eksplisit agar penerimaan pesan juga meminta eksekusi agent loop. HTTP 200 dari
admission saja bukan bukti bahwa provider telah dipanggil.

Run Release #102 gagal pada smoke 1.19.6 setelah 90 detik: prompt diterima,
tetapi jumlah request provider tetap nol. Smoke 2.4.2 dan tes Kotlin lulus.
Perubahan resume dicakup mock yang memisahkan admission dari eksekusi; konfirmasi
perilaku binary asli tetap dilakukan di CI, tanpa menjalankan fork lokal.

Bridge memakai hasil deteksi API untuk fork maupun upstream. Pemilihan agent
memerlukan endpoint `/api/session/{id}/agent` yang terdeteksi; nomor versi
tidak cukup untuk menganggap fitur ini tersedia.
Deteksi agent mensyaratkan metode POST. Schema prompt diselesaikan melalui
referensi lokal `$ref` dan komposisi `allOf`, dengan perlindungan siklus.

Validasi perbaikan audit: 109/109 tes server lulus. Packaging sintetis pada
ARM64/x64 lulus serta menolak bundel rusak, arsip 2.2.0, metadata patch dan
konfigurasi permission lama. Pemeriksaan sintaks JavaScript dan diff lulus.
Percobaan `:app:testDebugUnitTest --offline` masih terhalang lokasi Android SDK.
Binary fork tidak diperiksa atau dijalankan lokal pada validasi ini.
Watchdog membedakan event global, aktivitas sesi, dan progres generasi.
SSE mendukung CRLF/LF, JSON multiline, dan frame terpotong antar-chunk;
pesan fallback menyimpan snapshot teks, reasoning, dan hasil tool tanpa replay
ganda. Pemilihan agent/model yang gagal membuang sesi sebelum prompt baru
dikirim; tidak ada kelanjutan otomatis pada peran lain. Log diagnostik memuat
profil kemampuan, bentuk payload, jenis event, dan jumlah request provider.

Validasi lokal menggunakan mock engine dan fixture sintetis. Binary fork
1.19.6 tidak diunduh, diperiksa, atau dijalankan lokal untuk perubahan ini.
Smoke test di CI memastikan respons berperan
`tool` dengan ID panggilan yang cocok membawa hasil bash kembali ke provider.
Build/unit test Gradle Android masih terhenti karena SDK belum tersedia.
Hasil mock tidak membuktikan izin atau perilaku agent pada engine asli,
rendering Compose, maupun APK final.

## Workflow stock OpenCode

### Kontrak hasil tool

Bridge menggabungkan event panggilan/hasil berdasarkan sesi, pesan engine, dan ID
panggilan. Replay memperbarui entri yang sama; hasil terlambat dan snapshot tool
yang sudah selesai tetap disimpan. Langkah tanpa hasil tidak menghasilkan sukses
buatan. ID native tetap dipakai untuk percakapan engine; kunci UI memakai identitas
pesan agar ID panggilan yang sama pada pesan berbeda tidak tertukar.

Teks, blok konten, objek hasil, status eksplisit, dan metadata engine dipertahankan.
Representasi tampilan dibatasi 128 Ki karakter dengan penanda truncation dan ukuran
asal; live dan riwayat memakai teks yang sama. Data terstruktur disertakan bila
ukurannya masih dalam batas. Panel shell menampilkan perintah, cwd dan exit bila
tersedia; file menampilkan sasaran/window baca; pencarian menampilkan pola dan scope.
Argumen mentah dan hasil/metadata JSON dapat dibuka tanpa menjalankan ulang tool.
Checkpoint menyimpan panggilan dan hasil yang sudah selesai untuk pemulihan setelah
aplikasi terhenti. Field tambahan bersifat opsional bagi riwayat lama.

Tes mock mencakup replay, terminal-only, hasil terlambat, ID yang dipakai ulang,
struktur campuran, keluaran kosong, serta truncation. Smoke CI kedua engine juga
memeriksa satu panggilan bash beserta status, hasil tersimpan, dan kesamaan output
live/riwayat. Build Android dan smoke binary asli tetap memerlukan CI.

Release run `47336523038` pada `1303502` gagal pada kedua smoke engine:
1.19.6 mengirim event tool tetapi panggilannya tidak tersimpan, sedangkan
2.4.2 tidak meneruskan `enable_thinking` ke body provider. Pemetaan reasoning
kini menulis field body sebagai opsi model kompatibilitas yang datar, agar
migrator 2.4.2 memindahkannya ke overlay body model. `reasoningEffort` tetap
memakai opsi native. Bridge juga menerima field ID panggilan eksplisit dan
alias identitas pesan, serta mengabaikan completion tanpa ID agar tidak
membuat hasil yatim. Regresi mock mencakup replay hasil gagal dan korelasi
riwayat untuk variasi ID tersebut.

Bentuk field event 1.19.6 belum terbukti dari log run yang gagal; smoke kini
mencatat nama/tipe field event tool dan nama field request provider tanpa
mencetak argumen atau body. Assertion kontrak tool dan reasoning tetap ketat.
Perbaikan engine asli dan build APK masih harus dikonfirmasi oleh run CI
berikutnya; kelulusan tes mock lokal belum membuktikan kelulusan smoke asli.

Koreksi dari Release run `47144933231`: smoke 2.4.2 lulus, tetapi 1.19.6
menolak konfigurasi sampling sebelum request provider dengan error
`http.body cannot overlay protocol-owned field(s): temperature, top_p, max_tokens`.
Bridge kini menolak sampling nonkosong pada 1.19.6 secara eksplisit sebelum spawn
serve/prompt, tanpa menghapus konfigurasi tersimpan atau mencoba ulang dengan opsi
berbeda. Engine tersebut memakai default native saat opsi kosong. Smoke tetap
memverifikasi tool bash dan jawaban kedua engine; 2.4.2 memverifikasi tiga opsi
pada request provider, sementara 1.19.6 memverifikasi penolakan sebelum request
provider lalu menjalankan smoke default.

Preset Coding/Brainstorming/Menulis/Analisis memakai sampling bawaan model.
Preset non-Coding hanya menambahkan instruksi tugas, tanpa mengatur tool/izin
atau agent. Editor sampling menawarkan `temperature`, `top_p`, dan `max_tokens`; server
menolak field sampling lain, tipe non-angka, nilai di luar rentang dan batas token pecahan
sebelum membuka SSE. Builder Kotlin yang sama dipakai preview dan request chat.
Perubahan draf ditandai; konfigurasi tersimpan dan model Plan/Build ditampilkan.
Reset konfigurasi tidak mengubah model. Reset model terpisah memakai model chat.
JSON lama tetap disimpan dan ditampilkan untuk diperbarui secara eksplisit;
chat ditolak dengan pesan Pengaturan bila JSON tidak valid/tidak didukung.
Smoke CI memeriksa tiga opsi pada request provider 2.4.2; 1.19.6 memeriksa
penolakan opsi dan eksekusi default. Hasil run perbaikan masih perlu dikonfirmasi.
Validasi lokal preset: suite server 111/111 lulus, ditambah satu regresi proxy
untuk konfigurasi opsi kedua versi engine lulus. Syntax JavaScript dan diff
bersih. Tes Kotlin ditambahkan untuk preset, validasi, builder preview/request,
dan pergantian model/provider; eksekusi Gradle terhalang Android SDK yang belum
tersedia. Tidak ada binary fork yang dijalankan atau diperiksa lokal.

Chat dimulai pada Build. Pengguna dapat memilih Plan, mengirim tugas perencanaan,
lalu memilih Build dan mengirim instruksi implementasi pada percakapan yang sama.
Plan memakai model orchestrator; Build memakai model executor bila diisi,
atau model yang sama dengan Plan. Pilihan agent disimpan bersama sesi aplikasi.
Kedua pilihan menggunakan agent bawaan engine tanpa mengganti prompt atau izin.
Engine yang tidak menyediakan pemilihan agent tetap dapat menjalankan Build
dengan satu model. Permintaan Plan atau dua model ditolak dengan pesan yang jelas.

## Effort per model

Chat dan Settings memakai editor Effort yang sama. Ringkasan tombol hanya menampilkan
effort; toggle, level, dan budget thinking tersedia di bagian Opsi thinking.
Pilihan disimpan menurut
provider, endpoint, model, dan versi engine; Plan/Build dengan model berbeda
memiliki pilihan independen. Model yang sama berbagi pilihan. Bawaan provider
mengirim tanpa override. Preview Settings dan request chat memakai builder yang
sama; perubahan reasoning menyegarkan konfigurasi serve sebelum turn berikutnya.

Level effort hanya muncul bila katalog gateway menyatakan kemampuan secara eksplisit.
Prioritas sumber: `parameters.reasoning_effort.enum`, `capabilities.reasoning.effort`,
lalu `reasoning.effort`. Array kosong eksplisit tidak ditimpa fallback variant.
Jika enum tidak tersedia, nilai effort eksplisit pada `variants` array/object
dibaca dari `settings.reasoningEffort`, `options.reasoningEffort`,
`body.reasoning_effort`, `body.reasoning.effort`, atau `reasoningEffort` langsung.
Variant nonaktif diabaikan; nama variant serta budget tidak menyatakan level effort.
Opsi thinking tetap mengikuti `parameters.thinking_level.enum`,
`parameters.enable_thinking.type=boolean`, serta batas `minimum`/`maximum` integer
pada `parameters.thinking_budget`. Nama model dan flag `reasoning: true` tidak cukup
untuk menentukan level yang diterima. Tanpa metadata effort, editor menyatakan
**dukungan belum diketahui**; enum kosong menyatakan tidak ada level yang dapat
dipilih. Keduanya memakai bawaan provider tanpa mengirim override effort.

`/api/models` mempertahankan daftar string `models` dan menambahkan metadata
`reasoning`, termasuk `effortKnown` serta respons cache. Cache Android juga
dipisahkan menurut API key agar katalog akun lain tidak mengisi editor aktif.
Parser server dan fallback langsung Android diuji dengan fixture effort yang sama.
`/api/chat` dan prewarm memvalidasi `modelReasoning`
terhadap katalog dan model Plan/Build aktif sebelum SSE. Level tidak dikenal,
budget di luar batas, opsi untuk model lain, dan konflik thinking nonaktif dengan
level/budget ditolak. Opsi tidak dibuang diam-diam.

Pada 2.4.2, effort dipetakan ke `reasoningEffort` model OpenCode; kontrol thinking
dipetakan ke field body API yang dinyatakan gateway. Engine 1.19.6 memakai bawaan
provider dan menolak override reasoning. Smoke CI memeriksa effort pada request
Chat Completions dan Responses, field thinking pada Chat Completions, serta
penolakan override pada 1.19.6 sebelum request provider. Assertion baru ini masih
memerlukan eksekusi CI dengan binary asli; validasi lokal memakai mock saja.

Validasi fix Effort pada 5 Desember 2026: suite server lulus 146/146 dengan
variabel runtime sesi diisolasi dari proses tes. Tiga tes Kotlin/JUnit lulus
melalui compiler standalone, termasuk 14 fixture metadata yang sama dengan server.
Regresi HTTP memeriksa cache katalog, penerimaan effort dari variant, penolakan
level tak dikenal, dan bawaan provider pada model tanpa metadata. Build APK serta
rendering Compose masih memerlukan CI/perangkat dengan Android SDK.

Konfigurasi yang dihasilkan aplikasi hanya mengatur provider dan opsi model.
Tidak ada agent `sachet-*`, prompt workflow default, izin global `allow`,
pemaksaan todo eksperimental, pengingat checklist, atau injeksi memori.
System prompt/skema yang sengaja dipilih pengguna tetap dikirim.
Instruksi proyek tetap dikelola OpenCode. File `RENCANA.md`/`MEMORI.md` pengguna
tidak dihapus; file tersebut tidak menjadi syarat maupun sinyal handoff aplikasi.

Event tool, finish reason, dan terminal hanya diterjemahkan untuk tampilan dan
lifecycle. Tidak ada handoff otomatis, tool handoff tambahan, plugin workflow,
atau prompt eksekusi buatan aplikasi. Penggantian agent/model dilakukan sebelum
prompt pengguna diterima. Sesi engine dari workflow lama dibangun ulang dari
transcript aplikasi agar instruksi sistem lama tidak terus tersimpan di engine.

Regresi mock mencakup tidak adanya kelanjutan setelah tool Plan, transisi eksplisit
Plan → Build pada sesi yang sama, pemilihan model, penolakan kemampuan yang tidak
tersedia, serta kegagalan pemilihan agent/model sebelum prompt. CI engine asli
tetap diperlukan untuk membuktikan batas izin Plan dan dukungan agent pada tiap versi.

Validasi perubahan workflow pada 3 Desember 2026: `node --test test/*.test.js`
lulus 106/106 tes. Termasuk Stop saat pemilihan agent dan migrasi sesi workflow
lama dengan file rencana/memori pengguna tetap utuh. Pemeriksaan sintaks JavaScript
dan `git diff --check` juga lulus. Uji XingChi dengan autentikasi belum dijalankan.

Sebelum distribusi tetap perlu uji APK terpasang pada perangkat:

1. Instalasi bersih: bootstrap Ubuntu/Node/engine lalu buka chat.
2. Kirim prompt melalui provider pilihan, jalankan tool, dan pastikan hasil
   tersimpan setelah aplikasi dibuka ulang.
3. Stop saat generasi/tool, lalu kirim pada sesi lain dan pastikan antrean bebas.
4. Restart runtime dan lanjutkan percakapan dengan detail pesan panjang serta
   hasil tool dari sebelum restart.
5. Ganti model, opsi sampling, endpoint dan versi engine; periksa isolasi sesi.
6. Pilih Plan lalu Build pada sesi yang sama; pastikan model sesuai pilihan,
   batas izin Plan berlaku, dan tool baca tidak memulai implementasi otomatis.

Smoke test host/proot dan ZIP aset tidak membuktikan instalasi APK Android,
rendering Compose, atau kompatibilitas gateway eksternal. Build/unit test
Android memerlukan SDK yang sesuai dengan `compileSdk` proyek.
