/** Safe fallback for non-JSON server responses; never display response bodies or credentials. */
export function providerRequestError(status: number, error: unknown, action: string): string {
  if (typeof error === "string" && error.trim()) return error;
  if (status === 401) return "Sesi masuk tidak tersedia. Masuk kembali lalu coba lagi.";
  if (status === 403) return "Permintaan ditolak oleh server HeyTalent (HTTP 403).";
  if (status >= 500) return `${action}: server HeyTalent mengalami gangguan (HTTP ${status}). Periksa log deployment.`;
  if (status >= 400) return `${action}: permintaan ke HeyTalent gagal (HTTP ${status}).`;
  return `${action}: respons server tidak dapat dibaca. Periksa log deployment.`;
}
