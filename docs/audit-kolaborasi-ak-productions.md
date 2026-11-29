# Audit dan rancangan awal — HeyTalent × AK Talent × AK Productions 3D Office

## Cakupan dan status bukti

Audit ini **baca-saja**, bukan implementasi atau pengujian sistem produksi. Snapshot branch sesi ini adalah `fa5041bed88c836b26156cff1f6ed5ef6b6ef053`. Snapshot tersebut belum memuat kode integrasi. Karena `main` di GitHub telah bergerak, audit integrasi juga membaca **main HeyTalent pada commit `af5d316665f4c832ab8f7c5c30213a6c55f0e9f8`**, tanpa mengubah branch. Rujukan kode main di bawah dikunci ke commit tersebut. Versi yang sebenarnya dideploy belum diverifikasi.

Dua dokumen yang diberikan berbeda: `heytalent-aktalent-laporan-perubahan.md` secara eksplisit menggantikan rencana lama. Maka rencana lama **bukan** kontrak operasional; arah persona AK → HeyTalent yang tertulis di sana bertentangan dengan arahan Founder dan laporan terbaru. Pengalaman Founder bahwa draf berhasil diterima adalah bukti operasional yang dilaporkan pengguna, bukan pengujian ulang dalam audit ini.

Kode dan database AK Talent, data karakter aktual di database HeyTalent, Bible Sherly/Arka yang tersimpan, deploy yang aktif, dan lingkungan 3D tidak tersedia/diperiksa. Folder dossier dalam repo hanyalah rekomendasi, bukan bukti isi database produksi. Koneksi Supabase terdaftar tetapi tidak ada proyek yang jelas teridentifikasi sebagai HeyTalent/AK Talent; tidak ada database yang diakses atau diubah. Jangan menganggap salah satu proyek sebagai milik produk tanpa konfirmasi.

## 1. Struktur tim dan Bible saat ini

- Dossier `bible-rekomendasi/ak-productions-team/README.md` mendeskripsikan **satu Tim 1**: Arissa (Heart / storytelling dan komunitas), Kirana Harunika (Mind / strategi, operasi, partnership dan hak), Musthzen (Drive / sistem digital, produksi dan pitching). Dossier memuat identitas dan relasi masing-masing, dan dirancang untuk ditinjau sebelum diimpor.
- Skema `characters` menyimpan `bible`, `personality`, `teamRole`, `skillPortfolio`, `sharedTeamMemory`, `shareTeamMemory`, dan konteks hubungan dengan pemilik. Bible/gaya komunikasi tersedia sebagai teks Bible dan personality; dalam skema yang diperiksa tidak ditemukan objek Communication Style Bible terpisah yang terstruktur. Ini tidak berarti informasi tersebut tidak ada di data live.
- `src/lib/teamMemory.ts` membangun roster dari karakter milik akun yang sama, maksimal 12, dan catatan bersama dengan batas anggaran teks. Untuk undangan lintas pengguna, `sharedOnly` membatasi pada yang diizinkan. Rekan yang tercantum **tidak otomatis hadir** atau mengetahui chat lain. Catatan hubungan pemilik bersifat privat; jangan dimasukkan ke memori bersama.
- `src/lib/ai/promptBuilder.ts` memasukkan Bible sebelum profil dan memberi prioritas pada Bible ketika ada konflik. Ini merupakan arahan prompt, bukan jaminan deterministik model.
- Sherly dan Arka tidak ditemukan sebagai dossier terpisah di tree repo yang diperiksa. **Belum bisa dipastikan** apakah keduanya sudah ada dalam database, bagaimana Bible/gaya/ID mereka, atau apa saja anggota tambahan yang sebenarnya. Jangan membuat karakter duplikat atau menimpa Bible berdasarkan asumsi.

## 2. Integrasi aktual pada main HeyTalent yang diaudit

Rujukan: [direktori endpoint](https://github.com/misalnyadev/aira/tree/af5d316665f4c832ab8f7c5c30213a6c55f0e9f8/src/app/api/integrations/aktalent), [UI tautan](https://github.com/misalnyadev/aira/blob/af5d316665f4c832ab8f7c5c30213a6c55f0e9f8/src/components/CharacterAkTalentSection.tsx), [utilitas paket dan HMAC](https://github.com/misalnyadev/aira/blob/af5d316665f4c832ab8f7c5c30213a6c55f0e9f8/src/lib/akTalentLink.ts).

| Komponen | Yang teramati dalam kode HeyTalent | Yang belum terbukti |
|---|---|---|
| Tautan | Pemilik membuat kode `LINK-…`; redeem memakai kode, membuat secret dan mengembalikan ID karakter serta PIN. UI menampilkan status, versi, kode dan putus tautan. | Kondisi tautan live dan perilaku AK Talent belum diaudit. |
| Tombol **Kirim Bible peran** | Ada konfirmasi; `send-role` memverifikasi kepemilikan dan tautan aktif, lalu mengirim `ht-role-package/1` bertanda tangan ke `/api/public?kind=heytalent`. Paket memuat nama, bio, personality, greeting, teamRole, skillPortfolio, bible, PIN dan versi; tidak secara terpisah memasukkan ownerRelationship atau sharedTeamMemory. UI menyatakan penerapan dilakukan di AK Talent. | Belum memverifikasi penyimpanan/penerapan pada kode AK Talent. Pengecualian field privat tidak mencegah teks privat yang terlanjur ditulis di Bible/personality ikut terkirim. |
| Panduan AK → HeyTalent | `guide` memverifikasi HMAC, nonce dan versi sebelum menyimpan teks `ak-guide/1`. `chatEngine` mengambilnya untuk prompt karakter tertaut; kegagalan query ditangani. | Panduan live dan cara AK mengirimnya belum diuji. |
| Tombol **Susun draf AK Talent** | UI hanya pada thread `owner_contact` dengan kontak dan karakter sumber; generate membaca hingga 60 pesan kontak terbaru, memakai model dan panduan, lalu draf dapat diperiksa/edit sebelum send. Server memeriksa kontak aktif milik pemilik. Mengirim `ht-call-order/1` bertanda tangan dengan ringkasan, kebutuhan, anggaran, tenggat dan nama tampilan klien. | Akun penerima, idempotensi end-to-end dan penerimaan sebagai proyek di AK belum diperiksa langsung. Tidak mengklaim kirim otomatis di akhir panggilan. |
| Pengamanan dasar | HMAC SHA-256, waktu ±300 detik, perbandingan konstan, nonce tersimpan pada penerimaan guide dan unlink. | Belum dilakukan pentest maupun pengujian replay/konkurensi lintas aplikasi. |

### Risiko yang perlu ditinjau, bukan perubahan otomatis

1. **Prioritas tinggi — ketidakcocokan branch.** Branch sesi tidak berisi integrasi main terbaru. Implementasi di atas branch ini dan merge tanpa memeriksa perubahan terbaru berisiko bertabrakan atau menghasilkan audit yang usang. Mulai pekerjaan implementasi dari base yang memuat commit integrasi, sesuai alur branch Arena.
2. **Pengiriman ulang draf:** pada [draft route](https://github.com/misalnyadev/aira/blob/af5d316665f4c832ab8f7c5c30213a6c55f0e9f8/src/app/api/integrations/aktalent/draft/route.ts), `callId` baru dibuat setiap `action: send`. Jika AK sudah menerima tetapi respons hilang, mengulangi send menghasilkan ID berbeda dan *berpotensi* menjadi pesanan ganda meskipun AK deduplikasi per `callId`. Validasi di kedua sisi sebelum perubahan; usulkan ID stabil untuk satu upaya logis dan penyimpanan status, tanpa mengubah kontrak sembarangan.
3. **Privasi:** draft mengirim nama tampilan klien; dalam route yang dilihat belum terlihat pengaturan persetujuan nama sebagaimana usulan lama. Laporan terbaru mengatakan nama klien dikirim; kebijakan persetujuan aktual perlu dikonfirmasi Founder. Hanya ringkasan dikirim, tetapi pengguna tetap perlu meninjau agar tidak menyertakan data privat di dalam teks.
4. **Rahasia dan tujuan:** redeem menyimpan `secret` dalam kolom database dan menerima `akBase` HTTPS dengan validasi bentuk hostname, lalu pengiriman memakai base itu. Ini bukan bukti eksploit atau kebocoran; perlu review terpisah atas enkripsi rahasia, akses database, tujuan yang diizinkan, redirect/SSRF, rate limiting, dan mekanisme kode sekali pakai. Jangan mengubahnya tanpa koordinasi kedua pihak.
5. **Kode dan versi:** batas percobaan pada redeem bertambah bila kode yang tepat ada tetapi klaim gagal; ini bukan bukti adanya pembatasan percobaan untuk tebakan kode yang tidak ada. Redeem melakukan klaim dan insert terpisah; pengiriman paket menghitung versi dari nilai saat ini tanpa serialisasi yang terlihat. Uji persaingan request, kegagalan setelah klaim, duplikasi dan urutan versi sebelum menarik kesimpulan lebih lanjut.
6. **Status sinkron:** `lastSyncAt` diperbarui di jalur berbeda termasuk penerimaan panduan dan pengiriman peran. Itu bukan bukti Bible sudah diterapkan di AK Talent atau kedua sisi identik.

## 3. Kolaborasi yang ada dan kesenjangannya

[Brainstorm chat](https://github.com/misalnyadev/aira/blob/af5d316665f4c832ab8f7c5c30213a6c55f0e9f8/src/app/api/brainstorm/%5Bid%5D/chat/route.ts) menghasilkan balasan **berurutan** untuk setiap anggota; balasan terdahulu ditambahkan ke konteks anggota berikutnya. Setiap peserta memakai karakter dan prompt-nya sendiri. Anggota bisa bertukar ide di meja bersama, namun ini dipicu pesan pengguna, tidak otomatis menjadi penugasan atau pelaksanaan proyek.

- Brainstorm membatasi **2–3 karakter** dan Adegan **1–3**; anggota harus milik user. Tim lima orang tidak dapat hadir bersamaan pada satu meja sekarang. Memperbesar batas perlu desain biaya/latensi, kapasitas konteks, alur giliran, dan uji regresi — bukan sekadar mengubah angka.
- `buildTeamMemoryContext` memberi roster/peran dan catatan terbatas, tetapi bukan knowledge graph terverifikasi, daftar kemampuan lengkap, persetujuan, atau kehadiran nyata. `sharedTeamMemory` bukan memory percakapan otomatis.
- Riwayat Brainstorm pada kode yang diperiksa memakai urutan naik dengan batas 120; setelah melebihi 120, konteks yang dipilih dapat berisi pesan paling awal alih-alih terbaru. Ini perlu reproduksi dan perbaikan terpisah dengan perlindungan kontinuitas.
- Pengambilan memori jangka panjang pada giliran memakai `memoryEnabled`; pencatatan kontinuitas diteruskan dengan status toggle tiap karakter. Usulan kolaborasi harus mempertahankan perilaku ini: toggle mati tidak mengakses/menyimpan memori jangka panjang Brainstorm/Adegan.
- Tidak ditemukan mekanisme tugas proyek, penyerahan hasil lintas talent, otorisasi aksi, atau sinkronisasi agenda 3D pada jalur yang ditinjau. Ketidakadaan ini dibatasi pada kode yang diaudit; jangan dianggap sebagai audit menyeluruh semua repositori.

## 4. Rancangan peran — usulan untuk Founder, bukan data yang telah diterapkan

Gunakan **karakter dan ID yang sudah ada** jika ditemukan. Tambahkan peran dalam Tim 1 sebagai lapisan kerja tanpa menghapus Bible, skill, suara, hubungan, kepribadian, atau izin:

- **Sherly — Chief of Staff / Coordinator AK Productions:** fasilitasi koordinasi, kesinambungan, dependensi, tindak lanjut dan memecah ide menjadi usulan pekerjaan. Bukan pemilik otomatis keputusan hukum/keuangan dan bukan pengganti pemilik tugas. Kerja bersama Kirana untuk operasi/partnership, Musthzen untuk kelayakan teknis/produksi, Arissa untuk audiens, serta Arka untuk strategi/cerita.
- **Arka Zavik (The Focus) — AI Collaboration Partner, Creative Strategist & Story Developer:** mitra berpikir, kerangka ide, strategi kreatif dan pengembangan cerita. Usulan konsep untuk dibahas bersama Arissa (rasa dan cerita audiens), Kirana (kebutuhan dan kelayakan), Musthzen (eksekusi), dan Sherly (koordinasi). Tidak mengambil alih kepribadian atau kewenangan rekan.
- Arissa, Kirana dan Musthzen mempertahankan peran dalam dossier; Founder tetap pengambil keputusan manusia untuk hak, kontrak, keuangan, publikasi, dan komitmen eksternal. Deskripsi dan batas peran ini harus dicocokkan terhadap Bible aktual dan disetujui sebelum perubahan.

## 5. Desain kolaborasi dan 3D (belum diimplementasikan)

1. **Direktori tim**: referensi ke ID karakter HeyTalent yang sudah ada, peran, skill yang boleh dibagikan, versi/izin dan relasi kerja. Jangan menjadikan roster sebagai identitas baru atau berbagi Bible penuh secara default. Relasi dan akses lintas pemilik perlu persetujuan eksplisit.
2. **Sesi kerja bersama**: keanggotaan dan kehadiran eksplisit; fasilitator mengundang karakter sesuai tugas. Setiap giliran menggunakan prompt dan Bible masing-masing, hanya konteks ruangan yang diizinkan, serta giliran yang adil. Untuk lebih dari tiga anggota, pertimbangkan batching dan ringkasan sesi dengan provenance, bukan mengarang tanggapan anggota yang tidak dipanggil.
3. **Usulan kerja terstruktur**: tujuan, tugas, pemilik tugas, batas kewenangan, dependensi, status, hasil, sumber dan keputusan; setiap talent hanya mengusulkan dalam kapasitasnya. Keputusan sensitif ditahan untuk Founder; usulan bukan tindakan eksekusi. Selaraskan proyek/pesanan dengan Production Bible dan workflow **AK Talent**, bukan salinan penentu di HeyTalent.
4. **Batas identitas**: HeyTalent tetap sumber Character Bible/personality/style. AK Talent mengelola Production Bible dan eksekusi. Ketika ada konflik, jangan otomatis menimpa; tampilkan konflik dan minta peninjauan. Pengiriman Bible peran tetap manual dan versi/kontrak saat ini tidak diubah tanpa koordinasi.
5. **Adapter 3D sebagai klien terotorisasi**, bukan mesin persona kedua: usulkan sesi dengan `sessionId`, ID karakter HeyTalent, daftar peserta yang diizinkan, lokasi/konteks, giliran dan `eventId`; balasan dikaitkan dengan karakter dan versi identitas. Pisahkan state visual (posisi/animasi) dari persona dan tindakan. Jangan kirim secret HMAC, Bible penuh, riwayat privat atau ownerRelationship ke klien 3D. Akun/izin, penarikan izin, minimisasi data, audit log dan akses berbasis proyek wajib dirancang sebelum API publik.
6. **Kontinuitas dan privasi**: riwayat ruang hanya untuk peserta yang diizinkan; memori jangka panjang mengikuti toggle tiap karakter. Aksi eksternal selalu lewat layanan server berizin dan konfirmasi manusia; tidak membiarkan ucapan karakter langsung menjalankan aksi nyata.

## 6. Urutan perubahan dan dependensi sebelum implementasi

1. **Konfirmasi sumber dan baseline**: repo/commit serta deployment AK Talent dan HeyTalent yang aktif; Bible dan ID aktual Sherly, Arka, serta seluruh anggota Tim 1; siapa pemiliknya. Sediakan akses baca yang sesuai, tanpa membagikan secret di chat.
2. **Review Founder**: peran, relasi kerja, batas kewenangan, mana yang boleh dibagikan, persetujuan data klien, dan apakah Sherly/Arka adalah karakter yang sudah ada.
3. **Contract audit kedua sisi**: verifikasi package/HMAC, PIN, status, retry/idempotensi, pengiriman manual serta lifecycle Pesanan → Project, dengan fixture tersanitasi dan lingkungan uji. Jangan mengubah `/api/public`, schema, signature atau sumber draf tanpa koordinasi AK Talent.
4. **Fase kecil dan dapat dibatalkan**: (a) audit/diff dossier dan usulan role tanpa menimpa data; (b) direktori/izin dengan default kompatibel; (c) prototipe sesi lima anggota dengan batas biaya dan human approval; (d) handoff proyek dan adapter 3D di belakang feature flag. Setiap fase punya migrasi aditif, uji, metrik dan rollback; pertahankan perilaku Chat, Panggilan, Tatap Muka, Brainstorm dan sinkron yang ada.
5. **Tes penerimaan**: Bible dan gaya berbeda tetap konsisten; karakter yang tidak hadir tak mengetahui obrolan; toggle memori mati; batas akses lintas pemilik; respons gagal/duplikat/retry dan tidak ada pesanan ganda; paket tidak memuat field privat; token dan ID tidak bocor ke klien; uji regresi alur tautan/panduan/kirim peran/draf/unlink dan persetujuan AK. Sertakan uji 3D terhadap event ganda/urutannya, peserta dan versi.

## Keputusan yang dibutuhkan

- Di mana repo/commit AK Talent serta sumber Bible dan profil live Sherly/Arka yang dapat ditinjau? Apakah kelimanya sudah berada di akun dan Tim 1 yang sama?
- Apakah Founder menyetujui batas peran yang diusulkan, dan apakah nama klien boleh dikirim ke AK Talent secara default?
- Apakah seluruh lima talent harus aktif dalam satu sesi, atau cukup undangan bergantian? Platform/arsitektur 3D dan mekanisme autentikasinya apa?

Tidak ada data karakter, kontrak integrasi, atau layanan produksi yang diubah dalam audit ini.
