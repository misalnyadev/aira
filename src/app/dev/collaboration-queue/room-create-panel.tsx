"use client";

import { useEffect, useRef, useState } from "react";

const storageKey = "local-room-create-request";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Local dummy-data harness. Only the request ID is stored, never the payload. */
export function RoomCreatePanel() {
  const [ready, setReady] = useState(false);
  const [requestId, setRequestId] = useState("");
  const [mode, setMode] = useState<"scene" | "brainstorm">("scene");
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [notice, setNotice] = useState("Hanya karakter dummy lokal. Masukkan UUID anggota sesuai urutan.");
  const lock = useRef(false);

  useEffect(() => {
    try {
      const saved = window.sessionStorage.getItem(storageKey);
      if (saved && !uuid.test(saved)) { setNotice("ID tersimpan tidak valid. Jangan membuat ruang; periksa penyimpanan tab uji."); return; }
      setRequestId(saved ?? "");
      if (saved) setNotice("Ada permintaan sebelumnya. Periksa hasil sebelum membuat ruang lain.");
      setReady(true);
    } catch { setNotice("Penyimpanan tab tidak tersedia; pembuatan ruang dinonaktifkan agar ID tidak hilang."); }
  }, []);

  async function create() {
    if (!ready || requestId || lock.current) return;
    const characterIds = members.split(/[\s,]+/).map(id => id.toLowerCase()).filter(Boolean);
    if (characterIds.length < (mode === "scene" ? 1 : 2) || characterIds.length > 5 || characterIds.some(id => !uuid.test(id)) || new Set(characterIds).size !== characterIds.length) {
      setNotice("Masukkan UUID unik: 1–5 untuk Adegan atau 2–5 untuk Brainstorm."); return;
    }
    lock.current = true; setBusy(true);
    try {
      const id = crypto.randomUUID();
      // Persist before any network call; failures must not fall through to POST.
      window.sessionStorage.setItem(storageKey, id);
      setRequestId(id);
      try {
        const response = await fetch("/api/brainstorm/local-create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: id, title, mode, characterIds }) });
        const result = await response.json();
        if (response.ok && typeof result.roomId === "string") setNotice(`Ruang terkonfirmasi: ${result.roomId}. Periksa daftar ruangan uji.`);
        else setNotice("Pembuatan belum terkonfirmasi. Periksa ID ini dan daftar ruang; jangan membuat ID baru otomatis.");
      } catch { setNotice("Respons hilang atau koneksi gagal. Periksa ID ini dan daftar ruang; jangan mengirim ulang otomatis."); }
    } catch { setReady(false); setNotice("ID tidak tersimpan. Permintaan tidak dikirim; periksa penyimpanan tab."); }
    finally { lock.current = false; setBusy(false); }
  }

  async function inspect() {
    if (!requestId || lock.current) return;
    lock.current = true; setBusy(true);
    try {
      const response = await fetch(`/api/brainstorm/local-create?requestId=${encodeURIComponent(requestId)}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error("status unavailable");
      if (result.status === "created" && typeof result.roomId === "string") setNotice(`Ruang terkonfirmasi: ${result.roomId}. Periksa daftar ruangan uji.`);
      else if (result.status === "unavailable") setNotice("Ruang dari ID ini tidak tersedia. Tidak dibuat ulang.");
      else if (result.status === "unknown") setNotice("Hasil belum diketahui; permintaan mungkin masih berjalan. Periksa lagi, jangan buat ID baru otomatis.");
      else throw new Error("invalid status");
    } catch { setNotice("Status belum dapat diperiksa. ID tetap disimpan; coba periksa lagi."); }
    finally { lock.current = false; setBusy(false); }
  }

  function forget() {
    if (!confirmForget || lock.current) return;
    try {
      window.sessionStorage.removeItem(storageKey);
      setRequestId(""); setConfirmForget(false);
      setNotice("ID dilupakan secara manual. Periksa daftar ruang sebelum membuat ruang baru.");
    } catch { setReady(false); setNotice("ID tidak dapat dihapus dari penyimpanan tab. Pembuatan dinonaktifkan."); }
  }

  return <section className="space-y-2 rounded border p-3" aria-label="Pembuatan ruang uji">
    <h2 className="font-semibold">Buat ruang uji lokal</h2>
    <p>Hanya ID disimpan di tab ini, bukan judul atau pilihan anggota. Tidak ada pengiriman ulang otomatis.</p>
    <label className="block">Mode <select value={mode} disabled={!ready || busy || Boolean(requestId)} onChange={e => setMode(e.target.value as "scene" | "brainstorm")}><option value="scene">Adegan</option><option value="brainstorm">Brainstorm</option></select></label>
    <label className="block">Judul uji <input className="rounded border p-1" value={title} disabled={!ready || busy || Boolean(requestId)} onChange={e => setTitle(e.target.value)} /></label>
    <label className="block">UUID anggota uji (sesuai urutan) <textarea className="block w-full rounded border p-1" value={members} disabled={!ready || busy || Boolean(requestId)} onChange={e => setMembers(e.target.value)} /></label>
    <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" onClick={create} disabled={!ready || busy || Boolean(requestId)}>Buat ruang dummy</button>
    {requestId && <div className="space-y-2">
      <p>ID permintaan: {requestId}</p>
      <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy} onClick={inspect}>Periksa hasil ruang</button>
      <label className="block"><input type="checkbox" checked={confirmForget} disabled={busy} onChange={e => setConfirmForget(e.target.checked)} /> Saya paham melupakan ID saat hasil belum pasti bisa menyebabkan ruang duplikat.</label>
      <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || !confirmForget} onClick={forget}>Lupakan ID secara manual</button>
    </div>}
    <p role="status">{notice}</p>
  </section>;
}
