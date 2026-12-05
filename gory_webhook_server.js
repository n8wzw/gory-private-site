'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { timingSafeEqual } = require('node:crypto');

const HOST = process.env.HOST || '127.0.0.1';
const APP_FILE = path.join(__dirname, 'gory_chat_merged.html');
const CHAT_HISTORY_FILE = path.join(__dirname, 'chat-history.html');
const JSON_LIMIT = 1024 * 1024;
const UPLOAD_LIMIT = 25 * 1024 * 1024 + 512 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 60;
const WEBHOOK_PATTERN = /^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/;
const PAIR_ROOM_FILE = path.join(__dirname, 'pair-room.js');

function validateWebhookUrl(rawUrl) {
  if (!rawUrl) return null;

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('DISCORD_WEBHOOK_URL must be a valid HTTPS webhook URL.');
  }

  if (
    url.protocol !== 'https:' ||
    !['discord.com', 'canary.discord.com'].includes(url.hostname) ||
    !WEBHOOK_PATTERN.test(url.pathname) ||
    url.search ||
    url.hash
  ) {
    throw new Error('DISCORD_WEBHOOK_URL must point to a Discord webhook endpoint.');
  }

  return url.href;
}

function jsonResponse(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

function validateSiteOrigin(rawOrigin) {
  if (!rawOrigin) return null;

  let url;
  try {
    url = new URL(rawOrigin);
  } catch {
    throw new Error('SITE_ORIGIN must be a valid origin URL.');
  }

  const isLocal = ['127.0.0.1', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('SITE_ORIGIN must be HTTPS, except for local development.');
  }
  return url.origin;
}

function requestHasAllowedOrigin(request, siteOrigin) {
  if (!request.headers.host || !request.headers.origin) return false;

  try {
    const hostUrl = new URL(`http://${request.headers.host}`);
    const originUrl = new URL(request.headers.origin);
    const expectedOrigin = siteOrigin || `http://${hostUrl.host}`;
    const expectedUrl = new URL(expectedOrigin);
    const localFallback = !siteOrigin && ['127.0.0.1', 'localhost'].includes(hostUrl.hostname);
    return (siteOrigin !== null || localFallback) &&
      originUrl.origin === expectedUrl.origin &&
      hostUrl.host === expectedUrl.host;
  } catch {
    return false;
  }
}

function secureEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  const size = Math.max(leftBuffer.length, rightBuffer.length, 1);
  const paddedLeft = Buffer.alloc(size);
  const paddedRight = Buffer.alloc(size);
  leftBuffer.copy(paddedLeft);
  rightBuffer.copy(paddedRight);
  return timingSafeEqual(paddedLeft, paddedRight) && leftBuffer.length === rightBuffer.length;
}

function isAuthorized(request, username, password) {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(request.headers.authorization || '');
  if (!match) return false;

  let decoded;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return false;
  }
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;

  const userMatches = secureEqual(decoded.slice(0, separator), username);
  const passwordMatches = secureEqual(decoded.slice(separator + 1), password);
  return userMatches && passwordMatches;
}

function unauthorized(response) {
  response.writeHead(401, {
    'WWW-Authenticate': 'Basic realm="Gory private site", charset="UTF-8"',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end('Authentication required.');
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;

    request.on('data', chunk => {
      if (rejected) return;
      size += chunk.length;
      if (size > limit) {
        rejected = true;
        chunks.length = 0;
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });

    request.on('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    request.on('error', error => {
      if (!rejected) reject(error);
    });
  });
}

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('Webhook payload must be a JSON object.'), { status: 400 });
  }
  if (!Array.isArray(payload.embeds) || payload.embeds.length < 1 || payload.embeds.length > 10) {
    throw Object.assign(new Error('Webhook payload must contain between 1 and 10 embeds.'), { status: 400 });
  }

  for (const embed of payload.embeds) {
    if (!embed || typeof embed !== 'object' || Array.isArray(embed)) {
      throw Object.assign(new Error('Each embed must be an object.'), { status: 400 });
    }

    const fields = embed.fields ?? [];
    if (!Array.isArray(fields) || fields.length > 25) {
      throw Object.assign(new Error('An embed can contain at most 25 fields.'), { status: 400 });
    }

    let totalCharacters = (embed.title?.length || 0) +
      (embed.description?.length || 0) +
      (embed.footer?.text?.length || 0) +
      (embed.author?.name?.length || 0);

    if ((embed.title?.length || 0) > 256 || (embed.description?.length || 0) > 4096) {
      throw Object.assign(new Error('Embed title or description exceeds Discord limits.'), { status: 400 });
    }

    for (const field of fields) {
      if (!field || typeof field.name !== 'string' || typeof field.value !== 'string' ||
          field.name.length > 256 || field.value.length > 1024) {
        throw Object.assign(new Error('An embed field is invalid or too long.'), { status: 400 });
      }
      totalCharacters += field.name.length + field.value.length;
    }

    if (totalCharacters > 6000) {
      throw Object.assign(new Error('Embed text exceeds Discord’s 6000-character limit.'), { status: 400 });
    }
  }
}

function extractMultipartPayload(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match && (match[1] || match[2]).trim();
  if (!boundary) throw Object.assign(new Error('Multipart boundary is missing.'), { status: 400 });

  const marker = Buffer.from('name="payload_json"');
  const headerEndMarker = Buffer.from('\r\n\r\n');
  const partEndMarker = Buffer.from(`\r\n--${boundary}`);
  const partStart = body.indexOf(marker);
  const headerEnd = partStart < 0 ? -1 : body.indexOf(headerEndMarker, partStart);
  const valueStart = headerEnd < 0 ? -1 : headerEnd + headerEndMarker.length;
  const valueEnd = valueStart < 0 ? -1 : body.indexOf(partEndMarker, valueStart);

  if (valueEnd < 0) {
    throw Object.assign(new Error('Multipart payload_json field is missing.'), { status: 400 });
  }

  try {
    return JSON.parse(body.subarray(valueStart, valueEnd).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Multipart payload_json is not valid JSON.'), { status: 400 });
  }
}

function createServer(options = {}) {
  const webhookUrl = validateWebhookUrl(
    options.webhookUrl !== undefined ? options.webhookUrl : process.env.DISCORD_WEBHOOK_URL
  );
  const siteOrigin = validateSiteOrigin(
    options.siteOrigin !== undefined
      ? options.siteOrigin
      : process.env.SITE_ORIGIN ?? process.env.RENDER_EXTERNAL_URL
  );
  const requireAuth = options.requireAuth ?? (process.env.NODE_ENV === 'production');
  const enforceProductionConfig = options.enforceProductionConfig ??
    (require.main === module && process.env.NODE_ENV === 'production');
  const authUser = options.authUser ?? process.env.SITE_USER ?? null;
  const authPassword = options.authPassword ?? process.env.SITE_PASSWORD ?? null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const appFile = options.appFile ?? APP_FILE;
  const pairRoomFile = options.pairRoomFile ?? PAIR_ROOM_FILE;
  const rateLimit = options.rateLimit ?? RATE_LIMIT;
  const now = options.now ?? Date.now;
  const requestsByIp = new Map();
  const failedAuthByIp = new Map();

  if (typeof fetchImpl !== 'function') {
    throw new Error('Node.js 18 or newer is required for built-in fetch.');
  }
  if (requireAuth && (!authUser || !authPassword)) {
    throw new Error('Set SITE_USER and SITE_PASSWORD before running with authentication enabled.');
  }
  if (requireAuth && Buffer.byteLength(authPassword, 'utf8') < 16) {
    throw new Error('SITE_PASSWORD must contain at least 16 characters.');
  }
  if (enforceProductionConfig && !webhookUrl) {
    throw new Error('Set DISCORD_WEBHOOK_URL before starting the production service.');
  }
  if (enforceProductionConfig && !siteOrigin) {
    throw new Error('Set SITE_ORIGIN or use a platform that provides RENDER_EXTERNAL_URL.');
  }

  return http.createServer(async (request, response) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);

    if (request.method === 'GET' && requestUrl.pathname === '/api/health') {
      return jsonResponse(response, 200, { ok: true, webhookConfigured: Boolean(webhookUrl) });
    }

    if (requireAuth && !isAuthorized(request, authUser, authPassword)) {
      const clientIp = request.socket.remoteAddress || 'unknown';
      const timestamp = now();
      const recent = (failedAuthByIp.get(clientIp) || []).filter(value => timestamp - value < RATE_WINDOW_MS);
      if (recent.length >= 10) {
        return jsonResponse(response, 429, { ok: false, error: 'Too many authentication attempts.' });
      }
      recent.push(timestamp);
      failedAuthByIp.set(clientIp, recent);
      return unauthorized(response);
    }
    if (requireAuth) failedAuthByIp.delete(request.socket.remoteAddress || 'unknown');

    if (request.method === 'GET' && requestUrl.pathname === '/pair-room.js') {
      try {
        const script = await fs.readFile(pairRoomFile);
        response.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        return response.end(script);
      } catch {
        return jsonResponse(response, 500, { ok: false, error: 'تعذر تحميل كود غرفة جوري.' });
      }
    }

    if (request.method === 'GET' && requestUrl.pathname === '/old-conversations.html') {
      try {
        const html = await fs.readFile(options.chatHistoryFile ?? CHAT_HISTORY_FILE);
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        return response.end(html);
      } catch {
        return jsonResponse(response, 500, { ok: false, error: 'تعذر تحميل ملف المحادثات القديمة.' });
      }
    }

    if (request.method === 'GET' &&
        (requestUrl.pathname === '/' || requestUrl.pathname === '/gory_chat_merged.html')) {
      try {
        const html = await fs.readFile(appFile);
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer'
        });
        return response.end(html);
      } catch {
        return jsonResponse(response, 500, { ok: false, error: 'The site HTML file could not be read.' });
      }
    }

    if (request.method !== 'POST' || requestUrl.pathname !== '/api/webhook') {
      return jsonResponse(response, 404, { ok: false, error: 'Not found.' });
    }

    if (!requestHasAllowedOrigin(request, siteOrigin)) {
      return jsonResponse(response, 403, { ok: false, error: 'Requests must come from the configured site origin.' });
    }
    if (!webhookUrl) {
      return jsonResponse(response, 503, { ok: false, error: 'Webhook is not configured on the local server.' });
    }

    const timestamp = now();
    const clientIp = request.socket.remoteAddress || 'local';
    const recent = (requestsByIp.get(clientIp) || []).filter(value => timestamp - value < RATE_WINDOW_MS);
    if (recent.length >= rateLimit) {
      return jsonResponse(response, 429, { ok: false, error: 'Too many webhook requests. Try again shortly.' });
    }
    recent.push(timestamp);
    requestsByIp.set(clientIp, recent);

    const contentType = request.headers['content-type'] || '';
    const isJson = /^application\/json(?:\s*;|$)/i.test(contentType);
    const isMultipart = /^multipart\/form-data\s*;/i.test(contentType);
    if (!isJson && !isMultipart) {
      return jsonResponse(response, 415, { ok: false, error: 'Only JSON and multipart uploads are accepted.' });
    }

    try {
      const body = await readBody(request, isJson ? JSON_LIMIT : UPLOAD_LIMIT);
      const payload = isJson
        ? JSON.parse(body.toString('utf8'))
        : extractMultipartPayload(body, contentType);
      validatePayload(payload);

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      let upstream;
      try {
        upstream = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': isJson ? 'application/json' : contentType },
          body: isJson ? JSON.stringify(payload) : body,
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!upstream.ok) {
        return jsonResponse(response, 502, { ok: false, error: `Discord rejected the request (HTTP ${upstream.status}).` });
      }
      response.writeHead(204, { 'Cache-Control': 'no-store' });
      return response.end();
    } catch (error) {
      if (error.status) {
        return jsonResponse(response, error.status, { ok: false, error: error.message });
      }
      if (error instanceof SyntaxError) {
        return jsonResponse(response, 400, { ok: false, error: 'Webhook payload is not valid JSON.' });
      }
      if (error.name === 'AbortError') {
        return jsonResponse(response, 504, { ok: false, error: 'Discord did not respond before the timeout.' });
      }
      console.error('Webhook forwarding failed:', error.name || 'UnknownError');
      return jsonResponse(response, 502, { ok: false, error: 'Could not reach Discord.' });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4173);
  try {
    const server = createServer();
    server.listen(port, HOST, () => {
      console.log(`Gory site: http://${HOST}:${port}/`);
      console.log(`Webhook configuration: ${process.env.DISCORD_WEBHOOK_URL ? 'present' : 'missing'}`);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  createServer,
  requestHasAllowedOrigin,
  validatePayload,
  validateSiteOrigin,
  validateWebhookUrl
};
