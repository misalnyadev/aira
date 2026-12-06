# Rancangan antrean respons kolaborasi

Status: rancangan, belum terintegrasi atau diuji dengan PostgreSQL/provider nyata. Endpoint produksi masih menggunakan satu request dengan batas 90 detik.

## Invarian

- Satu permintaan pengguna memiliki ID idempoten yang dibuat klien dan disimpan atomik bersama pesan pengguna dan daftar peserta berurutan. Validasi kepemilikan ruang dan keanggotaan dilakukan di server. Request dengan ID sama tetapi payload berbeda ditolak.
- Per giliran simpan indeks, ID karakter, status dan ID klaim acak. Hanya giliran pertama yang belum terminal dapat diklaim. Gunakan conditional update atau kunci baris di transaksi pendek agar dua tab tidak dapat mengklaim giliran yang sama.
- Jangan tahan transaksi atau koneksi database selama panggilan provider. Setelah provider selesai, simpan seluruh bubble dan transisi status dalam satu transaksi; gunakan constraint unik per giliran/bubble dan token klaim agar worker usang tidak dapat menyimpan setelah klaim berubah.
- Koneksi terputus bukan bukti provider gagal. Jika proses hilang setelah provider dipanggil, tandai giliran sebagai hasil tidak pasti setelah lease kedaluwarsa. Jangan otomatis mengulang panggilan berbayar; tampilkan pilihan eksplisit untuk mencoba ulang atau melewati giliran. Jawaban yang sudah commit tidak diulang.
- Hasil yang gagal atau dilewati dilaporkan; antrean berikutnya hanya mendapat jawaban yang benar-benar tersimpan. Konteks perlu mempertahankan pesan, lampiran, urutan, Bible, dan toggle memori yang ada. Jangan campurkan data PM privat ke ruang bersama tanpa izin teknis yang sesuai.
- Pembukaan ulang harus memulihkan status tanpa memulai panggilan berbayar secara implisit. Bersihkan antrean bersama ruang/pesan induk; lindungi endpoint dengan kepemilikan pengguna. Batasi konkurensi antar permintaan di ruang yang sama.

## Sebelum implementasi dinyalakan

Uji pada PostgreSQL terisolasi: dua klaim bersamaan, ID berulang dengan payload berbeda, koneksi putus sebelum/sesudah commit, worker kedaluwarsa, rollback saat penyimpanan bubble, kegagalan provider, data attachment, toggle memori, hapus ruang, urutan konteks dan pembukaan ulang. Uji lalu lintas nyata provider dan perilaku Vercel secara terpisah setelah deployment siap. Pastikan perubahan tidak membuat migrasi DDL cold start kembali melewati batas waktu. Jangan mencatat key, isi chat, atau error mentah.

## Prototipe penyimpanan terisolasi

`src/lib/collaborationQueue/schema.sql` dan `store.ts` adalah komponen persiapan, belum dipasang pada `ensureDb`, endpoint atau UI. Skema ini belum menjadi migrasi produksi yang idempoten. Pemanggil wajib memvalidasi konten/lampiran dan pemilihan mention yang sebenarnya, menyediakan koneksi khusus untuk setiap transaksi, serta mengendalikan konkurensi dengan alur chat lama sebelum integrasi. Belum ada pembacaan status melalui API, pemulihan UI, pemrosesan provider, penyimpanan continuity memory atau migrasi terintegrasi. Jangan mengaktifkan sebagian komponen ini sebagai perbaikan timeout.

Tes menggunakan PGlite lokal (PostgreSQL berbasis WebAssembly), tanpa data pengguna. Ini memeriksa transaksi dan constraint dalam satu koneksi, bukan bukti konkurensi antarkoneksi, perilaku Neon/pooler, Vercel, provider, atau deployment. Uji kondisi balapan dengan PostgreSQL server sungguhan dan integrasi end-to-end tetap diperlukan.

### Tes konkurensi PostgreSQL lokal

`tests/collaboration-queue-postgres.test.mjs` dapat dijalankan dengan `COLLABORATION_QUEUE_LOCAL_PG` menunjuk ke database PostgreSQL lokal terisolasi dan `npx tsx --test tests/collaboration-queue-postgres.test.mjs`. Tes dilewati bila variabel tidak disetel dan menolak host non-lokal; ia membuat dan menghapus schema uji acak. Tes ini menjalankan dua pengiriman identik, klaim bersamaan, penyelesaian ganda, serta worker yang menunggu kunci melewati batas lease. Lease memakai `clock_timestamp()` setelah memperoleh kunci: `now()` mencerminkan awal transaksi dan dapat menjadi usang selama menunggu. Tes ini tidak membuktikan perilaku pooler, deployment Vercel, provider, atau keseluruhan integrasi.

### Penyiapan konteks untuk giliran terpisah

Skema persiapan kini mencatat hubungan bubble ke giliran dan urutannya dalam transaksi yang sama dengan jawaban. `readClaimContext` membaca konteks hanya untuk klaim aktif milik pemilik ruang, membatasi riwayat sebelum pesan pengguna (maksimum 119 pesan sebelumnya) serta mengambil bubble giliran sukses terdahulu berdasarkan urutan yang tercatat. Ini bukan snapshot isi riwayat yang kebal perubahan atau penghapusan. Integrasi tetap harus membentuk prompt/lampiran yang setara dengan jalur lama, menjaga continuity memory dan akses media, serta menguji perilaku anggota yang berubah dan pesan lain yang masuk bersamaan. Skema tetap belum terpasang di production.

### Worker satu giliran (belum aktif)

`collaborationQueue/worker.ts` menyusun konteks dan memanggil fungsi generasi bersama untuk paling banyak satu talent, lalu menyimpan hasil dengan token klaim. Worker ini masih berupa komponen terisolasi: tidak ada endpoint atau UI yang memanggilnya, schema belum dimigrasikan, dan continuity memory serta pembaruan aktivitas ruang belum terhubung. Kode pemanggil harus menyediakan koneksi yang dilepas setiap operasi, memverifikasi kepemilikan ruang/anggota dan akses gambar, serta mencegah jalur chat lama menulis paralel. Saat penyimpanan atau proses terputus, klaim tetap menunggu kedaluwarsa dan tidak otomatis memanggil provider lagi. Kategori kegagalan yang aman sekarang disiapkan untuk disimpan; UI pemulihannya belum ada.


### Status dan pemulihan terisolasi

`readQueueStatus` dan `findActiveQueue` menyediakan metadata antrean hanya bagi pemilik ruang tanpa memanggil provider. Pembacaan status dapat menandai lease yang kedaluwarsa sebagai `uncertain`, tetapi tidak mengklaim atau mengulang giliran. Setiap peristiwa `uncertain` mempunyai versi; pilihan ulang/lewati harus menyertakan versi terkini agar keputusan dari tab lama tidak berlaku pada percobaan berikutnya. Kategori kegagalan disimpan melalui allowlist, bukan pesan error mentah. API, tampilan, migrasi produksi, pengujian pemulihan end-to-end, dan continuity memory masih belum terintegrasi.

### API eksperimen untuk pengujian lokal

Route `/api/brainstorm/[id]/queue` menyediakan create/status/step/resolve untuk pengembangan terisolasi. Route hanya aktif pada build development/test dengan opt-in eksplisit dan `DATABASE_URL` yang menunjuk database loopback bernama berakhiran `_test`, tanpa parameter koneksi. Route selalu nonaktif pada build production, termasuk Vercel. Skema harus dipasang secara terpisah **hanya pada database uji yang dibuang**; `ensureDb` belum memasangnya. Ini bukan instruksi untuk mengaktifkannya di deployment pengguna.

API ini belum dihubungkan ke UI, continuity memory atau aktivitas ruang, dan pengamanan lintas instance terhadap jalur chat lama belum dibuat. Uji HTTP dengan PostgreSQL lokal dan provider palsu tersedia; belum ada uji provider nyata, pemulihan browser, maupun uji terhadap Neon/Vercel. Pada proses yang menjalankan mode uji lokal, route kirim chat lama dan penghapusan ruang/riwayat ditolak agar tidak mengganggu antrean uji. Ini bukan kunci lintas instance: server lain yang terhubung ke database yang sama masih dapat menulis. Jangan dipakai bersama chat lama atau data asli, dan jangan membuka pembatas production sampai seluruh integrasi, migrasi, keamanan dan uji end-to-end selesai.


### Uji HTTP terisolasi

`tests/collaboration-queue-http.test.mjs` adalah tes opt-in untuk database PostgreSQL lokal kosong yang khusus bernama `queue_http_test` dan server Next lokal yang diarahkan ke database tersebut. Tes membuat akun, sesi, ruang dan provider palsu sementara, memverifikasi otorisasi, idempotensi, antrean serial, penolakan origin lain, request paralel dan pemulihan. Tes menolak database non-lokal, database dengan pengguna, atau schema antrean yang sudah ada; jangan menjalankannya pada database berisi data pengguna. Provider yang digunakan adalah server HTTP palsu di loopback, bukan provider AI sungguhan.

Saat Next mendengarkan pada `0.0.0.0`, URL request internal dapat memakai alamat bind itu alih-alih host browser. Pemeriksaan origin eksperimen membandingkan origin terhadap header Host dan protokol yang diteruskan; sebelum diaktifkan untuk deployment, validasi trust boundary proxy dan CSRF harus ditinjau dan diuji lagi.


Tes HTTP lokal memeriksa bahwa route chat lama, hapus riwayat dan hapus ruang menolak aksi dalam mode uji. Perilaku tersebut tidak berlaku pada production atau development biasa. Pengujian belum mencakup perubahan karakter melalui endpoint lain, server lain yang berbagi database, migrasi production, atau pemulihan UI.

### Panel uji lokal

`/dev/collaboration-queue` hanya tersedia saat gerbang API uji lokal aktif dan tidak tersedia pada build production. Panel terpisah ini hanya untuk pesan teks di database uji: pilih ruang, periksa status/riwayat, buat antrean, jalankan satu giliran tiap klik, dan pilih ulang/lewati bila hasil tidak pasti. Ia tidak otomatis melanjutkan atau mengulang panggilan, dan menyimpan hanya ID antrean terakhir di sessionStorage tab agar dapat diperiksa kembali. Jika koneksi putus dan ID belum terkonfirmasi, panel tetap memblokir pengiriman baru; keberadaan pesan/antrean harus diperiksa. SessionStorage bisa tidak tersedia atau hilang saat tab ditutup, sehingga ini bukan jaminan pemulihan production.

Tes HTTP lokal memeriksa halaman dirender dan API, sementara tes transport memeriksa tidak ada retry otomatis. Tes DOM simulasi mencakup klik untuk pemulihan setelah koneksi putus dan konflik antrean; ini bukan pengujian di browser sesungguhnya. Tata letak ponsel, TTS, lampiran, integrasi tampilan chat, continuity memory dan pemulihan lintas perangkat belum diuji atau diimplementasikan.


Panel membedakan penolakan `409` yang pasti dari hasil request jaringan yang belum diketahui: setelah `409`, ID yang ditolak dibuang dan pengguna tetap harus memeriksa antrean aktif; setelah gangguan jaringan, ID tetap disimpan agar dapat diperiksa, tanpa resend otomatis. Tes panel memakai JSDOM serta fetch tiruan, tidak membuktikan perilaku browser/perangkat sungguhan.

### Finalisasi continuity pada prototipe lokal

Catatan berikut memperbarui keterangan tahap-tahap sebelumnya: API dan panel lokal sekarang menyediakan aksi finalisasi **manual** setelah semua giliran selesai. Antrean baru di ruang yang sama diblokir sampai finalisasi berhasil; status yang belum difinalisasi tetap dapat ditemukan setelah pemulihan. Peserta ruang dicatat saat antrean dibuat. Finalisasi membaca toggle ingatan terbaru untuk karakter milik pemilik ruang, mengunci baris toggle selama transaksi, dan menyimpan ringkasan hanya jika ada jawaban berhasil dan toggle aktif. Ringkasan, pembaruan aktivitas ruang, serta penanda finalisasi dikomit bersama; pemanggilan ulang tidak menggandakan ingatan. Finalisasi tidak memanggil provider. Perubahan toggle setelah finalisasi tidak membuat ulang ingatan yang sebelumnya dilewati.

Tes PGlite memeriksa rollback, idempotensi, peserta dan toggle; tes PostgreSQL lokal juga memeriksa toggle yang berubah bersamaan; tes HTTP menggunakan akun dan provider palsu. Tes panel menggunakan DOM simulasi, bukan browser nyata. Perubahan schema ini hanya untuk database uji baru: belum ada migrasi untuk schema prototipe lama atau production. Panel utama belum terhubung, finalisasi masih manual, dan fitur ini belum memperbaiki timeout production. Sebelum integrasi tetap diperlukan migrasi aman, koordinasi lintas instance dengan jalur lama, validasi izin/memori bersama, pengujian media serta provider dan deployment nyata.

### Format lampiran dalam konteks antrean

Worker lokal memakai pemisah baris yang sama dengan jalur chat lama saat menyusun pesan dan lampiran sebelumnya, bukan karakter literal garis miring terbalik dan huruf `n`. Tes worker dengan PGlite dan generator tiruan memeriksa teks lampiran, gambar tanpa teks, urutan transkrip dan identitas jawaban yang sudah tersimpan. Ini belum membuktikan unggah/akses media end-to-end, perilaku provider sungguhan atau UI production.

Tes HTTP lokal tambahan memeriksa penerimaan teks lampiran dengan nama PDF/TXT/MD/CSV/JSON, penolakan DOCX, sanitasi nama, dan lampiran sebelumnya dalam konteks provider tiruan. Tes juga memeriksa gambar pada tabel lampiran milik akun uji dapat diteruskan, gambar milik akun lain ditolak, dan gambar yang hilang setelah pembuatan menyebabkan giliran gagal tanpa panggilan provider tambahan. Teks dokumen dalam tes sudah diekstrak sebelumnya: ini bukan uji unggah atau ekstraksi PDF, bukan uji R2, dan bukan bukti keamanan semua jalur media. Semua data dan provider yang digunakan bersifat lokal dan tiruan.

### Menjalankan giliran berurutan di panel uji

Panel lokal juga menyediakan tombol eksplisit “Jalankan hingga berhenti”. Setelah diklik, panel memeriksa status dan memproses satu giliran per request, lalu memverifikasi status yang tersimpan sebelum melanjutkan, paling banyak lima giliran. Kegagalan yang sudah tercatat dapat dilewati menuju giliran berikutnya. Status berjalan/tidak pasti, hasil yang tidak cocok, gangguan jaringan, atau meninggalkan panel menghentikan rangkaian; tidak ada retry atau keputusan pemulihan otomatis. Panggilan yang sudah berjalan saat panel ditinggalkan tidak dibatalkan; periksa status sebelum bertindak lagi. Finalisasi ingatan tetap manual. Tombol ini bukan worker latar belakang, tidak melanjutkan sendiri setelah reload, dan hanya tersedia di panel development lokal. Tes memakai client tiruan dan DOM simulasi, bukan browser/ponsel atau provider nyata.

Runner yang dipakai panel juga diuji langsung melalui API HTTP dan PostgreSQL lokal dengan provider tiruan. Tes membuang respons sukses setelah commit untuk mensimulasikan koneksi putus: runner berhenti, pemeriksaan status tidak memanggil provider, dan setelah tindakan lanjut eksplisit hanya giliran berikutnya diproses. Tes terpisah dalam alur yang sama memeriksa lease kedaluwarsa tetap `uncertain` sampai pengguna memilih melewati; finalisasi tetap eksplisit. Ini simulasi kehilangan respons, bukan pemutusan jaringan/browser sungguhan, dan bukan bukti perilaku Neon, R2, provider nyata atau deployment.

Tes HTTP lokal juga mensimulasikan dua runner yang sama-sama membaca giliran menunggu sebelum mengirim `step`. Provider tiruan ditahan agar kedua request bertabrakan: satu runner berhenti saat giliran sedang berjalan, sementara runner lain melanjutkan; setiap talent hanya menghasilkan satu jawaban tersimpan pada skenario itu. Ini bukan uji dua tab browser atau beberapa instance deployment, dan tidak membuktikan perilaku semua kemungkinan balapan atau provider nyata.

### Pengaman permintaan giliran yang usang

API eksperimen sekarang mewajibkan nomor giliran dan versi ketidakpastian untuk aksi `step`. Pemeriksaan dilakukan saat memegang kunci job sebelum klaim; bila status sudah maju ke giliran lain atau telah melalui siklus pemulihan, request lama menghasilkan `stale` tanpa memanggil provider. Panel dan runner mengirim nilai dari status yang mereka lihat; saat `stale`, panel meminta pemeriksaan ulang. Ini perubahan kontrak **API uji lokal**, bukan migrasi production. Primitif store tanpa ekspektasi masih tersedia untuk tes internal; semua pemanggil worker/API wajib menyertakan ekspektasi. Tes PostgreSQL/HTTP lokal memakai data dan provider tiruan; belum membuktikan perilaku deployment, UI utama, atau provider nyata.

### Lima talent pada API uji lokal

Tes HTTP dengan lima karakter dummy memeriksa `@all` berurutan, identitas bubble, jawaban sebelumnya dalam konteks setiap giliran, serta pemulihan eksplisit setelah respons giliran ketiga yang sudah commit sengaja dibuang. Jumlah panggilan provider tiruan tetap lima, bukan enam. Skenario lain memaksa provider tiruan gagal pada giliran ketiga: dua giliran berikutnya tetap berjalan dan tidak memperoleh jawaban palsu dari giliran gagal. Pesan tanpa mention tidak memanggil provider. Ini bukan pengujian lima karakter pengguna, provider nyata, browser, deployment, atau timeout production.

### Lampiran pada panel uji lokal

Keterangan lama bahwa panel hanya mendukung teks diperbarui: panel lokal dapat memilih satu gambar atau dokumen PDF/TXT/MD/CSV/JSON, menggunakan kompresi gambar dan endpoint upload yang sudah ada sebelum membuat antrean. Pesan tanpa teks dapat dikirim dengan lampiran; mention tetap menentukan apakah talent merespons. Setelah respons pembuatan hilang, draf lampiran tidak dikirim ulang otomatis dan dibersihkan saat ID yang sama terkonfirmasi. Jika upload gagal, antrean belum dibuat. Seperti alur upload lama, gambar yang berhasil diunggah tetapi tidak terpakai akibat gangguan/konflik dapat tertinggal di penyimpanan uji; gunakan hanya database dan file dummy yang dapat dibuang.

Tes DOM simulasi memeriksa upload dokumen tiruan, kegagalan upload, dan pemulihan pembuatan yang responsnya hilang. Tes HTTP memakai upload TXT dan gambar dummy sungguhan melalui server dan PostgreSQL lokal dengan provider tiruan, lalu membersihkan file gambar tes. Belum ada tes browser/kompresi gambar nyata, upload PDF melalui panel, OCR, R2, atau produksi; panel tetap nonaktif di production dan tidak memperbaiki timeout production.

### Browser sungguhan untuk panel lokal

`tests/collaboration-queue-browser.test.mjs` adalah tes opt-in destruktif yang memerlukan PostgreSQL lokal kosong khusus bernama `queue_http_test`, server Next development lokal yang menunjuk database yang **sama**, dan executable Chromium terpasang. Set `COLLABORATION_QUEUE_BROWSER_TEST=1`, `LOCAL_QUEUE_HTTP_DATABASE_URL`, `LOCAL_QUEUE_HTTP_ORIGIN` dan `QUEUE_BROWSER_EXECUTABLE`, lalu jalankan `npx tsx --test tests/collaboration-queue-browser.test.mjs`. Tes menolak host database/server non-loopback dan database dengan pengguna atau schema antrean yang sudah ada; jangan arahkan server atau tes ke data asli. Untuk server Next development, `http://localhost` menghindari pembatasan origin HMR pada `127.0.0.1`.

Pada Chromium headless lokal dengan akun dan provider tiruan, tes mengunggah TXT, mensimulasikan respons create yang hilang **setelah commit**, memuat ulang panel dan memulihkan antrean tanpa mengirim ulang; dua giliran diproses berurutan. Tes juga membuat PNG dummy besar di browser, memeriksa kompresinya menjadi JPEG, lalu mengunggahnya dan memverifikasi input ke provider tiruan. File tes dibersihkan. Ini tidak menguji pemutusan jaringan sesungguhnya, Safari/iPhone, PDF di panel, R2, Neon, provider nyata, atau deployment.

### Pekerjaan sebelum dinyalakan untuk pengguna

Antrean masih eksperimen lokal. Sebelum mengganti jalur utama, masih perlu migrasi schema production yang aman dan dapat dibatalkan; koordinasi writer lama dan antrean lintas instance; keputusan dan penegakan izin memori bersama; integrasi tampilan utama serta pemulihan dan finalisasi yang tidak bergantung pada panel uji; peninjauan origin/proxy dan keamanan media; dan uji menyeluruh pada lingkungan staging/target yang disetujui. Tes lokal tidak membuktikan deadline Vercel atau layanan produksi. Jangan mengaktifkan sebagian komponen sebagai perbaikan timeout sebelum tahapan ini selesai dan teruji.

### Eksperimen pemasangan schema terisolasi

`localSchemaInstall.ts` adalah percobaan installer, **bukan migrasi production** dan tidak dipanggil aplikasi. Ia hanya menerima nama schema acak `queue_test_` diikuti 32 karakter hex, serta SQL tepercaya dari `schema.sql`. Pada koneksi khusus dan dalam satu transaksi, installer memakai advisory lock, membuat objek dan penanda hash SQL bersama-sama, lalu mengembalikan hasil sudah terpasang pada pemanggilan ulang. Objek lama tanpa penanda, hash berbeda, atau objek utama yang hilang ditolak; data antrean tidak diadopsi atau diperbaiki otomatis. Hash memeriksa versi SQL dan keberadaan objek utama, **bukan audit lengkap seluruh definisi kolom/constraint atau proteksi terhadap perubahan manual**.

Tes `tests/collaboration-queue-install.test.mjs` memakai `COLLABORATION_QUEUE_LOCAL_PG` khusus database loopback bernama berakhiran `_test`; ia membuat dan menghapus schema acak. PostgreSQL lokal multi-koneksi dipakai untuk memeriksa dua installer bersamaan, pengulangan tanpa menghapus data, rollback jika DDL gagal, dan penolakan objek tidak dikelola/terhapus. Ini belum menangani instalasi pada schema prototipe lama, versi upgrade, rollback production, hak akses, Neon/pooler, maupun migrasi saat traffic berjalan. Jangan menghubungkan installer ini ke `ensureDb` atau menjalankannya pada database pengguna.

### Prototipe koordinasi penulis lama dan antrean

Schema uji kini memiliki gate penulis lama yang persisten dan token acak. Fungsi eksperimen `legacyWriterGate.ts` dan pembuatan antrean sama-sama mengunci baris ruang dalam transaksi: antrean baru ditolak selama gate ada, dan gate baru ditolak selama antrean aktif atau continuity belum difinalisasi. Semua penulisan legacy yang ikut protokol harus melewati pemeriksaan token dalam transaksi yang sama dengan penulisan; token yang sudah dilepas tidak dapat menulis lagi. Callback tulis tidak boleh menjalankan provider atau mengakhiri transaksi. Gate sengaja tidak kedaluwarsa otomatis: jika proses mati atau token hilang, ruang dapat tetap terblokir; mekanisme pemulihan aman belum dibuat.

Tes multi-koneksi PostgreSQL lokal memeriksa tabrakan klaim gate dengan pembuatan antrean, rollback, token usang dan pemblokiran hingga finalisasi. Tes HTTP memeriksa penolakan antrean saat gate uji ada. **Jalur chat lama belum memakai gate atau fence ini**, dan masih diblokir oleh guard khusus mode uji; karena itu ini belum menjamin koordinasi jalur lama di production. Integrasi seluruh writer/penghapusan, penanganan proses hilang dan panggilan provider yang masih berjalan, migrasi aman, keamanan dan pengujian deployment tetap diperlukan. Schema prototipe berubah dan database uji lama perlu dibuat ulang; tidak ada migrasi atau perubahan production.

### Prototipe pemulihan gate penulis lama

Pembaruan atas keterangan sebelumnya: tersedia primitif pemulihan **eksperimen**; endpoint dan panel uji lokal dijelaskan di bawah. Pemilik ruang dapat membaca ID gate dan waktu pembuatan tanpa menerima token penulis. Pemanggil harus meminta konfirmasi eksplisit bahwa provider mungkin masih berjalan, lalu mencabut hanya ID gate yang diperiksa. Keputusan ganda atau dari gate lama tidak membatalkan gate baru. Transaksi tulis berpagar yang sudah memegang kunci diselesaikan sebelum pencabutan; setelahnya token lama tidak dapat menulis lagi. Riwayat tidak dihapus dan tidak ada panggilan provider atau retry otomatis.

Pencabutan **tidak membatalkan panggilan provider, tidak memastikan hasil/billing, dan tidak membuktikan proses lama sudah berhenti**. Karena itu peringatan, otorisasi, pemeriksaan riwayat dan alur keputusan pemulihan nyata masih harus dirancang dan diuji sebelum integrasi. Jalur lama belum memakai fence, sehingga primitif ini tidak melindungi jalur lama yang sebenarnya. Tes PostgreSQL lokal memeriksa kepemilikan, konfirmasi, pencabutan bersamaan, penolakan gate usang dan urutan terhadap transaksi yang masih berjalan. Schema uji berubah; perlu database uji baru, belum ada migrasi production.


### API pemulihan gate khusus uji lokal

Endpoint `GET/POST /api/brainstorm/[id]/legacy-writer` hanya aktif dengan guard API antrean lokal yang sama; production dan preview tidak dapat mengaktifkannya. Pemilik dapat memeriksa ID dan waktu gate tanpa menerima token. POST membutuhkan origin yang sama, ID gate yang diperiksa, dan `confirmProviderMayStillRun: true`; gate yang berubah atau hilang menghasilkan 409. Respons menyertakan peringatan risiko provider, tanpa retry atau panggilan provider otomatis. Endpoint terhubung ke panel uji lokal saja, dan tidak melindungi jalur chat lama yang belum memakai fence.

Tes HTTP menggunakan akun dan provider tiruan di database lokal memeriksa otorisasi, origin, validasi konfirmasi, ID usang, status tanpa token dan tidak adanya panggilan provider. Ini bukan bukti keamanan atau pengujian production; peringatan dan konfirmasi yang layak bagi pengguna nyata masih perlu dirancang sebelum integrasi.


### Panel pemulihan gate untuk uji lokal

Panel uji menyediakan pemeriksaan gate manual dan peringatan bahwa provider dapat masih berjalan atau menagih biaya. Pencabutan membutuhkan pemeriksaan gate dan checkbox konfirmasi; perpindahan ruang menghapus pilihan. Konflik atau respons yang hilang mengharuskan pemeriksaan ulang, tanpa mengulang pencabutan atau memanggil provider secara otomatis. Riwayat dapat diperiksa di bagian riwayat panel melalui pemeriksaan antrean. Gate tetap diperiksa di server ketika membuat antrean, bukan dijamin oleh tampilan.

Tes komponen memakai jsdom dan fetch tiruan, termasuk konfirmasi, konflik, respons hilang dan perpindahan ruang; bukan tes browser nyata, iPhone atau production. Panel tidak menghubungkan gate ke jalur chat lama dan tidak membuktikan bahwa proses provider berhenti.

Tes integrasi lokal tambahan merender komponen gate di jsdom dengan HTTP sungguhan ke Next dan PostgreSQL lokal: respons pencabutan hilang setelah commit, pemeriksaan ulang, gate diganti sebelum keputusan, konflik untuk ID usang, lalu pencabutan gate terbaru. Tes memastikan tidak ada retry otomatis, pesan baru, atau panggilan ke provider tiruan. Ini menguji komponen gate, bukan alur panel penuh di browser nyata; bukan bukti untuk iPhone, Neon atau production.

Tes Chromium headless lokal kini juga melewati halaman panel lengkap dan API/PostgreSQL lokal untuk gate: konfirmasi diperlukan, respons pencabutan hilang setelah commit, pemeriksaan ulang, konflik akibat gate berganti, dan pencabutan gate terbaru. Tidak ada pesan atau panggilan provider tiruan selama skenario gate. Skenario lampiran dan giliran serial yang ada tetap diuji sesudahnya. Ini bukan tes Safari/iPhone, Neon, atau production; penulis chat lama masih belum menggunakan fence.

### Urutan tabrakan dan pekerjaan integrasi chat lama

Tes PostgreSQL lokal kini memaksa kedua urutan kunci: gate menang terlebih dahulu dan antrean ditolak tanpa menyimpan pesan; antrean menang terlebih dahulu dan gate ditolak. Tes menahan kunci baris ruang yang benar dan memeriksa bahwa koneksi kedua benar-benar menunggu sebelum kunci dilepas. Ini menguji protokol eksperimen, bukan route chat aktual.

Pemeriksaan route lama menunjukkan pesan pengguna disimpan sebelum stream dibuat, bubble tiap giliran disimpan setelah provider kembali, lalu continuity dan waktu ruang ditulis terpisah; putusnya stream tidak menghentikan `run`. Karena itu sekadar membungkus awal/akhir route dengan gate belum aman: semua penulisan tersebut (termasuk continuity) perlu fence dalam transaksi yang sesuai, sambil menjaga callback provider di luar transaksi. Kegagalan, disconnect dan pencabutan gate saat provider masih berjalan perlu menghentikan penulisan dan mencegah giliran berikutnya, tanpa menyatakan panggilan provider dibatalkan. Penghapusan/penulis lain, kompatibilitas deployment dan rollout juga belum ditangani. Guard lokal yang memblokir route lama tetap dipertahankan; tidak ada perubahan perilaku production.

### Simulasi alur legacy berpagar

`legacyWriterPrototype.ts` adalah simulasi terisolasi dengan callback suntikan, **bukan adapter route chat dan tidak dipakai production**. Simulasi menyimpan pesan, tiap jawaban sukses, dan finalisasi dalam transaksi berpagar yang terpisah; provider tiruan berjalan di luar transaksi. Kegagalan yang diketahui dapat dilanjutkan, sedangkan exception/hasil tidak pasti tidak memicu retry atau pelepasan gate otomatis. Callback penulisan wajib memakai koneksi transaksi yang diberikan; finalisasi di tes hanya marker dummy, bukan penyimpanan continuity sebenarnya.

Tes PostgreSQL lokal memeriksa pencabutan ketika provider tiruan tertahan: jawaban terlambat dan finalisasi tidak tersimpan, talent berikutnya tidak dipanggil. Tes juga memeriksa urutan/konteks, exception provider yang mempertahankan gate dan rollback finalisasi. **Batas penting:** ada celah antara pemeriksaan token dan awal panggilan provider; pencabutan di celah itu masih dapat bertepatan dengan panggilan baru. Simulasi tidak mencegah atau membatalkan panggilan berbayar dan bukan bukti perlindungan route lama. Integrasi nyata, fencing seluruh penulis dan continuity, sinkronisasi provider, keamanan dan rollout tetap belum selesai.

### Penulisan continuity pada koneksi berpagar

Fungsi continuity legacy kini menerima writer Drizzle opsional agar simulasi dapat memakai **koneksi yang sama** dengan transaksi gate. Pemanggil lama tetap memakai `db` default, sehingga route chat belum menggunakan gate dan belum berubah alur. Pemanggil baru bertanggung jawab memastikan writer benar-benar memakai koneksi transaksi yang sama; memberikan pool lain tidak menjadi aman secara otomatis. Pengaturan peserta dan toggle tetap menggunakan input sebagaimana sebelumnya.

Tes PostgreSQL lokal menjalankan fungsi continuity nyata melalui fence dengan writer pada koneksi yang sama: rollback menghapus insert, pengulangan tidak menggandakan baris, peserta bertoggle mati tidak memperoleh memori, dan token yang dicabut tidak menjalankan callback. Data hanya dummy. Ini belum mengintegrasikan route chat, belum menguji toggle yang berubah selama panggilan, dan belum menyelesaikan risiko provider maupun timeout production.

### Penyimpanan legacy berpagar yang lebih konkret

`legacyFencedWrites.ts` menyiapkan fungsi eksperimen untuk menyimpan pesan pengguna, seluruh bubble satu talent, dan continuity beserta waktu ruang. Fence dan Drizzle memakai `PoolClient` yang sama; provider dan publikasi stream tetap di luar transaksi. Tes PostgreSQL lokal menggunakan tabel dummy memeriksa lampiran, identitas bubble, rollback satu bubble gagal dan rollback finalisasi, toggle mati, serta penolakan seluruh operasi setelah token dicabut.

Ini **belum dipakai route chat lama**: pemanggil masih harus memvalidasi lampiran dan membuktikan snapshot peserta/jawaban asli untuk giliran tersebut. Pencabutan tidak membatalkan provider, finalisasi dan pelepasan gate bukan satu operasi, dan migrasi/rollout serta koordinasi seluruh penulis masih belum dibuat. Jangan menganggap perubahan ini sebagai solusi production atau timeout.


### Validasi lokal pada penyimpanan berpagar

Fungsi eksperimen kini memeriksa talent sebagai anggota ruang milik pengguna sebelum menyimpan bubble. Finalisasi menolak sumber pesan dari ruang lain, peserta duplikat atau karakter yang bukan anggota milik pengguna, lalu membaca dan mengunci toggle ingatan terbaru hingga penyimpanan selesai. Tes PostgreSQL lokal memakai nilai input toggle yang sengaja berbeda dari database dan menahan insert untuk memastikan perubahan toggle bersamaan menunggu transaksi finalisasi.

Validasi keanggotaan saat ini **bukan bukti snapshot peserta/jawaban asli suatu giliran**; lampiran dan isi snapshot tetap tanggung jawab pemanggil. Penghapusan/ubah anggota bersamaan, seluruh writer lain, route chat lama, provider, migrasi dan rollout belum terintegrasi atau dibuktikan. Tidak ada perubahan pada alur production atau perbaikan timeout.

### Snapshot peserta untuk penulis legacy eksperimental

Saat fungsi eksperimen menyimpan pesan pengguna, transaksi yang sama mengikat ID pesan ke gate dan mengambil snapshot anggota yang dimiliki pengguna. Finalisasi memakai snapshot tersimpan, bukan daftar peserta dari pemanggil; anggota baru tidak memperoleh continuity dan tidak bisa menulis bubble untuk giliran itu. Toggle ingatan masih diperiksa saat finalisasi. Pencabutan/pelepasan gate menghapus snapshot gate, bukan pesan atau continuity yang sudah tersimpan.

Tes PostgreSQL lokal memeriksa sumber ganda, snapshot dan rollback atomik, anggota baru/asing, daftar peserta palsu, toggle terkini, sumber ruang lain dan cleanup. Tes installer dan HTTP lokal juga lulus. Ini belum membuktikan bahwa teks/jawaban yang diberikan saat finalisasi berasal dari bubble yang tersimpan; penghapusan riwayat dan perubahan keanggotaan bersamaan masih memerlukan protokol. Schema uji berubah dan database uji lama harus dibuat ulang. Tidak ada migrasi atau integrasi production; pilihan mode live belum diaktifkan.

### Kaitkan bubble legacy dan finalisasi eksperimental

Penyimpanan berpagar mencatat hubungan bubble dengan gate, karakter dan urutan dalam transaksi yang sama; penyimpanan ulang satu karakter ditolak. Finalisasi menggunakan pesan sumber, informasi ruang dan bubble tertaut dari database, bukan teks atau daftar jawaban yang diberikan pemanggil. Finalisasi ditandai di gate dalam transaksi yang sama, pengulangan tidak menulis ulang dan bubble baru ditolak setelahnya. Penghapusan gate menghapus hubungan sementara, bukan pesan.

Tes PostgreSQL lokal mencakup rollback saat hubungan gagal disimpan, jawaban/teks input palsu, giliran duplikat, toggle bersamaan dan finalisasi berulang; tes HTTP/installer dan typecheck lulus. Hubungan belum menentukan daftar talent yang disebut atau membuktikan panggilan provider hanya sekali, dan belum mengamankan penghapusan riwayat maupun perubahan anggota bersamaan. Route lama belum memakai fungsi ini. Schema uji berubah; database uji lama harus dibuat ulang, tanpa migrasi atau aktivasi production.

### Prototipe penghapusan saat ruang tidak aktif

`idleRoomMutations.ts` menyediakan penghapusan riwayat dan ruang eksperimen yang memeriksa kepemilikan serta mengunci baris ruang pada transaksi yang sama. Operasi ditolak jika gate legacy ada atau antrean aktif/belum difinalisasi. Menghapus riwayat dan memperbarui waktu ruang dilakukan atomik; efek penghapusan data terkait mengikuti foreign key yang ada. Tes PostgreSQL lokal memeriksa kedua urutan kunci terhadap antrean dan gate, termasuk pembuktian koneksi kedua benar-benar menunggu, penolakan tanpa menghapus data, rollback dan isolasi ruang.

Ini belum dipakai endpoint DELETE sebenarnya; guard lokal lama tetap berlaku, perilaku production tidak diubah. Keamanan seluruh sistem tetap bergantung pada semua writer dan operasi ruang memakai protokol yang sama, termasuk perubahan anggota dan versi deployment lama. Tes menggunakan schema dummy bukan bukti cascade/migrasi production dan belum menyelesaikan timeout.

### API penghapusan eksperimen lokal

`POST /api/brainstorm/[id]/idle-mutations` hanya tersedia melalui guard database uji lokal; aksi `clear_history` dan `delete_room` memerlukan pemilik ruang, origin yang sama dan konfirmasi eksplisit. Antrean aktif/belum difinalisasi atau gate menghasilkan 409 tanpa penghapusan. Tes HTTP dengan akun dan ruang dummy memeriksa otorisasi, konfirmasi, origin, pemblokiran gate/antrean dan penghapusan ruang idle terpisah. Endpoint DELETE lama tetap diblokir dalam mode uji dan tidak diubah untuk production; endpoint baru tidak terhubung UI.

Pemeriksaan terbatas menemukan tidak ada endpoint penggantian anggota ruang yang sudah dibuat; namun penghapusan karakter dapat menghapus keanggotaan melalui foreign key. Koordinasi lintas ruang dan pembuatan ruang/anggota bersamaan belum diimplementasikan, sehingga ini bukan bukti bahwa seluruh perubahan anggota aman. Migrasi, route live, rollout dan pengujian production tetap belum ada.

### Prototipe penghapusan karakter lintas ruang

`idleCharacterMutation.ts` bereksperimen dengan penguncian keanggotaan per pemilik karakter, mengunci seluruh ruang yang terhubung dalam urutan tetap, dan menolak penghapusan jika ada gate/antrean aktif. Kunci ruang dan karakter menggunakan `NOWAIT` agar benturan urutan kunci gagal tertutup (`busy`), bukan menunggu tanpa batas. Tes PostgreSQL lokal memeriksa dua ruang, anggota silang pemilik yang malformed, gate/antrean aktif, lock sibuk, kepemilikan dan rollback.

**Belum aman untuk endpoint live:** semua pembuat dan pengubah keanggotaan, termasuk pembentukan ruang, harus memakai lock pemilik karakter yang sama sebelum snapshot daftar ruang; route yang ada belum melakukannya. Prototipe hanya menghapus baris DB dummy dan tidak menjalankan pembersihan R2/gambar seperti route asli. Keamanan saat pembuatan ruang/keanggotaan bersamaan, karakter pada deployment lama, cascade nyata, pooler dan rollout masih harus diuji. Tidak ada data karakter asli yang diubah, tidak ada perubahan pada endpoint production, dan timeout belum terselesaikan.

### Prototipe pembentukan ruang terkoordinasi

`roomCreationPrototype.ts` mencoba lock pemilik yang sama dengan prototipe hapus karakter, lalu memvalidasi kepemilikan dan membuat ruang serta seluruh anggota dalam satu transaksi. Tes PostgreSQL lokal menghentikan masing-masing operasi setelah lock diambil: operasi pesaing mendapat `busy`; setelah hapus selesai, validasi ulang menolak karakter yang hilang. Tes juga mencakup rollback pembuatan, akses pemilik lain, dan gate aktif setelah ruang dibuat.

Ini bukan adapter endpoint: validasi mode, batas jumlah, judul, dan respons HTTP tetap tanggung jawab caller; tidak ada route live yang menggunakan protokol. Urutan anggota ruang baru ditangani pada prototipe sebagaimana dijelaskan di bawah; perilaku data lama dan kompatibilitas seluruh pembaca tetap perlu diperiksa sebelum integrasi. Selain seluruh writer keanggotaan, audit cascade lain (termasuk penghapusan akun), pembersihan media, kompatibilitas deployment lama dan deployment produksi tetap diperlukan. Tes hanya memakai schema/karakter dummy lokal; belum ada pengujian terhadap data production.

### Urutan anggota dalam transaksi prototipe

Untuk ruang baru yang dibuat prototipe, timestamp anggota menggunakan timestamp transaksi ditambah indeks pilihan dalam mikrodetik. Pengurutan SQL `created_at` tetap mengikuti pilihan walaupun transaksi atomik; perhitungan dilakukan di PostgreSQL agar presisi tidak hilang oleh `Date` JavaScript. Tes lokal mencakup pilihan 1, 2, dan 5 karakter dalam kedua mode, UUID berurutan terbalik, dan rollback setelah dua insert.

Ini hanya solusi prototipe untuk daftar anggota baru dalam satu transaksi; timestamp bisa beberapa mikrodetik lebih maju dari awal transaksi. Data lama dengan timestamp sama tidak diperbaiki, dan pembaca yang membulatkan timestamp atau operasi keanggotaan lain belum dijamin. Schema produksi, endpoint live dan data pengguna tidak diubah.

### Adapter pembuatan ruang untuk HTTP uji lokal

`POST /api/brainstorm/local-create` membungkus prototipe atomik dengan guard database uji lokal, autentikasi, origin, validasi mode/anggota, dan batas anggota. Tes HTTP pada Next dan PostgreSQL lokal memeriksa akses, validasi, lock pemilik yang sibuk tanpa membuat ruang, urutan anggota, serta mode scene. Tes menggunakan akun dan karakter dummy.

Adapter ini tidak mengganti endpoint pembuatan ruang live dan belum terhubung UI. Pembentukan ruang di adapter lokal sekarang memiliki protokol percobaan ulang dengan ID permintaan, sebagaimana dijelaskan di bawah. Proteksi lintas anggota baru efektif hanya jika semua penulis dan penghapusan yang relevan memakai protokol yang sama; kode produksi dan deployment lama belum menggunakannya. Tes ini tidak membuktikan keamanan produksi, urutan data lama, atau penyelesaian timeout.

### Percobaan ulang pembuatan ruang di lingkungan lokal

Adapter lokal mensyaratkan UUID `requestId` dari pemanggil. Catatan pemilik, ID, hash pilihan yang telah dinormalisasi dan ruang disimpan atomik bersama ruang dan anggotanya. Pengulangan dengan pemilik dan pilihan sama mengembalikan ID ruang yang sama; pilihan berbeda ditolak 409. Jika ruang dihapus, catatan tetap menjadi tombstone dan percobaan ulang ditolak 410, bukan membuat ulang ruang. Lock sibuk menghasilkan 409; caller harus mempertahankan ID yang sama dan memeriksa hasil, bukan membuat ID baru untuk percobaan ulang. Tes PostgreSQL memeriksa benturan, rollback catatan dan tombstone; tes HTTP memeriksa replay dan perubahan pilihan.

Tabel catatan ini hanya schema eksperimen, bukan migrasi production. Panel uji lokal menyimpan ID pada sessionStorage dan menyediakan pemeriksaan manual; belum ada UI production atau pemulihan lintas tab/perangkat; helper internal tanpa requestId juga tetap non-idempoten. Tombstone belum punya kebijakan retensi/pembersihan saat akun dihapus; hash pilihan bukan enkripsi dan harus diperlakukan sebagai data sensitif. Retensi, penanganan privasi, perubahan isi/anggota ruang setelah pembuatan, deployment lama, semua writer dan rollout harus ditinjau sebelum integrasi live. Tes lokal tidak membuktikan keamanan production.

### Pemeriksaan hasil pembentukan ruang lokal

`GET /api/brainstorm/local-create?requestId=...` hanya untuk pemilik yang login pada database uji lokal dan tidak mengembalikan pilihan, judul, atau hash. Hasil `created` memuat ID ruang yang masih dimiliki, `unavailable` berarti catatan ada tetapi ruang tidak lagi tersedia bagi pemilik, dan `unknown` berarti tidak ada catatan yang terlihat saat pemeriksaan. Respons memakai `no-store`; GET tidak membuat atau mengulang permintaan.

**`unknown` bukan bukti kegagalan:** transaksi POST mungkin belum commit atau belum tiba. Tes HTTP memeriksa transaksi yang belum commit, pemilik lain, pemulihan hasil dan ruang terhapus. Caller harus menyimpan ID permintaan dan menghindari membuat ID baru ketika hasil belum pasti. Panel uji lokal kini menyimpan ID dalam tab dan menyediakan pemeriksaan manual setelah reload; UI production dan pemulihan lintas tab/perangkat belum ada; retensi tombstone dan perlindungan seluruh writer tetap belum selesai. Route live dan database production tidak diubah.

### Panel pembentukan ruang dummy

Panel di halaman dev lokal menerima UUID karakter dummy dalam urutan pilihan dan menyimpan ID akun serta ID permintaan ke `sessionStorage` sebelum POST. Jika penyimpanan gagal, POST tidak dikirim. Setelah respons hilang atau reload pada tab yang sama, pemeriksaan GET harus dilakukan secara manual; tidak ada pengulangan otomatis. Penghapusan ID memerlukan konfirmasi risiko duplikasi, termasuk saat hasil belum pasti. Tes jsdom memeriksa kegagalan penyimpanan, respons hilang dan reload/remount; tes jsdom dengan Next dan PostgreSQL lokal mensimulasikan respons hilang setelah commit lalu memeriksa bahwa hanya satu ruang dibuat.

`sessionStorage` dapat hilang saat tab ditutup/penyimpanan dibersihkan dan tidak menyinkron antar tab/perangkat; duplikasi tab dan sinkronisasi lintas perangkat memerlukan penanganan lebih lanjut. Payload tidak disimpan sehingga panel tidak dapat mengirim ulang pilihan setelah reload. Bukan pengujian browser ponsel atau production, dan tidak ada integrasi UI utama.

### Identitas akun di panel uji lokal

Panel kini mengambil ID akun dari endpoint identitas yang hanya tersedia pada mode uji lokal, lalu menyimpannya bersama ID permintaan (tanpa judul atau anggota). POST dan GET pemeriksaan mensyaratkan ID akun yang diharapkan dan membandingkannya dengan sesi terautentikasi di server; ketidakcocokan ditolak sebelum operasi. Ketika ID tersimpan milik akun lain, panel tidak mengizinkan pemeriksaan atau pelupaan sampai kembali ke akun asal. Pelupaan manual juga memeriksa ulang identitas, namun perubahan sesi yang terjadi setelah pemeriksaan itu masih mungkin; penyimpanan browser bukan mekanisme autentikasi. ID lama yang tidak memiliki informasi akun sengaja diblokir, bukan otomatis dikaitkan ke akun yang sedang login.

Tes jsdom memeriksa pergantian akun sebelum dan setelah panel dimuat, pelupaan, respons hilang dan kegagalan penyimpanan; tes HTTP lokal memeriksa penolakan akun berbeda dan pemulihan. Ini tetap hanya panel uji lokal, belum mengatasi kehilangan penyimpanan tab, lintas perangkat, deployment lama, atau pengamanan semua writer.

### Snapshot mention saat antrean dibuat

API antrean lokal sekarang menghitung mention dalam transaksi pembuatan setelah lock ruang, bukan dari daftar yang dibaca sebelum lock. Nama karakter dikunci berbagi hingga snapshot dan giliran tersimpan; pemilihan dan urutannya diambil dari nama/anggota yang terbaca saat itu. Fingerprint untuk jalur ini memakai input pengguna dan versi resolver, bukan hasil mention yang bisa berubah saat retry; permintaan sama mengembalikan job yang sudah tersimpan. Pengujian PostgreSQL memeriksa kedua urutan benturan rename dengan koneksi terpisah, urutan mention, pengulangan setelah rename dan anggota asing. Tes HTTP lokal juga memeriksa replay sesudah rename. Fixture HTTP diperbaiki agar memeriksa dan membersihkan tabel eksperimen pembuatan ruang.

Ini **belum penyelesaian production**. Lock ruang hanya melindungi perubahan anggota jika semua writer mematuhinya; route live dan deployment lama belum melakukannya. Replay gambar yang sudah tersimpan sekarang diperiksa sebelum akses ulang media sebagaimana dijelaskan di bawah. Hash untuk jalur lokal berubah, jadi job eksperimen yang dibuat versi sebelumnya tidak kompatibel untuk replay; gunakan database uji baru, bukan pada data pengguna. Migrasi, penguncian writer live, pemulihan UI, peluncuran lintas deployment, serta tes Neon/R2/iPhone/production masih belum dilakukan. Timeout live 90 detik belum teratasi.

### Pemulihan permintaan dengan gambar yang hilang

API antrean lokal memeriksa replay yang sama persis dan ruang milik pengguna sebelum membaca ulang gambar. Jika job sudah commit, ID dan pesan aslinya dikembalikan walaupun gambar tidak lagi tersedia; input berbeda ditolak sebagai konflik. Untuk job baru, akses gambar tetap diperiksa sebelum penyimpanan. Pengecekan ulang dilakukan bila validasi media gagal, karena permintaan lain mungkin baru selesai; tidak ada lock ruang yang ditahan selama akses R2. `createQueue` tetap memeriksa ulang replay dalam transaksi penyimpanan.

Tes HTTP lokal menggunakan lampiran DB dummy yang dihapus setelah commit, memeriksa replay, konflik, pemilik lain, permintaan baru, dan tidak ada panggilan provider; tes PostgreSQL memeriksa lookup dan otorisasi. Jika gambar hilang sebelum worker membacanya, giliran tetap gagal aman `image_unavailable`; ini tidak memulihkan berkas. Jika permintaan paralel masih belum commit saat kedua pemeriksaan, hasil validasi gagal bukan bukti permintaan paralel gagal—periksa status sebelum mengulang. Tidak ada tes R2/production; writer live, migrasi, UI dan batas timeout belum diselesaikan.

### Finalisasi dan pelepasan gate dalam satu transaksi uji

`finalizeAndReleaseFencedLegacy` adalah varian prototipe yang menyimpan continuity, memperbarui waktu ruang, dan menghapus gate dalam satu transaksi berpagar. Jika pelepasan gagal, seluruh transaksi rollback; antrean yang bersaing menunggu lock ruang dan baru dapat dibuat setelah commit. Gate yang sudah difinalisasi oleh fungsi lama juga bisa dilepas tanpa menulis ulang continuity. Fungsi finalisasi lama tetap tersedia tanpa perubahan perilaku.

Tes PostgreSQL lokal memaksa kegagalan setelah penghapusan gate dan memastikan continuity, waktu ruang dan gate kembali seperti semula; tes juga menahan transaksi dan memastikan antrean pesaing benar-benar menunggu. Pengulangan fungsi setelah gate terhapus tetap `stale`; bukti cara penutupan untuk jalur yang baru dicatat dapat diperiksa lewat status lokal di bawah. Pemanggil wajib memastikan seluruh pekerjaan provider sudah berhenti; menghapus gate tidak membatalkan panggilan provider. Ini belum adapter HTTP atau route chat lama, tidak melindungi writer production, dan tidak menyelesaikan timeout 90 detik.

### Status hasil gate mode lama untuk respons yang hilang

Schema uji mencatat ID gate, ID ruang dan hasil `finalized` atau `revoked` secara atomik bersama finalisasi/pelepasan atau pencabutan eksplisit. `GET /api/brainstorm/[id]/legacy-writer?gateId=...` hanya untuk pemilik ruang; hasil `active`, `finalized`, `revoked`, atau `unknown` tidak mengungkap token, pesan atau isi memori. Pemeriksaan memegang lock ruang sehingga tidak menyatakan hasil akhir di tengah transaksi penutupan. Tes lokal memaksa rollback catatan dan gate, membuktikan pemeriksaan/antrean menunggu transaksi, serta memeriksa pembatasan akses melalui HTTP.

**Catatan bukan bukti hasil provider.** `revoked` tidak membatalkan panggilan yang mungkin masih berjalan; `finalized` hanya membuktikan transaksi finalisasi prototipe commit, bukan setiap talent berhasil. `unknown` bukan bukti gagal: gate mungkin tidak pernah dibuat, pernah dilepas oleh prototipe lama tanpa catatan, atau catatannya tidak ada. Catatan ikut terhapus saat ruang dihapus, tetapi tetap ada saat riwayat dibersihkan; retensi dan privasi perlu ditinjau sebelum production. Schema ini berubah dan memerlukan database uji baru; bukan migrasi production. Panel uji kini dapat memeriksa status ini secara manual seperti dijelaskan di bawah; route chat live dan seluruh writer masih belum terintegrasi, dan timeout production belum teratasi.

### Panel pemeriksaan hasil gate

Panel uji menyimpan ID gate terakhir hanya di memori panel setelah pemeriksaan, dan menyediakan tombol pemeriksaan hasil terpisah. Status `active`, `finalized`, `revoked`, dan `unknown` dijelaskan tanpa mengklaim semua talent berhasil atau provider berhenti; memeriksa hasil membatalkan konfirmasi lama dan tidak menjalankan POST. Tes jsdom mencakup seluruh status, respons hilang, pergantian ruang dan tidak ada pengulangan otomatis; tes jsdom dengan Next/PostgreSQL lokal meniru respons pencabutan hilang setelah commit lalu memeriksa catatan tanpa mengirim POST lagi.

Panel menyimpan ID gate pencabutan terakhir dalam sessionStorage sebelum POST, dengan kunci akun dan ruang; tombol terpisah mengambil ID itu setelah reload dan pengguna memeriksa hasil secara manual. Jika penyimpanan gagal, POST tidak dikirim. Pencabutan berikutnya di akun dan ruang yang sama menimpa ID sebelumnya; data tab dapat hilang dan belum ada pemulihan lintas tab/perangkat. API memeriksa expectedUserId bila disertakan oleh panel, selain autentikasi kepemilikan ruang. ID bukan kredensial, dan pemeriksaan identitas dan operasi tetap tidak dapat mengunci perubahan sesi browser di antara dua request. Status hanya tersedia selama ruang/catatannya masih ada dan tidak membuktikan hasil provider. Ini bukan UI utama, bukan tes browser ponsel/production, dan belum mengatasi timeout live atau integrasi writer lama.

### Runner penulis lama berpagar (uji lokal)

`runFencedLegacyLocal` merangkai gate dan helper penyimpanan fenced yang sebenarnya dalam satu eksperimen: simpan pesan, periksa peserta, jalankan callback provider dummy secara serial, simpan seluruh bubble per giliran, lalu finalisasi dan pelepasan atomik. Giliran gagal yang diketahui dilewati; hasil sebelumnya diberikan ke giliran berikutnya. Error atau hasil provider yang belum pasti tidak diulang dan meninggalkan gate untuk pemeriksaan. Tes PostgreSQL lokal memeriksa tiga giliran dummy termasuk satu gagal, toggle memori, mention berulang, error tidak pasti dan pencabutan saat provider berjalan.

Ini **belum adapter route chat**: caller masih wajib melakukan validasi lampiran/media dan membangun konteks/Bible memakai sistem chat yang ada. Callback hanya boleh menyatakan selesai setelah seluruh kerja provider berhenti. Pencabutan dapat terjadi antara pemeriksaan gate dan awal panggilan; fencing mencegah simpanan terlambat, bukan membatalkan atau mencegah panggilan berbayar. Kegagalan penyimpanan setelah hasil provider juga menyisakan ketidakpastian; jangan otomatis mengulang. Writer live lain belum mematuhi gate, belum ada stream/UI atau migrasi production, dan timeout 90 detik belum teratasi.

### Snapshot mention untuk runner legacy lokal

Runner kini memakai resolver mention yang sama dengan chat dan memilih giliran saat pesan sumber dan snapshot peserta disimpan dalam transaksi berpagar. Urutan anggota memakai `created_at,id`; transaksi mengunci ruang, anggota dan baris karakter. Tanpa mention tidak ada panggilan; `@all` mengikuti urutan anggota, mention berulang tidak menggandakan giliran, dan urutan mention dipertahankan. Uji PostgreSQL dummy mencakup perubahan nama setelah pemilihan serta rename yang benar-benar menunggu lock snapshot.

Snapshot pilihan hidup di memori runner, bukan antrean persisten atau replay idempoten. Gate diambil dalam transaksi terpisah sebelum snapshot; gagal pada tahap itu meninggalkan gate untuk pemeriksaan, bukan retry otomatis. Koordinasi keanggotaan memerlukan semua writer memakai lock yang sama; writer live belum melakukannya. Belum menggunakan provider asli atau konteks/Bible, dan belum terhubung ke chat live maupun menyelesaikan timeout production.

### Konteks giliran runner legacy lokal

Saat menyimpan pesan sumber, eksperimen mengambil snapshot maksimal 120 pesan terbaru termasuk pesan sumber, seperti batas route lama, dan mengeluarkan pesan sumber dari riwayat dasar. Nama anggota berasal dari snapshot yang sama dengan mention. Runner menyerahkan `promptText` dan riwayat ke callback dummy: setelah jawaban tersimpan, ia menambahkan pesan user sekali dan bubble yang benar-benar tersimpan dengan label talent, sehingga giliran berikutnya melihat jawaban sebelumnya. Kegagalan yang diketahui tidak menambahkan jawaban. Tes PostgreSQL lokal mencakup lampiran teks di riwayat, isolasi ruang, pesan yang datang belakangan, urutan respons dan batas riwayat.

Ini masih data di memori untuk callback eksperimen, bukan rekonstruksi persisten setelah proses mati. Runner mandiri tidak otomatis memakai `generateCollaborationTurn`; adapter HTTP lokal di bawah menghubungkannya ke generator dan pembungkus transkrip yang ada. Snapshot hanya aman terhadap writer yang mematuhi protokol lock; belum ada integrasi ke route live atau solusi timeout production.

### Sambungan lokal ke generator chat yang ada

`POST /api/brainstorm/[id]/local-legacy-chat` adalah adapter eksperimen yang dibatasi guard database lokal, sesi pemilik dan origin. Ia memvalidasi lampiran seperti route kolaborasi dan menghubungkan runner berpagar ke `generateCollaborationTurn`, pemilihan provider, memori sesuai toggle, konteks tim, dan pembacaan gambar yang sudah ada. Hasil tidak pasti tidak diulang otomatis. Pemformatan riwayat lampiran runner juga disamakan dengan route lama.

Tes HTTP Next/PostgreSQL lokal memakai lima karakter dan provider HTTP dummy, bukan API berbayar: kelima giliran serial menerima respons sebelumnya dan lampiran; tanpa mention tidak memanggil provider. Saat provider dummy ditahan, antrean pesaing ditolak, pencabutan manual berhasil, dan jawaban terlambat tidak tersimpan. Ini membuktikan sambungan eksperimen, bukan perilaku provider asli atau data pengguna.

**Belum siap live:** endpoint ini tidak idempoten dan masih satu request berdurasi maksimum 90 detik; jangan otomatis mengulang bila respons hilang. Tidak ada streaming/pilihan mode di UI utama; route lama live dan writer lain belum mematuhi gate. Gate tidak membatalkan provider, pemilihan peserta/nama dan konteks generator dapat berubah di antara transaksi, dan verifikasi parity provider/lampiran/memori serta deployment masih diperlukan.

### Pilihan dua mode dalam panel uji lokal

Panel uji memakai composer dan upload yang sama untuk memilih antrean atau mode lama berpagar. Antrean masih dijalankan melalui langkah terpisah dan finalisasi manual; mode lama mengirim ke adapter lokal yang memakai generator chat. Tes jsdom/Next/PostgreSQL dengan provider dummy menjalankan kedua mode untuk lima talent, lalu mensimulasikan respons mode lama yang hilang setelah commit dan membuka ulang panel tanpa pengulangan otomatis.

Sebelum POST mode lama, panel menyimpan penanda akun/ruang di sessionStorage; kegagalan penyimpanan menghentikan POST. Setelah hasil ambigu, pengiriman diblokir sampai pemilik memeriksa gate, riwayat dan antrean serta mengonfirmasi risiko secara manual. Gate kosong bukan bukti provider berhenti, dan identitas browser dapat berubah setelah pemeriksaan. Penanda tab dapat hilang dan tidak mencakup perangkat lain; ID bukan autentikasi. Pilihan ini hanya di panel uji, bukan `BrainstormRoomView` atau production. Mode lama masih memiliki timeout 90 detik, belum ada replay idempoten, dan belum semua writer live mematuhi gate.

### Komponen ruang chat sebenarnya di harness lokal

Harness lokal dapat membuka `BrainstormRoomView` yang dipakai aplikasi dan mengirim dari composer komponen itu ke pilihan antrean atau mode lama eksperimen. Status/pemulihan masih ditangani panel uji di luar komponen, bukan alur `ChatApp` live. Pengiriman antrean tidak dilakukan bila ID gagal disimpan di tab; setelah respons create hilang lalu ID yang sama ditemukan, composer uji di-reset agar draf yang telah tersimpan tidak terkirim lagi secara tidak sengaja. Draf mode lama yang hasilnya ambigu tetap diblokir hingga pemeriksaan dan konfirmasi manual.

Tes jsdom dengan Next/PostgreSQL dan provider dummy mengirim lewat composer komponen sesungguhnya untuk lima talent di masing-masing mode, dan meniru respons mode lama yang hilang. Tes jsdom tambahan mencakup pemulihan draf antrean dan kegagalan storage. Ini bukan pengujian visual Safari/iPhone atau provider nyata. Aksi hapus riwayat dan ruang kini memakai adapter lokal berpagar seperti dijelaskan di bawah; suara, gambar fullscreen, copy dan riwayat lama belum disambungkan pada harness ini; panel status masih manual, komponen utama `ChatApp` belum terintegrasi, penanda tab dapat hilang, dan pengaman writer live serta timeout production belum selesai.

### Hapus riwayat dan ruang dari komponen chat uji

Tombol `Bersihkan` dan `Hapus meja` pada komponen ruang di harness lokal sekarang memakai endpoint idle-mutations lokal, bukan route DELETE live. Keduanya memerlukan konfirmasi dan diblokir saat pemulihan masih diperlukan; transaksi server menolak jika gate atau antrean belum selesai meskipun status UI sudah usang. Setelah sukses, status dan ID antrean lama di tab dibersihkan agar referensi yang terhapus oleh cascade tidak dipakai lagi. Tes jsdom/Next/PostgreSQL memaksa gate muncul setelah pemeriksaan UI, memastikan hapus ditolak tanpa kehilangan pesan, lalu memeriksa pembersihan dan penghapusan saat idle.

Respons penghapusan hilang tetap ambigu dan tidak diulang otomatis; penanda ketidakpastian belum bertahan lintas reload. Fencing ini hanya berfungsi jika seluruh writer mematuhi lock; penghapusan karakter, route chat dan mutasi lain di production belum terintegrasi. Tidak ada perubahan perilaku chat live atau klaim menyelesaikan timeout.

### Penghapusan karakter dummy di panel lokal

Panel eksperimen menyediakan pilihan anggota ruang untuk dihapus setelah konfirmasi. Endpoint `local-idle-delete` hanya aktif dengan guard database lokal `_test`, memeriksa origin dan akun, lalu memakai transaksi prototipe lintas ruang. Gate atau antrean aktif pada ruang mana pun menolak penghapusan. Jalur lama pembuatan ruang dan hapus karakter diblokir selama mode uji ini agar tidak melewati lock; jalur live tidak berubah. Ini hanya menghapus baris database beserta efek cascade, **tidak** menghapus objek media. Respons hilang tidak diulang otomatis; periksa data dan semua ruang secara manual. Penanda hapus karakter disimpan di sessionStorage tab sebelum POST dan bertahan reload; kegagalan storage mencegah POST. Pemulihan mensyaratkan akun asal dan konfirmasi manual, tetapi daftar ruang tidak membuktikan request yang hilang sudah berhenti. Penanda dapat hilang jika storage dibersihkan, tidak lintas tab/perangkat, dan tidak menjadi lock server. Hapus riwayat/ruang juga menyimpan penanda di sessionStorage sebelum POST; pemulihan manual tersedia bahkan jika ruang telah hilang. Pemeriksaan akun membatasi pemulihan dan panel mengirim expectedUserId, tetapi identitas dapat tetap berubah setelah pemeriksaan; pemeriksaan ruang bukan bukti hasil atau bahwa request telah berhenti. Penanda ini juga hanya di tab, bisa hilang dan bukan lock server. Ini bukan protokol siap production: writer lain, media, pemulihan, dan dampak cascade masih perlu desain dan pengujian lengkap sebelum integrasi live.

Saat penanda penghapusan karakter atau ruang/riwayat masih ada, panel menahan penulisan chat, aksi antrean, penghapusan panel, dan pembuatan ruang baru di semua ruang dalam tab secara konservatif. Inspeksi dan pemulihan manual tetap tersedia. Ini hanya pengaman antarmuka: panel gate terpisah, tab/perangkat lain, dan pemanggil API langsung tidak terblokir oleh penanda tersebut. Pembuatan ruang dan penghapusan pada instance panel yang sama berbagi lock UI selama permintaan berjalan, namun request yang responsnya hilang dapat tetap berjalan setelah lock dilepas; operasi di tab atau sesi lain tidak termasuk. Pemeriksaan ID pembuatan yang ada tetap tersedia. Pemeriksaan atau pelepasan penanda tidak membuktikan request lama sudah berhenti.

Selama ID pembuatan ruang masih tersimpan di tab, panel juga menahan penghapusan karakter, ruang, dan riwayat secara konservatif, termasuk setelah reload atau respons hilang. ID yang sudah terkonfirmasi pun tetap menahan sampai dilupakan secara manual melalui alur akun asal; tindakan tersebut tidak memastikan request yang hasilnya belum diketahui telah berhenti. Storage yang tak terbaca atau penanda kosong juga menahan penghapusan. Ini bukan lock server dan tidak berlaku untuk tab, perangkat, atau pemanggil API lain.

Penanda pembuatan ruang, penghapusan, dan mode lama yang kosong atau rusak tetap diperlakukan sebagai ada: panel tidak menghapus atau menimpanya otomatis. Penanda yang tidak memiliki akun/ID valid tidak bisa dipulihkan lewat alur biasa dan perlu pemeriksaan manual data uji. Ini tetap hanya perlindungan storage tab, bukan bukti status server atau pengaman lintas perangkat.

ID antrean tab yang kosong, bukan UUID, atau tidak dapat dibaca dianggap belum aman: inspeksi antrean aktif tidak membuka kembali composer atau aksi penulisan. Demikian pula bila ID tidak bisa dibersihkan setelah create ditolak. Panel tidak otomatis menimpa atau menghapus ID rusak; pemeriksaan manual data uji diperlukan. Ini tidak membuktikan status server dan tidak melindungi tab/perangkat lain atau storage yang sudah terhapus.

### Hasil provider ambigu pada worker eksperimen

Jika generator melempar timeout, gangguan jaringan, kesalahan server provider, atau kesalahan tak dikenal pada tahap generasi, worker kini menandai giliran `uncertain` dengan pemeriksaan claim dan lease. Antrean berhenti sampai pengguna memilih skip atau retry secara eksplisit; pesan error mentah tidak disimpan. Penolakan yang dikategorikan pasti (misalnya payment) tetap `failed`, sehingga giliran berikut bisa berjalan. Jika pencatatan status gagal atau claim sudah kedaluwarsa, pemulihan lease tetap diperlukan.

Worker antrean lokal meminta generator bersama berhenti sebelum rotasi key atau fallback ketika error tersebut ambigu. Penolakan yang dikategorikan pasti tetap mengikuti kebijakan rotasi/fallback yang ada. Perlindungan ini tidak mengubah jalur live atau legacy dan tidak menjamin satu panggilan total: pemeriksaan immersion dan identitas tetap dapat meminta jawaban lagi setelah respons diterima, dan klasifikasi provider perlu diuji dengan provider asli. Penentuan mana error yang benar-benar pasti juga masih perlu ditinjau sebelum live; tidak ada klaim pembatalan panggilan provider atau penyelesaian timeout production.

Uji HTTP lokal dengan provider dummy juga mencakup respons pertama yang memicu koreksi identitas atau immersion, diikuti error 503 pada koreksinya. Dalam kedua kasus, tidak ada panggilan fallback berikutnya, tidak ada bubble dari giliran yang disimpan, dan status menunggu keputusan manual. Ini bukan tes provider asli atau bukti bahwa panggilan yang terputus tidak dikenakan biaya.

Respons provider HTTP 409 dan 425 juga diperlakukan konservatif sebagai ambigu dalam antrean lokal: generator berhenti sebelum rotasi/fallback dan worker mencatat `uncertain`. Diagnostik umum serta perilaku chat live tidak diubah. Tes HTTP dummy mencakup kedua status dan koneksi terputus dengan key/provider cadangan tersedia; tidak ada panggilan kedua sebelum keputusan manual. Ini bukan klasifikasi lengkap semua kemungkinan provider dan belum diuji dengan provider asli.

Pada antrean lokal, respons 200 dengan JSON rusak maupun respons valid tanpa teks (kategori `empty_response`) diperlakukan sebagai hasil tidak pasti, tanpa fallback atau giliran lanjutan otomatis. Pemeriksaan dan skip atau retry tetap keputusan eksplisit; retry dapat menimbulkan biaya lagi. Tes memakai provider dummy OpenAI-compatible, bukan bukti apakah provider sebenarnya menghasilkan output atau mengenakan biaya. Kebijakan chat live tidak diubah.

Tes worker dengan adapter Gemini dan `fetch` tiruan juga mencakup respons 200 berupa objek kosong, struktur parts rusak, dan JSON tidak valid. Ketiganya menahan antrean sebagai `uncertain`, tanpa bubble atau panggilan tambahan sebelum skip eksplisit. Tes ini menyuntikkan adapter langsung sebagai generator dummy, bukan menguji rotasi/fallback `chatEngine` untuk Gemini atau provider nyata; hasilnya tidak membuktikan ada atau tidaknya biaya.

Tes generator bersama memakai `fetch` tiruan untuk jalur Gemini dengan key cadangan dan provider fallback: pada opt-in antrean, respons kosong/struktur rusak/JSON rusak/503 berhenti sebelum rotasi atau fallback; 429 boleh berputar ke key berikut, tetapi 503 setelahnya kembali menghentikan percobaan. Kontrol tanpa opt-in tetap melakukan rotasi dan fallback pada 503. Pembacaan database juga distub; ini bukan tes jaringan Gemini atau database nyata.

Worker lokal memeriksa kembali claim, pemilik, status job dan lease sebelum setiap pemanggilan generator (termasuk pengulangan koreksi identitas). Claim yang sudah tidak aktif tidak memulai generator; kegagalan pemeriksaan database juga tidak memulai generator dan ditangani konservatif. Pemeriksaan ini bukan transaksi atomik dengan panggilan provider: lease masih bisa berubah setelah pemeriksaan, dan pemeriksaan sebelum generator saja belum mencakup percobaan internal. Ini bukan jaminan bebas panggilan ganda dan belum berlaku di chat live.

Simulasi dua worker di database uji PGlite memperlihatkan dua batas berbeda. Bila claim lama diganti saat worker masih menyiapkan konteks, preflight menghentikannya sebelum generator dipanggil. Namun bila perubahan terjadi sesudah preflight dan pengguna secara eksplisit memilih retry, worker lama masih dapat memanggil generator setelah worker baru selesai; pagar penyimpanan menolak hasil lama, tetapi tidak mencegah dua panggilan atau potensi biaya. Simulasi ini menggunakan generator tiruan dan perubahan lease yang disuntikkan, bukan tes provider atau konkurensi PostgreSQL sungguhan. Retry manual tetap berisiko meskipun status sudah diperiksa.

Pada panel uji lokal, pilihan retry meminta konfirmasi risiko bahwa panggilan lama mungkin masih berjalan dan bisa menimbulkan biaya ganda meskipun status sudah diperiksa. Panel juga mengingatkan bahwa skip tidak membatalkan panggilan lama dan giliran berikutnya bisa berjalan bersamaan. Pembatalan konfirmasi tidak mengirim aksi; konfirmasi hanya mengizinkan retry, bukan menjalankan generator otomatis. Ini pengingat pada UI lokal, bukan pengaman API, pembatalan provider, atau jaminan panggilan tunggal.

Percobaan antrean lokal kini juga menyertakan pemeriksaan claim sebelum setiap request generasi pada adapter Gemini dan OpenAI-compatible, termasuk koreksi immersion, rotasi/fallback, dan pengulangan payload Gemini setelah 400. Pemeriksaan gagal menghentikan request; kehilangan claim ditangani sebagai stale dan error pemeriksaan sebagai hasil tidak pasti. Pencarian model untuk healing 404 bukan request generasi dan tidak termasuk pemeriksaan ini. Pemeriksaan tetap tidak atomik dengan fetch: kehilangan claim sesudahnya masih dapat menyebabkan panggilan tambahan dan retry manual tetap berisiko biaya ganda. Jalur live tidak mengaktifkan pemeriksaan ini.

Tes HTTP dengan Next, PostgreSQL terisolasi dan provider OpenAI-compatible tiruan menyuntikkan lease kedaluwarsa saat respons pertama tertahan. Pada respons 429 maupun respons yang memicu koreksi immersion, percobaan kedua tidak dikirim, hasil worker lama stale, dan pemeriksaan status menandai giliran uncertain tanpa bubble sampai pilihan skip eksplisit. Ini tidak membuktikan provider asli berhenti atau menghilangkan celah perubahan lease setelah pemeriksaan terakhir.

Tes HTTP lokal menanam ingatan lintas ruang dan ringkasan Buku Ingatan dummy yang berbeda untuk dua karakter. Pada prompt provider tiruan, penanda karakter dengan ingatan aktif muncul; penanda karakter dengan ingatan mati tidak muncul. Tes finalisasi juga memeriksa hanya karakter yang toggle-nya aktif saat finalisasi menerima ringkasan. Ini bukan tes data pengguna atau provider sungguhan.

Catatan batas terpisah: `buildTeamMemoryContext` tetap dipanggil meskipun toggle ingatan jangka panjang mati; ia membaca roster/peran dan catatan Tim 1, yang implementasinya terpisah dari Buku Ingatan dan ringkasan lintas ruang. Untuk ruang pemilik, pemanggilan saat ini menggunakan `sharedOnly=false`, sehingga catatan anggota tidak disaring oleh `shareTeamMemory`. Ini perilaku yang sudah ada pada jalur bersama, bukan sesuatu yang diuji dengan data asli atau diubah di sini; perlu keputusan Founder sebelum mengubah aturan izin/konteks tim.

Simulasi HTTP dengan PostgreSQL lokal juga menahan respons provider lama, mengubah lease menjadi kedaluwarsa, lalu menjalankan retry yang diizinkan eksplisit sebelum melepas respons lama. Dalam dua skenario (respons lama sukses atau 429), hanya bubble dari claim baru yang tersimpan dan worker lama tidak memulai rotasi key. Tetap ada dua panggilan provider tiruan karena retry dilakukan saat panggilan lama masih berjalan; ini menguatkan peringatan risiko biaya ganda, bukan bukti bahwa retry aman pada provider sungguhan.

**Promosi key oleh worker stale:** simulasi HTTP lokal sebelumnya menemukan bahwa respons sukses key cadangan yang terlambat masih dapat mengubah pengaturan provider walau bubble-nya ditolak. Worker antrean lokal sekarang memakai transaksi dengan lock job, pemeriksaan pemilik/claim/lease dan compare-and-set key lama sebelum promosi. Jika claim hilang atau pengaturan diubah sejak dibaca, promosi dilewati; ketika claim aktif dan pengaturan sama, promosi normal tetap dilakukan. Tes menggunakan PostgreSQL dan provider/key dummy, bukan data produksi. Jalur chat live mempertahankan perilaku lama. Penyembuhan model 404 memiliki pagar terpisah seperti dijelaskan di bawah. Pagar ini tidak membatalkan panggilan yang sudah dikirim atau menjamin bebas biaya ganda.

Pada antrean lokal, penulisan penyembuhan model 404 kini menggunakan transaksi: job dan claim dikunci, lease diperiksa kembali setelah menunggu lock, dan konfigurasi provider/karakter dibandingkan dengan snapshot sebelum perubahan. Claim stale atau konfigurasi yang berubah tidak menulis; jika masih sesuai, model provider dan override karakter diperbarui bersama. Tes HTTP lokal dengan daftar model tiruan mencakup claim kedaluwarsa, edit pengaturan, dan healing normal. Preflight antrean lokal juga diperiksa sebelum setiap request pencarian model, termasuk rotasi key; pemeriksaan bukan pembatalan request yang sudah berjalan dan claim masih bisa berubah sesudahnya. Tes generator dengan fetch tiruan mencakup claim hilang dan kegagalan pemeriksaan sebelum pencarian maupun rotasi. Jalur chat live tidak memakai pagar ini. Belum ada tes provider asli, Neon, atau integrasi production.

Tes konkurensi PostgreSQL lokal menemukan celah tambahan pada promosi key: kondisi lease dalam `UPDATE` dapat dievaluasi sebelum menunggu lock baris provider, sehingga penulisan sempat lolos meski lease habis selama menunggu. Promosi antrean lokal kini mengunci baris provider terlebih dahulu, lalu memeriksa lease dan compare-and-set saat melakukan update. Tes dengan lock nyata memverifikasi tidak ada perubahan key setelah lease habis; untuk healing model, tes serupa mencakup penantian lock provider dan karakter. Ini belum membuktikan perilaku Neon atau menutup risiko panggilan provider ganda.

Tes PostgreSQL lokal juga menahan lock baris giliran hingga lease habis. Sebelumnya `finishTurn` bisa menyimpan hasil lama dalam kondisi ini karena pengecekan terjadi sebelum menunggu lock. Kini penyelesaian sukses/gagal dan penandaan `uncertain` mengunci baris giliran terlebih dahulu lalu memeriksa claim dan lease; tes memastikan tidak ada bubble atau transisi stale dan pemeriksaan status berikutnya menandai `uncertain` sekali. Ini belum diuji pada Neon atau production, dan bukan jaminan panggilan provider tidak ganda.

Compare-and-set promosi key antrean lokal juga memeriksa jenis provider, base URL, dan model, selain key dan claim. Jika konfigurasi saat penulisan berbeda dari snapshot request, promosi lama dilewati; perubahan model oleh healing yang berhasil pada claim sama diperhitungkan agar promosi key cadangan normal tetap bisa terjadi. Tes HTTP lokal dengan data dummy mencakup edit tiap bidang dan healing diikuti rotasi. Ini membandingkan nilai saat penulisan, bukan riwayat perubahan (nilai yang diubah lalu dikembalikan tidak terdeteksi), dan tidak mengubah perilaku chat live.

Tes HTTP lokal juga menahan respons daftar model pertama, menghabiskan lease, lalu mengembalikan 429: worker lama tidak meminta daftar dengan key cadangan, tidak menulis model atau bubble, dan status berikutnya menjadi `uncertain`. Pada pembanding dengan claim aktif, 429 menghasilkan request daftar model dengan key cadangan dan healing berhasil. Database dan provider semuanya lokal/dummy; tes ini tidak menghilangkan race setelah preflight atau membatalkan request yang telah dikirim.

Tes konkurensi PostgreSQL lokal memverifikasi dua finalizer benar-benar saling menunggu pada lock job, sehingga hanya satu yang melakukan finalisasi dan tidak menggandakan continuity. Dua urutan toggle juga diuji: perubahan yang memperoleh lock karakter lebih dulu dibaca oleh finalizer; jika finalizer memperoleh lock lebih dulu, perubahan toggle menunggu hingga penulisan selesai. Dalam urutan kedua, memori yang sudah ditulis sebelum toggle dimatikan tetap ada—tes ini tidak menghapus memori lama atau membuktikan perilaku production/Neon.

**Penghalang sebelum live — toggle saat persiapan giliran:** simulasi worker/PGlite dengan pengaturan dan pembaca ingatan tiruan menunjukkan bahwa `loadRoom` mengambil snapshot karakter, lalu jika toggle dimatikan setelah snapshot itu, `generateCollaborationTurn` masih dapat memanggil pembaca ingatan dan memasukkan penanda ingatan lama ke input generator. Tes HTTP dengan PostgreSQL lokal kemudian mereproduksi kasus ini melalui API pengaturan karakter: worker ditahan saat memilih provider setelah mengambil snapshot, PATCH mematikan toggle, lalu prompt yang dikirim ke provider dummy tetap memuat penanda buku ingatan lama. Finalisasi sesudahnya tidak menyimpan continuity baru bagi karakter tersebut. Ini bukan tes provider sesungguhnya, Neon, atau production. Tes sebelumnya untuk toggle mati sejak awal dan lock saat finalisasi tidak menjamin pencabutan seketika bagi prompt yang sudah disiapkan. Perlu protokol bersama untuk perubahan toggle dan pengiriman prompt, termasuk keputusan batas request yang sudah berjalan; pemeriksaan ulang saja tetap menyisakan race, dan data yang sudah dikirim ke provider tidak bisa ditarik kembali. Jangan aktifkan antrean live dengan klaim jaminan tersebut sebelum protokol disepakati dan diuji. Konteks Tim 1 merupakan jalur terpisah dengan pertanyaan privasi yang sudah dicatat; tes ini tidak mengujinya.

Tes HTTP lokal berikutnya juga menahan respons generasi yang sudah diterima provider dummy, mematikan toggle melalui PATCH, lalu mengembalikan respons berlabel karakter lain. Koreksi identitas mengirim request kedua dengan penanda ingatan lama meski toggle sudah mati; finalisasi tetap tidak menulis continuity baru untuk karakter tersebut. Ini memperlihatkan bahwa penanganan hanya sebelum request pertama tidak cukup: koreksi, rotasi dan fallback juga harus ikut protokol yang sama.

Sebelum implementasi live perlu keputusan pengalaman pengguna: (1) penonaktifan menunggu/ditolak selama ada dispatch yang belum benar-benar selesai, termasuk hasil tidak pasti; atau (2) toggle langsung mati dan upaya request berikutnya dihentikan, dengan batas bahwa request yang sudah dikirim tidak bisa dibatalkan dan pemeriksaan biasa masih memiliki celah race. Keduanya membutuhkan mekanisme bersama di seluruh writer yang relevan dan pengujian; status `uncertain`, skip, lease habis atau gate kosong saja bukan bukti provider/worker lama sudah berhenti. Menahan transaksi database selama request jaringan memiliki risiko ketersediaan dan putus koneksi, bukan solusi otomatis. Belum ada kebijakan yang dipilih atau diterapkan.
