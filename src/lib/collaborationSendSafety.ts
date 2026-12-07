/**
 * The legacy collaboration POST is not idempotent. A lost/ambiguous response
 * does not prove that the user message or a paid provider call did not happen.
 * This only chooses a warning; it does not prevent a manual resubmission.
 */
export const COLLABORATION_SEND_UNCERTAIN = "Hasil pengiriman belum pasti. Pesan atau respons mungkin sudah tersimpan dan panggilan mungkin masih berjalan. Periksa riwayat sebelum mengirim ulang; mengulang bisa menambah biaya.";

/** Responses outside the route's definite request rejections are conservative. */
export function collaborationResponseMayHaveCommitted(status: number, ok: boolean, hasUserMessage: boolean): boolean {
  if (ok) return !hasUserMessage;
  return ![400, 401, 403, 404, 405, 410, 413, 415, 422].includes(status);
}
