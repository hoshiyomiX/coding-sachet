# Validasi release engine chat

Release hanya mendukung `arm64-v8a` dan `x86_64`. Kedua versi engine wajib
disiapkan lewat `scripts/vendor-opencode.sh` sebelum merge assets. Pin SHA256
ada di `scripts/opencode-releases.json`: arsip upstream untuk 2.4.2 dan binary
langsung dari rilis `winmin/evil-opencode v1.19.6-unguarded` untuk 1.19.6.
Binary tidak dipatch oleh script vendor. Arsip APK memakai ekstensi `.tgz`
agar merger aset Android tidak membuka wrapper `.gz` dan mengubah nama file.
Gradle menolak aset hilang. CI memeriksa arsip, manifest, ukuran, SHA256 dan
machine ELF langsung dari APK release/debug dengan `verify-engine-apk.py`.
Pin 1.19.6 disalin dari metadata aset GitHub rilis yang dipilih; binary fork
tersebut belum diunduh atau diuji lokal pada perubahan source ini.

`scripts/smoke-opencode.js` memakai binary asli dan provider HTTP mock lokal.
Ia mengharuskan dua request provider: tool bash benar-benar dieksekusi,
hasilnya dikirim kembali ke provider, lalu jawaban akhir mencapai pesan app.
CI menjalankan smoke test ini pada kedua engine x64. Tes ini tidak membutuhkan
API key eksternal. Tes proxy di suite server tetap meliputi error, Stop,
antrean, isolasi percakapan, pemulihan konteks dan perubahan opsi.

Runtime mengekstrak binary ke staging, memvalidasi sebelum publikasi atomik,
dan menguji versi di guest. Aset terkompresi dibaca dengan `AssetManager.open()`.
`/health` membedakan server hidup dengan `chatReady`; kesiapan engine
mensyaratkan executable, versi dan boot API yang mengembalikan JSON.
HTML fallback halaman web tidak dianggap bukti API sehat.

Database/cache engine dipisahkan per versi. Pergantian versi membangun ulang
sesi dari seluruh transcript app, termasuk reasoning dan hasil tool. Payload
prompt dan event disesuaikan dengan API engine yang terdeteksi.
Pada 1.19.6, event `session.next.*` dinormalisasi dan prompt dibungkus sebagai
`{prompt:{text}}`. Jawaban final menunggu konfirmasi idle; bila endpoint
`/wait` mengembalikan 503 karena belum diimplementasikan, bridge memeriksa
snapshot sesi aktif. Selesainya langkah tool tidak dianggap selesainya turn.
Stop maupun berakhirnya fase menutup request konfirmasi idle yang tertunda.

Bridge memakai hasil deteksi kemampuan API untuk fork maupun upstream; nomor
versi hanya menjadi default. Bila dukungan konfigurasi agent/todo berbeda
dari konfigurasi boot, bridge me-restart child sekali sebelum membuat sesi.
Perubahan kemampuan lagi setelah restart menjadi error, bukan loop restart.
Watchdog membedakan event global, aktivitas sesi, dan progres generasi.
SSE mendukung CRLF/LF, JSON multiline, dan frame terpotong antar-chunk;
pesan fallback menyimpan snapshot teks, reasoning, dan hasil tool tanpa replay
ganda. Handoff yang gagal memulihkan agent serta model; kegagalan rollback
menghentikan run sebelum prompt berikutnya. Log diagnostik baru hanya memuat
profil kemampuan, bentuk payload, jenis event, dan jumlah request provider.

Validasi lokal pada 3 Desember 2026: kedua binary ARM64 asli (2.4.2 dan
1.19.6) lulus alur provider mock → bash → jawaban akhir di proot. ZIP fixture
aset lulus pemeriksaan kedua bundle, dan manifest yang dirusak ditolak.
Suite server setelah perbaikan bridge lulus 108 tes, termasuk pergantian versi engine dan
Stop saat konfirmasi idle tertunda. Smoke test memastikan respons berperan
`tool` dengan ID panggilan yang cocok membawa hasil bash kembali ke provider.
Dua tes `EngineBundleTest` juga lulus dengan compiler Kotlin/JUnit langsung;
ini menguji helper JVM tanpa membangun aplikasi Android. Build Gradle Android
masih terhenti karena SDK belum tersedia. Hasil ini belum membuktikan APK final.

Sebelum distribusi tetap perlu uji APK terpasang pada perangkat:

1. Instalasi bersih: bootstrap Ubuntu/Node/engine lalu buka chat.
2. Kirim prompt melalui provider pilihan, jalankan tool, dan pastikan hasil
   tersimpan setelah aplikasi dibuka ulang.
3. Stop saat generasi/tool, lalu kirim pada sesi lain dan pastikan antrean bebas.
4. Restart runtime dan lanjutkan percakapan dengan detail pesan panjang serta
   hasil tool dari sebelum restart.
5. Ganti model, opsi sampling, endpoint dan versi engine; periksa isolasi sesi.

Smoke test host/proot dan ZIP aset tidak membuktikan instalasi APK Android,
rendering Compose, atau kompatibilitas gateway eksternal. Build/unit test
Android memerlukan SDK yang sesuai dengan `compileSdk` proyek.
