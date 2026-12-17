// Thin wrapper over undici's fetch (keeps connections alive per origin; certificate checks per Settings).
import { fetch as undiciFetch } from 'undici';
import { tlsAgent, defaultTimeoutMs } from './tls.mjs';

export async function send({ method = 'GET', url, headers = {}, body, timeoutMs }) {
  timeoutMs ??= defaultTimeoutMs();
  const started = performance.now();
  let res;
  try {
    const init = {
      method,
      headers,
      body: body == null || typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    };
    // certificate checks follow Settings (not NODE_TLS_REJECT_UNAUTHORIZED)
    res = await undiciFetch(url, { ...init, dispatcher: tlsAgent() });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? `timeout after ${timeoutMs / 1000} s (Settings → Request timeout)` : err.cause?.code ?? err.message;
    throw new Error(`${method} ${url} failed: ${reason}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = decodeBody(bytes, res.headers.get('content-type'));
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return {
    status: res.status,
    ok: res.ok,
    headers: Object.fromEntries(res.headers),
    text,
    json,
    timeMs: Math.round(performance.now() - started),
    size: bytes.length,
  };
}

/**
 * Body bytes → text in the charset the server names: Content-Type's charset, else an XML or HTML declaration
 * (e.g. Thai services answering encoding="windows-874" / TIS-620), else UTF-8.
 */
export function decodeBody(bytes, contentType = '') {
  const head = bytes.subarray(0, 1024).toString('latin1');
  const charset =
    /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? '')?.[1] ??
    /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)/i.exec(head)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes); // a charset this Node does not know
  }
}
