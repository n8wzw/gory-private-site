'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer, requestHasAllowedOrigin } = require('./gory_webhook_server.js');

const testWebhook = 'https://discord.com/api/webhooks/123456789012345678/test-token';

async function startServer(t, options = {}) {
  const server = createServer({
    webhookUrl: testWebhook,
    fetchImpl: async () => new Response(null, { status: 204 }),
    siteOrigin: null,
    requireAuth: false,
    ...options
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl, origin: baseUrl };
}

const validPayload = { embeds: [{ title: 'Local test', fields: [{ name: 'Result', value: 'ok' }] }] };

test('health reports configuration without exposing the webhook URL', async t => {
  const { baseUrl } = await startServer(t);
  const response = await fetch(`${baseUrl}/api/health`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body, { ok: true, webhookConfigured: true });
  assert.equal(JSON.stringify(body).includes('test-token'), false);
});

test('local pair-room module is served without a cloud setup', async t => {
  const { baseUrl } = await startServer(t);
  const response = await fetch(`${baseUrl}/pair-room.js`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /javascript/);
  const script = await response.text();
  assert.match(script, /localStorage/);
  assert.doesNotMatch(script, /supabase|api\/public-config/i);
});

test('old conversations page is served separately for its own tab', async t => {
  const { baseUrl } = await startServer(t);
  const response = await fetch(`${baseUrl}/old-conversations.html`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(await response.text(), /محادثاتي/);
});

test('valid JSON payload is forwarded and reports success', async t => {
  let forwarded;
  const { baseUrl, origin } = await startServer(t, {
    fetchImpl: async (url, options) => {
      forwarded = { url, options };
      return new Response(null, { status: 204 });
    }
  });
  const response = await fetch(`${baseUrl}/api/webhook`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(validPayload)
  });
  assert.equal(response.status, 204);
  assert.equal(new URL(forwarded.url).hostname, 'discord.com');
  assert.deepEqual(JSON.parse(forwarded.options.body), validPayload);
});

test('invalid payload is rejected before forwarding', async t => {
  let forwarded = false;
  const { baseUrl, origin } = await startServer(t, {
    fetchImpl: async () => {
      forwarded = true;
      return new Response(null, { status: 204 });
    }
  });
  const response = await fetch(`${baseUrl}/api/webhook`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [{ title: 'x'.repeat(257) }] })
  });
  assert.equal(response.status, 400);
  assert.equal(forwarded, false);
});

test('requests from other origins are rejected', async t => {
  let forwarded = false;
  const { baseUrl } = await startServer(t, {
    fetchImpl: async () => {
      forwarded = true;
      return new Response(null, { status: 204 });
    }
  });
  const response = await fetch(`${baseUrl}/api/webhook`, {
    method: 'POST',
    headers: { Origin: 'https://example.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify(validPayload)
  });
  assert.equal(response.status, 403);
  assert.equal(forwarded, false);
});

test('multipart uploads are validated and forwarded unchanged', async t => {
  let forwarded;
  const { baseUrl, origin } = await startServer(t, {
    fetchImpl: async (url, options) => {
      forwarded = { url, options };
      return new Response(null, { status: 204 });
    }
  });
  const boundary = 'local-test-boundary';
  const contentType = `multipart/form-data; boundary=${boundary}`;
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\n\r\n${JSON.stringify(validPayload)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="files[0]"; filename="sample.txt"\r\n` +
    'Content-Type: text/plain\r\n\r\nsample file\r\n' +
    `--${boundary}--\r\n`
  );
  const response = await fetch(`${baseUrl}/api/webhook`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': contentType },
    body
  });
  assert.equal(response.status, 204);
  assert.equal(forwarded.options.headers['Content-Type'], contentType);
  assert.deepEqual(forwarded.options.body, body);
});

test('missing webhook configuration returns an actionable status', async t => {
  const { baseUrl, origin } = await startServer(t, { webhookUrl: null });
  const response = await fetch(`${baseUrl}/api/webhook`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(validPayload)
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /not configured/i);
});

test('hosted requests must match the configured Render origin and host', () => {
  const allowed = {
    headers: { host: 'gory.example.com', origin: 'https://gory.example.com' }
  };
  const wrongOrigin = {
    headers: { host: 'gory.example.com', origin: 'https://attacker.example' }
  };
  const wrongHost = {
    headers: { host: 'attacker.example', origin: 'https://gory.example.com' }
  };
  assert.equal(requestHasAllowedOrigin(allowed, 'https://gory.example.com'), true);
  assert.equal(requestHasAllowedOrigin(wrongOrigin, 'https://gory.example.com'), false);
  assert.equal(requestHasAllowedOrigin(wrongHost, 'https://gory.example.com'), false);
});

test('private mode protects the site and webhook endpoint with server auth', async t => {
  let forwarded = false;
  const { baseUrl, origin } = await startServer(t, {
    requireAuth: true,
    authUser: 'site-owner',
    authPassword: 'a-strong-test-password-2026',
    fetchImpl: async () => {
      forwarded = true;
      return new Response(null, { status: 204 });
    }
  });
  const protectedPage = await fetch(baseUrl);
  assert.equal(protectedPage.status, 401);
  assert.match(protectedPage.headers.get('www-authenticate'), /^Basic /);

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);

  const credentials = Buffer.from('site-owner:a-strong-test-password-2026').toString('base64');
  const authorizedPage = await fetch(baseUrl, { headers: { Authorization: `Basic ${credentials}` } });
  assert.equal(authorizedPage.status, 200);
  assert.match(await authorizedPage.text(), /id="tabChat"/);

  const unauthorizedPost = await fetch(`${baseUrl}/api/webhook`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(validPayload)
  });
  assert.equal(unauthorizedPost.status, 401);
  assert.equal(forwarded, false);

  const authorizedPost = await fetch(`${baseUrl}/api/webhook`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(validPayload)
  });
  assert.equal(authorizedPost.status, 204);
  assert.equal(forwarded, true);
});

test('private mode rejects weak server passwords', () => {
  assert.throws(() => createServer({
    webhookUrl: testWebhook,
    requireAuth: true,
    authUser: 'site-owner',
    authPassword: 'too-short'
  }), /at least 16 characters/i);
});
