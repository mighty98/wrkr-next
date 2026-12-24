import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** JSON control-plane transport. Its caller's signal is the complete deadline;
 * native fetch's independent five-minute headers timer must not interrupt builds. */
export const controlPlaneFetch: typeof fetch = (input, init) => controlPlaneFetchWithLimit(input, init, 64 * 1024 * 1024);

/** The response limit is local configuration, never an HTTP header. */
export async function controlPlaneFetchWithLimit(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], maxResponseBytes: number): Promise<Response> {
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 64 * 1024 * 1024) throw new Error("Invalid control-plane response bound");
  const url = new URL(String(input));
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid control-plane protocol');
  if (init?.body != null && typeof init.body !== 'string') throw new Error('Control-plane body must be JSON text');
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  return await new Promise<Response>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: init?.method ?? 'GET', headers, signal: init?.signal ?? undefined,
      agent: false,
    }, response => {
      const chunks: Buffer[] = []; let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxResponseBytes) { request.destroy(new Error('Control-plane response exceeds configured bound')); return; }
        chunks.push(chunk);
      });
      response.on('error', fail);
      if (Number(response.headers['content-length']) > maxResponseBytes) { request.destroy(new Error('Control-plane response exceeds configured bound')); return; }
      response.on('end', () => {
        try { const status = response.statusCode ?? 502; resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status })); }
        catch (error) { fail(error); }
      });
    });
    function fail(cause: unknown) { const error = new Error('Control-plane connection failed', { cause }); error.name = 'ControlPlaneTransportError'; reject(error); }
    request.on('error', fail);
    request.end(init?.body ?? undefined);
  });
}
