import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function mount(source = html, globals = {}) {
  const byId = new Map();
  const counts = { created: 0, listReplacements: 0, writes: 0 };
  class Element {
    constructor(id = '') {
      this.id = id;
      this.children = [];
      this.events = Object.create(null);
      this.attributes = new Map();
      for (const [key, initial] of Object.entries({
        textContent: '', className: '', innerHTML: '', value: '', checked: false, disabled: false,
      })) {
        let value = initial;
        Object.defineProperty(this, key, {
          get: () => value,
          set: v => { counts.writes++; value = v; if (key === 'innerHTML') this.children = []; },
        });
      }
    }
    addEventListener(name, fn) { this.events[name] = fn; }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { counts.listReplacements++; this.children = children; }
  }
  const element = id => {
    if (!byId.has(id)) byId.set(id, new Element(id));
    return byId.get(id);
  };
  const document = {
    getElementById: element,
    createElement: () => { counts.created++; return new Element(); },
  };
  class EventSource { close() {} }
  const script = source.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const events = {};
  const window = {
    addEventListener(name, fn) {
      const previous = events[name];
      events[name] = (...args) => { previous?.(...args); fn(...args); };
    },
  };
  const render = runInNewContext(script + '\nrender;', {
    document, EventSource, window, AbortController, Blob, ...globals,
  });
  return { render, element, counts, events };
}

const fixture = {
  ok: true, hotkeyPreset: 'F9', hotkeyEnabled: true, voiceMode: 'agent', voiceAutoEnter: false,
  provider: { ready: true, resolved: 'openai-api', configured: 'auto', sttLanguage: 'vi',
    openaiBaseUrl: 'https://example.invalid/v1', maskedApiKey: '', openaiVisionModel: 'mock',
    codexCliModel: 'mock-cli' },
  stats: {
    totalCount: 0,
    recentItems: [{
      at: '2026-12-12T00:00:00.000Z', text: 'synthetic', reply: 'done', mode: 'agent',
      durationMs: 55, audioSec: 0,
    }],
  },
};

test('same history keeps DOM nodes while counters update', () => {
  const { render, element, counts } = mount();
  render(fixture);
  const retained = element('turnList').children[0];
  const initialCreations = counts.created;
  render({ ...fixture, stats: { ...structuredClone(fixture.stats), totalCount: 4 } });
  assert.equal(element('kpiCount').textContent, '4');
  assert.equal(element('turnList').children[0], retained);
  assert.equal(counts.created, initialCreations);
  assert.equal(counts.listReplacements, 1);
});

test('edited reply with identical timestamp renders; clear resets the list', () => {
  const { render, element } = mount();
  render(fixture);
  const update = structuredClone(fixture);
  update.stats.recentItems[0].reply = 'correction';
  render(update);
  assert.equal(element('turnList').children[0].children[2].textContent, 'Skydive Agent: correction');
  render({ ...fixture, stats: { recentItems: [] } });
  assert.equal(element('turnList').children.length, 0);
  assert.match(element('turnList').innerHTML, /Chưa có lượt/);
  render(fixture);
  assert.equal(element('turnList').children.length, 1);
});

test('one new history row reuses older rows, including duplicate display values', () => {
  const { render, element, counts } = mount();
  const original = fixture.stats.recentItems[0];
  const list = element('turnList');
  render({ ...fixture, stats: { recentItems: [original, { ...original }] } });
  const [oldA, oldB] = list.children;
  const before = counts.created;
  assert.notEqual(oldA, oldB);
  render({ ...fixture, stats: { recentItems: [{ ...original, text: 'new' }, original, { ...original }] } });
  assert.equal(counts.created - before, 4);
  assert.equal(list.children[1], oldA);
  assert.equal(list.children[2], oldB);
  assert.equal(list.children[0].children[1].textContent, 'Người dùng: new');
  render({ ...fixture, stats: { recentItems: [original] } });
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0], oldA);
});

test('identical state avoids redundant writes and preserves a dirty settings field', () => {
  const { render, element, counts } = mount();
  render(fixture);
  const firstWrites = counts.writes;
  render(structuredClone(fixture));
  assert.equal(counts.writes, firstWrites);
  const field = element('openaiVisionModel');
  field.value = 'unsaved';
  field.events.input();
  render({ ...fixture, provider: { ...fixture.provider, openaiVisionModel: 'elsewhere' } });
  assert.equal(field.value, 'unsaved');
});

test('web mic releases a late permission result after pagehide', async () => {
  let grant;
  let requests = 0;
  let stopped = 0;
  let created = 0;
  const permission = new Promise(resolve => { grant = resolve; });
  const { element, events } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: () => { requests++; return permission; } } },
    MediaRecorder: class { constructor() { created++; } },
  });
  const btn = element('webMicBtn');
  const first = btn.onclick();
  await btn.onclick();
  assert.equal(requests, 1);
  events.pagehide();
  grant({ getTracks: () => [{ stop() { stopped++; } }] });
  await first;
  assert.equal(stopped, 1);
  assert.equal(created, 0);
});

test('web mic releases tracks if recorder setup throws, even with several tracks', async () => {
  const stops = [];
  const { element } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: async () => ({
      getTracks: () => [
        { stop() { stops.push(1); throw Error('mock first track'); } },
        { stop() { stops.push(2); } },
      ],
    }) } },
    MediaRecorder: class { constructor() { throw Error('mock recorder'); } },
  });
  await element('webMicBtn').onclick();
  assert.deepEqual(stops, [1, 2]);
  assert.equal(element('webMicBtn').disabled, false);
  assert.match(element('feedbackBox').textContent, /mock recorder/);
});

test('web mic explicit submit sends once after releasing tracks', async () => {
  let instance;
  let stops = 0;
  let requests = 0;
  const { element } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: async () => ({
      getTracks: () => [{ stop() { stops++; } }],
    }) } },
    MediaRecorder: class {
      constructor() { this.state = 'inactive'; instance = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; return (this.finished = this.onstop()); }
    },
    fetch: async (_path, req) => {
      assert.equal(stops, 1);
      assert.equal(req.signal.aborted, false);
      assert.equal(req.body.size, 3);
      requests++;
      return { ok: true, json: async () => ({ text: 'mock' }) };
    },
  });
  const btn = element('webMicBtn');
  await btn.onclick();
  instance.ondataavailable({ data: new Blob(['123']) });
  await btn.onclick();
  await instance.finished;
  assert.equal(requests, 1);
  assert.equal(btn.disabled, false);
  assert.match(element('feedbackBox').textContent, /mock/);
});

test('web mic keeps the final asynchronous chunk and skips an empty upload', async () => {
  let instance;
  let sends = 0;
  const { element } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    MediaRecorder: class {
      constructor() { this.state = 'inactive'; instance = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    },
    fetch: async (_path, req) => {
      sends++;
      assert.equal(await req.body.text(), 'last');
      return { ok: true, json: async () => ({ text: 'mock transcript' }) };
    },
  });
  const btn = element('webMicBtn');
  await btn.onclick();
  await btn.onclick();
  assert.equal(sends, 0);
  instance.ondataavailable({ data: new Blob(['last']) });
  await instance.onstop();
  assert.equal(sends, 1);
  await btn.onclick();
  await btn.onclick();
  await instance.onstop();
  assert.equal(sends, 1);
  assert.match(element('feedbackBox').textContent, /Chưa thu được âm thanh/);
  assert.equal(btn.disabled, false);
});

test('web mic rejects a recording one byte over the server cap before combining or sending audio', async () => {
  const limit = 25 * 1024 * 1024;
  let instance;
  let tracksStopped = 0;
  const combined = [];
  const uploads = [];
  const { element } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: async () => ({
      getTracks: () => [{ stop() { tracksStopped++; } }],
    }) } },
    MediaRecorder: class {
      constructor() { this.state = 'inactive'; instance = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    },
    Blob: class {
      constructor(parts) {
        this.size = parts.reduce((sum, part) => sum + part.size, 0);
        combined.push(this.size);
      }
    },
    fetch: async (path, opts) => {
      uploads.push({ path, size: opts.body.size, tracksStopped });
      return { ok: true, json: async () => ({ text: 'mock transcript' }) };
    },
  });

  const btn = element('webMicBtn');
  await btn.onclick();
  instance.ondataavailable({ data: { size: limit / 2 } });
  instance.ondataavailable({ data: { size: limit / 2 } });
  await btn.onclick();
  instance.ondataavailable({ data: { size: 1 } }); // Final chunk arrives after Stop.
  await instance.onstop();
  assert.equal(tracksStopped, 1);
  assert.deepEqual(uploads, []);
  assert.deepEqual(combined, []);
  assert.equal(btn.disabled, false);
  assert.equal(element('feedbackBox').className, 'notice err');
  assert.match(element('feedbackBox').textContent, /25 MiB.*bản ghi ngắn hơn/);

  await btn.onclick();
  instance.ondataavailable({ data: { size: limit / 2 } });
  await btn.onclick();
  instance.ondataavailable({ data: { size: limit / 2 } });
  await instance.onstop();
  assert.deepEqual(combined, [limit]);
  assert.deepEqual(uploads, [{ path: '/api/voice/transcribe', size: limit, tracksStopped: 2 }]);
  assert.equal(btn.disabled, false);
  assert.match(element('feedbackBox').textContent, /mock transcript/);
});

test('page exit between stop and final audio discards the late chunk without uploading', async () => {
  let instance;
  let sends = 0;
  const { element, events } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    MediaRecorder: class {
      constructor() { this.state = 'inactive'; instance = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    },
    fetch: async () => { sends++; throw Error('must not send'); },
  });
  const btn = element('webMicBtn');
  await btn.onclick();
  await btn.onclick();
  events.pagehide();
  instance.ondataavailable({ data: new Blob(['late data']) });
  await instance.onstop();
  assert.equal(sends, 0);
  assert.equal(btn.disabled, false);
});

test('leaving page aborts pending transcription and ignores its late result', async () => {
  let instance;
  let signal;
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { element, events } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    MediaRecorder: class {
      constructor() { this.state = 'inactive'; instance = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.finished = this.onstop(); }
    },
    fetch: async (_path, req) => { signal = req.signal; return pending; },
  });
  const btn = element('webMicBtn');
  await btn.onclick();
  instance.ondataavailable({ data: new Blob(['sample']) });
  await btn.onclick();
  assert.equal(signal.aborted, false);
  events.pagehide();
  assert.equal(signal.aborted, true);
  finish({ ok: true, json: async () => ({ text: 'stale' }) });
  await instance.finished;
  assert.equal(btn.disabled, false);
  assert.doesNotMatch(element('feedbackBox').textContent, /stale/);
});

test('settings cannot submit placeholder preferences before the first complete snapshot', async () => {
  const controls = ['hotkeyPreset', 'voiceMode', 'hotkeyEnabled', 'voiceAutoEnter', 'provider',
    'sttLanguage', 'openaiBaseUrl', 'openaiApiKey', 'openaiVisionModel', 'codexCliModel',
    'saveSettingsBtn'];
  const stored = {
    ok: true, hotkeyPreset: 'Alt+Q', hotkeyEnabled: false, voiceMode: 'ask', voiceAutoEnter: true,
    provider: { ready: true, resolved: 'codex-cli', hasCodexCli: true, configured: 'codex-cli',
      sttLanguage: 'en', openaiBaseUrl: 'https://example.invalid/v1', maskedApiKey: '',
      openaiVisionModel: 'saved-vision', codexCliModel: 'saved-cli' },
    stats: { totalCount: 3, recentItems: [] },
  };
  const requests = [];
  let stream;
  const { element } = mount(html, {
    EventSource: class { static CLOSED = 2; constructor() { stream = this; this.readyState = 0; } },
    fetch: async (path, options) => {
      assert.equal(path, '/api/settings');
      const submitted = JSON.parse(options.body);
      requests.push(submitted);
      // Emulate only the relevant persisted preferences. No connection or API key.
      stored.provider.configured = submitted.provider ?? stored.provider.configured;
      stored.provider.sttLanguage = submitted.sttLanguage ?? stored.provider.sttLanguage;
      stored.provider.openaiVisionModel = submitted.openaiVisionModel ?? stored.provider.openaiVisionModel;
      stored.hotkeyPreset = submitted.hotkeyPreset ?? stored.hotkeyPreset;
      return { ok: true, json: async () => structuredClone(stored) };
    },
  });
  const save = element('saveSettingsBtn');
  const model = element('openaiVisionModel');
  const quick = element('hotkeyPreset');
  element('provider').value = 'auto'; // Native select defaults in the original markup.
  element('sttLanguage').value = 'vi';
  await save.onclick();
  await quick.onchange({ target: { value: 'F9' } });
  assert.deepEqual(requests, []);
  assert.equal(stored.provider.configured, 'codex-cli');
  assert.equal(stored.provider.sttLanguage, 'en');
  assert.equal(stored.hotkeyPreset, 'Alt+Q');
  for (const id of controls) {
    const tag = html.match(new RegExp('<(?:button|input|select)[^>]* id="' + id + '"[^>]*>'))?.[0];
    assert.match(tag, /\sdisabled(?=\s|>)/);
    element(id).disabled = true; // Mirror the initial native disabled attribute in this DOM mock.
  }

  stream.onmessage({ data: JSON.stringify({ ...stored, provider: { ready: true } }) });
  model.events.input(); // A synthetic input event must not mark initial controls dirty.
  await save.onclick();
  assert.deepEqual(requests, []);

  stream.onmessage({ data: JSON.stringify(stored) });
  assert.equal(element('provider').value, 'codex-cli');
  assert.equal(element('sttLanguage').value, 'en');
  assert.equal(model.value, 'saved-vision');
  for (const id of controls) {
    assert.equal(element(id).disabled, id === 'voiceAutoEnter'); // Preserve the mode-based exception.
  }
  assert.equal(element('settingsLoadHint').hidden, true);

  stream.onerror(); // After initialization, a transient stale state must not disable editing.
  assert.match(element('connectionStatus').textContent, /dữ liệu cũ/);
  assert.equal(save.disabled, false);
  model.value = 'new-vision';
  model.events.input();
  await save.onclick();
  assert.deepEqual(requests.map(({ provider, sttLanguage, openaiVisionModel }) =>
    ({ provider, sttLanguage, openaiVisionModel })),
  [{ provider: 'codex-cli', sttLanguage: 'en', openaiVisionModel: 'new-vision' }]);
  await quick.onchange({ target: { value: 'F9' } });
  assert.deepEqual(requests[1], { hotkeyPreset: 'F9' });
  stream.onmessage({ data: JSON.stringify({ ...stored, voiceMode: 'paste' }) });
  assert.equal(element('voiceAutoEnter').disabled, false);
});

function mockQuickPreferences() {
  const requests = [];
  const ui = mount(html, { fetch: (path, options) => {
    assert.equal(path, '/api/settings');
    return new Promise(resolve => {
      requests.push({ patch: JSON.parse(options.body), resolve });
    });
  } });
  ui.render(fixture);
  return {
    ...ui,
    requests,
    change(id, value) {
      const field = ui.element(id);
      field.value = value;
      return field.onchange({ target: field });
    },
    success(i, state) {
      requests[i].resolve({ ok: true, json: async () => ({ ...fixture, ...state }) });
    },
    failure(i) {
      requests[i].resolve({ ok: false, status: 500, json: async () => ({ error: 'Could not save settings' }) });
    },
  };
}

for (const result of ['success', 'error']) {
  test('superseded quick preference ' + result + ' cannot replace the newer choice or notice', async () => {
    const t = mockQuickPreferences();
    const older = t.change('hotkeyPreset', 'Alt+Q');
    const newer = t.change('hotkeyPreset', 'Alt+Backquote');
    assert.deepEqual(t.requests.map(r => r.patch), [{ hotkeyPreset: 'Alt+Q' }, { hotkeyPreset: 'Alt+Backquote' }]);

    t.success(1, { hotkeyPreset: 'Alt+Backquote' });
    await newer;
    if (result === 'success') t.success(0, { hotkeyPreset: 'Alt+Q' });
    else t.failure(0);
    await older;
    assert.equal(t.element('hotkeyPreset').value, 'Alt+Backquote');
    assert.match(t.element('feedbackBox').textContent, /Alt\+Backquote/);
    assert.equal(t.element('feedbackBox').className, 'notice');
  });
}

test('an unrelated quick preference reply only updates its own fields', async () => {
  const t = mockQuickPreferences();
  const mode = t.change('voiceMode', 'paste');
  const hotkey = t.change('hotkeyPreset', 'Alt+Q');
  t.success(1, { hotkeyPreset: 'Alt+Q', voiceMode: 'paste' });
  await hotkey;
  t.success(0, { hotkeyPreset: 'F9', voiceMode: 'paste' });
  await mode;
  assert.equal(t.element('hotkeyPreset').value, 'Alt+Q');
  assert.equal(t.element('voiceMode').value, 'paste');
  assert.equal(t.element('voiceAutoEnter').disabled, false);
});

test('a current quick preference error remains visible even after an unrelated edit succeeds', async () => {
  const t = mockQuickPreferences();
  const mode = t.change('voiceMode', 'paste');
  const hotkey = t.change('hotkeyPreset', 'Alt+Q');
  t.success(1, { hotkeyPreset: 'Alt+Q', voiceMode: 'agent' });
  await hotkey;
  t.failure(0);
  await mode;
  assert.equal(t.element('hotkeyPreset').value, 'Alt+Q');
  assert.equal(t.element('voiceMode').value, 'paste'); // Unconfirmed, not speculatively reverted.
  assert.equal(t.element('feedbackBox').className, 'notice err');
  assert.match(t.element('feedbackBox').textContent, /Could not save settings/);
});

test('an earlier unrelated success cannot hide a newer quick preference error', async () => {
  const t = mockQuickPreferences();
  const mode = t.change('voiceMode', 'paste');
  const hotkey = t.change('hotkeyPreset', 'Alt+Q');
  t.failure(1);
  await hotkey;
  t.success(0, { hotkeyPreset: 'F9', voiceMode: 'paste' });
  await mode;
  assert.equal(t.element('voiceAutoEnter').disabled, false);
  assert.equal(t.element('feedbackBox').className, 'notice err');
  assert.match(t.element('feedbackBox').textContent, /Could not save settings/);
});

test('a delayed settings response preserves edits made after submission', async () => {
  let finish;
  let requests = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const { render, element } = mount(html, {
    fetch: async () => { requests++; return pending; },
  });
  render(fixture);
  const btn = element('saveSettingsBtn');
  const field = element('openaiVisionModel');
  field.value = 'first';
  field.events.input();
  const sent = btn.onclick();
  await btn.onclick();
  assert.equal(requests, 1);
  field.value = 'second';
  field.events.input();
  finish({ ok: true, json: async () => ({ ...fixture, ok: true,
    provider: { ...fixture.provider, openaiVisionModel: 'first' } }) });
  await sent;
  assert.equal(field.value, 'second');
  assert.match(element('feedbackBox').textContent, /chưa lưu/);
  render(fixture);
  assert.equal(field.value, 'second');
  assert.equal(btn.disabled, false);
});

for (const outcome of ['success', 'failure']) {
  test('clear history ignores repeat clicks while pending and re-enables after ' + outcome, async () => {
    const calls = [];
    const { element, render } = mount(html, {
      fetch: (path, req) => {
        assert.equal(path, '/api/session/clear');
        assert.equal(req.method, 'POST');
        return new Promise((resolve, reject) => { calls.push({ resolve, reject }); });
      },
    });
    const button = element('clearSessionBtn');
    const clearResponse = () => ({
      ok: true,
      json: async () => ({ ok: true, stats: { recentItems: [] } }),
    });
    render(fixture);

    const first = button.onclick();
    const repeated = button.onclick();
    assert.equal(calls.length, 1);
    assert.equal(button.disabled, true);
    await repeated;

    if (outcome === 'success') calls[0].resolve(clearResponse());
    else calls[0].reject(new Error('mock connection failure'));
    await first;
    assert.equal(button.disabled, false);
    const alert = element('feedbackBox');
    if (outcome === 'success') {
      assert.match(alert.textContent, /Đã xóa/);
      assert.equal(element('turnList').children.length, 0);
    } else {
      assert.equal(alert.className, 'notice err');
      assert.match(alert.textContent, /mock connection failure/);
      assert.equal(element('turnList').children.length, 1);
    }

    const update = structuredClone(fixture);
    update.stats.recentItems[0].text = 'new item after first clear request';
    render(update);
    assert.match(element('turnList').children[0].children[1].textContent, /new item/);
    assert.equal(calls.length, 1); // No duplicate left to clear the newer item.

    const intentional = button.onclick();
    assert.equal(button.disabled, true);
    assert.equal(calls.length, 2);
    calls[1].resolve(clearResponse());
    await intentional;
    assert.equal(button.disabled, false);
    assert.equal(element('turnList').children.length, 0);
  });
}

test('malformed or unconfirmed HTTP 200 keeps the unsaved form and shows an error', async () => {
  for (const json of [async () => { throw Error('truncated'); }, async () => ({})]) {
    const { render, element } = mount(html, { fetch: async () => ({ ok: true, json }) });
    render({ ...fixture, stats: { ...fixture.stats, totalCount: 4 } });
    const field = element('openaiVisionModel');
    field.value = 'unsaved';
    field.events.input();
    await element('saveSettingsBtn').onclick();
    assert.equal(field.value, 'unsaved');
    assert.equal(element('kpiCount').textContent, '4');
    assert.match(element('feedbackBox').className, /err/);
    assert.doesNotMatch(element('feedbackBox').textContent, /thành công/);
  }
});

test('unexpected microphone track ending resets the UI and does not send audio', async () => {
  let instance;
  let ended;
  let sends = 0;
  let stopped = 0;
  let sessions = 0;
  const { element } = mount(html, {
    navigator: { mediaDevices: { getUserMedia: async () => ({
      getTracks: () => [{
        addEventListener(_name, fn) { ended = fn; },
        stop() { stopped++; },
      }],
    }) } },
    MediaRecorder: class {
      constructor() { this.state = 'inactive'; instance = this; sessions++; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.finished = this.onstop(); }
    },
    fetch: async () => { sends++; throw Error('must not send'); },
  });
  const btn = element('webMicBtn');
  await btn.onclick();
  const stale = ended;
  ended();
  await instance.finished;
  assert.equal(sends, 0);
  assert.equal(stopped, 1);
  assert.equal(btn.disabled, false);
  assert.match(element('feedbackBox').textContent, /Mic đã ngắt/);
  await btn.onclick();
  stale();
  assert.equal(sessions, 2);
  assert.equal(instance.state, 'recording');
});

function mockStatusStream() {
  const streams = [];
  const timers = new Map();
  let nextId = 0;
  class EventSource {
    static CLOSED = 2;
    constructor() { this.readyState = 0; streams.push(this); }
    close() { this.readyState = 2; this.closed = true; }
  }
  const ui = mount(html, {
    EventSource,
    setTimeout(fn, delay) { timers.set(++nextId, { fn, delay }); return nextId; },
    clearTimeout(id) { timers.delete(id); },
  });
  const run = () => {
    const [id, step] = timers.entries().next().value;
    timers.delete(id);
    step.fn();
    return step.delay;
  };
  return { ...ui, run, streams, timers };
}

const snapshot = (totalCount, overrides = {}) => JSON.stringify({
  ...fixture, ok: true, stats: { ...fixture.stats, totalCount }, ...overrides,
});

test('only a valid snapshot makes the status live, including after browser retries', () => {
  const header = html.match(/<header>[\s\S]*?<\/header>/)[0];
  const region = header.match(/<span [^>]*id="connectionStatus"[^>]*>/)[0];
  assert.match(region, /role="status"/);
  assert.match(region, /aria-live="polite"/);
  assert.match(region, /aria-atomic="true"/);
  const { streams, timers, element, counts } = mockStatusStream();
  const source = streams[0];
  const status = element('connectionStatus');
  assert.equal(status.textContent, 'Đang kết nối…');
  source.onopen?.();
  for (const data of ['{', 'null', '[]', '{}', '{"ok":true}', snapshot(1, { ok: false })]) {
    source.onmessage({ data });
    assert.equal(status.textContent, 'Đang kết nối…');
    assert.equal(element('kpiCount').textContent, '');
  }
  source.onmessage({ data: snapshot(3) });
  assert.equal(status.textContent, 'Đang cập nhật trực tiếp');
  const row = element('turnList').children[0];
  const writes = counts.writes;
  source.onmessage({ data: snapshot(3) });
  assert.equal(counts.writes, writes);
  source.onerror(); // CONNECTING: the browser retries on this same source
  assert.equal(timers.size, 0);
  assert.match(status.textContent, /Đang thử kết nối lại.*dữ liệu cũ/i);
  source.onopen?.();
  source.onmessage({ data: snapshot(9, { stats: { totalCount: 9, recentItems: [null] } }) });
  assert.match(status.textContent, /Đang thử kết nối lại.*dữ liệu cũ/i);
  assert.equal(element('kpiCount').textContent, '3');
  assert.equal(element('turnList').children[0], row);
  source.onmessage({ data: snapshot(4, { provider: { ready: false } }) });
  assert.equal(status.textContent, 'Đang cập nhật trực tiếp');
  assert.equal(element('kpiCount').textContent, '4');
  source.onmessage({ data: '{' });
  assert.match(status.textContent, /dữ liệu cũ/);
  assert.equal(element('kpiCount').textContent, '4');
  source.onmessage({ data: snapshot(5) });
  assert.equal(status.textContent, 'Đang cập nhật trực tiếp');
});

test('a status-only snapshot after initialization cannot replace displayed preferences', () => {
  const { streams, element } = mockStatusStream();
  const source = streams[0];
  const existing = {
    ...fixture, hotkeyPreset: 'Alt+Q', voiceMode: 'paste', hotkeyEnabled: false, voiceAutoEnter: true,
    provider: { ...fixture.provider, configured: 'codex-cli', sttLanguage: 'en', openaiVisionModel: 'saved-model' },
  };
  source.onmessage({ data: JSON.stringify(existing) });
  assert.equal(element('hotkeyPreset').value, 'Alt+Q');
  assert.equal(element('provider').value, 'codex-cli');
  assert.equal(element('sttLanguage').value, 'en');
  assert.equal(element('openaiVisionModel').value, 'saved-model');
  assert.equal(element('voiceAutoEnter').disabled, false);
  assert.equal(element('settingsLoadHint').hidden, true);

  source.onmessage({ data: JSON.stringify({ ok: true, provider: { ready: false },
    stats: { totalCount: 8, recentItems: [] } }) });
  assert.equal(element('kpiCount').textContent, '8');
  assert.equal(element('connectionStatus').textContent, 'Đang cập nhật trực tiếp');
  assert.equal(element('hotkeyPreset').value, 'Alt+Q');
  assert.equal(element('provider').value, 'codex-cli');
  assert.equal(element('sttLanguage').value, 'en');
  assert.equal(element('openaiVisionModel').value, 'saved-model');
  assert.equal(element('voiceAutoEnter').disabled, false);
  assert.equal(element('saveSettingsBtn').disabled, false);
  assert.equal(element('settingsLoadHint').hidden, true);

  source.onmessage({ data: JSON.stringify({ ...existing, voiceMode: 'ask', hotkeyPreset: 'Alt+Backquote',
    stats: { totalCount: 9, recentItems: [] },
    provider: { ...existing.provider, openaiVisionModel: 'new-model' } }) });
  assert.equal(element('hotkeyPreset').value, 'Alt+Backquote');
  assert.equal(element('openaiVisionModel').value, 'new-model');
  assert.equal(element('voiceAutoEnter').disabled, true);
});

test('status stream retries only terminal errors, and stops after its retry budget', () => {
  const { streams, timers, run, element } = mockStatusStream();
  const status = element('connectionStatus');
  streams[0].onmessage({ data: snapshot(7) });
  streams[0].onerror();
  assert.equal(timers.size, 0);
  for (const delay of [1000, 2000, 4000, 8000, 15000]) {
    const active = streams.at(-1);
    active.readyState = 2;
    active.onerror();
    active.onerror(); // no duplicate timer for the same closed stream
    assert.equal(timers.size, 1);
    assert.equal(run(), delay);
    assert.match(status.textContent, /Đang thử kết nối lại.*dữ liệu cũ/i);
  }
  streams.at(-1).readyState = 2;
  streams.at(-1).onerror();
  assert.equal(timers.size, 0);
  assert.equal(streams.length, 6);
  streams.at(-1).onmessage({ data: snapshot(999) });
  assert.match(status.textContent, /Không thể kết nối.*dữ liệu cũ/i);
  assert.equal(element('kpiCount').textContent, '7');
});

test('manual status retry starts one finite attempt, preserving an unsaved draft', () => {
  const { streams, timers, run, element } = mockStatusStream();
  const status = element('connectionStatus');
  const retry = element('retryStatusBtn');
  retry.hidden = true; // Mirror the native hidden attribute in this DOM mock.
  retry.onclick?.();
  assert.equal(streams.length, 1);
  streams[0].onmessage({ data: snapshot(7) });
  const draft = element('openaiVisionModel');
  draft.value = 'unsaved model edit';
  draft.events.input();

  const terminal = () => {
    const stream = streams.at(-1);
    stream.readyState = 2;
    stream.onerror();
  };
  const delays = [1000, 2000, 4000, 8000, 15000];
  for (const delay of delays) {
    terminal();
    assert.equal(run(), delay);
  }
  terminal();
  assert.equal(streams.length, 6);
  assert.equal(timers.size, 0);
  assert.equal(retry.hidden, false);
  const markup = html.match(/<button[^>]*id="retryStatusBtn"[^>]*>/)?.[0];
  assert.match(markup, /type="button"/);
  assert.match(markup, /\shidden(?=\s|>)/);
  assert.match(markup, /aria-describedby="connectionStatus"/);
  assert.doesNotMatch(markup, /\sdisabled(?=\s|>)/);
  assert.equal(retry.getAttribute('aria-disabled'), 'false');
  assert.match(status.textContent, /Không thể kết nối.*dữ liệu cũ/);

  retry.onclick();
  retry.onclick();
  assert.equal(streams.length, 7);
  assert.equal(timers.size, 0);
  assert.equal(retry.hidden, false);
  assert.equal(retry.disabled, false);
  assert.equal(retry.getAttribute('aria-disabled'), 'true');
  assert.match(status.textContent, /Đang kết nối.*dữ liệu cũ/);
  streams.at(-1).onmessage({ data: '{' });
  assert.match(status.textContent, /Đang kết nối.*dữ liệu cũ/);
  assert.equal(element('kpiCount').textContent, '7');
  assert.equal(draft.value, 'unsaved model edit');

  for (const delay of delays) {
    terminal();
    retry.onclick(); // No second stream or timer while automatic retry is pending.
    assert.equal(timers.size, 1);
    assert.equal(run(), delay);
  }
  terminal();
  assert.equal(streams.length, 12);
  assert.equal(timers.size, 0);
  assert.equal(retry.getAttribute('aria-disabled'), 'false');

  retry.onclick();
  assert.equal(streams.length, 13);
  streams.at(-1).onmessage({ data: snapshot(8, { provider: { ...fixture.provider, openaiVisionModel: 'server model' } }) });
  assert.equal(status.textContent, 'Đang cập nhật trực tiếp');
  assert.equal(draft.value, 'unsaved model edit');
  assert.equal(element('kpiCount').textContent, '8');
  assert.equal(retry.hidden, false);
  assert.equal(retry.disabled, false);
  assert.equal(retry.getAttribute('aria-disabled'), 'true');
  retry.onclick();
  assert.equal(streams.length, 13);
  assert.equal(timers.size, 0);
});

test('connections without a usable snapshot do not reset the status retry budget', () => {
  const { streams, timers, run, element } = mockStatusStream();
  streams[0].onmessage({ data: snapshot(7, { hotkeyPreset: 'Alt+Q' }) });
  for (const delay of [1000, 2000, 4000, 8000, 15000]) {
    const active = streams.at(-1);
    active.readyState = 2;
    active.onerror();
    assert.equal(run(), delay);
    const retry = streams.at(-1);
    retry.onopen?.();
    retry.onmessage({ data: snapshot(999, { hotkeyPreset: 123 }) });
    assert.equal(element('kpiCount').textContent, '7');
    assert.equal(element('hotkeyPreset').value, 'Alt+Q');
  }
  const final = streams.at(-1);
  final.readyState = 2;
  final.onerror();
  assert.equal(timers.size, 0);
  assert.match(element('connectionStatus').textContent, /Không thể kết nối.*dữ liệu cũ/i);
});

test('status stream resets delay on reconnect and clears stale work on pagehide', () => {
  const { streams, timers, run, events, element } = mockStatusStream();
  const first = streams[0];
  first.readyState = 2;
  first.onerror();
  assert.equal(run(), 1000);
  const current = streams.at(-1);
  current.onopen?.();
  const status = element('connectionStatus');
  first.onmessage({ data: snapshot(999) });
  assert.match(status.textContent, /Đang thử kết nối lại/);
  current.onmessage({ data: snapshot(2) });
  first.onerror();
  assert.equal(status.textContent, 'Đang cập nhật trực tiếp');
  assert.equal(element('kpiCount').textContent, '2');
  current.readyState = 2;
  current.onerror();
  assert.equal([...timers.values()][0].delay, 1000);
  events.pagehide();
  assert.equal(timers.size, 0);
  events.pageshow({ persisted: true });
  assert.equal(streams.length, 3);
  assert.match(status.textContent, /Đang kết nối.*dữ liệu cũ/i);
  streams.at(-1).onmessage({ data: snapshot(5) });
  assert.equal(status.textContent, 'Đang cập nhật trực tiếp');
  events.pagehide();
  assert.equal(streams.at(-1).closed, true);
});

if (process.env.PANEL_BENCH_BASELINE_HTML) {
  test('synthetic control-panel work comparison', () => {
    const oldHtml = readFileSync(process.env.PANEL_BENCH_BASELINE_HTML, 'utf8');
    const burst = Array.from({ length: 100 }, (_, i) => ({
      ...fixture,
      stats: {
        totalCount: i,
        recentItems: Array.from({ length: 10 }, (_, row) => ({
          ...fixture.stats.recentItems[0], text: 'Sample ' + row,
        })),
      },
    }));
    function getCounts(source) {
      const m = mount(source);
      for (const event of burst) m.render(event);
      assert.equal(m.element('kpiCount').textContent, '99');
      assert.equal(m.element('turnList').children.length, 10);
      return m.counts;
    }
    const before = getCounts(oldHtml);
    const after = getCounts(html);
    console.log(JSON.stringify({ events: burst.length, historyRows: 10, before, after }));
    assert.ok(after.created < before.created);
    assert.ok(after.writes < before.writes);
  });
}


if (process.env.PANEL_BENCH_CHURN_BASELINE_HTML) {
  test('synthetic rolling history keeps old nodes without changing values or order', () => {
    const oldHtml = readFileSync(process.env.PANEL_BENCH_CHURN_BASELINE_HTML, 'utf8');
    const exercise = source => {
      const ui = mount(source);
      let recentItems = [];
      for (let i = 0; i < 100; i++) {
        recentItems = [{ ...fixture.stats.recentItems[0], text: 'turn ' + i }, ...recentItems].slice(0, 12);
        ui.render({ ...fixture, stats: { recentItems, totalCount: i + 1 } });
        assert.deepEqual(
          ui.element('turnList').children.map(row => row.children[1].textContent),
          recentItems.map(row => 'Người dùng: ' + row.text),
        );
      }
      return ui.counts;
    };
    const before = exercise(oldHtml);
    const after = exercise(html);
    console.log(JSON.stringify({ rollingEvents: 100, maxRows: 12, before, after }));
    assert.ok(after.created < before.created);
  });
}
