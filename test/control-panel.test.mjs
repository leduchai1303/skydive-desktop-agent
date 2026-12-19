import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

async function unusedPort() {
  const socket = createServer();
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok));
  const { port } = socket.address();
  await new Promise(ok => socket.close(ok));
  return port;
}

async function start(t, host = '127.0.0.1') {
  const temp = await mkdtemp(join(tmpdir(), 'skydive-control-'));
  const port = await unusedPort();
  const data = join(temp, 'data');
  // No real keys, auth, audio, screenshots, provider traffic or desktop interaction.
  const child = spawn(process.execPath, ['src/server.mjs'], {
    env: { ...process.env, HOST: host, PORT: String(port), SKYDIVE_DATA_DIR: data,
      CODEX_HOME: join(temp, 'no-auth'), OPENAI_API_KEY: '', SKYDIVE_PROVIDER: 'openai-api' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
    await rm(temp, { recursive: true, force: true });
  });
  if (host !== '127.0.0.1') return { exited };
  await new Promise((ok, fail) => {
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.includes('listening on')) ok();
    });
    child.once('exit', (code) => fail(new Error('Server exited: ' + code)));
  });
  return { port, base: 'http://127.0.0.1:' + port, data };
}

async function rawRequest(port, headers) {
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('GET / HTTP/1.1\r\nConnection: close\r\n' + headers + '\r\n\r\n');
  let response = '';
  for await (const chunk of socket) response += chunk.toString();
  return response;
}

test('refuses a non-loopback bind', { timeout: 5000 }, async t => {
  const { exited } = await start(t, '0.0.0.0');
  assert.notEqual((await exited)[0], 0);
});

test('allows the local panel, rejects untrusted host and cross-site requests',
  { timeout: 5000 }, async t => {
  const { port, base } = await start(t);
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.match(await rawRequest(port, 'Host: LOCALHOST:' + port), /^HTTP\/1\.1 200/);
  assert.match(await rawRequest(port, 'Host: 127.0.0.1:' + port + '\r\nSec-Fetch-Site: none'), /^HTTP\/1\.1 200/);
  for (const header of [
    'Host: external.invalid:' + port,
    'Host: 127.0.0.1',
    'Host: 127.0.0.1.:' + port,
    'Host: 127.0.0.1:' + port + '\r\nOrigin: null',
    'Host: 127.0.0.1:' + port + '\r\nOrigin: https://external.invalid',
    'Host: 127.0.0.1:' + port + '\r\nSec-Fetch-Site: cross-site',
  ]) {
    const response = await rawRequest(port, header);
    assert.match(response, /^HTTP\/1\.1 403/);
    assert.doesNotMatch(response, /<!DOCTYPE html/i);
  }
});

test('panel routes share bytes but control tokens remain per process and no-store',
  { timeout: 5000 }, async t => {
  const first = await start(t);
  const second = await start(t);
  const a = await fetch(first.base);
  const b = await fetch(first.base + '/index.html');
  const c = await fetch(second.base);
  for (const response of [a, b, c]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  const textA = await a.text();
  const textB = await b.text();
  const textC = await c.text();
  const token = html => html.match(/const TOKEN\s*=\s*['"]([^'"]+)/)?.[1];
  assert.equal(textA, textB);
  assert.equal(Buffer.byteLength(textA), Number(a.headers.get('content-length')));
  assert.ok(token(textA));
  assert.ok(token(textC));
  assert.notEqual(token(textA), token(textC));
});

test('settings changes apply only after validation and a successful save',
  { timeout: 5000 }, async t => {
  const { base, data } = await start(t);
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN\s*=\s*['"]([^'"]+)/)?.[1];
  assert.ok(token);
  const post = (body, useToken = true) => fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(useToken ? { 'X-Skydive-Token': token } : {}) },
    body: JSON.stringify(body),
  });
  const get = async () => (await (await fetch(base + '/api/status')).json()).hotkeyEnabled;
  const original = await get();
  assert.equal((await post({ hotkeyEnabled: !original }, false)).status, 403);
  assert.equal((await post(null)).status, 400);
  assert.equal((await post({ hotkeyEnabled: !original, hotkeyPreset: 'bad' })).status, 400);
  assert.equal(await get(), original);

  const path = join(data, 'settings.local.json');
  await mkdir(path);
  assert.equal((await post({ hotkeyEnabled: !original })).status, 500);
  assert.equal(await get(), original);
  assert.deepEqual((await readdir(data)).sort(), ['server.pid', 'settings.local.json']);
  await rm(path, { recursive: true });

  assert.equal((await post({ hotkeyEnabled: !original })).status, 200);
  assert.equal(await get(), !original);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).hotkeyEnabled, !original);
});

test('settings and session clear send identical snapshots to HTTP and subscribers',
  { timeout: 5000 }, async t => {
  const { base } = await start(t);
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN\s*=\s*['"]([^'"]+)/)?.[1];
  const controller = new AbortController();
  const eventStream = await fetch(base + '/api/events', { signal: controller.signal });
  const stream = eventStream.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  async function nextEvent() {
    while (!buffered.includes('\n\n')) {
      const next = await stream.read();
      assert.equal(next.done, false);
      buffered += decoder.decode(next.value, { stream: true });
    }
    const cut = buffered.indexOf('\n\n');
    const event = buffered.slice(0, cut);
    buffered = buffered.slice(cut + 2);
    assert.match(event, /^data: /);
    return event.slice(6);
  }
  try {
    await nextEvent(); // Discard connection snapshot.
    for (const [path, body] of [['settings', { hotkeyPreset: 'Alt+Q' }], ['session/clear', {}]]) {
      const response = await fetch(base + '/api/' + path, {
        method: 'POST',
        headers: {'X-Skydive-Token': token, 'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      const json = await response.text();
      assert.equal(await nextEvent(), json);
      assert.equal(JSON.parse(json).hotkeyPreset, 'Alt+Q');
    }
  } finally {
    controller.abort();
    await stream.cancel().catch(() => {});
  }
});

test('limits status streams and releases a slot when a client disconnects',
  { timeout: 8000 }, async t => {
  const { base } = await start(t);
  const controllers = [];
  try {
    for (let i = 0; i < 16; i++) {
      const c = new AbortController();
      controllers.push(c);
      const response = await fetch(base + '/api/events', { signal: c.signal });
      assert.equal(response.status, 200);
    }
    const extra = await fetch(base + '/api/events');
    assert.equal(extra.status, 503);
    await extra.text();
    controllers[0].abort();
    let gotSlot = false;
    for (let i = 0; i < 30 && !gotSlot; i++) {
      const c = new AbortController();
      controllers.push(c);
      const response = await fetch(base + '/api/events', { signal: c.signal });
      gotSlot = response.status === 200;
      c.abort();
      if (!gotSlot) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(gotSlot, true);
  } finally {
    for (const controller of controllers) controller.abort();
  }
});
