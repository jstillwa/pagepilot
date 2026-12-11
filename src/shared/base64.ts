const BASE64_CHUNK_SIZE = 0x8000;

export function stripDataUrlPrefix(data: string): string {
  const trimmed = data.trim();
  const match = /^data:[^;]+;base64,(.+)$/i.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const clean = stripDataUrlPrefix(value).replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeBase64Chunks(
  chunks: readonly string[],
): Uint8Array<ArrayBuffer> {
  const decoded = chunks.map((chunk) => decodeBase64(chunk));
  let totalLength = 0;
  for (const part of decoded) {
    totalLength += part.byteLength;
  }
  const merged = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const part of decoded) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}
