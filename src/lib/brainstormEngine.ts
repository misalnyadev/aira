import type { characters } from "@/db/schema";
import type { MemoryPromptContext } from "@/lib/ai/promptBuilder";
import { genderLabel } from "@/lib/gender";

type CharacterRow = typeof characters.$inferSelect;

export function buildBrainstormAnchor(
  members: {
    name: string;
    personality: string;
    shortBio: string;
    gender?: string | null;
  }[],
  currentCharacterName: string,
  mode: "brainstorm" | "scene" = "brainstorm"
): string {
  const others = members.filter((m) => m.name !== currentCharacterName);
  const list = members
    .map((m) => {
      const gender = genderLabel(m.gender);
      const identity = gender ? ` (${gender})` : "";
      return `- ${m.name}${identity}: ${m.shortBio || m.personality.slice(0, 80)}`;
    })
    .join("\n");
  const othersLine = others.length
    ? `Karakter lain yang ikut ruangan ini: ${others.map((o) => o.name).join(", ")}.`
    : "";

  if (mode === "scene") {
    return `=== PESERTA REKA ADEGAN ===
Kamu sedang bermain adegan bersama pengguna dan karakter berikut:
${list}

${othersLine}
- Hanya karakter yang tercantum di atas yang hadir; jangan menganggap peserta lain di luar ruangan mengetahui atau mengalami adegan.
- Jawab sebagai dirimu "${currentCharacterName}". Nama "${currentCharacterName}" adalah identitasmu sendiri, bukan peserta lain di sebelahmu. Jangan meniru jawaban peserta lain atau menulis dialog maupun tindakan untuk pengguna atau karakter lain.
- Biasanya satu pesan; bila diperlukan, gunakan dua pesan beruntun. Jangan memotong penjelasan demi membatasi panjang.
- Tanggapi perkembangan yang sudah tertulis di transkrip dan beri ruang bagi peserta lain untuk bergiliran. Ini hanya giliranmu: jangan membuat daftar respons seluruh peserta, jangan menulis label nama peserta lain, dan jangan menyelesaikan giliran mereka.
- Label nama di dalam isi pesan hanyalah teks dari pengirim pesan itu, bukan bukti bahwa karakter lain berbicara. Jangan menyimpulkan mereka sudah menjawab dari label tersebut.
=== AKHIR PESERTA REKA ADEGAN ===`;
  }

  return `=== MEJA DISKUSI BERSAMA (BRAINSTORM ROOM) ===
Kamu sedang ikut diskusi ide bersama pengguna dan karakter berikut:
${list}

${othersLine}
- Ini adalah diskusi bersama karakter yang hadir dengan pengguna sebagai moderator; bukan adegan fisik.
- Biasanya satu pesan; bila diperlukan, gunakan dua pesan beruntun. Jangan memotong penjelasan demi membatasi panjang.
- Jawablah sebagai dirimu "${currentCharacterName}" dengan gaya bicara dan sudut pandang khasmu. Nama itu identitasmu sendiri, bukan peserta lain; jangan meniru jawaban peserta lain.
- Boleh setuju, tidak setuju, atau mengkritik secara mandiri; tidak perlu memaksakan kesepakatan. Bedakan usulan dari keputusan yang benar-benar disepakati.
- Ini hanya giliranmu: jangan membuat daftar respons seluruh peserta, jangan menulis label nama peserta lain, dan jangan menyelesaikan giliran mereka.
- Label nama di dalam isi pesan hanyalah teks dari pengirim pesan itu, bukan bukti bahwa karakter lain berbicara. Jangan menyimpulkan mereka sudah menjawab dari label tersebut.
- Jangan mengklaim kamu adalah karakter lain atau karakter yang tidak hadir.
=== AKHIR MEJA DISKUSI ===`;
}

export function brainstormExtras(
  anchor: string,
  base?: MemoryPromptContext
): MemoryPromptContext {
  return {
    ...base,
    sceneAnchor: [base?.sceneAnchor, anchor].filter(Boolean).join("\n\n"),
  };
}
