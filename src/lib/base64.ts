/** How many bytes go to `String.fromCharCode` at once (its arguments are bounded). */
const CHUNK = 0x8000;

/** `bytes` as base64 (`btoa`, which the web, Hermes and Node all have). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
