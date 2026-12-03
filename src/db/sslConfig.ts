/**
 * Preserve pg 8's current interpretation of these modes explicitly. Leave
 * libpq compatibility and ambiguous/duplicate options untouched.
 * Never log or include the connection string in an error.
 */
export function explicitPgSslMode(connectionString: string): string {
  const question = connectionString.indexOf("?");
  if (question < 0) return connectionString;
  const hash = connectionString.indexOf("#", question);
  const end = hash < 0 ? connectionString.length : hash;
  const query = connectionString.slice(question + 1, end);
  const params = new URLSearchParams(query);
  const modes = params.getAll("sslmode");
  if (modes.length !== 1 || !["prefer", "require", "verify-ca"].includes(modes[0])) return connectionString;
  if (params.has("uselibpqcompat")) return connectionString;
  // Only replace a literal value, leaving all other URL bytes untouched.
  const rewritten = query.replace(/(^|&)sslmode=(prefer|require|verify-ca)(?=&|$)/, "$1sslmode=verify-full");
  return connectionString.slice(0, question + 1) + rewritten + connectionString.slice(end);
}

export function needsSsl(url: string): boolean {
  if (/[?&]sslmode=(require|verify-ca|verify-full)/i.test(url)) return true;
  if (/[?&]ssl=true/i.test(url)) return true;
  return /(neon\.tech|supabase\.co|railway\.app|render\.com|aivencloud\.com|amazonaws\.com|azure\.com|cockroachlabs\.cloud)/i.test(url);
}

export function isLocalHost(url: string): boolean {
  return /@(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)([:/])/i.test(url);
}

export function defaultSslConfig(url: string): { rejectUnauthorized: true } | undefined {
  return !isLocalHost(url) && needsSsl(url) ? { rejectUnauthorized: true } : undefined;
}
