# Penantian langkah dan retry engine

Audit `logcat-20261205-142942.txt` (app 1.0.115, engine 2.4.2)
menunjukkan prompt diterima, teks pertama setelah 60,30 detik, tool sukses,
lalu `session.retry.scheduled`. Bridge memotong run setelah 60 detik diam.
Alasan retry upstream tidak tersedia dalam log tersebut.

Bridge sekarang memakai deadline monotonic per fase: menunggu keluaran
240 detik, streaming 60 detik, dan tool 480 detik. Langkah baru setelah tool
mendapat budget menunggu keluaran, bukan langsung budget streaming.
Nilainya tetap mengikuti environment budget yang sudah ada.

Payload retry V2 memakai `assistantMessageID`, `attempt`, `at`, dan structured
`error.status`. Jadwal `at` yang valid dikonversi sekali ke durasi; jadwal lebih
dari 120 detik ke depan atau tidak dikenal memakai fallback budget menunggu.
Rangkaian retry tanpa keluaran dibatasi sejak retry pertama hingga
`min(480000, FIRST_EVENT_MS + 120000)` milidetik (default 360 detik).
Deadline total run tetap berlaku. Schedule yang sama, step ID yang sama,
dan heartbeat tidak memperbarui deadline. Keluaran teks/reasoning membuka
budget streaming dan mengakhiri rangkaian penantian retry tersebut.

Metadata retry engine 1.19.6 belum dibuktikan di perangkat: field yang tidak
dikenal tidak ditebak. Fallback tetap dibatasi. Bridge tidak mengirim ulang
prompt untuk menangani event retry; engine tetap memiliki percobaan tersebut.

UI menampilkan “Mencoba lagi…” atau “Menunggu jawaban lanjutan…”, mempertahankan
teks dan hasil tool. Status ini tidak menjadi bukti generation/provider hidup
dan tidak mereset watchdog Android 540 detik. Stop tetap membatalkan request.

Trace mencatat nomor retry, delay valid, status HTTP yang tersedia, kategori
rate limit/upstream/unknown, serta durasi menunggu keluaran per step.
Pesan error mentah, body upstream, prompt, dan hasil tool tidak disalin ke
diagnostik retry. Ekspor log menyertakan maksimum 200 baris trace Android
terbaru agar korelasi request/attempt bertahan saat logcat terpangkas.
Log akhir server memakai outcome sehingga akhir stream tidak disamakan
dengan keberhasilan jawaban.

Tes mock mencakup tool → retry → jeda melebihi budget streaming → jawaban,
step baru lambat tanpa retry, Stop saat retry, batas jadwal, replay, heartbeat,
dan tool paralel. Pemeriksaan Kotlin mencakup label, klasifikasi aktivitas,
dan batas buffer trace. Mock tidak membuktikan perilaku engine asli.
Validasi kedua binary hanya melalui CI; build Android dan pengukuran perangkat
masih diperlukan. Pada perangkat, bandingkan jeda setelah tool, retry yang
berhasil pulih, error akhir, dan trace penerimaan/pembaruan UI. Penyebab
DNS/TLS/antrean provider tetap tidak diketahui jika engine tidak menyediakannya.
