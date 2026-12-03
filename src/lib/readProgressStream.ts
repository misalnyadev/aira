// NDJSON may arrive split at any byte boundary, including inside UTF-8 characters.
export async function readProgressStream(stream: ReadableStream<Uint8Array>, onEvent: (event: unknown) => void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const drain = () => {
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) onEvent(JSON.parse(line));
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drain();
    }
    buffer += decoder.decode();
    drain();
    if (buffer.trim()) throw new Error("Incomplete progress stream");
  } finally {
    reader.releaseLock();
  }
}
