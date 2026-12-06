"use client";

import { useEffect, useRef, useState } from "react";

export const roomCreationStorageKey = "local-room-create-request";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Local dummy-data harness. Only account and request IDs are stored, never the payload. */
export function RoomCreatePanel({ deletionPending = false, operationBusy = false, acquireMutation, releaseMutation, onCreationMarkerChange }: {
  deletionPending?: boolean; operationBusy?: boolean; acquireMutation?: () => boolean; releaseMutation?: () => void; onCreationMarkerChange?: (pending: boolean) => void;
}) {
  const [ready, setReady] = useState(false);
  const [requestId, setRequestId] = useState("");
  const [userId, setUserId] = useState("");
  const [savedUserId, setSavedUserId] = useState("");
  const [mode, setMode] = useState<"scene" | "brainstorm">("scene");
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [notice, setNotice] = useState("Hanya karakter dummy lokal. Masukkan UUID anggota sesuai urutan.");
  const lock = useRef(false);

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        const saved = window.sessionStorage.getItem(roomCreationStorageKey);
        let record: { requestId: string; userId: string } | null = null;
        if (saved !== null) {
          try { record = JSON.parse(saved); } catch { /* Old unscoped IDs must not be assigned to an account. */ }
          if (!record || !uuid.test(record.requestId) || !uuid.test(record.userId)) {
            if (active) setNotice("ID lama tidak memiliki akun yang pasti. Jangan membuat ruang; periksa penyimpanan tab uji.");
            return;
          }
        }
        const response = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
        const identity = await response.json();
        if (!response.ok || typeof identity.userId !== "string" || !uuid.test(identity.userId)) throw new Error("identity unavailable");
        if (!active) return;
        const current = identity.userId.toLowerCase();
        setUserId(current);
        if (record) {
          setRequestId(record.requestId); setSavedUserId(record.userId.toLowerCase());
          setNotice(record.userId.toLowerCase() === current ? "Ada permintaan sebelumnya. Periksa hasil sebelum membuat ruang lain." : "Akun berubah. Masuk kembali ke akun asal untuk memeriksa ID tersimpan.");
        }
        setReady(true);
      } catch { if (active) setNotice("Akun atau penyimpanan tab tidak tersedia; pembuatan ruang dinonaktifkan."); }
    }
    void initialize();
    return () => { active = false; };
  }, []);

  async function create() {
    if (!ready || requestId || lock.current || deletionPending || operationBusy) return;
    const characterIds = members.split(/[\s,]+/).map(id => id.toLowerCase()).filter(Boolean);
    if (characterIds.length < (mode === "scene" ? 1 : 2) || characterIds.length > 5 || characterIds.some(id => !uuid.test(id)) || new Set(characterIds).size !== characterIds.length) {
      setNotice("Masukkan UUID unik: 1–5 untuk Adegan atau 2–5 untuk Brainstorm."); return;
    }
    if (acquireMutation && !acquireMutation()) { setNotice("Pembuatan atau penghapusan lain masih diproses. Tunggu sebelum melanjutkan."); return; }
    lock.current = true; setBusy(true);
    try {
      const id = crypto.randomUUID();
      // Persist before any network call; failures must not fall through to POST.
      window.sessionStorage.setItem(roomCreationStorageKey, JSON.stringify({ requestId: id, userId }));
      onCreationMarkerChange?.(true);
      setRequestId(id); setSavedUserId(userId);
      try {
        const response = await fetch("/api/brainstorm/local-create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: id, expectedUserId: userId, title, mode, characterIds }) });
        const result = await response.json();
        if (response.ok && typeof result.roomId === "string") setNotice(`Ruang terkonfirmasi: ${result.roomId}. Periksa daftar ruangan uji.`);
        else setNotice("Pembuatan belum terkonfirmasi. Periksa ID ini dan daftar ruang; jangan membuat ID baru otomatis.");
      } catch { setNotice("Respons hilang atau koneksi gagal. Periksa ID ini dan daftar ruang; jangan mengirim ulang otomatis."); }
    } catch { setReady(false); setNotice("ID tidak tersimpan. Permintaan tidak dikirim; periksa penyimpanan tab."); }
    finally { lock.current = false; setBusy(false); releaseMutation?.(); }
  }

  async function inspect() {
    if (!requestId || savedUserId !== userId || lock.current) return;
    lock.current = true; setBusy(true);
    try {
      const response = await fetch(`/api/brainstorm/local-create?requestId=${encodeURIComponent(requestId)}&expectedUserId=${encodeURIComponent(savedUserId)}`, { cache: "no-store" });
      const result = await response.json();
      if (response.status === 409) { setNotice("Akun berubah. Masuk kembali ke akun asal untuk memeriksa ID tersimpan."); return; }
      if (!response.ok) throw new Error("status unavailable");
      if (result.status === "created" && typeof result.roomId === "string") setNotice(`Ruang terkonfirmasi: ${result.roomId}. Periksa daftar ruangan uji.`);
      else if (result.status === "unavailable") setNotice("Ruang dari ID ini tidak tersedia. Tidak dibuat ulang.");
      else if (result.status === "unknown") setNotice("Hasil belum diketahui; permintaan mungkin masih berjalan. Periksa lagi, jangan buat ID baru otomatis.");
      else throw new Error("invalid status");
    } catch { setNotice("Status belum dapat diperiksa. ID tetap disimpan; coba periksa lagi."); }
    finally { lock.current = false; setBusy(false); }
  }

  async function forget() {
    if (!confirmForget || savedUserId !== userId || lock.current) return;
    lock.current = true; setBusy(true);
    try {
      const response = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
      const identity = await response.json();
      if (!response.ok || typeof identity.userId !== "string" || identity.userId.toLowerCase() !== savedUserId) {
        setNotice("Akun berubah atau tidak dapat diperiksa. ID tetap tersimpan; masuk kembali ke akun asal."); return;
      }
      window.sessionStorage.removeItem(roomCreationStorageKey);
      onCreationMarkerChange?.(false);
      setRequestId(""); setSavedUserId(""); setConfirmForget(false);
      setNotice("ID dilupakan secara manual. Periksa daftar ruang sebelum membuat ruang baru.");
    } catch { setNotice("Akun atau penyimpanan tidak dapat diperiksa. ID tetap tersimpan."); }
    finally { lock.current = false; setBusy(false); }
  }

  return <section className="space-y-2 rounded border p-3" aria-label="Pembuatan ruang uji">
    <h2 className="font-semibold">Buat ruang uji lokal</h2>
    <p>Hanya ID akun dan permintaan disimpan di tab ini, bukan judul atau pilihan anggota. Tidak ada pengiriman ulang otomatis.</p>
    {deletionPending && <p>Pembuatan ruang dijeda selama pemulihan penghapusan. Pemeriksaan ID yang sudah ada tetap tersedia.</p>}
    <label className="block">Mode <select value={mode} disabled={!ready || busy || Boolean(requestId) || deletionPending || operationBusy} onChange={e => setMode(e.target.value as "scene" | "brainstorm")}><option value="scene">Adegan</option><option value="brainstorm">Brainstorm</option></select></label>
    <label className="block">Judul uji <input className="rounded border p-1" value={title} disabled={!ready || busy || Boolean(requestId) || deletionPending || operationBusy} onChange={e => setTitle(e.target.value)} /></label>
    <label className="block">UUID anggota uji (sesuai urutan) <textarea className="block w-full rounded border p-1" value={members} disabled={!ready || busy || Boolean(requestId) || deletionPending || operationBusy} onChange={e => setMembers(e.target.value)} /></label>
    <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" onClick={create} disabled={!ready || busy || Boolean(requestId) || deletionPending || operationBusy}>Buat ruang dummy</button>
    {requestId && <div className="space-y-2">
      <p>ID permintaan: {requestId}</p>
      <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || savedUserId !== userId} onClick={inspect}>Periksa hasil ruang</button>
      <label className="block"><input type="checkbox" checked={confirmForget} disabled={busy || savedUserId !== userId} onChange={e => setConfirmForget(e.target.checked)} /> Saya paham melupakan ID saat hasil belum pasti bisa menyebabkan ruang duplikat.</label>
      <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || !confirmForget || savedUserId !== userId} onClick={forget}>Lupakan ID secara manual</button>
    </div>}
    <p role="status">{notice}</p>
  </section>;
}
