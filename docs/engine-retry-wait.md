# Penantian respons engine

Bridge membuka dan memvalidasi subscription SSE (HTTP 200 dan content type SSE)
sebelum mengirim prompt. Readiness dibatasi 10 detik. Pump event berjalan paralel
dengan POST prompt: teks tidak ditahan sampai ack. Terminal dapat menyelesaikan
turn dan membatalkan penantian ack lokal tanpa menginterupsi run yang selesai.

Ack POST dibatasi 30 detik. Timeout, koneksi putus, dan HTTP 5xx merupakan
submission ambigu: bridge tetap memantau sesi yang sama serta snapshot durable,
tanpa mengirim prompt ulang. Busy eksplisit dapat di-interrupt dan dicoba sekali
hanya jika belum ada bukti run baru. Health atau idle saja tidak membuktikan
completion; tanpa terminal atau bukti durable completion, pengguna mendapat error.

| Fase | Batas default |
| --- | --- |
| Keluaran pertama / langkah berikutnya | 240 detik |
| Diam saat menghasilkan keluaran | 60 detik |
| Tool masih terbuka | 480 detik |
| Rangkaian retry native tanpa progress | maksimum 360 detik sejak retry pertama |
| Antrean backend | 600 detik (`SACHET_OC_QUEUE_WAIT_MS`) |
| Antrean Android | 630 detik sejak queued pertama |
| Diam setelah mulai berjalan di Android | 540 detik |
| Batas keseluruhan fase backend | `requestTimeoutMs * 12` (default 60 menit) |

Deadline memakai clock monotonic. Retry individual dibatasi minimum batas
rangkaian dan waktu sekarang + delay (clamp 0–240 detik) + 240 detik.
Metadata, heartbeat, replay, status, serta health tidak memperpanjang deadline.
Progress baru mereset rangkaian retry. Tool selesai mengizinkan anggaran langkah
berikutnya; jika tool lain masih terbuka, anggaran tool tetap berlaku.

Slot antrean yang dibatalkan atau kedaluwarsa menjadi no-op ketika mencapai
gilirannya. Slot tersebut tidak menginterupsi run aktif. Android memisahkan
antrean dari watchdog keluaran; queued/started duplikat tidak memperpanjang batas.
Timeout antrean lokal membatalkan call dan menampilkan error tanpa auto replay.

Stop membatalkan subscription, ack, penantian, dan slot antrean. Recovery koneksi
Android yang sudah ada tetap dibatasi sekali dan menunggu backend tanpa pending
run. Ini bukan jaminan exactly-once bagi efek samping tool setelah process death.
Partial output dipertahankan. Scheme tetap dikirim sebagai user text dan recovery
history tetap JSON; format prompt native tidak diubah.

Tes lokal menggunakan proxy Node palsu dan provider sintetis. Validasi engine asli
2.4.2/1.19.6 serta APK hanya melalui CI; tes lokal bukan bukti hasil CI.
