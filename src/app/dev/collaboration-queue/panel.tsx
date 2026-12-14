"use client";

import { useEffect, useRef, useState } from "react";
import { BrainstormRoomView } from "@/components/BrainstormRoomView";
import type { BrainstormMessage } from "@/types/chat";
import { LegacyGatePanel } from "./legacy-gate-panel";
import { RoomCreatePanel, roomCreationStorageKey } from "./room-create-panel";
import { compressImageFile } from "@/lib/compressImage";
import { runLocalQueue } from "@/lib/collaborationQueue/localRunner";
import { LocalQueueClientError, localQueueClient, type LocalQueueStatus } from "@/lib/collaborationQueue/localClient";

type Room = { id: string; title: string; mode?: "scene" | "brainstorm"; sceneCanonical?: boolean; members: { characterId: string; name: string; avatarUrl?: string | null; shortBio?: string }[] };
type Message = { id: string; role: string; characterName?: string | null; content: string; imageUrl?: string | null; attachmentName?: string | null };
const characterDeleteKey = "local-character-delete-pending";
const roomMutationKey = "local-room-mutation-pending";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const client = localQueueClient((url, options) => fetch(url, options));
const labels: Record<LocalQueueStatus["turns"][number]["status"], string> = {
  waiting: "Menunggu", running: "Sedang diproses", succeeded: "Berhasil", failed: "Gagal", uncertain: "Hasil belum pasti", skipped: "Dilewati",
};

/** Local-only test harness; no production UI or automatic provider retries. */
export function LocalQueuePanel() {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [roomId, setRoomId] = useState("");
  const [chatView, setChatView] = useState(false);
  const [chatDraftVersion, setChatDraftVersion] = useState(0);
  const [mode, setMode] = useState<"queue" | "legacy">("queue");
  const [legacyPending, setLegacyPending] = useState(false);
  const [deleteCharacterId, setDeleteCharacterId] = useState("");
  // Fail closed until session storage has been checked, including after reload.
  const [characterDeletePending, setCharacterDeletePending] = useState(true);
  useEffect(() => {
    try { setCharacterDeletePending(window.sessionStorage.getItem(characterDeleteKey) !== null); }
    catch { setCharacterDeletePending(true); }
  }, []);
  const [roomMutationPending, setRoomMutationPending] = useState(true);
  useEffect(() => {
    try { setRoomMutationPending(window.sessionStorage.getItem(roomMutationKey) !== null); }
    catch { setRoomMutationPending(true); }
  }, []);
  // A retained creation ID may represent an in-flight request, even after reload.
  const [roomCreationPending, setRoomCreationPending] = useState(true);
  useEffect(() => {
    try { setRoomCreationPending(window.sessionStorage.getItem(roomCreationStorageKey) !== null); }
    catch { setRoomCreationPending(true); }
  }, []);
  function creationMarkerPresent() {
    try { return window.sessionStorage.getItem(roomCreationStorageKey) !== null; }
    catch { return true; }
  }
  const [message, setMessage] = useState("");
  const [attachment, setAttachment] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pendingDraft = useRef("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [queue, setQueue] = useState<LocalQueueStatus | null>(null);
  const [lastJobId, setLastJobId] = useState("");
  const [unsafeJobMarker, setUnsafeJobMarker] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const membershipBusyRef = useRef(false);
  const [membershipBusy, setMembershipBusy] = useState(false);
  function acquireMembershipMutation() {
    if (membershipBusyRef.current) return false;
    membershipBusyRef.current = true; setMembershipBusy(true); return true;
  }
  function releaseMembershipMutation() {
    membershipBusyRef.current = false; setMembershipBusy(false);
  }
  function performMembershipMutation(fn: () => Promise<void>) {
    if (roomCreationPending || creationMarkerPresent()) {
      setNotice("ID pembuatan ruang masih tersimpan atau tidak terbaca. Periksa hasil dan selesaikan pemulihan sebelum menghapus."); return;
    }
    if (busyRef.current || !acquireMembershipMutation()) {
      setNotice("Pembuatan atau penghapusan lain masih diproses. Tunggu sebelum melanjutkan."); return;
    }
    void perform(async () => { try { await fn(); } finally { releaseMembershipMutation(); } });
  }
  const mountedRef = useRef(false);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const [notice, setNotice] = useState("Masuk ke akun uji, lalu muat daftar ruangan. Jangan gunakan data asli.");
  const [needsCheck, setNeedsCheck] = useState(false);
  // A missing deletion response can affect more than the currently selected room.
  const deletionPending = roomMutationPending || characterDeletePending;
  const room = rooms.find((item) => item.id === roomId);
  const next = queue?.turns.find((turn) => !["succeeded", "failed", "skipped"].includes(turn.status));
  const name = (id: string) => room?.members.find((member) => member.characterId === id)?.name ?? "Talent";

  async function loadMessages(id: string) {
    const response = await fetch(`/api/brainstorm/${encodeURIComponent(id)}/messages`, { cache: "no-store" });
    if (!response.ok) throw new Error("messages unavailable");
    const data = await response.json();
    setMessages(Array.isArray(data.messages) ? data.messages : []);
  }
  async function perform(fn: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try { await fn(); }
    catch (error) {
      setNotice(error instanceof LocalQueueClientError && error.code === "context_integrity"
        ? "Finalisasi tertahan karena pesan, lampiran, riwayat, giliran, atau jawaban tidak lengkap atau tidak sesuai. Ingatan baru tidak disimpan. Periksa riwayat; jangan mengirim ulang otomatis."
        : "Koneksi atau permintaan gagal. Periksa antrean dan riwayat sebelum mengulang; jangan kirim ulang otomatis.");
      setNeedsCheck(true);
    }
    finally { busyRef.current = false; setBusy(false); }
  }
  function loadRooms() {
    void perform(async () => {
      const response = await fetch("/api/brainstorm", { cache: "no-store" });
      if (!response.ok) throw new Error("rooms unavailable");
      const data = await response.json();
      setRooms(Array.isArray(data.rooms) ? data.rooms : []);
      setNotice("Pilih ruangan uji, lalu periksa status.");
    });
  }
  function inspect(id: string, jobId?: string) {
    void perform(async () => {
      const status = await client.status(id, jobId);
      await loadMessages(id);
      setQueue(status);
      if (status && status.jobId === pendingDraft.current) {
        setMessage(""); setAttachment(null); pendingDraft.current = "";
        setChatDraftVersion((value) => value + 1);
        if (fileInput.current) fileInput.current.value = "";
      }
      if (status && (!lastJobId || status.jobId === lastJobId)) setLastJobId(status.jobId);
      const unresolvedId = unsafeJobMarker || legacyPending || Boolean(lastJobId && (!status || status.jobId !== lastJobId));
      setNeedsCheck(unresolvedId);
      setNotice(unresolvedId
        ? unsafeJobMarker ? "ID antrean tersimpan rusak atau penyimpanan tab tidak terbaca. Jangan kirim ulang; periksa riwayat secara manual." : legacyPending ? "Hasil mode lama belum pasti. Periksa gate dan riwayat; jangan kirim ulang otomatis." : "ID terakhir belum terkonfirmasi. Jangan kirim ulang; periksa ID terakhir dan riwayat."
        : status ? "Status dimuat; tidak ada giliran yang dijalankan otomatis." : "Tidak ada antrean aktif. Periksa riwayat sebelum mengirim pesan baru.");
    });
  }
  async function sendDraft(draft: string, attachment: File | null): Promise<string | null> {
    const text = draft.trim();
    if (!roomId || (!text && !attachment) || (queue && !queue.continuityFinalized) || needsCheck || deletionPending || busyRef.current) return "Periksa status dan pemulihan penghapusan sebelum mengirim.";
    busyRef.current = true; setBusy(true);
    try {
      let payload: { imageUrl?: string; attachmentName?: string; attachmentText?: string } = {};
      if (attachment) {
        try {
          const file = attachment.type.startsWith("image/") ? await compressImageFile(attachment) : attachment;
          const form = new FormData();
          form.append("file", file);
          const response = await fetch("/api/upload", { method: "POST", body: form });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data) throw new Error("upload failed");
          if (attachment.type.startsWith("image/")) {
            if (typeof data.url !== "string" || !data.url) throw new Error("invalid image");
            payload = { imageUrl: data.url };
          } else {
            if (typeof data.documentText !== "string" || !data.documentText.trim()) throw new Error("invalid document");
            payload = { attachmentName: typeof data.fileName === "string" ? data.fileName : attachment.name, attachmentText: data.documentText };
          }
        } catch {
          setNotice("Lampiran gagal dibaca atau diunggah. Pesan belum dikirim; periksa format dan coba lagi.");
          return "Lampiran gagal dibaca atau diunggah. Pesan belum dikirim.";
        }
      }
      if (!mountedRef.current) return "Panel sudah ditutup. Pesan belum dikirim.";
      if (mode === "legacy") {
        const identityResponse = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
        const identity = await identityResponse.json().catch(() => null);
        if (!identityResponse.ok || typeof identity?.userId !== "string") throw new Error("identity unavailable");
        const key = `local-legacy-pending:${roomId}`;
        try { window.sessionStorage.setItem(key, JSON.stringify({ userId: identity.userId })); }
        catch { setNotice("Penyimpanan tab tidak tersedia. Pesan mode lama tidak dikirim."); return "Penyimpanan tab tidak tersedia. Pesan tidak dikirim."; }
        setLegacyPending(true); setNeedsCheck(true);
        const response = await fetch(`/api/brainstorm/${encodeURIComponent(roomId)}/local-legacy-chat`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: text, ...payload, expectedUserId: identity.userId }),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.result?.kind !== "completed") throw new Error("legacy outcome uncertain");
        await loadMessages(roomId);
        try { window.sessionStorage.removeItem(key); } catch { throw new Error("pending marker unavailable"); }
        setLegacyPending(false); setNeedsCheck(false);
        setMessage(""); setAttachment(null);
        if (fileInput.current) fileInput.current.value = "";
        const failedCount = Array.isArray(data.result.failed) ? data.result.failed.length : 0;
        setNotice(failedCount ? `Mode lama selesai; ${failedCount} talent gagal. Periksa riwayat.` : "Mode lama selesai di uji lokal. Periksa riwayat dan hasil talent.");
        return null;
      }
      const jobId = crypto.randomUUID();
      setLastJobId(jobId);
      pendingDraft.current = jobId;
      try { window.sessionStorage.setItem(`local-queue-job:${roomId}`, jobId); }
      catch {
        setLastJobId(""); pendingDraft.current = ""; setUnsafeJobMarker(true); setNeedsCheck(true);
        setNotice("ID antrean tidak tersimpan. Pesan tidak dikirim; periksa penyimpanan tab.");
        return "ID antrean tidak tersimpan. Pesan tidak dikirim.";
      }
      try {
        await client.create(roomId, jobId, text, payload);
      } catch (error) {
        // A 409 is returned only when this create was rejected (active queue
        // or ID conflict). Other failures can have happened after commit.
        if (error instanceof LocalQueueClientError && error.status === 409) {
          setLastJobId("");
          pendingDraft.current = "";
          try {
            const key = `local-queue-job:${roomId}`;
            if (window.sessionStorage.getItem(key) === jobId) window.sessionStorage.removeItem(key);
            else setUnsafeJobMarker(true);
          } catch { setUnsafeJobMarker(true); }
        }
        throw error;
      }
      const status = await client.status(roomId, jobId);
      if (!status || status.jobId !== jobId) throw new Error("queue status unavailable");
      await loadMessages(roomId);
      setMessage(""); setAttachment(null); pendingDraft.current = "";
      if (fileInput.current) fileInput.current.value = "";
      setQueue(status);
      setNeedsCheck(false);
      setNotice("Pesan tersimpan. Jalankan giliran secara manual untuk tes.");
      return null;
    } catch {
      const error = "Koneksi atau permintaan gagal. Periksa antrean dan riwayat sebelum mengulang; jangan kirim ulang otomatis.";
      setNotice(error); setNeedsCheck(true); return error;
    } finally { busyRef.current = false; setBusy(false); }
  }
  function deleteDummyCharacter() {
    if (!roomId || !deleteCharacterId || busyRef.current || needsCheck || legacyPending || deletionPending) return;
    if (!window.confirm("Hapus karakter dummy dari database uji? Keanggotaan dan data terkait dapat ikut terhapus di semua ruang. File media tidak dihapus.")) return;
    performMembershipMutation(async () => {
      const identityResponse = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
      const identity = await identityResponse.json().catch(() => null);
      if (!identityResponse.ok || typeof identity?.userId !== "string") throw new Error("identity unavailable");
      // Persist before sending; never issue a destructive POST if storage fails.
      window.sessionStorage.setItem(characterDeleteKey, JSON.stringify({ userId: identity.userId, characterId: deleteCharacterId }));
      setCharacterDeletePending(true);
      const response = await fetch(`/api/characters/${encodeURIComponent(deleteCharacterId)}/local-idle-delete`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedUserId: identity.userId, confirm: true }),
      });
      if (response.status === 409) {
        window.sessionStorage.removeItem(characterDeleteKey); setCharacterDeletePending(false);
        setNeedsCheck(true); setNotice("Karakter atau ruang sedang dipakai, atau akun berubah. Periksa semua ruang sebelum melanjutkan."); return;
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.deleted !== true) throw new Error("deletion outcome uncertain");
      const roomsResponse = await fetch("/api/brainstorm", { cache: "no-store" });
      if (!roomsResponse.ok) throw new Error("rooms unavailable");
      const dataRooms = await roomsResponse.json();
      await loadMessages(roomId);
      if (!Array.isArray(dataRooms.rooms)) throw new Error("invalid rooms");
      window.sessionStorage.removeItem(characterDeleteKey); setCharacterDeletePending(false);
      setRooms(dataRooms.rooms);
      setDeleteCharacterId("");
      setNotice("Karakter dummy dihapus dari database uji. File media tidak dihapus.");
    });
  }
  function clearCharacterDeletePending() {
    if (!characterDeletePending) return;
    void perform(async () => {
      const saved = JSON.parse(window.sessionStorage.getItem(characterDeleteKey) || "null");
      const identityResponse = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
      const identity = await identityResponse.json().catch(() => null);
      if (!identityResponse.ok || typeof saved?.userId !== "string" || typeof saved?.characterId !== "string" || identity?.userId !== saved.userId) {
        setNotice("Penanda tidak terbaca atau akun berubah. Masuk kembali ke akun asal dan periksa data secara manual."); return;
      }
      const roomsResponse = await fetch("/api/brainstorm", { cache: "no-store" });
      const data = await roomsResponse.json().catch(() => null);
      if (!roomsResponse.ok || !Array.isArray(data?.rooms)) throw new Error("rooms unavailable");
      setRooms(data.rooms);
      if (!window.confirm(`Periksa karakter ${saved.characterId} dan semua ruang terkait secara manual. Permintaan sebelumnya mungkin masih berjalan; daftar ruang tidak membuktikan hasilnya. Hapus penanda tanpa mengirim ulang?`)) return;
      window.sessionStorage.removeItem(characterDeleteKey);
      setCharacterDeletePending(false); setDeleteCharacterId("");
      setNotice("Penanda hapus karakter dihapus. Tidak ada permintaan yang dikirim ulang; periksa seluruh data terkait.");
    });
  }
  function mutateRoom(action: "clear_history" | "delete_room") {
    if (!roomId || busyRef.current) return;
    if (needsCheck || legacyPending || deletionPending) { setNotice("Periksa status dan selesaikan pemulihan sebelum menghapus."); return; }
    if (action === "clear_history" && !window.confirm("Hapus semua riwayat ruang uji ini?")) return;
    performMembershipMutation(async () => {
      const identityResponse = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
      const identity = await identityResponse.json().catch(() => null);
      if (!identityResponse.ok || typeof identity?.userId !== "string") throw new Error("identity unavailable");
      window.sessionStorage.setItem(roomMutationKey, JSON.stringify({ userId: identity.userId, roomId, action }));
      setRoomMutationPending(true);
      const response = await fetch(`/api/brainstorm/${encodeURIComponent(roomId)}/idle-mutations`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, confirm: true, expectedUserId: identity.userId }),
      });
      if (response.status === 409) {
        window.sessionStorage.removeItem(roomMutationKey); setRoomMutationPending(false);
        setNeedsCheck(true);
        setNotice("Ruang sedang dipakai atau akun berubah. Periksa antrean, gate dan riwayat sebelum menghapus."); return;
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.completed !== true) throw new Error("mutation outcome uncertain");
      // Completed jobs can be removed by history/room cascade. Do not retain
      // their stale ID, but block future sends if tab storage cannot be updated.
      try { window.sessionStorage.removeItem(`local-queue-job:${roomId}`); }
      catch { setNeedsCheck(true); setNotice("Operasi selesai, tetapi penyimpanan tab gagal diperbarui. Periksa status sebelum melanjutkan."); return; }
      window.sessionStorage.removeItem(roomMutationKey); setRoomMutationPending(false);
      setLastJobId(""); pendingDraft.current = ""; setQueue(null); setMessage(""); setAttachment(null);
      setMessages([]); setChatDraftVersion((value) => value + 1);
      if (fileInput.current) fileInput.current.value = "";
      if (action === "delete_room") {
        setRooms((items) => items.filter((item) => item.id !== roomId)); setRoomId(""); setChatView(false); setNeedsCheck(false);
        setNotice("Ruang uji dihapus.");
      } else {
        setNeedsCheck(false); setNotice("Riwayat ruang uji dibersihkan.");
      }
    });
  }
  function clearRoomMutationPending() {
    if (!roomMutationPending) return;
    void perform(async () => {
      const saved = JSON.parse(window.sessionStorage.getItem(roomMutationKey) || "null");
      const identityResponse = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
      const identity = await identityResponse.json().catch(() => null);
      if (!identityResponse.ok || typeof saved?.userId !== "string" || typeof saved?.roomId !== "string" || !["clear_history", "delete_room"].includes(saved?.action) || identity?.userId !== saved.userId) {
        setNotice("Penanda ruang tidak terbaca atau akun berubah. Masuk kembali ke akun asal dan periksa data secara manual."); return;
      }
      const response = await fetch("/api/brainstorm", { cache: "no-store" });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data?.rooms)) throw new Error("rooms unavailable");
      setRooms(data.rooms);
      if (!window.confirm(`Periksa ruang ${saved.roomId} dan riwayatnya secara manual. Permintaan ${saved.action === "clear_history" ? "hapus riwayat" : "hapus ruang"} sebelumnya mungkin masih berjalan; daftar ruang tidak membuktikan hasilnya. Hapus penanda tanpa mengirim ulang?`)) return;
      // A completed deletion may have cascaded the stored job. Do not discard it
      // automatically after an ambiguous result; require normal job inspection.
      window.sessionStorage.removeItem(roomMutationKey);
      setRoomMutationPending(false); setNeedsCheck(true);
      setNotice("Penanda hapus ruang atau riwayat dihapus. Tidak ada permintaan yang dikirim ulang; periksa status dan riwayat.");
    });
  }
  function clearLegacyPending() {
    if (!roomId || !legacyPending) return;
    void perform(async () => {
      const key = `local-legacy-pending:${roomId}`;
      const saved = JSON.parse(window.sessionStorage.getItem(key) || "null");
      const identityResponse = await fetch("/api/brainstorm/local-create/identity", { cache: "no-store" });
      const identity = await identityResponse.json().catch(() => null);
      if (!identityResponse.ok || typeof saved?.userId !== "string" || identity?.userId !== saved.userId) {
        setNotice("Akun berubah atau ID tidak dapat dibaca. Masuk kembali ke akun asal; periksa riwayat."); return;
      }
      const gateResponse = await fetch(`/api/brainstorm/${encodeURIComponent(roomId)}/legacy-writer`, { cache: "no-store" });
      const gate = await gateResponse.json().catch(() => null);
      if (!gateResponse.ok || gate?.userId !== saved.userId || gate?.gate !== null) {
        setNotice("Gate masih aktif atau belum dapat diperiksa. Periksa gate dan riwayat terlebih dahulu."); return;
      }
      const status = await client.status(roomId);
      await loadMessages(roomId);
      if (status && !status.continuityFinalized) { setQueue(status); setNotice("Antrean masih aktif; selesaikan atau periksa status dahulu."); return; }
      if (!window.confirm("Provider mungkin masih berjalan atau sudah dikenakan biaya meskipun gate tidak ada. Sudah memeriksa riwayat dan memahami risiko duplikasi jika melanjutkan?")) return;
      window.sessionStorage.removeItem(key);
      setLegacyPending(false);
      setChatDraftVersion((value) => value + 1);
      setQueue(status);
      setNeedsCheck(unsafeJobMarker || Boolean(lastJobId && (!status || status.jobId !== lastJobId)));
      setNotice("Penanda mode lama dihapus. Tidak ada permintaan yang dikirim ulang.");
    });
  }
  function step() {
    if (!roomId || !queue || next?.status !== "waiting" || queue.contextIntegrity === "inconsistent" || needsCheck || deletionPending) return;
    void perform(async () => {
      const result = await client.step(roomId, queue.jobId, next.ordinal, next.uncertaintyVersion);
      const status = await client.status(roomId, queue.jobId);
      await loadMessages(roomId);
      setQueue(status);
      if (result.result?.kind === "stale") {
        setNeedsCheck(true);
        setNotice("Status giliran sudah berubah. Periksa antrean dan riwayat sebelum melanjutkan.");
      } else setNotice("Giliran diproses. Periksa hasil sebelum melanjutkan.");
    });
  }
  function runWaiting() {
    if (!roomId || !queue || next?.status !== "waiting" || queue.contextIntegrity === "inconsistent" || needsCheck || deletionPending) return;
    void perform(async () => {
      const result = await runLocalQueue(client, roomId, queue.jobId, {
        shouldContinue: () => mountedRef.current,
        onStatus: setQueue,
      });
      if (!mountedRef.current) return;
      await loadMessages(roomId);
      if (result !== "completed") setNeedsCheck(true);
      setNotice(result === "completed"
        ? "Giliran selesai. Selesaikan kesinambungan secara manual."
        : "Antrean berhenti. Periksa status dan riwayat sebelum melanjutkan; tidak ada pengulangan otomatis.");
    });
  }
  function finalize() {
    if (!roomId || !queue || queue.status !== "completed" || queue.continuityFinalized || queue.contextIntegrity !== "consistent" || needsCheck || deletionPending) return;
    void perform(async () => {
      const result = await client.finalize(roomId, queue.jobId);
      const status = await client.status(roomId, queue.jobId);
      await loadMessages(roomId);
      setQueue(status);
      setNotice(result.result?.kind === "pending" ? "Giliran belum selesai; periksa status lagi." : "Kesinambungan diproses sesuai pengaturan ingatan saat ini.");
    });
  }
  function resolve(choice: "retry" | "skip") {
    if (!roomId || !queue || next?.status !== "uncertain" || queue.contextIntegrity === "inconsistent" || needsCheck || deletionPending || busyRef.current) return;
    if (choice === "retry" && !window.confirm("Panggilan lama mungkin masih berjalan atau sudah dikenakan biaya. Retry dapat menyebabkan panggilan dan biaya ganda, bahkan setelah status diperiksa. Izinkan retry?")) return;
    void perform(async () => {
      const result = await client.resolve(roomId, queue.jobId, next.ordinal, choice, next.uncertaintyVersion, choice === "retry");
      const status = await client.status(roomId, queue.jobId);
      await loadMessages(roomId);
      setQueue(status);
      setNotice(result.changed ? "Pilihan dicatat. Giliran berikutnya tidak dimulai otomatis." : "Status sudah berubah. Periksa kembali.");
    });
  }

  // Identical controls are shown either in the test panel or inside the shared
  // chat view; the production ChatApp does not supply this optional slot.
  const queueControls = (queue && <section className="space-y-2 rounded border p-3" aria-label="Status antrean">
        <p>Antrean: {queue.status === "active" ? "aktif" : "selesai"}</p>
        <ol className="list-inside list-decimal">
          {queue.turns.map((turn) => <li key={turn.ordinal}>{name(turn.characterId)}: {labels[turn.status]}{turn.failureReason ? ` (${turn.failureReason})` : ""}</li>)}
        </ol>
        {queue.status === "active" && queue.contextIntegrity === "inconsistent" && <p>Antrean tertahan: pesan, lampiran, riwayat, giliran, atau jawaban tidak sesuai. Periksa riwayat; retry atau lewati tidak memperbaikinya, dan jangan kirim ulang otomatis.</p>}
        {queue.status === "completed" && !queue.continuityFinalized && <>
          {queue.contextIntegrity !== "consistent" && <p>Finalisasi tertahan: pesan, lampiran, riwayat, giliran, atau jawaban belum dapat dipastikan lengkap dan sesuai. Periksa riwayat; jangan kirim ulang otomatis.</p>}
          <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || needsCheck || deletionPending || queue.contextIntegrity !== "consistent"} onClick={finalize}>Selesaikan kesinambungan</button>
        </>}
        {next?.status === "waiting" && <div className="flex flex-wrap gap-2">
          <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || needsCheck || deletionPending || queue.contextIntegrity === "inconsistent"} onClick={step}>Jalankan satu giliran</button>
          <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || needsCheck || deletionPending || queue.contextIntegrity === "inconsistent"} onClick={runWaiting}>Jalankan hingga berhenti</button>
        </div>}
        {next?.status === "running" && <p>Giliran masih berjalan. Periksa status lagi tanpa mengirim ulang.</p>}
        {next?.status === "uncertain" && <div className="space-y-2">
          {next.uncertaintyReason === "context_invalid" && <p>Riwayat jawaban sebelumnya tidak lengkap atau tidak sesuai. Retry atau melewati giliran tidak memperbaiki riwayat; periksa dulu sebelum melanjutkan.</p>}
          <p>Hasil belum pasti. Panggilan lama mungkin masih berjalan atau sudah dikenakan biaya, meskipun status sudah diperiksa. Mencoba ulang dapat menyebabkan panggilan dan biaya ganda.</p>
          <p>Melewati giliran tidak membatalkan panggilan lama; menjalankan giliran berikutnya dapat berjalan bersamaan dengannya. Periksa riwayat sebelum memilih.</p>
          <div className="flex gap-2">
            <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || needsCheck || deletionPending || queue.contextIntegrity === "inconsistent"} onClick={() => resolve("retry")}>Izinkan coba lagi</button>
            <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || needsCheck || deletionPending || queue.contextIntegrity === "inconsistent"} onClick={() => resolve("skip")}>Lewati giliran</button>
          </div>
        </div>}
      </section>);

  return (
    <main className="mx-auto max-w-3xl space-y-4 p-4 text-sm">
      <h1 className="text-xl font-semibold">Uji lokal antrean kolaborasi</h1>
      <p>Halaman ini hanya untuk database uji lokal. Belum terhubung ke tampilan chat production. Lampiran diproses melalui upload yang ada.</p>
      <RoomCreatePanel deletionPending={deletionPending} operationBusy={membershipBusy} acquireMutation={acquireMembershipMutation} releaseMutation={releaseMembershipMutation} onCreationMarkerChange={setRoomCreationPending} />
      <button className="rounded border px-3 py-2 disabled:opacity-50" type="button" onClick={loadRooms} disabled={busy}>Muat ruangan uji</button>
      <label className="block">Ruangan
        <select className="ml-2 max-w-full rounded border p-2" value={roomId} disabled={busy} onChange={(event) => {
          const selected = event.target.value;
          let remembered = "", unsafeMarker = Boolean(selected);
          try {
            const stored = window.sessionStorage.getItem(`local-queue-job:${selected}`);
            unsafeMarker = stored !== null && !uuid.test(stored);
            if (stored !== null && !unsafeMarker) remembered = stored;
          } catch { /* Fail closed: previous request identity is unavailable. */ }
          setUnsafeJobMarker(unsafeMarker);
          let pending = true;
          try { pending = window.sessionStorage.getItem(`local-legacy-pending:${selected}`) !== null; } catch { /* Block until storage is available. */ }
          setLegacyPending(pending); setChatView(false); setDeleteCharacterId("");
          setRoomId(selected); setQueue(null); setLastJobId(remembered); setMessages([]); setNeedsCheck(true);
          setMessage(""); setAttachment(null); pendingDraft.current = "";
          if (fileInput.current) fileInput.current.value = "";
          setNotice(remembered ? "Periksa ID terakhir dan riwayat sebelum mengirim." : "Periksa antrean aktif dan riwayat sebelum mengirim.");
        }}>
          <option value="">Pilih ruangan</option>
          {rooms.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <button className="rounded border px-3 py-2 disabled:opacity-50" type="button" disabled={!roomId || busy} onClick={() => inspect(roomId)}>Periksa antrean aktif</button>
        {lastJobId && <button className="rounded border px-3 py-2 disabled:opacity-50" type="button" disabled={busy} onClick={() => inspect(roomId, lastJobId)}>Periksa ID terakhir</button>}
      </div>
      <p role="status">{notice}</p>
      {roomCreationPending && <p>ID pembuatan ruang masih tersimpan atau penyimpanan tidak terbaca. Penghapusan panel dijeda; periksa hasil dan selesaikan pemulihan ID terlebih dahulu.</p>}
      {deletionPending && <p>Penulisan chat, langkah antrean, dan penghapusan panel dijeda sampai penanda penghapusan diperiksa dan dilepas secara manual.</p>}
      {roomId && <LegacyGatePanel key={roomId} roomId={roomId} />}
      {roomMutationPending && <section className="space-y-2 rounded border p-3" aria-label="Pemulihan hapus ruang atau riwayat">
        <p>Hasil hapus ruang atau riwayat belum pasti atau penyimpanan tab tidak dapat dibaca. Periksa akun dan data terkait; permintaan sebelumnya mungkin masih berjalan.</p>
        <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy} onClick={clearRoomMutationPending}>Periksa dan hapus penanda ruang</button>
      </section>}
      {characterDeletePending && <section className="space-y-2 rounded border p-3" aria-label="Pemulihan hapus karakter dummy">
        <p>Hasil hapus karakter belum pasti atau penyimpanan tab tidak dapat dibaca. Periksa akun, karakter dan semua ruang terkait; permintaan sebelumnya mungkin masih berjalan.</p>
        <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy} onClick={clearCharacterDeletePending}>Periksa dan hapus penanda karakter</button>
      </section>}
      {room && <section className="space-y-2 rounded border p-3" aria-label="Hapus karakter dummy lokal">
        <p>Hanya database uji. Menghapus karakter berdampak ke semua ruang dan data terkait; file media tidak dihapus.</p>
        <label className="block">Karakter dummy
          <select className="ml-2 rounded border p-2" value={deleteCharacterId} disabled={busy || needsCheck || legacyPending || deletionPending || membershipBusy || roomCreationPending} onChange={(event) => setDeleteCharacterId(event.target.value)}>
            <option value="">Pilih karakter</option>
            {room.members.map((member) => <option key={member.characterId} value={member.characterId}>{member.name}</option>)}
          </select>
        </label>
        <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={!deleteCharacterId || busy || needsCheck || legacyPending || deletionPending || membershipBusy || roomCreationPending} onClick={deleteDummyCharacter}>Hapus karakter dummy</button>
      </section>}
      {roomId && legacyPending && <div className="space-y-2 rounded border p-3">
        <p>Hasil mode lama belum pasti. Periksa gate dan riwayat; provider mungkin masih berjalan.</p>
        <button className="rounded border px-3 py-2 disabled:opacity-50" type="button" disabled={busy} onClick={clearLegacyPending}>Periksa dan hapus penanda mode lama</button>
      </div>}
      {!chatView && queueControls}
      {roomId && <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy} onClick={() => setChatView((value) => !value)}>{chatView ? "Tutup tampilan chat uji" : "Buka tampilan chat uji"}</button>}
      {!chatView && <section className="space-y-2 rounded border p-3" aria-label="Riwayat ruang uji">
        <h2 className="font-semibold">Riwayat terbaru</h2>
        {messages.map((item) => <p key={item.id}><strong>{item.role === "user" ? "Pengguna" : item.characterName || "Talent"}:</strong> {item.content}{item.attachmentName ? ` (Lampiran: ${item.attachmentName})` : ""}{item.imageUrl ? " (Lampiran gambar)" : ""}</p>)}
      </section>}
      <label className="block">Mode uji
        <select className="ml-2 rounded border p-2" value={mode} disabled={!roomId || busy || needsCheck || deletionPending || Boolean(queue && !queue.continuityFinalized)} onChange={(event) => setMode(event.target.value === "legacy" ? "legacy" : "queue")}>
          <option value="queue">Antrean</option>
          <option value="legacy">Mode lama berpagar</option>
        </select>
      </label>
      {mode === "queue" ? <p aria-label="Konteks mode antrean">
        Antrean uji tidak mengirim blok Memori Tim 1. Identitas peserta dan ingatan pribadi sesuai toggle tetap digunakan; informasi yang sudah ada dalam pesan atau Bible tidak otomatis disaring.
      </p> : <div aria-label="Konteks mode lama">
        <p>Mode lama masih dapat memakai konteks Tim 1 seperti sebelumnya, termasuk saat Ingatan Jangka Panjang mati. Pilihan untuk tidak mengirim blok Tim 1 hanya berlaku pada antrean uji.</p>
        <p>Mode lama masih satu request dan bisa timeout; hasil hilang tidak akan dikirim ulang otomatis.</p>
      </div>}
      {chatView && room && <div className="h-[700px] min-h-0 rounded border" aria-label="Tampilan ruang chat uji lokal">
        <BrainstormRoomView key={`${roomId}:${chatDraftVersion}`} roomTitle={room.title} mode={room.mode === "brainstorm" ? "brainstorm" : "scene"}
          sceneCanonical={room.sceneCanonical === true}
          members={room.members.map((member) => ({ ...member, avatarUrl: member.avatarUrl ?? null, shortBio: member.shortBio ?? "" }))}
          messages={messages.map((item) => ({ ...item, roomId, role: item.role === "user" ? "user" : "assistant", characterId: "characterId" in item && typeof item.characterId === "string" ? item.characterId : null, imageUrl: item.imageUrl ?? null, createdAt: "createdAt" in item && typeof item.createdAt === "string" ? item.createdAt : "" })) as BrainstormMessage[]}
          notice={notice} collaborationStatus={queueControls} hasOlder={false} onLoadOlder={() => {}} isTyping={busy || needsCheck || deletionPending || Boolean(queue && !queue.continuityFinalized)}
          typingLabel={busy ? "Memproses uji lokal" : "Periksa status di atas"} characters={[]}
          onBack={() => setChatView(false)} onClear={() => mutateRoom("clear_history")}
          onDeleteRoom={() => mutateRoom("delete_room")} onSend={sendDraft}
          onImageClick={() => {}} onCopy={() => {}} onSpeak={() => {}} onStopSpeaking={() => {}} canSpeak={false} />
      </div>}
      {!chatView && <>
      <label className="block">Pesan uji
        <textarea className="mt-1 block w-full rounded border p-2" value={message} onChange={(event) => setMessage(event.target.value)} disabled={!roomId || busy || needsCheck || deletionPending || Boolean(queue && !queue.continuityFinalized)} />
      </label>
      <label className="block">Lampiran uji (gambar, PDF, TXT, MD, CSV, JSON)
        <input ref={fileInput} className="mt-1 block" type="file" accept="image/*,.pdf,.txt,.md,.csv,.json" disabled={!roomId || busy || needsCheck || deletionPending || Boolean(queue && !queue.continuityFinalized)} onChange={(event) => setAttachment(event.target.files?.[0] ?? null)} />
      </label>
      {attachment && <p>File dipilih: {attachment.name}</p>}
      <button className="rounded border px-3 py-2 disabled:opacity-50" type="button" onClick={() => void sendDraft(message, attachment)} disabled={!roomId || (!message.trim() && !attachment) || busy || needsCheck || deletionPending || Boolean(queue && !queue.continuityFinalized)}>Simpan pesan uji</button>
      </>}
    </main>
  );
}
