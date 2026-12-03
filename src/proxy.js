import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

const MAX_TAP_BYTES = 8 * 1024 * 1024;
const MAX_WS_TAP_BYTES = 4 * 1024 * 1024;

export const STATIC_BYPASS_PATTERNS = [
  '*.video.qq.com',
  '*.gtimg.com',
  '*.qpic.cn',
  '*.qlogo.cn',
  '*.qqmusic.qq.com',
  'beacon*.qq.com',
  'trace*.qq.com',
  'snowflake.qq.com',
  'otheve.beacon.qq.com',
  'oth.str.beacon.qq.com',
  'h.trace.qq.com',
  'report.qqweb.qq.com',
  '*.cdn-go.cn',
];

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function matchesHostPattern(host, pattern) {
  const h = String(host || '').trim().toLowerCase();
  const p = String(pattern || '').trim().toLowerCase();
  if (!h || !p) return false;
  if (h === p) return true;
  if (p.includes('*')) {
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(h);
  }
  return false;
}

export function shouldInterceptHost(host, settings) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) return false;
  if (settings?.interceptAllQq) {
    if (STATIC_BYPASS_PATTERNS.some((pat) => matchesHostPattern(h, pat))) {
      // Allow explicit whitelist override if user manually added a host
      return (settings.targetHosts || []).some((pat) => matchesHostPattern(h, pat));
    }
    return h === 'qq.com' || h.endsWith('.qq.com') || (settings.targetHosts || []).some((pat) => matchesHostPattern(h, pat));
  }
  return (settings?.targetHosts || []).some((pat) => matchesHostPattern(h, pat));
}

function parseConnectAuthority(authority) {
  const str = String(authority || '').trim();
  if (str.startsWith('[')) {
    const endBracket = str.indexOf(']');
    if (endBracket > 0) {
      const host = str.slice(1, endBracket);
      const portStr = str.slice(endBracket + 2);
      const port = Number(portStr) || 443;
      return { host, port };
    }
  }
  const idx = str.lastIndexOf(':');
  if (idx === -1) {
    return { host: str, port: 443 };
  }
  const host = str.slice(0, idx);
  const port = Number(str.slice(idx + 1)) || 443;
  return { host, port };
}

function isInspectableResponse(reqPath, headers) {
  const contentType = String(headers['content-type'] || '').toLowerCase();
  if (
    contentType.startsWith('image/') ||
    contentType.startsWith('video/') ||
    contentType.startsWith('audio/') ||
    contentType.startsWith('font/')
  ) {
    return false;
  }
  if (
    contentType.includes('json') ||
    contentType.includes('protobuf') ||
    contentType.includes('octet-stream') ||
    contentType.includes('text/') ||
    contentType.includes('javascript')
  ) {
    return true;
  }
  const cleanPath = String(reqPath || '').split('?')[0].toLowerCase();
  if (/\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|mp4|mp3|ts|m3u8)$/i.test(cleanPath)) {
    return false;
  }
  if (/\.(css|js)$/i.test(cleanPath) && !/(feed|guild|ark|share|trpc|cgi)/i.test(reqPath)) {
    return false;
  }
  return true;
}

function decompressBody(buffer, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buffer;
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buffer);
    if (enc.includes('deflate')) return zlib.inflateSync(buffer);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buffer);
    if (enc.includes('zstd') && typeof zlib.zstdDecompressSync === 'function') {
      return zlib.zstdDecompressSync(buffer);
    }
  } catch {
    return buffer;
  }
  return buffer;
}

function copyHeadersExcludingHopByHop(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase()) && v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Passive RFC 6455 WebSocket frame tapper for MITM WS relays.
 */
function createWsFrameTapper(onMessage) {
  let buf = Buffer.alloc(0);
  let fragmentedOpcode = null;
  let fragmentParts = [];
  let fragmentBytes = 0;

  return function feed(chunk) {
    if (!chunk || chunk.length === 0) return;
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    if (buf.length > MAX_WS_TAP_BYTES + 16) {
      buf = Buffer.alloc(0);
      return;
    }

    let offset = 0;
    while (offset + 2 <= buf.length) {
      const b0 = buf[offset];
      const b1 = buf[offset + 1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let cursor = offset + 2;

      if (len === 126) {
        if (cursor + 2 > buf.length) break;
        len = buf.readUInt16BE(cursor);
        cursor += 2;
      } else if (len === 127) {
        if (cursor + 8 > buf.length) break;
        const bigLen = buf.readBigUInt64BE(cursor);
        if (bigLen > BigInt(MAX_WS_TAP_BYTES)) {
          buf = Buffer.alloc(0);
          return;
        }
        len = Number(bigLen);
        cursor += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (cursor + maskLen + len > buf.length) break;

      const mask = masked ? buf.subarray(cursor, cursor + 4) : null;
      cursor += maskLen;
      let payload = Buffer.from(buf.subarray(cursor, cursor + len));
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= mask[i % 4];
        }
      }
      offset = cursor + len;

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          onMessage(opcode, payload);
        } else {
          fragmentedOpcode = opcode;
          fragmentParts = [payload];
          fragmentBytes = payload.length;
        }
      } else if (opcode === 0x0 && fragmentedOpcode !== null) {
        if (fragmentBytes + payload.length <= MAX_WS_TAP_BYTES) {
          fragmentParts.push(payload);
          fragmentBytes += payload.length;
          if (fin) {
            onMessage(fragmentedOpcode, Buffer.concat(fragmentParts));
            fragmentedOpcode = null;
            fragmentParts = [];
            fragmentBytes = 0;
          }
        } else {
          fragmentedOpcode = null;
          fragmentParts = [];
          fragmentBytes = 0;
        }
      }
    }

    if (offset > 0) {
      buf = buf.subarray(offset);
    }
  };
}

/**
 * Local 127.0.0.1 HTTP/HTTPS MITM proxy with selective host decryption
 * and raw TCP passthrough for non-target hosts.
 */
export class LocalMitmProxy {
  constructor(options) {
    this.certManager = options.certManager;
    this.getSettings = options.getSettings;
    this.onHostSeen = options.onHostSeen || (() => {});
    this.onTrafficCaptured = options.onTrafficCaptured || (() => {});
    this.shouldTransformResponse = options.shouldTransformResponse || (() => false);
    this.transformResponse = options.transformResponse || null;
    this.shouldAutoPageRequest = options.shouldAutoPageRequest || (() => false);
    this.handleAutoPageRequest = options.handleAutoPageRequest || null;
    this.onError = options.onError || (() => {});
    this.upstreamCa = options.upstreamCa || undefined;
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;

    this.proxyServer = null;
    this.mitmHttpServer = null;
    this.sockets = new Set();
    this.activeRequests = new Set();
    this.boundPort = null;
    this.lastTlsErrorAt = 0;
    this.hostHandshakeFailures = new Map();
  }

  #reportTlsCertRejection(host) {
    const now = Date.now();
    if (now - this.lastTlsErrorAt < 10_000) return;
    this.lastTlsErrorAt = now;
    this.onError(
      `检测到客户端拒绝本地代理证书 (${host})：若刚重启过助手导致 QQ 频道「加载失败」，请完全退出并重开一次 QQ（或在「诊断与设置」开启「持久化本地根证书」）。`,
    );
  }

  #trackSocket(socket) {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
  }

  #trackRequest(req) {
    this.activeRequests.add(req);
    const untrack = () => this.activeRequests.delete(req);
    req.once('close', untrack);
    req.once('error', untrack);
  }

  async start(port = 8910) {
    if (this.proxyServer) {
      throw new Error('代理已在运行中');
    }

    this.mitmHttpServer = http.createServer();
    this.mitmHttpServer.on('request', (req, res) => this.#handleMitmRequest(req, res));
    this.mitmHttpServer.on('upgrade', (req, socket, head) => this.#handleMitmUpgrade(req, socket, head));
    this.mitmHttpServer.on('clientError', (_err, socket) => {
      if (!socket.destroyed) socket.destroy();
    });

    this.proxyServer = http.createServer((req, res) => this.#handlePlainHttpRequest(req, res));
    this.proxyServer.on('connect', (req, clientSocket, head) =>
      this.#handleConnect(req, clientSocket, head),
    );
    this.proxyServer.on('connection', (socket) => this.#trackSocket(socket));
    this.proxyServer.on('clientError', (_err, socket) => {
      if (!socket.destroyed) socket.destroy();
    });

    await new Promise((resolve, reject) => {
      this.proxyServer.once('error', reject);
      this.proxyServer.listen(port, '127.0.0.1', () => {
        this.proxyServer.removeListener('error', reject);
        const addr = this.proxyServer.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve();
      });
    });

    return this.boundPort;
  }

  async stop() {
    const server = this.proxyServer;
    const mitm = this.mitmHttpServer;
    this.proxyServer = null;
    this.hostHandshakeFailures.clear();
    this.mitmHttpServer = null;
    this.boundPort = null;

    for (const req of this.activeRequests) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
    this.activeRequests.clear();

    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();

    server?.closeAllConnections?.();
    mitm?.closeAllConnections?.();

    const closeWithTimeout = (srv) =>
      srv
        ? Promise.race([
            new Promise((resolve) => srv.close(() => resolve())),
            new Promise((resolve) => setTimeout(resolve, 500)),
          ])
        : Promise.resolve();

    await Promise.all([closeWithTimeout(server), closeWithTimeout(mitm)]);
  }

  #handleConnect(req, clientSocket, head) {
    this.#trackSocket(clientSocket);
    const { host, port } = parseConnectAuthority(req.url);
    const settings = this.getSettings();
    const intercept = shouldInterceptHost(host, settings);

    this.onHostSeen(host, port, intercept);

    if (!intercept) {
      const upstream = net.connect(port, host, () => {
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) {
          upstream.write(head);
        }
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      this.#trackSocket(upstream);
      upstream.on('error', () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      clientSocket.on('error', () => {
        if (!upstream.destroyed) upstream.destroy();
      });
      return;
    }

    let secureContext;
    try {
      secureContext = this.certManager.getHostContext(host);
    } catch (error) {
      this.onError(`签发证书失败 (${host}): ${error.message}`);
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext,
      ALPNProtocols: ['http/1.1'],
    });
    tlsSocket._mitmTarget = { host, port };
    tlsSocket._mitmSawRequest = false;
    tlsSocket.on('error', (err) => {
      const detail = `${err?.message || ''} ${err?.code || ''}`;
      if (/unknown ca|certificate unknown|bad certificate|tlsv1 alert|sslv3 alert|cert/i.test(detail)) {
        this.#reportTlsCertRejection(host);
      }
    });
    let closedChecked = false;
    const onSocketClosed = () => {
      if (closedChecked) return;
      closedChecked = true;
      if (!this.proxyServer || tlsSocket._mitmSawRequest) return;
      const fails = (this.hostHandshakeFailures.get(host) || 0) + 1;
      this.hostHandshakeFailures.set(host, fails);
      if (fails >= 3) {
        this.#reportTlsCertRejection(host);
      }
    };
    tlsSocket.once('close', onSocketClosed);
    clientSocket.once('close', onSocketClosed);
    this.#trackSocket(tlsSocket);

    if (head && head.length > 0) {
      tlsSocket.unshift(head);
    }
    if (this.mitmHttpServer) {
      this.mitmHttpServer.emit('connection', tlsSocket);
    } else {
      tlsSocket.destroy();
    }
  }

  #handlePlainHttpRequest(req, res) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('Bad Proxy Request');
      return;
    }
    const host = parsedUrl.hostname;
    const port = Number(parsedUrl.port) || 80;
    const pathWithQuery = parsedUrl.pathname + parsedUrl.search;
    const intercept = shouldInterceptHost(host, this.getSettings());
    this.onHostSeen(host, port, intercept);

    const headers = copyHeadersExcludingHopByHop(req.headers);
    headers.host = parsedUrl.host;

    const upstreamReq = http.request(
      {
        hostname: host,
        port,
        path: pathWithQuery,
        method: req.method,
        headers,
      },
      (upstreamRes) => this.#forwardAndTapResponse(upstreamRes, res, { host, port, method: req.method, path: pathWithQuery, intercept, sourceType: 'http' }),
    );
    this.#trackRequest(upstreamReq);
    upstreamReq.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end(`Proxy upstream error: ${error.message}`);
      } else {
        res.destroy();
      }
    });
    req.on('error', () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  }

  #executeUpstreamHttps({ host, port, path, method, headers, body, timeoutMs = 10000, signal = null }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error('Upstream request aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }

      const cleanHeaders = copyHeadersExcludingHopByHop(headers);
      if (!cleanHeaders.host) {
        cleanHeaders.host = port === 443 ? host : `${host}:${port}`;
      }

      let settled = false;
      let upstreamReq = null;
      const cleanup = () => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        const abortErr = new Error('Upstream request aborted');
        abortErr.name = 'AbortError';
        try {
          upstreamReq?.destroy(abortErr);
        } catch {
          // ignore
        }
        finishReject(abortErr);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      upstreamReq = https.request(
        {
          hostname: host,
          port,
          path,
          method,
          headers: cleanHeaders,
          servername: net.isIP(host) ? undefined : host,
          ca: this.upstreamCa,
          rejectUnauthorized: this.rejectUnauthorized,
          ALPNProtocols: ['http/1.1'],
          timeout: timeoutMs,
        },
        (upstreamRes) => {
          const chunks = [];
          let total = 0;
          upstreamRes.on('data', (chunk) => {
            total += chunk.length;
            if (total <= MAX_TAP_BYTES) chunks.push(chunk);
          });
          upstreamRes.on('end', () => {
            const rawBuf = Buffer.concat(chunks);
            const decodedBuf = decompressBody(rawBuf, upstreamRes.headers['content-encoding']);
            finishResolve({
              statusCode: upstreamRes.statusCode || 200,
              headers: upstreamRes.headers,
              rawBuf,
              decodedBuf,
            });
          });
          upstreamRes.on('error', finishReject);
        },
      );
      this.#trackRequest(upstreamReq);
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream request timeout'));
      });
      upstreamReq.on('error', finishReject);
      if (body && body.length > 0) {
        upstreamReq.write(body);
      }
      upstreamReq.end();
    });
  }

  #handleMitmRequest(req, res) {
    const target = req.socket?._mitmTarget;
    if (!target) {
      res.writeHead(502);
      res.end('Missing MITM target');
      return;
    }
    if (req.socket) req.socket._mitmSawRequest = true;
    const { host, port } = target;
    this.hostHandshakeFailures.delete(host);
    const headers = copyHeadersExcludingHopByHop(req.headers);
    if (!headers.host) {
      headers.host = port === 443 ? host : `${host}:${port}`;
    }

    const needsAutoPage =
      Boolean(this.handleAutoPageRequest) &&
      this.shouldAutoPageRequest({ host, port, method: req.method, path: req.url });

    if (needsAutoPage) {
      const reqChunks = [];
      let reqBytes = 0;
      const maxReqBytes = 512 * 1024;
      req.on('data', (chunk) => {
        reqBytes += chunk.length;
        if (reqBytes <= maxReqBytes) reqChunks.push(chunk);
      });
      req.on('end', async () => {
        const reqBody = Buffer.concat(reqChunks);
        try {
          const result = await this.handleAutoPageRequest({
            host,
            port,
            method: req.method,
            path: req.url,
            headers,
            reqBody,
            fetchUpstream: ({ path: nextPath, headers: nextHeaders, body: nextBody, signal }) =>
              this.#executeUpstreamHttps({
                host,
                port,
                path: nextPath,
                method: req.method,
                headers: nextHeaders,
                body: nextBody,
                signal,
              }),
          });

          if (res.destroyed || res.writableEnded) return;
          if (!result || result.passthrough) {
            const orig = result?.response;
            if (!orig) {
              res.writeHead(502);
              res.end('Empty auto-page response');
              return;
            }
            const passthroughHeaders = copyHeadersExcludingHopByHop(orig.headers);
            res.writeHead(orig.statusCode || 200, passthroughHeaders);
            res.end(orig.rawBuf);
            return;
          }

          const outHeaders = {};
          for (const [k, v] of Object.entries(copyHeadersExcludingHopByHop(result.headers))) {
            const lk = k.toLowerCase();
            if (lk === 'content-encoding' || lk === 'content-length' || lk === 'transfer-encoding' || lk === 'etag') {
              continue;
            }
            outHeaders[k] = v;
          }
          outHeaders['content-length'] = String(result.buffer.length);
          res.writeHead(result.statusCode || 200, outHeaders);
          res.end(result.buffer);
        } catch (error) {
          this.onError(`自动翻页过滤失败 (${host}${req.url}): ${error.message}`);
          if (!res.headersSent) {
            res.writeHead(502);
            res.end(`Upstream error: ${error.message}`);
          } else {
            res.destroy();
          }
        }
      });
      req.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      return;
    }

    const upstreamReq = https.request(
      {
        hostname: host,
        port,
        path: req.url,
        method: req.method,
        headers,
        servername: net.isIP(host) ? undefined : host,
        ca: this.upstreamCa,
        rejectUnauthorized: this.rejectUnauthorized,
        ALPNProtocols: ['http/1.1'],
      },
      (upstreamRes) =>
        this.#forwardAndTapResponse(upstreamRes, res, {
          host,
          port,
          method: req.method,
          path: req.url,
          intercept: true,
          sourceType: 'https',
        }),
    );
    this.#trackRequest(upstreamReq);

    upstreamReq.on('error', (error) => {
      this.onError(`上游 HTTPS 请求失败 (${host}${req.url}): ${error.message}`);
      if (!res.headersSent) {
        res.writeHead(502);
        res.end(`Upstream error: ${error.message}`);
      } else {
        res.destroy();
      }
    });
    req.on('error', () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  }

  #forwardAndTapResponse(upstreamRes, clientRes, info) {
    const responseHeaders = copyHeadersExcludingHopByHop(upstreamRes.headers);
    const statusCode = upstreamRes.statusCode || 200;
    const contentType = String(upstreamRes.headers['content-type'] || '');
    const needsTransform =
      Boolean(this.transformResponse) &&
      info.intercept &&
      this.shouldTransformResponse({
        host: info.host,
        port: info.port,
        method: info.method,
        path: info.path,
        statusCode,
        contentType,
        headers: upstreamRes.headers,
      });

    if (!needsTransform) {
      clientRes.writeHead(statusCode, responseHeaders);
    }

    const inspectable = info.intercept && (needsTransform || isInspectableResponse(info.path, upstreamRes.headers));
    const tapChunks = [];
    let tapBytes = 0;
    let tapOverflow = false;

    upstreamRes.on('data', (chunk) => {
      if (!needsTransform || tapOverflow) {
        clientRes.write(chunk);
      }
      if (inspectable && !tapOverflow) {
        if (tapBytes + chunk.length <= MAX_TAP_BYTES) {
          tapChunks.push(chunk);
          tapBytes += chunk.length;
        } else {
          tapOverflow = true;
          if (needsTransform) {
            clientRes.writeHead(statusCode, responseHeaders);
            for (const buffered of tapChunks) {
              clientRes.write(buffered);
            }
            clientRes.write(chunk);
          }
          tapChunks.length = 0;
        }
      }
    });

    upstreamRes.on('end', () => {
      if (!inspectable || tapOverflow || tapChunks.length === 0) {
        if (needsTransform && !clientRes.headersSent) {
          clientRes.writeHead(statusCode, responseHeaders);
        }
        clientRes.end();
        return;
      }

      const rawBuf = Buffer.concat(tapChunks);
      const decodedBuf = decompressBody(rawBuf, upstreamRes.headers['content-encoding']);

      try {
        this.onTrafficCaptured({
          host: info.host,
          port: info.port,
          method: info.method,
          path: info.path,
          statusCode,
          contentType,
          headers: upstreamRes.headers,
          bodyBuffer: decodedBuf,
          sourceType: info.sourceType,
        });
      } catch (error) {
        this.onError(`解析响应失败 (${info.host}${info.path}): ${error.message}`);
      }

      if (needsTransform) {
        let modifiedBuf = null;
        try {
          modifiedBuf = this.transformResponse(decodedBuf, {
            host: info.host,
            port: info.port,
            method: info.method,
            path: info.path,
            statusCode,
            contentType,
            headers: upstreamRes.headers,
          });
        } catch (error) {
          this.onError(`过滤响应失败 (${info.host}${info.path}): ${error.message}`);
        }

        if (Buffer.isBuffer(modifiedBuf)) {
          const outHeaders = {};
          for (const [k, v] of Object.entries(responseHeaders)) {
            const lk = k.toLowerCase();
            if (lk === 'content-encoding' || lk === 'content-length' || lk === 'transfer-encoding' || lk === 'etag') {
              continue;
            }
            outHeaders[k] = v;
          }
          outHeaders['content-length'] = String(modifiedBuf.length);
          clientRes.writeHead(statusCode, outHeaders);
          clientRes.end(modifiedBuf);
          return;
        }

        clientRes.writeHead(statusCode, responseHeaders);
        clientRes.end(rawBuf);
        return;
      }

      clientRes.end();
    });

    upstreamRes.on('error', () => {
      if (!clientRes.destroyed) clientRes.destroy();
    });
  }

  #handleMitmUpgrade(req, clientSocket, head) {
    this.#trackSocket(clientSocket);
    const target = req.socket?._mitmTarget;
    if (!target) {
      clientSocket.destroy();
      return;
    }
    if (req.socket) req.socket._mitmSawRequest = true;
    const { host, port } = target;
    this.hostHandshakeFailures.delete(host);
    const upstream = tls.connect(
      {
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        ca: this.upstreamCa,
        rejectUnauthorized: this.rejectUnauthorized,
        ALPNProtocols: ['http/1.1'],
      },
      () => {
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head && head.length > 0) {
          upstream.write(head);
        }

        const tapServer = createWsFrameTapper((opcode, payload) => {
          this.onTrafficCaptured({
            host,
            port,
            method: 'WS',
            path: req.url,
            statusCode: 101,
            contentType: opcode === 0x1 ? 'text/plain' : 'application/x-protobuf',
            headers: {},
            bodyBuffer: payload,
            sourceType: 'ws_recv',
          });
        });

        const tapClient = createWsFrameTapper((opcode, payload) => {
          this.onTrafficCaptured({
            host,
            port,
            method: 'WS',
            path: req.url,
            statusCode: 101,
            contentType: opcode === 0x1 ? 'text/plain' : 'application/x-protobuf',
            headers: {},
            bodyBuffer: payload,
            sourceType: 'ws_send',
          });
        });

        let headerDone = false;
        let headerBuf = Buffer.alloc(0);

        upstream.on('data', (chunk) => {
          clientSocket.write(chunk);
          if (!headerDone) {
            headerBuf = Buffer.concat([headerBuf, chunk]);
            const endIdx = headerBuf.indexOf('\r\n\r\n');
            if (endIdx !== -1) {
              headerDone = true;
              const remainder = headerBuf.subarray(endIdx + 4);
              headerBuf = Buffer.alloc(0);
              if (remainder.length > 0) tapServer(remainder);
            }
          } else {
            tapServer(chunk);
          }
        });

        clientSocket.on('data', (chunk) => {
          upstream.write(chunk);
          tapClient(chunk);
        });
      },
    );

    this.#trackSocket(upstream);
    upstream.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  }
}
