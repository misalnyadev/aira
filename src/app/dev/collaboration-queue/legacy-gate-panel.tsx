"use client";

import { useRef, useState } from "react";

type Gate = { gateId: string; createdAt: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const storageKey = (roomId: string, userId: string) => `local-legacy-gate:${userId.toLowerCase()}:${roomId.toLowerCase()}`;
const warning = "Panggilan provider mungkin masih berjalan atau sudah dikenakan biaya. Mencabut gate tidak membatalkan panggilan atau memastikan hasilnya. Periksa riwayat sebelum melanjutkan.";

/** Manual local test only. Inspect again after any ambiguous or stale result. */
export function LegacyGatePanel({ roomId }: { roomId: string }) {
  const [gate, setGate] = useState<Gate | null>(null);
  const [lastGateId, setLastGateId] = useState("");
  const [lastUserId, setLastUserId] = useState("");
  const [gateUserId, setGateUserId] = useState("");
  const [checked, setChecked] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState("Periksa gate dan riwayat ruang sebelum mengambil keputusan.");
  const url = `/api/brainstorm/${encodeURIComponent(roomId)}/legacy-writer`;

  async function inspect() {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setChecked(false); setGate(null); setConfirmed(false);
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("status failed");
      const data = await response.json();
      if (typeof data.userId !== "string" || !uuid.test(data.userId)) throw new Error("invalid identity");
      if (data.gate !== null && (typeof data.gate?.gateId !== "string" || !uuid.test(data.gate.gateId) || typeof data.gate?.createdAt !== "string")) throw new Error("invalid status");
      setGate(data.gate); setChecked(true);
      if (data.gate) { setLastGateId(data.gate.gateId); setLastUserId(data.userId); setGateUserId(data.userId); }
      setNotice(data.gate ? "Gate ditemukan. Periksa riwayat sebelum memutuskan." : "Tidak ada gate saat pemeriksaan. Tidak ada panggilan provider yang dijalankan.");
    } catch { setNotice("Status gate belum dapat dibaca. Periksa lagi sebelum mengambil keputusan."); }
    finally { busyRef.current = false; setBusy(false); }
  }
  async function inspectResolution() {
    if (busyRef.current || !lastGateId) return;
    busyRef.current = true; setBusy(true); setChecked(false); setGate(null); setConfirmed(false);
    try {
      const response = await fetch(`${url}?gateId=${encodeURIComponent(lastGateId)}&expectedUserId=${encodeURIComponent(lastUserId)}`, { cache: "no-store" });
      if (!response.ok) throw new Error("status failed");
      const data = await response.json();
      if (data.resolution === "active") setNotice("Gate terakhir masih aktif. Periksa gate dan riwayat sebelum mengambil keputusan.");
      else if (data.resolution === "finalized") setNotice("Finalisasi gate terakhir tercatat. Ini tidak menjamin semua talent berhasil; periksa riwayat.");
      else if (data.resolution === "revoked") setNotice("Pencabutan gate terakhir tercatat. Provider mungkin masih berjalan; periksa riwayat.");
      else if (data.resolution === "unknown") setNotice("Hasil gate terakhir belum diketahui. Tidak adanya catatan bukan bukti kegagalan; periksa riwayat.");
      else throw new Error("invalid status");
    } catch { setNotice("Hasil gate terakhir belum dapat dibaca. Periksa lagi sebelum mengambil keputusan."); }
    finally { busyRef.current = false; setBusy(false); }
  }
  async function restore() {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setChecked(false); setGate(null); setConfirmed(false);
    try {
      const response = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok || typeof data.userId !== "string" || !uuid.test(data.userId)) throw new Error("identity failed");
      const saved = window.sessionStorage.getItem(storageKey(roomId, data.userId));
      if (!saved) { setNotice("Tidak ada ID gate tersimpan untuk akun dan ruang ini di tab ini."); return; }
      if (!uuid.test(saved)) throw new Error("invalid saved gate");
      setLastUserId(data.userId); setLastGateId(saved);
      setNotice("ID gate tersimpan ditemukan. Periksa hasil dan riwayat sebelum melanjutkan.");
    } catch { setNotice("Akun atau penyimpanan tab belum dapat dibaca. Periksa riwayat sebelum melanjutkan."); }
    finally { busyRef.current = false; setBusy(false); }
  }
  async function revoke() {
    if (busyRef.current || !gate || !checked || !confirmed) return;
    const gateId = gate.gateId;
    busyRef.current = true; setBusy(true); setChecked(false); setConfirmed(false); setGate(null);
    try {
      // Save before the mutation: otherwise a lost response cannot be recovered after reload.
      try { window.sessionStorage.setItem(storageKey(roomId, gateUserId), gateId); }
      catch { setNotice("ID gate tidak tersimpan. Pencabutan tidak dikirim; periksa penyimpanan tab."); return; }
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gateId, expectedUserId: gateUserId, confirmProviderMayStillRun: true }) });
      if (response.status === 409) { setNotice("Gate sudah berubah atau tidak ada. Periksa status dan riwayat lagi."); return; }
      if (!response.ok) throw new Error("revoke failed");
      const data = await response.json();
      if (data.revoked !== true) throw new Error("invalid response");
      setNotice("Gate dicabut. Periksa status dan riwayat lagi; provider mungkin masih berjalan.");
    } catch { setNotice("Hasil pencabutan belum pasti. Jangan mengulang otomatis; periksa status dan riwayat lagi."); }
    finally { busyRef.current = false; setBusy(false); }
  }
  return <section className="space-y-2 rounded border p-3" aria-label="Gate penulis lama uji lokal">
    <h2 className="font-semibold">Gate penulis lama (uji lokal)</h2>
    <p>{warning}</p>
    <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy} onClick={() => void inspect()}>Periksa gate penulis lama</button>
    {lastGateId && <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy} onClick={() => void inspectResolution()}>Periksa hasil gate terakhir</button>}
    <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy} onClick={() => void restore()}>Ambil ID gate tersimpan</button>
    <p>Tab menyimpan ID pencabutan terakhir per akun dan ruang; pencabutan berikutnya menimpa ID sebelumnya dan penyimpanan dapat hilang. Periksa riwayat secara manual.</p>
    <p role="status">{notice}</p>
    {checked && gate && <div className="space-y-2">
      <p>Gate dibuat: {gate.createdAt}</p>
      <label className="block"><input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} /> Saya memahami provider mungkin masih berjalan atau mengenakan biaya, dan sudah memeriksa riwayat.</label>
      <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || !confirmed} onClick={() => void revoke()}>Cabut gate yang diperiksa</button>
    </div>}
  </section>;
}
