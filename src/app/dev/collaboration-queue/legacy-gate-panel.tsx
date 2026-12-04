"use client";

import { useRef, useState } from "react";

type Gate = { gateId: string; createdAt: string };
const warning = "Panggilan provider mungkin masih berjalan atau sudah dikenakan biaya. Mencabut gate tidak membatalkan panggilan atau memastikan hasilnya. Periksa riwayat sebelum melanjutkan.";

/** Manual local test only. Inspect again after any ambiguous or stale result. */
export function LegacyGatePanel({ roomId }: { roomId: string }) {
  const [gate, setGate] = useState<Gate | null>(null);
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
      if (data.gate !== null && (typeof data.gate?.gateId !== "string" || typeof data.gate?.createdAt !== "string")) throw new Error("invalid status");
      setGate(data.gate); setChecked(true);
      setNotice(data.gate ? "Gate ditemukan. Periksa riwayat sebelum memutuskan." : "Tidak ada gate saat pemeriksaan. Tidak ada panggilan provider yang dijalankan.");
    } catch { setNotice("Status gate belum dapat dibaca. Periksa lagi sebelum mengambil keputusan."); }
    finally { busyRef.current = false; setBusy(false); }
  }
  async function revoke() {
    if (busyRef.current || !gate || !checked || !confirmed) return;
    const gateId = gate.gateId;
    busyRef.current = true; setBusy(true); setChecked(false); setConfirmed(false); setGate(null);
    try {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gateId, confirmProviderMayStillRun: true }) });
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
    <p role="status">{notice}</p>
    {checked && gate && <div className="space-y-2">
      <p>Gate dibuat: {gate.createdAt}</p>
      <label className="block"><input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} /> Saya memahami provider mungkin masih berjalan atau mengenakan biaya, dan sudah memeriksa riwayat.</label>
      <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || !confirmed} onClick={() => void revoke()}>Cabut gate yang diperiksa</button>
    </div>}
  </section>;
}
