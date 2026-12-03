# Verifikasi perubahan SSL database

Perubahan ini mengubah mode `prefer`, `require`, dan `verify-ca` yang eksplisit di URL menjadi `verify-full` saat runtime, hanya jika tidak ada opsi `uselibpqcompat` atau `sslmode` duplikat. Pada versi `pg` yang terpasang saat ini, ketiga mode tersebut memang sudah diperlakukan sebagai `verify-full`. Opsi ambigu, mode lain, dan pengaturan libpq compatibility tidak diubah. URL tidak ditulis ke log atau disimpan ulang.

Fallback SSL untuk host cloud yang dikenali kini mewajibkan verifikasi sertifikat; sebelumnya fallback menggunakan `rejectUnauthorized: false`. Ini adalah perubahan perilaku keamanan: koneksi yang bergantung pada sertifikat self-signed atau CA yang tidak dipercaya bisa gagal. URL dengan opsi SSL eksplisit dapat menimpa fallback menurut perilaku `pg`; perubahan ini tidak menjamin semua kemungkinan konfigurasi menggunakan SSL atau verifikasi penuh.

Sebelum production: pastikan hostname yang digunakan cocok dengan sertifikat server dan CA-nya dipercaya oleh runtime Node, serta pastikan konfigurasi kompatibel dengan penyedia database. Uji melalui deployment preview menggunakan database uji yang sesuai dan kredensial tersendiri; jangan cetak atau bagikan URL maupun password. Uji pembacaan/penulisan yang aman dan periksa log tanpa memuat data sensitif. Perhatikan warning tetap dapat muncul untuk URL ambigu atau konfigurasi compatibility yang sengaja tidak diubah.

Sesudah deployment production siap, uji fungsi aplikasi dan pantau log terbaru. Jika koneksi gagal karena sertifikat, lakukan rollback deployment dan periksa konfigurasi CA/hostname bersama penyedia database; jangan menonaktifkan verifikasi untuk sekadar menghilangkan warning. Log historis tetap terlihat sesuai rentang pencarian.
