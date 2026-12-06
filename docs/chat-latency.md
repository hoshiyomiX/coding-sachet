# Pengukuran dan persiapan chat

Audit `logcat-20261204-141329.txt` menemukan satu turn 65.122 ms: sekitar
17 detik persiapan hingga prompt diterima engine, 46 detik dari ack prompt
hingga reasoning pertama, lalu sekitar dua detik output. Log lama belum bisa
memisahkan koneksi, antrean dan inferensi di dalam jeda 46 detik tersebut.

## Korelasi log

Android membuat requestId per turn dan attemptId per percobaan HTTP. Header
X-Sachet-Request-Id dan X-Sachet-Attempt-Id menghubungkan log Android/server.
Retry mempertahankan requestId, mengganti attemptId; callback percobaan lama
tetap memakai ID lamanya. Durasi memakai jam monotonic masing-masing proses,
UTC untuk korelasi. Jangan mengurangkan nilai ms Android dengan ms server.

Android mencatat tap/continue, attempt, serialize_start/end, http_start, headers,
first_delta/reasoning/text, state_applied, finish/cancelled. state_applied adalah
handler UI menerima output, bukan waktu frame pertama tergambar. Server mulai
sebelum validasi body: validated, queue/dequeued, engine/version/config/spawn,
health/capabilities, session/selection, prompt_ready/send/ack, first_session_event,
first_reasoning/text, terminal dan summary. Retry internal memiliki engineAttempt.
Ringkasan menggunakan pengamatan pertama setiap tahap.

queueMs, engineReadyMs, promptAckMs, firstReasoningMs, firstTextMs,
opaqueEngineWaitMs dan totalMs membantu membandingkan turn. Jeda opaque diukur
dari ack ke output pertama; jika output mendahului ack, jeda setelah ack nol.
Tahap yang tidak teramati bernilai null. providerConnectMs/providerHeadersMs
tetap null karena koneksi HTTP internal engine ke provider tidak teramati.
Ack engine bukan header provider. Log baru hanya memuat ID, tahap, jumlah/ukuran
pesan, model dan alasan reuse; tanpa isi prompt, respons atau kredensial.

## Siklus engine

GET /health menguji executable dan versi tanpa menyalakan serve sementara.
chatReady berarti instalasi lolos validasi, engineReadiness bernilai installation,
engineLive menunjukkan proses konfigurasi aktif siap. Provider tetap bisa gagal;
kegagalan startup dilaporkan oleh prewarm/chat.

POST /api/engine/prewarm memakai header provider/key dan model/options/workdir
yang sama dengan chat, tanpa messages, sesi baru atau prompt. UI memanggilnya
saat layar chat dan konfigurasi runtime siap. Prewarm/chat memakai antrean
eksklusif bersama: konfigurasi cocok memakai proses yang sama; konfigurasi
berbeda menggantinya setelah pekerjaan sebelumnya selesai. Stop/disconnect
membatalkan pekerjaan terkait tanpa membolehkan antrean melewati run aktif.

Versi dan kapabilitas sukses dicache berdasarkan identitas file instalasi serta
versi yang diminta. Probe versi bersamaan dibagikan; deteksi kapabilitas yang
gagal tidak dicache. Proses dilepas setelah dua menit idle untuk membatasi memori.
Ini nilai awal untuk dievaluasi pada perangkat, bukan hasil pengukuran optimum.
SACHET_OC_IDLE_MS=0 menonaktifkan pelepasan idle. Run/antrean aktif terlindungi.

Status persiapan, antrean dan transport tidak mereset watchdog generasi atau
menghidupkan indikator gateway. Label UI mengikuti tahap nyata. Budget awal,
tool panjang, pasca-compaction dan recovery tetap berlaku. Pemilihan Plan/Build,
riwayat lengkap, instruksi dan kontrak tool dipertahankan. Log akhir menyebut
model yang dipilih engine, bukan identitas yang dikonfirmasi oleh provider.

## Validasi dan pengukuran perangkat

Tes Node memakai engine proxy buatan: health tanpa serve sementara, startup
prewarm/chat bersama, invalidasi konfigurasi/instalasi, Stop saat discovery,
idle release, event sebelum ack, reconnect, antrean dan tool. Tes Kotlin menjaga
kontrak watchdog. Smoke CI engine asli menguji prewarm tanpa request generasi
provider serta mencetak trace. Binary engine asli tidak dijalankan lokal.

Ukur perangkat dengan provider/model/agent/jaringan dan konteks yang sama:
beberapa sampel cold setelah runtime mulai, warm setelah prewarm, turn lanjutan,
lalu pergantian model/workdir/engine. Simpan ID, durasi tahap, alasan reuse dan
jumlah pesan. Bandingkan median/rentang; p95 hanya untuk sampel yang memadai.
Periksa Stop saat persiapan, antrean dan output. Jeda provider perlu observasi
tambahan dari engine/gateway bila tersedia. Belum ada pengukuran sesudah perubahan,
jadi belum ada klaim penghematan detik atau tokens/detik. Build APK penuh dan
engine asli memerlukan CI; tes helper/syntax lokal tidak menggantikannya.
# Arrival, forwarding, dan ack

`first_text` / `first_reasoning` adalah arrival event dari engine di bridge.
`first_text_forwarded` / `first_reasoning_forwarded` menandai forwarding delta
nonempty ke stream aplikasi. `engineToFirstTextForwardMs` mengukur selisih teks
pada clock server yang sama; mark yang tidak tersedia menghasilkan null.
Android mengukur receipt sendiri dan `text_state_applied` pada penerapan teks ke
state. Penerapan state belum membuktikan frame telah digambar.

Pump berjalan paralel dengan POST prompt. Output dapat tiba sebelum ack;
`outputBeforeAck` membedakannya, sedangkan `opaqueEngineWaitMs` tetap selisih
ack ke output yang diclamp nol. Ack hilang menghasilkan metrik terkait null.
Ack engine bukan koneksi provider: `providerConnectMs` dan `providerHeadersMs`
tetap null tanpa instrumentasi upstream. Jangan mengurangkan clock Android dan
server. Prewarm menyiapkan proses, bukan menjalankan inference. Benchmark lama
di dokumen ini bukan pengukuran hasil perubahan ini. Kebijakan timeout dan
ambiguity ada di [engine-retry-wait.md](engine-retry-wait.md).
