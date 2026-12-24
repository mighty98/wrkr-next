import http from 'node:http';

// Local engine endpoints the wrkr drives over the raw Engine API: a Unix
// socket (Linux/macOS) or a Windows named pipe (Docker Desktop's
// npipe:////./pipe/<name>). Node http reaches both through `socketPath`.
// TCP/TLS/SSH endpoints return null so callers keep refusing them.
export function localDockerSocket(host) {
  if (typeof host !== 'string' || host.includes('\0')) return null;
  if (host.startsWith('unix:///')) {
    const endpoint = new URL(host), socketPath = decodeURIComponent(endpoint.pathname);
    return socketPath.startsWith('/') && !endpoint.hostname && !endpoint.search && !endpoint.hash ? socketPath : null;
  }
  const pipe = /^npipe:(?:\/\/)?\/\/\.\/pipe\/([A-Za-z0-9_.-]{1,256})$/u.exec(host);
  return pipe ? `\\\\.\\pipe\\${pipe[1]}` : null;
}

// A named pipe is not a stat-able socket, so liveness is proven the same way
// on every host: the engine answers /_ping over the exact transport we will use.
export function pingDockerSocket(socketPath, { timeoutMs = 5000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: '/_ping', method: 'GET', timeout: timeoutMs, signal }, response => {
      response.resume();
      response.once('error', reject);
      response.once('end', () => response.statusCode === 200 ? resolve() : reject(new Error(`Docker Engine ping returned ${response.statusCode}`)));
    });
    request.once('timeout', () => request.destroy(new Error('Docker Engine ping timed out')));
    request.once('error', reject);
    request.end();
  });
}
