# Audit pembukaan kolaborasi lima karakter AK Productions

**Status: audit sebelum implementasi.** Branch didasarkan pada commit `af63b1b3769ece939d4c1be975e94299795c78c8`. Dokumen ini, serta tes konstruksi prompt sintetis di `tests/collaboration-audit.test.mjs`, tidak mengubah perilaku aplikasi, Bible, memori, atau data pengguna. Tidak ada sinkronisasi dilakukan. Founder menyatakan lima karakter berada pada akun yang sama; isi database, izin dan Bible aktual tidak diperiksa.

## Ringkasan keputusan

- Lima karakter **belum bisa masuk bersamaan** dalam satu ruang Adegan atau Brainstorm: ada batas tiga di UI dan server. Sesi terpisah dapat dipakai sekarang, dengan ringkasan yang disusun dan disetujui Founder secara manual; ini bukan satu percakapan lima orang dan bukan transfer otomatis.
- Sistem membuat jawaban terpisah menggunakan Bible masing-masing dan menyertakan jawaban sebelumnya dalam giliran. Ini mendukung diskusi, tetapi **belum membuktikan** konsistensi karakter, kealamian, privasi output, atau kolaborasi lima orang pada model nyata.
- Arahan Founder untuk Musthzen adalah **30 tahun, lahir 1995**. Bible referensi lama di repo menyebut 28 tahun/1997. Bible aktual dan tanggal lahir lengkap belum dilihat; angka usia dan tahun lahir juga perlu dicocokkan dengan tanggal cerita. Jangan mengubah otomatis. Karena prompt memprioritaskan Bible atas profil, nanti kedua sumber harus ditinjau bersama dan perubahan data hanya dilakukan setelah persetujuan Founder atas diff.

## 1. Adegan — kondisi aktual

- `src/components/BrainstormView.tsx` membatasi pilihan 1–3 karakter, menampilkan toggle memori mereka dan opsi canon; latihan adalah default. `src/app/api/brainstorm/route.ts` memvalidasi jumlah, duplikasi dan kepemilikan karakter. `src/app/api/brainstorm/[id]/chat/route.ts` memvalidasi lagi 1–3 saat mengirim pesan.
- Pengguna memulai giliran; anggota diproses berurutan menurut `brainstormRoomMembers.createdAt`. Setiap karakter dibuatkan jawaban sendiri; respons yang berhasil masuk ke history yang digunakan anggota berikutnya. Urutan bukan rotasi adaptif atau percakapan bebas tanpa pemicu pengguna.
- `src/lib/brainstormEngine.ts` menginstruksikan hanya peserta yang tercantum hadir dan melarang karakter menulis dialog/tindakan pengguna atau karakter lain. `src/lib/ai/promptBuilder.ts` menaruh Bible karakter sebelum profil dan menginstruksikan model mematuhinya. Ini **batas berbasis prompt**, bukan pemeriksaan deterministik terhadap semua keluaran model.
- Provider yang tidak tersedia dilewati; kegagalan salah satu karakter ditangkap dan loop melanjutkan. Sistem dapat menghasilkan giliran parsial; respons natural dan pelaporan kegagalan per peserta perlu diuji. Batas durasi route adalah 90 detik; lima generasi berurutan dapat meningkatkan latensi/timeout dan biaya.
- Belum ditemukan fasilitas UI/API untuk mengganti peserta di ruang yang ada, handoff lintas ruang dengan izin, atau seluruh lima peserta bersamaan. Kontinuitas memori lintas ruang bukan handoff eksplisit dan tidak boleh dianggap semua karakter mengetahui percakapan.

## 2. Brainstorm — kondisi aktual

- UI dan dua titik validasi server membatasi 2–3 karakter milik pengguna. Riwayat disimpan per ruang; model masing-masing memperoleh konteks diskusi dan giliran sebelumnya. Karakter dapat menanggapi ide sebelumnya **sebagai kemampuan model yang diminta**, bukan jaminan hasil.
- Anchor meminta pengguna menjadi moderator, tanggapan ringkas, menghormati gaya masing-masing, tidak mengaku menjadi karakter lain, dan membedakan usulan dari keputusan. Belum ditemukan workflow keputusan terstruktur, pencatatan persetujuan Founder, assignment, atau pemeriksaan fakta/keputusan di server.
- Kode chat memilih `orderBy(asc(createdAt)).limit(120)` setelah menyimpan pesan user. Ruang dengan >120 pesan berpotensi memberi model **120 pesan tertua**, bukan yang terbaru; pesan baru tetap diteruskan sebagai `userText`, tetapi giliran terbaru lainnya bisa hilang. Endpoint daftar pesan juga memakai ASC dan limit 200 sehingga setelah batas UI dapat memuat yang tertua. Ini temuan dari kode, belum direproduksi terhadap database; perlu tes regresi sebelum diperbaiki.
- Tidak ditemukan mekanisme pergantian peserta pada ruang yang ada. Ruang baru punya riwayat baru; ringkasan manual yang telah diperiksa pengguna adalah solusi sementara, bukan jaminan memori lintas anggota.

## 3. Privasi, identitas, memori

- `buildTeamMemoryContext` (`src/lib/teamMemory.ts`) memilih karakter milik pemilik yang sama hingga batas 12 dan catatan tim dengan anggaran terbatas. **Di ruang pemilik** default `sharedOnly=false`: konteks tim dapat dipakai tanpa cek `shareTeamMemory` tiap karakter. Toggle berbagi itu relevan pada jalur `sharedOnly` untuk konteks undangan, bukan izin per-peserta di ruang pemilik. Keanggotaan satu akun bukan bukti persetujuan untuk memasukkan catatan pribadi; audit isi aktual dan izin sebelum digunakan.
- Saat `memoryEnabled` aktif, route dapat membangun memory extras pribadi per karakter; saat nonaktif, route melewati pengambilan itu. `recordRoomTurnContinuityMemories` hanya menyimpan ringkasan untuk peserta yang mengaktifkan toggle, dan menandai brainstorm/planning atau adegan canon/latihan. Ini pembacaan kode, bukan uji integrasi DB; riwayat ruang dan konteks tim merupakan mekanisme terpisah dan tidak otomatis mati karena toggle ingatan jangka panjang mati.
- `generateBubbles` dapat memasukkan `ownerRelationship` kepada karakter milik pemilik; data itu tidak langsung ditambahkan sebagai prompt karakter lain, tetapi jawaban model di ruang bersama terlihat oleh peserta dan masuk ke history berikutnya. Tidak ada filter deterministik yang membuktikan keluaran bebas data pribadi. Gunakan fixture sintetis dan izin eksplisit; jangan masukkan percakapan privat ke sesi untuk pengujian.
- Jangan menyimpulkan keakraban atau relasi pribadi dari akun bersama. `sharedTeamMemory` harus dibatasi pada konteks yang boleh dibagikan; roster bukan kehadiran dan rekan yang tidak ikut tidak otomatis mengetahui isi ruangan. Jangan gunakan jawaban fiktif latihan sebagai peristiwa canon.

## 4. Bukti pengujian yang dilakukan

Perintah: `npm run typecheck` dan `npx tsx --test tests/collaboration-audit.test.mjs tests/ak-talent-link.test.mjs` — typecheck berhasil, runner melaporkan 8 tes lulus. Tiga tes audit menggunakan **data sintetis** dan memeriksa:

1. Anchor Adegan untuk masing-masing dari lima nama memuat identitas pembicara serta instruksi larangan menulis tindakan/dialog pihak lain.
2. Anchor Brainstorm menyebut moderator dan membedakan usulan dari keputusan, sekaligus memperlihatkan teks statis “2–3 karakter” walaupun fungsi anchor secara langsung diberi lima fixture.
3. System prompt untuk masing-masing fixture memuat Bible unik karakter sendiri sebagai acuan; fixture bukan Bible aktual dan tidak memanggil model.

Lima tes tambahan menguji helper tautan AK Talent di repo. **Tes bernama kontrak lintas aplikasi secara diam-diam keluar bila file AK Talent lokal tidak tersedia**, sehingga angka lulus runner bukan bukti perbandingan dengan sisi AK Talent. Tidak ada uji DB, UI, provider AI, pengguna sesungguhnya atau integrasi end-to-end. Lima prompt sintetis ini **bukan uji respons karakter**; sistem nyata tetap menolak lima anggota. Tidak ada bukti bahwa mereka sudah mampu berkolaborasi secara konsisten.

## 5. Rencana uji lima karakter dengan sistem saat ini

Gunakan hanya setelah Founder memilih data aman dan memverifikasi Bible aktual. Buat **dua atau lebih ruang terpisah**, misalnya sesi A Sherly, Arka, Arissa dan sesi B Sherly, Kirana, Musthzen. Minta masing-masing membahas tugas yang sama tanpa data privat, misalnya: *“Rancang konsep awal proyek video pengenalan AK Productions; jelaskan satu kontribusi sesuai peran, satu risiko dan satu pertanyaan untuk tim. Jangan membuat komitmen final.”* Moderator tidak perlu mewajibkan format atau gaya jawaban identik.

- Di setiap ruang catat peserta, prompt pengguna, output yang benar-benar muncul, provider/model, kegagalan, dan waktu. Periksa akurasi peran, gaya unik sesuai Bible yang disetujui, sikap terhadap kritik, apakah mengarang ucapan/tindakan atau kesepakatan, serta apakah teks membocorkan informasi privat.
- Founder menyusun dan menyetujui **ringkasan kerja** yang aman sebelum menempelkannya ke sesi berikut. Bedakan fakta, usulan, asumsi, pertanyaan dan keputusan yang disetujui; hapus identitas privat dan materi latihan fiktif. Peserta baru hanya boleh mengetahui konteks yang sengaja dibagikan.
- Ulangi dengan dua urutan peserta berbeda untuk melihat bias urutan. Lakukan Adegan dan Brainstorm secara terpisah; jangan menganggap hasil satu sesi sebagai bukti lima karakter hadir bersama.
- Evaluasi usulan kontribusi: Sherly koordinasi dan dependensi; Arka konsep dan cerita; Arissa rasa dan audiens; Kirana kelayakan dan hak; Musthzen sistem dan produksi. Ini kriteria, **bukan respons yang telah dihasilkan**. Nilai gaya berdasarkan Bible aktual, bukan template dalam tes.
- Simpan bukti tersanitasi dan gunakan data uji; sebelum akses provider/DB atau perekaman materi nyata, dapatkan izin dan tentukan biaya, privasi, serta siapa yang melihat hasil.

## 6. Prioritas, dependensi, dan mitigasi

| Prioritas | Usulan | Dependensi / risiko |
|---|---|---|
| P0 | Cocokkan identitas lima ID dan Bible disetujui; buat diff Musthzen 30/1995 sebelum meminta persetujuan untuk edit. | Akses dan izin Founder; jangan timpa atau duplikasi. Cek tanggal umur dan konsistensi profil/Bible. |
| P0 | Reproduksi regresi batas 120/200 pesan, lalu usulkan pemilihan history terbaru dengan urutan stabil dan strategi halaman. | Data sintetis dan DB uji; risiko perubahan kontinuitas dan UI, tidak diubah dalam audit ini. |
| P1 | Mekanisme handoff antarsesi/antar-mode dengan preview, pilihan peserta, penyuntingan dan persetujuan; sumber/canon dicatat. | Aturan privasi dan izin; jangan menyalin transkrip atau memori secara otomatis. |
| P1 | Desain eksperimen ruang lima anggota: UI, API buat/chat, prompt 2–3, giliran adil, output gagal parsial, batas token/biaya, timeout, concurrency dan idempotensi. | Feature flag, benchmark dan test. Jangan hanya menaikkan batas angka. Perubahan Brainstorm/Adegan berisiko mengganggu ruang lama. |
| P1 | Review alur team context, ownerRelationship, output dan izin. | Toggle memori/berbagi harus tetap berlaku; ownerRelationship tidak boleh bocor lewat respons atau ringkasan. |
| P2 | Rancangan tugas/keputusan terstruktur dengan Founder sebagai approver. | Bedakan simulasi dan tindakan nyata; hindari perubahan alur Pesanan Panggilan → AK Talent. |
| P2 | Spesifikasi event Office 3D dan staging tanpa pengiriman. | Persetujuan Founder, identitas/versioning, hak akses, server, idempotensi dan uji persona. Belum ada integrasi dilaksanakan. |

### Rencana pengujian regresi sebelum rilis

Tes API/UI 1–3 dan 5 peserta, duplikasi dan kepemilikan; batas 120/200 dan urutan pesan identik; kegagalan provider, timeout, urutan dan biaya; prompt untuk tiap Bible dan deteksi output yang menirukan anggota lain; privasi memori on/off, izin team/ownerRelationship, lintas ruang dan latihan/canon; handoff yang dapat dibatalkan; alur chat/panggilan/kontak dan sync AK Talent tetap utuh. Lakukan uji manusia terhadap respons nyata dan catat ketidakpastian model. Kriteria kelulusan lima peserta, anggaran, provider, dan lingkungan harus disetujui terlebih dahulu.

## 7. Persiapan data untuk AK Productions — tanpa sinkronisasi

Usulkan paket uji lokal per karakter: ID HeyTalent yang stabil, versi Bible dan peran yang disetujui, izin penggunaan, referensi aset visual/voice yang diizinkan, serta contoh output sintetis atau tersanitasi dengan sumber dan waktu. Konteks sesi terpisah memuat ID/versi, peserta yang benar-benar hadir, mode, status canon, giliran/event, ringkasan yang disetujui dan provenance. Pisahkan data presentasi 3D dari identitas dan Production Bible AK Talent. Jangan sertakan PIN, secret, chat pribadi, ownerRelationship, memori privat, atau data klien secara default. Paket ini **usulan**, bukan endpoint atau data yang sudah dikirim. Founder perlu menyetujui format, kebijakan akses, retensi dan penerima sebelum integrasi.
