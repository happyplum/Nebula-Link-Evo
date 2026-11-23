import { Buffer } from 'node:buffer';
import { createReadStream, promises as fs } from 'node:fs';
import http from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspaceRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const debugRoot = resolve(workspaceRoot, 'apps/debug-ui/dist');
const port = Number(process.env.MANAGEMENT_UI_PORT ?? 5173);
const host = '127.0.0.1';
const aiPort = readUpstreamPort(process.env.MANAGEMENT_AI_URL, 3001);
const proxyPort = readUpstreamPort(process.env.MANAGEMENT_PROXY_URL, 3000);
const e2ePort = readUpstreamPort(process.env.MANAGEMENT_E2E_URL, 3002);
const contentTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

const upstreamRules = [
  { prefix: '/api/v1/admin/e2e/', port: e2ePort },
  { prefix: '/api/v1/admin/e2e', port: e2ePort },
  { prefix: '/api/v1/admin/', port: aiPort },
  { prefix: '/api/v1/admin', port: aiPort },
  { prefix: '/api/v1/projects', port: e2ePort },
  { prefix: '/api/v1/business-versions', port: e2ePort },
  { prefix: '/api/v1/authoring-jobs', port: e2ePort },
  { prefix: '/api/v1/authoring-amendments', port: e2ePort },
  { prefix: '/api/v1/runs', port: e2ePort },
  { prefix: '/api/v1/assets', port: e2ePort },
  { prefix: '/api/v1/capabilities', port: e2ePort },
  { prefix: '/api/v1/chat', port: aiPort },
  { prefix: '/api/v1/ai', port: aiPort },
  { prefix: '/api/v1/test-ai', port: aiPort },
  { prefix: '/api/v1/config', port: aiPort },
  { prefix: '/debug/api', port: proxyPort },
  { prefix: '/mcp', port: proxyPort },
  { prefix: '/api', port: proxyPort },
  { prefix: '/ai-e2e/', port: e2ePort },
  { prefix: '/ai-e2e', port: e2ePort },
];

const server = http.createServer((request, response) => {
  void handleRequest(request, response);
});

server.on('upgrade', (request, socket, head) => {
  if (!isLocalHostHeader(request.headers.host)) {
    socket.destroy();
    return;
  }
  const targetPort = upstreamFor(getPathname(request.url));
  if (targetPort === undefined) {
    socket.destroy();
    return;
  }
  proxyUpgrade(request, socket, head, targetPort);
});

server.listen(port, host, () => {
  console.log(`Management UI listening on http://${host}:${port}`);
});

server.on('error', (error) => {
  console.error(`Management UI failed to listen: ${error.message}`);
  process.exitCode = 1;
});

async function handleRequest(request, response) {
  if (!isLocalHostHeader(request.headers.host)) {
    sendJson(response, 403, { error: 'Management UI accepts local requests only' });
    return;
  }

  const pathname = getPathname(request.url);
  if (pathname === null) {
    sendJson(response, 400, { error: 'Invalid request path' });
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    response.writeHead(302, { location: '/debug/#/overview', 'cache-control': 'no-store' });
    response.end();
    return;
  }

  if (pathname === '/health') {
    sendJson(response, 200, { status: 'ok' });
    return;
  }

  if (pathname === '/debug') {
    response.writeHead(308, { location: '/debug/', 'cache-control': 'no-store' });
    response.end();
    return;
  }

  const targetPort = upstreamFor(pathname);
  if (targetPort !== undefined) {
    proxyRequest(request, response, targetPort);
    return;
  }

  if (pathname.startsWith('/debug/')) {
    await serveDebugAsset(pathname, response);
    return;
  }

  if (pathname === '/ai-e2e') {
    response.writeHead(308, { location: '/ai-e2e/', 'cache-control': 'no-store' });
    response.end();
    return;
  }

  sendJson(response, 404, { error: 'Not found' });
}

async function serveDebugAsset(pathname, response) {
  let relativePath;
  try {
    relativePath = decodeURIComponent(pathname.slice('/debug/'.length));
  } catch {
    sendJson(response, 400, { error: 'Invalid asset path' });
    return;
  }

  const requestedPath = relativePath || 'index.html';
  const absolutePath = resolve(debugRoot, requestedPath);
  if (!isWithin(debugRoot, absolutePath)) {
    sendJson(response, 400, { error: 'Invalid asset path' });
    return;
  }

  let stats;
  try {
    stats = await fs.stat(absolutePath);
  } catch {
    if (extname(requestedPath)) {
      sendJson(response, 404, { error: 'Asset not found' });
      return;
    }
    await serveIndex(response);
    return;
  }

  if (!stats.isFile()) {
    await serveIndex(response);
    return;
  }

  response.writeHead(200, {
    'content-type': contentTypes.get(extname(absolutePath).toLowerCase()) ?? 'application/octet-stream',
    'content-length': stats.size,
    'cache-control': absolutePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  });
  createReadStream(absolutePath).pipe(response);
}

async function serveIndex(response) {
  const indexPath = resolve(debugRoot, 'index.html');
  try {
    const content = await fs.readFile(indexPath);
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': content.length,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    response.end(content);
  } catch {
    sendJson(response, 503, { error: 'Management UI has not been built' });
  }
}

function proxyRequest(request, response, targetPort) {
  const proxy = http.request(
    {
      host,
      port: targetPort,
      method: request.method,
      path: request.url,
      headers: {
        ...request.headers,
        host: `${host}:${targetPort}`,
        'x-forwarded-host': request.headers.host ?? `${host}:${port}`,
        'x-forwarded-proto': 'http',
      },
    },
    (upstream) => {
      response.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.pipe(response);
    }
  );

  proxy.on('error', (error) => {
    if (response.headersSent) {
      response.destroy(error);
      return;
    }
    sendJson(response, 502, { error: 'Upstream service is unavailable' });
  });

  request.pipe(proxy);
}

function proxyUpgrade(request, clientSocket, head, targetPort) {
  const upstream = http.request({
    host,
    port: targetPort,
    method: request.method,
    path: request.url,
    headers: { ...request.headers, host: `${host}:${targetPort}` },
  });

  upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
    clientSocket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`);
    for (const [name, value] of Object.entries(response.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) clientSocket.write(`${name}: ${item}\r\n`);
      } else if (value !== undefined) {
        clientSocket.write(`${name}: ${value}\r\n`);
      }
    }
    clientSocket.write('\r\n');
    if (upstreamHead.length) clientSocket.write(upstreamHead);
    if (head.length) upstreamSocket.write(head);
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  });

  upstream.on('response', (response) => {
    clientSocket.end(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n\r\n`);
  });
  upstream.on('error', () => clientSocket.destroy());
  upstream.end();
}

function upstreamFor(pathname) {
  if (pathname === null) return undefined;
  return upstreamRules.find((rule) => {
    const prefix = rule.prefix.replace(/\/$/u, '');
    return pathname === prefix || pathname.startsWith(`${prefix}/`);
  })?.port;
}

function getPathname(url) {
  try {
    return new URL(url ?? '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
}

function isLocalHostHeader(value) {
  if (!value) return false;
  try {
    const hostName = new URL(`http://${value}`).hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '[::1]'].includes(hostName);
  } catch {
    return false;
  }
}

function readUpstreamPort(value, defaultPort) {
  if (!value) return defaultPort;
  let upstream;
  try {
    upstream = new URL(value);
  } catch {
    throw new Error('Management upstream URLs must be valid local HTTP URLs.');
  }
  if (upstream.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(upstream.hostname)) {
    throw new Error('Management upstream URLs must point to a local HTTP service.');
  }
  const upstreamPort = Number(upstream.port || 80);
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    throw new Error('Management upstream URL has an invalid port.');
  }
  return upstreamPort;
}

function isWithin(root, target) {
  return target === root || target.startsWith(`${root}${sep}`);
}

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}
