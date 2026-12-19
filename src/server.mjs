import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const DATA_DIR = process.env.SKYDIVE_DATA_DIR ? resolve(process.env.SKYDIVE_DATA_DIR) : join(ROOT_DIR, 'data');
const PUBLIC_INDEX = join(ROOT_DIR, 'public', 'index.html');
const SETTINGS_PATH = join(DATA_DIR, 'settings.local.json');
const PID_PATH = join(DATA_DIR, 'server.pid');

mkdirSync(DATA_DIR, { recursive: true });

function loadDotEnv(envFile) {
  if (!existsSync(envFile)) return;
  try {
    const lines = readFileSync(envFile, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {}
}

loadDotEnv(join(ROOT_DIR, '.env'));

const PORT = Math.max(1024, Math.min(65535, Number.parseInt(process.env.PORT || '17890', 10) || 17890));
// The panel serves its per-process control token to the browser. Never expose it on LAN.
const HOST = '127.0.0.1';
if (process.env.HOST && !['127.0.0.1', 'localhost'].includes(process.env.HOST.trim().toLowerCase())) {
  throw new Error('HOST must be 127.0.0.1 or localhost. The control panel is local-only.');
}
const CONTROL_HOSTS = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);
const MAX_EVENT_CLIENTS = 16;
const APP_VERSION = '1.2.0';
const INSTANCE_ID = randomBytes(8).toString('hex');
const CONTROL_TOKEN = randomBytes(24).toString('base64url');

let panelHtml;
function getPanelHtml() {
  panelHtml ??= Buffer.from(readFileSync(PUBLIC_INDEX, 'utf8')
    .replaceAll('__SKYDIVE_TOKEN__', CONTROL_TOKEN)
    .replaceAll('__SKYDIVE_VERSION__', APP_VERSION), 'utf8');
  return panelHtml;
}

const VALID_PROVIDERS = new Set(['auto', 'openai-api', 'codex-cli']);
const VALID_HOTKEYS = new Set(['F9', 'Ctrl+Shift+Space', 'Alt+Q', 'Alt+Backquote']);
const VALID_MODES = new Set(['agent', 'paste', 'ask']);
const VALID_ACTION_KINDS = new Set([
  'click',
  'click_id',
  'right_click',
  'double_click',
  'move',
  'drag',
  'scroll',
  'type',
  'type_enter',
  'key',
  'open',
  'wait',
]);

const DEFAULT_SETTINGS = {
  provider: VALID_PROVIDERS.has(process.env.SKYDIVE_PROVIDER) ? process.env.SKYDIVE_PROVIDER : 'auto',
  openaiBaseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').trim(),
  openaiApiKey: (process.env.OPENAI_API_KEY || '').trim(),
  openaiVisionModel: (process.env.OPENAI_VISION_MODEL || 'gpt-4.1-mini').trim(),
  openaiSttModel: (process.env.OPENAI_STT_MODEL || 'gpt-4o-mini-transcribe').trim(),
  codexCliModel: (process.env.CODEX_CLI_MODEL || 'gpt-5-codex').trim(),
  sttLanguage: (process.env.STT_LANGUAGE || 'vi').trim() || 'vi',
  hotkeyEnabled: true,
  hotkeyPreset: 'F9',
  voiceMode: 'agent',
  voiceAutoEnter: false,
};

function loadSettings() {
  const merged = { ...DEFAULT_SETTINGS };
  if (existsSync(SETTINGS_PATH)) {
    try {
      const saved = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      if (saved && typeof saved === 'object') {
        if (VALID_PROVIDERS.has(saved.provider)) merged.provider = saved.provider;
        if (typeof saved.openaiBaseUrl === 'string' && saved.openaiBaseUrl.trim()) merged.openaiBaseUrl = saved.openaiBaseUrl.trim();
        if (typeof saved.openaiApiKey === 'string' && saved.openaiApiKey.trim()) merged.openaiApiKey = saved.openaiApiKey.trim();
        if (typeof saved.openaiVisionModel === 'string' && saved.openaiVisionModel.trim()) merged.openaiVisionModel = saved.openaiVisionModel.trim();
        if (typeof saved.openaiSttModel === 'string' && saved.openaiSttModel.trim()) merged.openaiSttModel = saved.openaiSttModel.trim();
        if (typeof saved.codexCliModel === 'string' && saved.codexCliModel.trim()) merged.codexCliModel = saved.codexCliModel.trim();
        if (typeof saved.sttLanguage === 'string' && saved.sttLanguage.trim()) merged.sttLanguage = saved.sttLanguage.trim();
        if (typeof saved.hotkeyEnabled === 'boolean') merged.hotkeyEnabled = saved.hotkeyEnabled;
        if (VALID_HOTKEYS.has(saved.hotkeyPreset)) merged.hotkeyPreset = saved.hotkeyPreset;
        if (VALID_MODES.has(saved.voiceMode)) merged.voiceMode = saved.voiceMode;
        if (typeof saved.voiceAutoEnter === 'boolean') merged.voiceAutoEnter = saved.voiceAutoEnter;
      }
    } catch {}
  }
  return merged;
}

let settings = loadSettings();

function saveSettings(next) {
  const temporary = `${SETTINGS_PATH}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(next, null, 2), {
      encoding: 'utf8', mode: 0o600, flag: 'wx',
    });
    renameSync(temporary, SETTINGS_PATH);
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
}

function readCodexCliAuth() {
  const codexHome = process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(homedir(), '.codex');
  const authFile = join(codexHome, 'auth.json');
  if (!existsSync(authFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(authFile, 'utf8'));
    const accessToken = String(raw?.tokens?.access_token || raw?.access_token || '').trim();
    const accountId = String(raw?.tokens?.account_id || raw?.account_id || '').trim() || null;
    if (!accessToken) return null;
    return { accessToken, accountId };
  } catch {
    return null;
  }
}

function resolveActiveProvider() {
  const hasApiKey = Boolean(settings.openaiApiKey && settings.openaiApiKey.length > 4);
  const cliAuth = readCodexCliAuth();
  const hasCodexCli = Boolean(cliAuth?.accessToken);

  let active = settings.provider;
  if (active === 'auto') {
    active = hasApiKey ? 'openai-api' : hasCodexCli ? 'codex-cli' : 'unconfigured';
  } else if (active === 'openai-api' && !hasApiKey) {
    active = 'unconfigured';
  } else if (active === 'codex-cli' && !hasCodexCli) {
    active = 'unconfigured';
  }

  return {
    configuredProvider: settings.provider,
    resolvedProvider: active,
    ready: active === 'openai-api' || active === 'codex-cli',
    hasApiKey,
    hasCodexCli,
    cliAuth,
  };
}

function maskApiKey(k) {
  if (!k || k.length < 8) return k ? '****' : '';
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

const runtimeStats = {
  totalCount: 0,
  totalAudioSec: 0,
  speculativeHits: 0,
  fastPathHits: 0,
  earlyStreamActions: 0,
  continuousSteps: 0,
  lastItem: null,
  recentItems: [],
  sessionTurns: [],
};

let historyGeneration = 0;
const sseClients = new Set();

function buildStatusPayload() {
  const prov = resolveActiveProvider();
  const now = Date.now();
  runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => now - (t.atMs || 0) <= 20 * 60_000).slice(-8);
  return {
    ok: true,
    version: APP_VERSION,
    instance: INSTANCE_ID,
    port: PORT,
    capabilities: {
      dynamicWindowStt: true,
      uiaSetOfMark: true,
      multiMonitorFocusCrop: true,
      adaptiveScreenSettle: true,
      postActionVerification: true,
      speculativeEarlyStt: true,
      expandedFastRouter: true,
      streamingFirstAction: true,
      continuousAutopilot: true,
      voiceBargeIn: true,
    },
    provider: {
      configured: prov.configuredProvider,
      resolved: prov.resolvedProvider,
      ready: prov.ready,
      hasApiKey: prov.hasApiKey,
      maskedApiKey: maskApiKey(settings.openaiApiKey),
      hasCodexCli: prov.hasCodexCli,
      openaiBaseUrl: settings.openaiBaseUrl,
      openaiVisionModel: settings.openaiVisionModel,
      openaiSttModel: settings.openaiSttModel,
      codexCliModel: settings.codexCliModel,
      sttLanguage: settings.sttLanguage,
    },
    hotkeyEnabled: settings.hotkeyEnabled,
    hotkeyPreset: settings.hotkeyPreset,
    voiceMode: settings.voiceMode,
    voiceAutoEnter: settings.voiceAutoEnter,
    stats: {
      totalCount: runtimeStats.totalCount,
      totalAudioSec: runtimeStats.totalAudioSec,
      speculativeHits: runtimeStats.speculativeHits,
      fastPathHits: runtimeStats.fastPathHits,
      earlyStreamActions: runtimeStats.earlyStreamActions,
      continuousSteps: runtimeStats.continuousSteps,
      lastItem: runtimeStats.lastItem,
      recentItems: runtimeStats.recentItems,
      sessionTurns: runtimeStats.sessionTurns,
    },
  };
}

function broadcastStatus(encodedStatus) {
  if (sseClients.size === 0) return;
  const msg = `data: ${encodedStatus ?? JSON.stringify(buildStatusPayload())}\n\n`;
  for (const res of sseClients) {
    if (res.destroyed || res.writableEnded) {
      sseClients.delete(res);
      continue;
    }
    // Don't queue repeated status snapshots behind a stalled client.
    try {
      if (res.write(msg)) continue;
    } catch {}
    sseClients.delete(res);
    res.destroy();
  }
}

function sendJson(res, status, obj) {
  sendJsonText(res, status, JSON.stringify(obj));
}

function sendJsonText(res, status, json) {
  const buf = Buffer.from(json, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function verifyToken(req) {
  const tok = String(req.headers['x-skydive-token'] || '').trim();
  return tok.length > 0 && tok === CONTROL_TOKEN;
}

async function readBodyBuffer(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const STT_VI_PROMPT =
  'Ra lệnh điều khiển máy tính Windows bằng tiếng Việt: mở Gmail, mở YouTube, Facebook, Zalo, Messenger, Discord, GitHub, ChatGPT, Google, Shopee, TikTok, Chrome, Edge, VS Code, Notepad, Terminal, Task Manager, File Explorer, bấm vào, cuộn xuống, cuộn lên, đóng tab, mở tab mới, tìm kiếm, soạn thư, phát bài đầu tiên, cho tao, giúp tao.';

export function decodeWindowContextHeader(req) {
  const b64 = String(req.headers['x-window-context-b64'] || '').trim();
  if (!b64 || b64.length > 2400) return '';
  try {
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    return decoded
      .replace(/[\u0000-\u001F\u007F]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 420);
  } catch {
    return '';
  }
}

export function buildDynamicSttPrompt(lang = 'vi', windowContext = '') {
  const isVi = String(lang || 'vi').toLowerCase().startsWith('vi');
  const base = isVi
    ? STT_VI_PROMPT
    : 'Voice commands controlling a Windows desktop PC: open browser tabs, click UI buttons, search YouTube, Gmail, GitHub, VS Code, scroll, switch tabs.';
  if (!windowContext) return base;
  return isVi
    ? `${base} Các cửa sổ và tiêu đề đang hiển thị trên màn hình: ${windowContext}.`
    : `${base} Active windows and tabs currently on screen: ${windowContext}.`;
}

export function normalizeTranscriptText(rawText, lang = 'vi') {
  let text = String(rawText || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (
    lower.includes('ra lệnh điều khiển máy tính windows bằng tiếng việt') ||
    lower.includes('các cửa sổ và tiêu đề đang hiển thị trên màn hình') ||
    /^(?:hãy\s+subscribe|đăng\s+ký\s+kênh|cảm\s+ơn\s+các\s+bạn\s+đã\s+(?:xem|theo\s+dõi)|hẹn\s+gặp\s+lại\s+các\s+bạn|ghiền\s+mì\s+gõ|subtitles\s+by|amara\.org)/iu.test(text)
  ) {
    return '';
  }
  if (lang.toLowerCase().startsWith('vi')) {
    text = text
      .replace(/^(?:hello|hi|hey)\s*,\s*/iu, '')
      .replace(/\b(mở|vào|lên|vô|bật)\s*,\s+/giu, '$1 ')
      .replace(/(?:^|\s)(?:mọi\s+người\s+mang|mở\s+người\s+mang)(?=\s+(?:cho\s+tao|cháu\s+tao|giúp\s+tao|nha|nhé|đi))/giu, ' mở Gmail')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:cửa\s+mấy|cờ\s*mêu|gờ\s*mêu|gi\s*mêu|gờ\s*mail|gi\s*mail|g[\s\-]+mail|game\s+(?:cho\s+)?taylor|game\s+mail|mail)(?=\s|$|[\.,!\?])/giu, ' $1 Gmail')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:du\s*túp|diu\s*túp|iu\s*túp|y\s*túp|dư\s*túp)(?=\s|$|[\.,!\?])/giu, ' $1 YouTube')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:phây\s*búc|fây\s*búc|phây\s*bút)(?=\s|$|[\.,!\?])/giu, ' $1 Facebook')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:gít\s*hấp|gít\s*húp|git\s*hấp)(?=\s|$|[\.,!\?])/giu, ' $1 GitHub')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:sốp\s*pi|shóp\s*pi|xốp\s*pi)(?=\s|$|[\.,!\?])/giu, ' $1 Shopee')
      .replace(/\b(?:theo\s+bao|cháu\s+tao)\s+(nha|nhé|đi)\b/giu, 'cho tao $1')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return text;
}

const CODEX_CHATGPT_ORIGIN = (process.env.SKYDIVE_CODEX_ORIGIN || 'https://chatgpt.com').replace(/\/+$/, '');

async function transcribeAudioBuffer(rawBuf, blobType, fileExt, windowContext = '') {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`. Hãy mở Control Panel (:17890) để cấu hình.');
  }
  const lang = settings.sttLanguage || 'vi';
  const promptHint = buildDynamicSttPrompt(lang, windowContext);

  if (prov.resolvedProvider === 'openai-api') {
    const base = settings.openaiBaseUrl.replace(/\/+$/, '');
    const modelsToTry = [settings.openaiSttModel || 'gpt-4o-mini-transcribe'];
    if (!modelsToTry.includes('whisper-1')) modelsToTry.push('whisper-1');

    let lastErr = '';
    for (const sttModel of modelsToTry) {
      const fd = new FormData();
      fd.append('file', new Blob([rawBuf], { type: blobType }), `voice.${fileExt}`);
      fd.append('model', sttModel);
      if (lang) fd.append('language', lang);
      if (promptHint) fd.append('prompt', promptHint);

      const resp = await fetch(`${base}/audio/transcriptions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.openaiApiKey}`,
          'Accept-Language': lang.startsWith('vi') ? 'vi-VN,vi;q=0.95,en-US;q=0.6' : 'en-US,en;q=0.9',
        },
        body: fd,
        signal: AbortSignal.timeout(25_000),
      });
      const raw = await resp.text();
      if (resp.status === 200) {
        const j = JSON.parse(raw || '{}');
        return normalizeTranscriptText(j.text, lang);
      }
      lastErr = `STT HTTP ${resp.status}: ${raw.slice(0, 200)}`;
      if (resp.status !== 400 && resp.status !== 404) break;
    }
    throw new Error(lastErr || 'Lỗi gọi /audio/transcriptions');
  }

  const fd = new FormData();
  fd.append('file', new Blob([rawBuf], { type: blobType }), `voice.${fileExt}`);
  if (lang) fd.append('language', lang);
  if (promptHint) fd.append('prompt', promptHint);

  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/transcribe`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      'Accept-Language': lang.startsWith('vi') ? 'vi-VN,vi;q=0.95,en-US;q=0.6' : 'en-US,en;q=0.9',
      Originator: 'Codex Desktop',
      'User-Agent': `skydive-desktop-agent/${APP_VERSION}`,
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: fd,
    signal: AbortSignal.timeout(25_000),
  });
  const raw = await resp.text();
  if (resp.status !== 200) {
    throw new Error(`Codex CLI Transcribe HTTP ${resp.status}: ${raw.slice(0, 200)}`);
  }
  const j = JSON.parse(raw || '{}');
  return normalizeTranscriptText(j.text, lang);
}

// Actions-first JSON Schema so streaming SSE yields executable actions[0] 300-500ms before reply finishes generating!
const AGENT_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['actions', 'done', 'subgoals', 'reply'],
  properties: {
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'x', 'y', 'toX', 'toY', 'arg', 'num'],
        properties: {
          kind: {
            type: 'string',
            enum: [
              'click',
              'click_id',
              'right_click',
              'double_click',
              'move',
              'drag',
              'scroll',
              'type',
              'type_enter',
              'key',
              'open',
              'wait',
            ],
          },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          arg: { type: 'string' },
          num: { type: 'integer' },
        },
      },
    },
    done: { type: 'boolean' },
    subgoals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'done'],
        properties: {
          title: { type: 'string' },
          done: { type: 'boolean' },
        },
      },
    },
    reply: { type: 'string' },
  },
};

const AGENT_SYSTEM_PROMPT =
  'Bạn là Skydive Desktop Computer-Use Agent thời gian thực trên Windows. Nhìn khung hình màn hình trực tiếp (kèm nhãn số Set-of-Mark [#ID] từ Win32 UIAutomation và ảnh phóng đại Focus Crop) để thao tác chính xác theo giọng nói của người dùng.\n' +
  '- BẮT BUỘC trả về DUY NHẤT một JSON object hợp lệ với ĐÚNG thứ tự trường `actions` ĐẦU TIÊN để hệ thống thực thi tức thì trên luồng stream:\n' +
  '  {"actions": [{"kind": string, "x": number, "y": number, "toX": number, "toY": number, "arg": string, "num": number}], "done": boolean, "subgoals": [{"title": string, "done": boolean}], "reply": string}.\n' +
  '- Tọa độ chuẩn hóa: x từ 0 (trái) đến 1000 (phải), y từ 0 (trên) đến 1000 (dưới) trên màn hình đang chụp.\n' +
  '- ƯU TIÊN SỐ 1 — SET-OF-MARK UI AUTOMATION ([#ID]):\n' +
  '  + Khi phần tử cần bấm hoặc nhập chữ có mặt trong "Danh sách phần tử UIAutomation [#ID]", LUÔN ƯU TIÊN dùng `click_id` với `num = ID` (hoặc `type` / `type_enter` với `num = ID` của ô nhập) để bấm trúng 100% tâm pixel thật thay vì đoán tọa độ x, y.\n' +
  '  + Chỉ dùng `click(x, y)` khi mục tiêu nằm trên vùng canvas/web chưa có nhãn `#ID` phù hợp.\n' +
  '- Ý nghĩa các action (trường không dùng điền mặc định x=0, y=0, toX=0, toY=0, arg="", num=0):\n' +
  '  + click_id: bấm chuột trái chính xác vào tâm phần tử UIAutomation có mã `num` (ví dụ num=3 cho [#3]).\n' +
  '  + click / right_click / double_click / move: dùng tọa độ x, y (hoặc điền thêm num=ID nếu muốn nhắm thẳng vào [#ID]).\n' +
  '  + type / type_enter: dán chuỗi Unicode trong `arg` (type_enter tự nhấn Enter sau khi dán; nếu điền `num=ID` của ô Edit thì hệ thống tự click focus ô [#ID] trước khi dán).\n' +
  '  + drag: kéo chuột từ (x, y) tới (toX, toY).\n' +
  '  + scroll: đặt x, y tại vùng cuộn, num âm (như -6) để cuộn xuống dưới, num dương (như 6) để cuộn lên trên.\n' +
  '  + key: nhấn tổ hợp phím trong arg (ví dụ "ctrl+l", "ctrl+t", "ctrl+w", "enter", "esc", "space", "volume_up").\n' +
  '  + open: mở thẳng URL hoặc ứng dụng trong arg (ví dụ "https://www.youtube.com/", "https://mail.google.com/", "notepad.exe"). Nếu người dùng CHỈ yêu cầu mở trang/app đơn thuần, đặt `done=true` ngay; nếu người dùng yêu cầu chuỗi nhiều bước ("Mở X rồi làm Y"), đặt `done=false` và liệt kê rõ các bước trong `subgoals` để Bước 2 tiếp tục sau khi màn hình tự động chờ tải xong.\n' +
  '  + wait: chờ thêm num mili-giây.\n' +
  '- QUY TẮC MULTI-STEP, AUTOPILOT LIÊN TỤC, TỰ SỬA SAI & CHỐNG LẶP VÒNG:\n' +
  '  + Đọc kỹ phản hồi kiểm chứng sau thao tác trong Lịch sử (ví dụ `diff=0` hoặc `chưa focus ô nhập`) để đổi sang `#ID` / tọa độ đúng ở bước kế, KHÔNG lặp lại y hệt tọa độ vừa trượt.\n' +
  '  + Khi đang ở CHẾ ĐỘ AUTOPILOT TỰ HÀNH LIÊN TỤC (ví dụ tự chơi game Đấu Trường Chân Lý / TFT hoặc canh màn hình): TUYỆT ĐỐI KHÔNG tự đặt `done=true` giữa trận và KHÔNG nói rằng bạn chỉ thao tác được từng đợt. Trong pha giao tranh hoặc chờ qua vòng chưa cần bấm ngay, hãy xuất `actions=[{"kind":"wait","x":0,"y":0,"toX":0,"toY":0,"arg":"","num":3200}]` với `done=false` để hệ thống tự chờ không khóa luồng rồi chụp khung hình vòng mới chơi tiếp. Trong TFT có thể dùng phím "d" (đổi shop/roll), "f" (mua XP lên cấp), `drag` kéo trang bị/tướng lên sân, `click` mua tướng ở cửa hàng dưới màn hình.\n' +
  '  + Đọc phần "Ngữ cảnh các câu hội thoại gần nhất trong phiên" để hiểu đại từ liên tiếp ("nó", "mở chưa?", "bài đầu tiên", "đóng nó đi").\n' +
  '  + TUYỆT ĐỐI KHÔNG bấm "win+tab" hay "ctrl+alt+tab" trừ khi người dùng yêu cầu mở Task View.\n' +
  '  + Không dùng biểu tượng cảm xúc trong `reply`.';

export function extractCompletedActionsFromPartialJson(partialText) {
  if (typeof partialText !== 'string' || partialText.length < 12) return [];
  const keyMatch = /"actions"\s*:\s*\[/.exec(partialText);
  if (!keyMatch) return [];
  let i = keyMatch.index + keyMatch[0].length;
  const len = partialText.length;
  const out = [];

  while (i < len) {
    while (i < len && (partialText[i] === ' ' || partialText[i] === '\t' || partialText[i] === '\r' || partialText[i] === '\n' || partialText[i] === ',')) {
      i++;
    }
    if (i >= len || partialText[i] === ']') break;
    if (partialText[i] !== '{') break;

    const objStart = i;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let objEnd = -1;

    for (let j = objStart; j < len; j++) {
      const ch = partialText[j];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          objEnd = j + 1;
          break;
        }
      }
    }

    if (objEnd < 0) break;
    try {
      const parsedAct = JSON.parse(partialText.slice(objStart, objEnd));
      if (parsedAct && typeof parsedAct === 'object') out.push(parsedAct);
    } catch {
      break;
    }
    i = objEnd;
  }
  return out;
}

async function consumeSseLines(bodyStream, onDataPayload) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  for await (const chunk of bodyStream) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      onDataPayload(d);
    }
  }
  const rem = buffer.trim();
  if (rem.startsWith('data:')) {
    const d = rem.slice(5).trim();
    if (d && d !== '[DONE]') onDataPayload(d);
  }
}

async function runTextAsk(questionText) {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`.');
  }
  const sys = 'Trả lời trực diện, rõ ràng và súc tích bằng tiếng Việt cho câu hỏi giọng nói của người dùng (không dùng biểu tượng cảm xúc).';
  if (prov.resolvedProvider === 'openai-api') {
    const base = settings.openaiBaseUrl.replace(/\/+$/, '');
    const resp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: settings.openaiVisionModel || 'gpt-4.1-mini',
        temperature: 0.2,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: questionText },
        ],
      }),
      signal: AbortSignal.timeout(40_000),
    });
    const raw = await resp.text();
    if (resp.status !== 200) throw new Error(`API HTTP ${resp.status}: ${raw.slice(0, 200)}`);
    const j = JSON.parse(raw);
    return String(j?.choices?.[0]?.message?.content || '').trim() || null;
  }

  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/codex/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      Originator: 'Codex Desktop',
      'User-Agent': `skydive-desktop-agent/${APP_VERSION}`,
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: JSON.stringify({
      model: settings.codexCliModel || 'gpt-5-codex',
      instructions: sys,
      stream: true,
      store: false,
      input: [{ role: 'user', content: [{ type: 'input_text', text: questionText }] }],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (resp.status !== 200) {
    const errRaw = await resp.text();
    throw new Error(`Codex CLI HTTP ${resp.status}: ${errRaw.slice(0, 200)}`);
  }
  let acc = '';
  let doneText = null;
  await consumeSseLines(resp.body, d => {
    try {
      const ev = JSON.parse(d);
      if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') acc += ev.delta;
      else if (ev?.type === 'response.output_text.done' && typeof ev.text === 'string') doneText = ev.text;
    } catch {}
  });
  return String(doneText ?? acc).trim();
}

async function callVisionPlannerStream({ frames, focusCrop, focusCropLabel, userPromptText, onPartialText }) {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`. Hãy mở http://127.0.0.1:' + PORT + '/ để cài đặt.');
  }

  if (prov.resolvedProvider === 'openai-api') {
    const base = settings.openaiBaseUrl.replace(/\/+$/, '');
    const content = [];
    if (frames.length === 2) {
      content.push({ type: 'text', text: '[Khung hình màn hình trước đó để nhận diện chuyển động]:' });
      content.push({ type: 'image_url', image_url: { url: frames[0], detail: 'low' } });
      content.push({ type: 'text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
      content.push({ type: 'image_url', image_url: { url: frames[1], detail: 'high' } });
    } else if (frames.length === 1) {
      content.push({ type: 'text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
      content.push({ type: 'image_url', image_url: { url: frames[0], detail: 'high' } });
    }
    if (focusCrop) {
      content.push({ type: 'text', text: `[Ảnh phóng đại sắc nét 1:1 vùng trọng tâm (${focusCropLabel || 'Cửa sổ đang active'})]:` });
      content.push({ type: 'image_url', image_url: { url: focusCrop, detail: 'high' } });
    }
    content.push({ type: 'text', text: userPromptText });

    const resp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
        Authorization: `Bearer ${settings.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: settings.openaiVisionModel || 'gpt-4.1-mini',
        temperature: 0.1,
        stream: true,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: AGENT_SYSTEM_PROMPT },
          { role: 'user', content },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });

    if (resp.status !== 200) {
      const errRaw = await resp.text();
      throw new Error(`Vision API HTTP ${resp.status}: ${errRaw.slice(0, 220)}`);
    }

    const ct = String(resp.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('event-stream')) {
      const rawJson = await resp.text();
      const parsed = JSON.parse(rawJson);
      const full = String(parsed?.choices?.[0]?.message?.content || '').trim();
      if (full && onPartialText) onPartialText(full);
      return full;
    }

    let acc = '';
    await consumeSseLines(resp.body, d => {
      try {
        const chunk = JSON.parse(d);
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          acc += delta;
          if (onPartialText) onPartialText(acc);
        }
      } catch {}
    });
    return acc.trim();
  }

  const userContent = [];
  if (frames.length === 2) {
    userContent.push({ type: 'input_text', text: '[Khung hình màn hình trước đó để nhận diện chuyển động]:' });
    userContent.push({ type: 'input_image', image_url: frames[0], detail: 'low' });
    userContent.push({ type: 'input_text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
    userContent.push({ type: 'input_image', image_url: frames[1], detail: 'high' });
  } else if (frames.length === 1) {
    userContent.push({ type: 'input_text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
    userContent.push({ type: 'input_image', image_url: frames[0], detail: 'high' });
  }
  if (focusCrop) {
    userContent.push({ type: 'input_text', text: `[Ảnh phóng đại sắc nét 1:1 vùng trọng tâm (${focusCropLabel || 'Cửa sổ đang active'})]:` });
    userContent.push({ type: 'input_image', image_url: focusCrop, detail: 'high' });
  }
  userContent.push({ type: 'input_text', text: userPromptText });

  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/codex/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      Originator: 'Codex Desktop',
      'User-Agent': `skydive-desktop-agent/${APP_VERSION}`,
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: JSON.stringify({
      model: settings.codexCliModel || 'gpt-5-codex',
      instructions: AGENT_SYSTEM_PROMPT,
      stream: true,
      store: false,
      text: {
        format: {
          type: 'json_schema',
          name: 'skydive_agent_plan',
          strict: true,
          schema: AGENT_PLAN_SCHEMA,
        },
      },
      input: [{ role: 'user', content: userContent }],
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (resp.status !== 200) {
    const errRaw = await resp.text();
    throw new Error(`Codex CLI Agent HTTP ${resp.status}: ${errRaw.slice(0, 220)}`);
  }

  let acc = '';
  let doneText = null;
  await consumeSseLines(resp.body, d => {
    try {
      const ev = JSON.parse(d);
      if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
        acc += ev.delta;
        if (onPartialText) onPartialText(acc);
      } else if (ev?.type === 'response.output_text.done' && typeof ev.text === 'string') {
        doneText = ev.text;
        if (onPartialText) onPartialText(doneText);
      }
    } catch {}
  });
  return String(doneText ?? acc).trim();
}

function recordSessionTurn(userText, replyStr, actList) {
  const nowMs = Date.now();
  runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => t && nowMs - (t.atMs || 0) <= 20 * 60_000).slice(-8);
  const actSum = Array.isArray(actList) && actList.length > 0
    ? actList.map(a => `${a.kind}(${a.kind === 'click_id' ? `#${a.num}` : (a.arg || `${a.x},${a.y}`)})`).join(', ')
    : 'none';
  const prev = runtimeStats.sessionTurns.at(-1);
  if (prev && prev.userText === userText && nowMs - prev.atMs < 12_000) {
    prev.reply = replyStr || prev.reply;
    if (actSum !== 'none') {
      prev.actionsSummary = prev.actionsSummary && prev.actionsSummary !== 'none'
        ? `${prev.actionsSummary} -> ${actSum}`
        : actSum;
    }
    prev.atMs = nowMs;
  } else {
    runtimeStats.sessionTurns.push({
      atMs: nowMs,
      at: new Date(nowMs).toISOString(),
      userText,
      reply: replyStr,
      actionsSummary: actSum,
    });
    if (runtimeStats.sessionTurns.length > 8) runtimeStats.sessionTurns.shift();
  }
}

const DIRECT_TARGETS = {
  youtube: ['https://www.youtube.com/', 'YouTube'],
  gmail: ['https://mail.google.com/', 'Gmail'],
  email: ['https://mail.google.com/', 'Gmail'],
  mail: ['https://mail.google.com/', 'Gmail'],
  google: ['https://www.google.com/', 'Google'],
  facebook: ['https://www.facebook.com/', 'Facebook'],
  zalo: ['https://chat.zalo.me/', 'Zalo'],
  messenger: ['https://www.messenger.com/', 'Messenger'],
  github: ['https://github.com/', 'GitHub'],
  chatgpt: ['https://chatgpt.com/', 'ChatGPT'],
  tiktok: ['https://www.tiktok.com/', 'TikTok'],
  discord: ['https://discord.com/app', 'Discord'],
  netflix: ['https://www.netflix.com/', 'Netflix'],
  spotify: ['https://open.spotify.com/', 'Spotify'],
  shopee: ['https://shopee.vn/', 'Shopee'],
  drive: ['https://drive.google.com/', 'Google Drive'],
  'google drive': ['https://drive.google.com/', 'Google Drive'],
  maps: ['https://www.google.com/maps', 'Google Maps'],
  'google maps': ['https://www.google.com/maps', 'Google Maps'],
  'bản đồ': ['https://www.google.com/maps', 'Google Maps'],
  translate: ['https://translate.google.com/', 'Google Dịch'],
  'google dịch': ['https://translate.google.com/', 'Google Dịch'],
  notepad: ['notepad.exe', 'Notepad'],
  calculator: ['calc.exe', 'Calculator'],
  'máy tính': ['calc.exe', 'Calculator'],
  explorer: ['explorer.exe', 'File Explorer'],
  'file explorer': ['explorer.exe', 'File Explorer'],
  'this pc': ['explorer.exe', 'File Explorer'],
  vscode: ['code', 'VS Code'],
  'vs code': ['code', 'VS Code'],
  'visual studio code': ['code', 'VS Code'],
  cmd: ['cmd.exe', 'Command Prompt'],
  'command prompt': ['cmd.exe', 'Command Prompt'],
  powershell: ['powershell.exe', 'PowerShell'],
  terminal: ['wt.exe', 'Windows Terminal'],
  'task manager': ['taskmgr.exe', 'Task Manager'],
  'quản lý tác vụ': ['taskmgr.exe', 'Task Manager'],
  settings: ['ms-settings:', 'Windows Settings'],
  'cài đặt': ['ms-settings:', 'Windows Settings'],
  paint: ['mspaint.exe', 'Paint'],
};

const SEARCH_URL_BUILDERS = {
  youtube: [q => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, 'YouTube'],
  google: [q => `https://www.google.com/search?q=${encodeURIComponent(q)}`, 'Google'],
  github: [q => `https://github.com/search?q=${encodeURIComponent(q)}`, 'GitHub'],
  facebook: [q => `https://www.facebook.com/search/top/?q=${encodeURIComponent(q)}`, 'Facebook'],
  tiktok: [q => `https://www.tiktok.com/search?q=${encodeURIComponent(q)}`, 'TikTok'],
  shopee: [q => `https://shopee.vn/search?keyword=${encodeURIComponent(q)}`, 'Shopee'],
  maps: [q => `https://www.google.com/maps/search/${encodeURIComponent(q)}`, 'Google Maps'],
  'google maps': [q => `https://www.google.com/maps/search/${encodeURIComponent(q)}`, 'Google Maps'],
};

function makeAction(kind, { x = 0, y = 0, toX = 0, toY = 0, arg = '', num = 0 } = {}) {
  return { kind, x, y, toX, toY, arg, num };
}

export function isStopAutopilotCommand(rawText) {
  const t = String(rawText || '').trim();
  if (!t || /\bnhạc\b/iu.test(t)) return false;
  return /^(?:(?:alo|ê|ok|oke|rồi|thôi)\s*,?\s*)*(?:dừng(?:\s+lại)?|ngừng(?:\s+lại|\s+chơi|\s+thao\s+tác)?|thôi(?:\s+đi|\s+nha|\s+nhé|\s+khỏi|\s+nghỉ|\s+dừng|\s+đừng\s+(?:chơi|làm|bấm)\s+nữa)?|nghỉ(?:\s+đi|\s+nha|\s+tay|\s+chơi)?|đừng\s+(?:chơi|bấm|làm)\s+nữa|tắt\s+auto(?:pilot)?|tắt\s+chế\s+độ\s+liên\s+tục|đủ\s+rồi|stop(?:\s+playing|\s+now|\s+autopilot)?|pause|cancel|abort)(?:\s+(?:đi|nha|nhé|cho\s+tao|liền|ngay))?[\s.,!?]*$/iu.test(t);
}

export function detectContinuousAgentIntent(rawText) {
  const t = String(rawText || '').trim();
  if (!t || isStopAutopilotCommand(t)) return false;
  return /\b(?:chơi\s+(?:game|tiếp|liên\s+tục|đi|luôn|hết\s+trận|cho\s+tao|giúp\s+tao|tft|đấu\s+trường)|tự\s+(?:chơi|đánh|thao\s+tác|chạy|hoạt\s+động)|đánh\s+(?:tiếp|hết\s+trận|trận\s+này)|leo\s+rank|top\s*[1234]|đừng\s+afk|\bafk\b|liên\s+tục|treo\s+máy|canh\s+(?:màn\s+hình|trận|game|cho\s+tới)|theo\s+dõi\s+liên\s+tục|(?:làm|chạy|chơi|bấm|canh)\s+cho\s+(?:tới|đến)\s+khi|đừng\s+(?:dừng|nghỉ|ngừng)|autopilot|auto[\s-]*play|keep\s+(?:playing|going|running)|play\s+(?:the\s+game|continuously))\b/iu.test(t);
}

export function tryInstantFastPath(goal) {
  if (isStopAutopilotCommand(goal)) {
    return {
      done: true,
      stopAutopilot: true,
      continuous: false,
      reply: 'Đã dừng chế độ tự hành liên tục theo lệnh của bạn.',
      subgoals: [],
      actions: [],
    };
  }
  if (detectContinuousAgentIntent(goal)) return null;
  const cleanGoal = String(goal || '')
    .replace(/^[\s,\.\!\?\-]+|[\s,\.\!\?\-]+$/g, '')
    .replace(/^(?:alo|ê|ơi|này|ok|oke|rồi\s+ok|rồi\s+oke|rồi|hãy|làm\s+ơn|ý\s+là|mày(?:\s+ơi)?|giúp\s+tao|cho\s+tao|please)\s*,?\s*/iu, '')
    .replace(/\b(mở|lên|vào|vô|bật|open)\s*,\s*/giu, '$1 ')
    .replace(/\s+(?:cho\s+tao|giúp\s+tao|giùm\s+tao|dùm\s+tao|cho\s+mình|nha|nhé|đi|với|coi|liền|ngay|now|please)$/iu, '')
    .trim();

  if (!cleanGoal) return null;
  if (/(?:chưa|sao\s+không|đâu\s+rồi|nãy\s+giờ|là\s+gì|như\s+thế\s+nào)\s*$/iu.test(cleanGoal)) return null;

  // 1. Multi-platform search (including compound Step-1 fast-path like "Mở YouTube tìm nhạc Lofi rồi bấm bài đầu tiên"!)
  const mSearchFirst = cleanGoal.match(
    /^(?:mày\s+)?(?:mở|lên|vào|vô|bật|open)\s+(youtube|google\s+maps|google|github|facebook|tiktok|shopee|maps)(?:\s+rồi|\s+xong)?\s+(?:tìm(?:\s+kiếm)?|search|kiếm|tra|nghe|xem|for)\s+(.+)$/iu
  );
  const mSearchOn = !mSearchFirst && cleanGoal.match(
    /^(?:tìm(?:\s+kiếm)?|search|kiếm|tra)\s+(.+?)\s+(?:trên|ở|trong|on|in)\s+(youtube|google\s+maps|google|github|facebook|tiktok|shopee|maps)$/iu
  );

  if (mSearchFirst || mSearchOn) {
    const rawPlatform = (mSearchFirst ? mSearchFirst[1] : mSearchOn[2]).toLowerCase().replace(/\s+/g, ' ');
    let rawQuery = (mSearchFirst ? mSearchFirst[2] : mSearchOn[1]).trim();
    const builderEntry = SEARCH_URL_BUILDERS[rawPlatform];
    if (builderEntry && rawQuery.length >= 1) {
      let followUpTask = '';
      const followMatch = rawQuery.match(/^(.+?)\s+(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then)\s+((?:bấm|click|nhấn|chọn|mở|phát| bật|xem|đọc)\b.+)$/iu);
      if (followMatch && followMatch[1].trim().length >= 1) {
        rawQuery = followMatch[1].trim();
        followUpTask = followMatch[2].trim();
      }
      rawQuery = rawQuery.replace(/\s+(?:cho\s+tao|giúp\s+tao|nha|nhé|đi)$/iu, '').trim();
      if (rawQuery.length >= 1) {
        const targetUrl = builderEntry[0](rawQuery);
        const label = builderEntry[1];
        if (followUpTask) {
          return {
            done: false,
            reply: `Đang mở ${label} tìm "${rawQuery}", sau đó sẽ tiếp tục: ${followUpTask}.`,
            subgoals: [
              { title: `Mở ${label} tìm "${rawQuery}"`, done: true },
              { title: followUpTask, done: false },
            ],
            actions: [makeAction('open', { arg: targetUrl })],
          };
        }
        return {
          done: true,
          reply: `Đã mở ${label} tìm "${rawQuery}".`,
          subgoals: [{ title: `Mở ${label} tìm "${rawQuery}"`, done: true }],
          actions: [makeAction('open', { arg: targetUrl })],
        };
      }
    }
  }

  // Do not hijack arbitrary compound sentences with other verbs for single-step commands below
  if (/(?:^|\s)(?:sau\s+đó|xong\s+rồi|tiếp\s+theo|\brồi\b|then)(?:\s|$)/iu.test(cleanGoal)) {
    // Allow "mở <site> rồi <followUp>" to execute Step 1 `open` instantly in 2ms and hand Step 2 to Vision!
    const mCompoundOpen = cleanGoal.match(
      /^(?:mở|lên|vào|vô|bật|open)\s+(youtube|gmail|email|mail|google\s+drive|google\s+maps|google\s+dịch|google|facebook|zalo|messenger|github|chatgpt|tiktok|discord|netflix|spotify|shopee|notepad|calculator|máy\s+tính|file\s+explorer|explorer|vs\s*code|vscode|terminal|task\s+manager|settings|cài\s+đặt)\s+(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then)\s+(.+)$/iu
    );
    if (mCompoundOpen) {
      const k = mCompoundOpen[1].toLowerCase().replace(/\s+/g, ' ');
      const hit = DIRECT_TARGETS[k === 'vscode' ? 'vscode' : k];
      const remTask = mCompoundOpen[2].trim();
      if (hit && remTask.length >= 2) {
        return {
          done: false,
          reply: `Đang mở ${hit[1]}, chờ giao diện tải xong sẽ thực hiện: ${remTask}.`,
          subgoals: [
            { title: `Mở ${hit[1]}`, done: true },
            { title: remTask, done: false },
          ],
          actions: [makeAction('open', { arg: hit[0] })],
        };
      }
    }
    return null;
  }

  // 2. Direct single-step Web / Desktop App open
  const targetKeysPattern = Object.keys(DIRECT_TARGETS)
    .sort((a, b) => b.length - a.length)
    .map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('|');
  const reDirect = new RegExp(
    `^(?:(?:ý\\s+là\\s+)?(?:mày\\s+)?(?:mở|lên|vào|vô|bật|khởi\\s+động|chạy|open|launch)(?:\\s+lại)?(?:\\s+trang|\\s+web|\\s+ứng\\s+dụng|\\s+app|\\s+phần\\s+mềm)?\\s+)?(${targetKeysPattern})(?:\\s+lên)?$`,
    'iu'
  );
  const mDirect = cleanGoal.match(reDirect);
  if (mDirect) {
    const key = mDirect[1].toLowerCase().replace(/\s+/g, ' ');
    const hit = DIRECT_TARGETS[key];
    if (hit) {
      return {
        done: true,
        reply: `Đã mở ${hit[1]} lên trước màn hình cho bạn.`,
        subgoals: [{ title: `Mở ${hit[1]}`, done: true }],
        actions: [makeAction('open', { arg: hit[0] })],
      };
    }
  }

  // 3. Browser Tabs, Navigation, Scroll, Window, Media/Audio & Clipboard Instant Commands (<2ms)
  const lower = cleanGoal.toLowerCase();

  if (/^(?:mở\s+tab\s+mới|tab\s+mới|new\s+tab)$/iu.test(lower)) {
    return { done: true, reply: 'Đã mở tab mới.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+t' })] };
  }
  if (/^(?:đóng\s+tab(?:\s+này|\s+hiện\s+tại)?|tắt\s+tab(?:\s+này|\s+hiện\s+tại)?|close\s+tab)$/iu.test(lower)) {
    return { done: true, reply: 'Đã đóng tab hiện tại.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+w' })] };
  }
  if (/^(?:mở\s+lại\s+tab(?:\s+vừa\s+đóng|\s+cũ)?|khôi\s+phục\s+tab|reopen\s+tab)$/iu.test(lower)) {
    return { done: true, reply: 'Đã khôi phục tab vừa đóng.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+shift+t' })] };
  }
  if (/^(?:chuyển\s+(?:sang\s+)?tab\s+(?:tiếp(?:\s+theo)?|kế(?:\s+tiếp)?|sau)|tab\s+(?:tiếp(?:\s+theo)?|kế(?:\s+tiếp)?)|next\s+tab)$/iu.test(lower)) {
    return { done: true, reply: 'Đã chuyển sang tab kế tiếp.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+tab' })] };
  }
  if (/^(?:chuyển\s+(?:về\s+|lại\s+)?tab\s+trước(?:\s+đó)?|tab\s+trước(?:\s+đó)?|previous\s+tab|prev\s+tab)$/iu.test(lower)) {
    return { done: true, reply: 'Đã quay về tab trước.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+shift+tab' })] };
  }
  if (/^(?:tải\s+lại(?:\s+trang)?|làm\s+mới(?:\s+trang)?|refresh(?:\s+page)?|reload(?:\s+page)?|nhấn\s+f5|bấm\s+f5)$/iu.test(lower)) {
    return { done: true, reply: 'Đã tải lại trang.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+r' })] };
  }
  if (/^(?:quay\s+lại\s+trang\s+trước|lùi\s+trang|go\s+back|navigate\s+back)$/iu.test(lower)) {
    return { done: true, reply: 'Đã quay lại trang trước.', subgoals: [], actions: [makeAction('key', { arg: 'alt+left' })] };
  }
  if (/^(?:tiến\s+tới\s+trang\s+sau|trang\s+tiếp|go\s+forward)$/iu.test(lower)) {
    return { done: true, reply: 'Đã tiến tới trang sau.', subgoals: [], actions: [makeAction('key', { arg: 'alt+right' })] };
  }
  if (/^(?:bật\s+toàn\s+màn\s+hình|toàn\s+màn\s+hình|thoát\s+toàn\s+màn\s+hình|fullscreen|full\s+screen)$/iu.test(lower)) {
    return { done: true, reply: 'Đã chuyển chế độ toàn màn hình.', subgoals: [], actions: [makeAction('key', { arg: 'f11' })] };
  }

  // Scrolling
  if (/^(?:cuộn\s+xuống|kéo\s+xuống|lăn\s+xuống|scroll\s+down)(?:\s+(?:dưới|nữa|tiếp))?$/iu.test(lower)) {
    return { done: true, reply: 'Đã cuộn xuống.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: -7 })] };
  }
  if (/^(?:cuộn\s+xuống\s+(?:nhiều|sâu|mạnh)|kéo\s+xuống\s+(?:nhiều|sâu|mạnh))$/iu.test(lower)) {
    return { done: true, reply: 'Đã cuộn xuống sâu.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: -15 })] };
  }
  if (/^(?:cuộn\s+lên|kéo\s+lên|lăn\s+lên|scroll\s+up)(?:\s+(?:trên|nữa|tiếp))?$/iu.test(lower)) {
    return { done: true, reply: 'Đã cuộn lên.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: 7 })] };
  }
  if (/^(?:cuộn\s+lên\s+(?:nhiều|mạnh)|kéo\s+lên\s+(?:nhiều|mạnh))$/iu.test(lower)) {
    return { done: true, reply: 'Đã cuộn lên nhiều.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: 15 })] };
  }
  if (/^(?:lên\s+đầu\s+trang|cuộn\s+lên\s+đầu(?:\s+trang)?|về\s+đầu\s+trang|scroll\s+to\s+top)$/iu.test(lower)) {
    return { done: true, reply: 'Đã lên đầu trang.', subgoals: [], actions: [makeAction('key', { arg: 'home' })] };
  }
  if (/^(?:xuống\s+cuối\s+trang|cuộn\s+xuống\s+cuối(?:\s+trang)?|về\s+cuối\s+trang|scroll\s+to\s+bottom)$/iu.test(lower)) {
    return { done: true, reply: 'Đã xuống cuối trang.', subgoals: [], actions: [makeAction('key', { arg: 'end' })] };
  }

  // Window & Desktop management
  if (/^(?:thu\s+nhỏ\s+cửa\s+sổ|ẩn\s+cửa\s+sổ\s+này|minimize(?:\s+window)?)$/iu.test(lower)) {
    return { done: true, reply: 'Đã thu nhỏ cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'win+down' })] };
  }
  if (/^(?:phóng\s+to\s+cửa\s+sổ|cực\s+đại\s+cửa\s+sổ|maximize(?:\s+window)?)$/iu.test(lower)) {
    return { done: true, reply: 'Đã phóng to cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'win+up' })] };
  }
  if (/^(?:ra\s+màn\s+hình\s+chính|về\s+màn\s+hình\s+chính|ẩn\s+hết\s+cửa\s+sổ|hiện\s+desktop|show\s+desktop)$/iu.test(lower)) {
    return { done: true, reply: 'Đã hiển thị màn hình Desktop.', subgoals: [], actions: [makeAction('key', { arg: 'win+d' })] };
  }
  if (/^(?:chuyển\s+cửa\s+sổ|đổi\s+cửa\s+sổ|switch\s+window)$/iu.test(lower)) {
    return { done: true, reply: 'Đã chuyển cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'alt+tab' })] };
  }
  if (/^(?:chụp\s+màn\s+hình|chụp\s+ảnh\s+màn\s+hình|take\s+screenshot|screenshot)$/iu.test(lower)) {
    return { done: true, reply: 'Đã mở công cụ chụp màn hình Windows.', subgoals: [], actions: [makeAction('key', { arg: 'win+shift+s' })] };
  }

  // Media & Volume
  if (/^(?:tăng\s+âm\s+lượng|to\s+tiếng\s+lên|tăng\s+tiếng|volume\s+up)$/iu.test(lower)) {
    return {
      done: true,
      reply: 'Đã tăng âm lượng.',
      subgoals: [],
      actions: [makeAction('key', { arg: 'volume_up' }), makeAction('key', { arg: 'volume_up' }), makeAction('key', { arg: 'volume_up' })],
    };
  }
  if (/^(?:giảm\s+âm\s+lượng|nhỏ\s+tiếng\s+xuống|giảm\s+tiếng|volume\s+down)$/iu.test(lower)) {
    return {
      done: true,
      reply: 'Đã giảm âm lượng.',
      subgoals: [],
      actions: [makeAction('key', { arg: 'volume_down' }), makeAction('key', { arg: 'volume_down' }), makeAction('key', { arg: 'volume_down' })],
    };
  }
  if (/^(?:tắt\s+tiếng|bật\s+tiếng|ắt\s+âm|mute|unmute)$/iu.test(lower)) {
    return { done: true, reply: 'Đã chuyển trạng thái tắt/bật tiếng.', subgoals: [], actions: [makeAction('key', { arg: 'volume_mute' })] };
  }
  if (/^(?:tạm\s+dừng\s+nhạc|tiếp\s+tục\s+phát(?:\s+nhạc)?|dừng\s+nhạc|phát\s+nhạc|play\s+pause)$/iu.test(lower)) {
    return { done: true, reply: 'Đã bấm Play/Pause đa phương tiện.', subgoals: [], actions: [makeAction('key', { arg: 'media_play_pause' })] };
  }
  if (/^(?:bài\s+tiếp\s+theo|qua\s+bài(?:\s+mới)?|next\s+track|next\s+song)$/iu.test(lower)) {
    return { done: true, reply: 'Đã chuyển sang bài tiếp theo.', subgoals: [], actions: [makeAction('key', { arg: 'media_next' })] };
  }
  if (/^(?:bài\s+trước(?:\s+đó)?|lùi\s+bài|previous\s+track|previous\s+song)$/iu.test(lower)) {
    return { done: true, reply: 'Đã quay lại bài trước.', subgoals: [], actions: [makeAction('key', { arg: 'media_prev' })] };
  }

  // Clipboard & Quick Keys
  if (/^(?:sao\s+chép|copy(?:\s+nó)?)$/iu.test(lower)) {
    return { done: true, reply: 'Đã sao chép (Ctrl+C).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+c' })] };
  }
  if (/^(?:dán(?:\s+ra|\s+vào)?|paste)$/iu.test(lower)) {
    return { done: true, reply: 'Đã dán (Ctrl+V).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+v' })] };
  }
  if (/^(?:hoàn\s+tác|quay\s+lại\s+bước\s+trước|undo)$/iu.test(lower)) {
    return { done: true, reply: 'Đã hoàn tác (Ctrl+Z).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+z' })] };
  }
  if (/^(?:chọn\s+tất\s+cả|bôi\s+đen\s+tất\s+cả|select\s+all)$/iu.test(lower)) {
    return { done: true, reply: 'Đã chọn tất cả (Ctrl+A).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+a' })] };
  }
  if (/^(?:lưu\s+lại|lưu\s+file|save)$/iu.test(lower)) {
    return { done: true, reply: 'Đã lưu (Ctrl+S).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+s' })] };
  }
  if (/^(?:nhấn\s+enter|bấm\s+enter|gửi\s+đi)$/iu.test(lower)) {
    return { done: true, reply: 'Đã nhấn Enter.', subgoals: [], actions: [makeAction('key', { arg: 'enter' })] };
  }

  return null;
}

function buildAntiLoopContext(hist, goal, { isContinuous = false, verificationNote = '' } = {}) {
  const prevClicks = [];
  const prevClickIds = new Set();
  const prevKeys = new Set();
  const prevOpens = new Set();
  const prevStepNoChange = /CHƯA thay đổi \(diff=0\)/i.test(verificationNote);
  const antiLoopHistSlice = isContinuous
    ? (prevStepNoChange ? hist.slice(-1) : [])
    : hist;
  const histText = antiLoopHistSlice.join(' | ');
  const allHistText = hist.join(' | ');
  for (const cm of histText.matchAll(/(?:double_click|right_click|click)\((\d+),(\d+)\)/gi)) {
    prevClicks.push([Number(cm[1]), Number(cm[2])]);
  }
  for (const im of histText.matchAll(/click_id\(#(\d+)/gi)) {
    prevClickIds.add(Number(im[1]));
  }
  if (!isContinuous) {
    for (const km of histText.matchAll(/key\(([^)]+)\)/gi)) {
      prevKeys.add(km[1].trim().toLowerCase());
    }
  }
  for (const om of allHistText.matchAll(/open\(([^)]+)\)/gi)) {
    prevOpens.add(om[1].trim().toLowerCase().replace(/\/+$/, ''));
  }

  const filterAction = a => {
    if (!a || typeof a !== 'object') return { allowed: false, blocked: false };
    const k = String(a.kind || '').trim().toLowerCase();
    if (!VALID_ACTION_KINDS.has(k)) return { allowed: false, blocked: false };
    const argVal = String(a.arg || '').trim();
    let numVal = Math.trunc(Number(a.num) || 0);
    if (k === 'wait') {
      numVal = isContinuous
        ? Math.max(500, Math.min(6000, numVal > 0 ? numVal : 3000))
        : Math.max(40, Math.min(2500, numVal > 0 ? numVal : 250));
    }

    if (k === 'key') {
      const kl = argVal.toLowerCase();
      if ((kl === 'win+tab' || kl === 'ctrl+alt+tab') && (hist.length > 0 || !/\b(?:task\s*view|cửa\s+sổ)\b/i.test(goal))) {
        return { allowed: false, blocked: true };
      }
      if (!isContinuous && prevKeys.has(kl) && kl !== 'enter' && kl !== 'tab' && kl !== 'backspace' && !kl.startsWith('volume_')) {
        return { allowed: false, blocked: true };
      }
    } else if (k === 'open') {
      const ol = argVal.toLowerCase().replace(/\/+$/, '');
      if (ol && prevOpens.has(ol)) {
        return { allowed: false, blocked: true };
      }
    } else if (k === 'click_id') {
      if (numVal <= 0) return { allowed: false, blocked: false };
      if (prevClickIds.has(numVal)) {
        return { allowed: false, blocked: true };
      }
    } else if (k === 'click' || k === 'double_click' || k === 'right_click') {
      const ax = Number(a.x) || 0;
      const ay = Number(a.y) || 0;
      const rad = isContinuous ? 16 : 24;
      if (numVal > 0 && prevClickIds.has(numVal)) {
        return { allowed: false, blocked: true };
      }
      if (numVal <= 0 && prevClicks.some(([px, py]) => Math.hypot(ax - px, ay - py) <= rad)) {
        return { allowed: false, blocked: true };
      }
    }

    return {
      allowed: true,
      blocked: false,
      normalized: {
        kind: k,
        x: Number(a.x) || 0,
        y: Number(a.y) || 0,
        toX: Number(a.toX) || 0,
        toY: Number(a.toY) || 0,
        arg: argVal,
        num: numVal,
      },
    };
  };

  return { filterAction };
}

const server = http.createServer(async (req, res) => {
  const authority = req.headers.host?.toLowerCase();
  const origin = req.headers.origin;
  const requestTarget = req.url || '/';
  if (!CONTROL_HOSTS.has(authority) ||
      (origin !== undefined && origin !== `http://${authority}`) ||
      req.headers['sec-fetch-site'] === 'cross-site' ||
      !requestTarget.startsWith('/') || requestTarget.startsWith('//')) {
    sendJson(res, 403, { error: 'Local control panel only' });
    return;
  }
  let urlObj;
  try { urlObj = new URL(requestTarget, `http://${authority}`); }
  catch { sendJson(res, 400, { error: 'Invalid request URL' }); return; }
  if (urlObj.host !== authority) {
    sendJson(res, 403, { error: 'Local control panel only' });
    return;
  }
  const pathOnly = urlObj.pathname;

  if (req.method === 'GET' && (pathOnly === '/' || pathOnly === '/index.html')) {
    let buf;
    try { buf = getPanelHtml(); }
    catch { sendJson(res, 500, { error: 'Could not load control panel' }); return; }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return;
  }

  if (req.method === 'GET' && pathOnly === '/health') {
    sendJson(res, 200, { ok: true, service: 'skydive-desktop-agent', version: APP_VERSION, instance: INSTANCE_ID, port: PORT });
    return;
  }

  if (req.method === 'GET' && (pathOnly === '/status' || pathOnly === '/api/status')) {
    sendJson(res, 200, buildStatusPayload());
    return;
  }

  if (req.method === 'GET' && pathOnly === '/api/events') {
    if (sseClients.size >= MAX_EVENT_CLIENTS) {
      sendJson(res, 503, { error: 'Too many status connections' });
      return;
    }
    res.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    sseClients.add(res);
    res.on('close', () => sseClients.delete(res));
    res.write(`data: ${JSON.stringify(buildStatusPayload())}\n\n`);
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/settings') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 64 * 1024);
      body = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'Expected a JSON object' });
      return;
    }
    const next = { ...settings };
    if (body.provider !== undefined) {
      if (!VALID_PROVIDERS.has(body.provider)) { sendJson(res, 400, { error: 'Invalid provider' }); return; }
      next.provider = body.provider;
    }
    if (typeof body.openaiBaseUrl === 'string' && body.openaiBaseUrl.trim()) {
      next.openaiBaseUrl = body.openaiBaseUrl.trim();
    }
    if (typeof body.openaiApiKey === 'string') {
      const trimmed = body.openaiApiKey.trim();
      if (!trimmed.includes('****')) {
        next.openaiApiKey = trimmed;
      }
    }
    if (typeof body.openaiVisionModel === 'string' && body.openaiVisionModel.trim()) {
      next.openaiVisionModel = body.openaiVisionModel.trim();
    }
    if (typeof body.openaiSttModel === 'string' && body.openaiSttModel.trim()) {
      next.openaiSttModel = body.openaiSttModel.trim();
    }
    if (typeof body.codexCliModel === 'string' && body.codexCliModel.trim()) {
      next.codexCliModel = body.codexCliModel.trim();
    }
    if (typeof body.sttLanguage === 'string' && body.sttLanguage.trim()) {
      next.sttLanguage = body.sttLanguage.trim();
    }
    if (typeof body.hotkeyEnabled === 'boolean') {
      next.hotkeyEnabled = body.hotkeyEnabled;
    }
    if (body.hotkeyPreset !== undefined) {
      if (!VALID_HOTKEYS.has(body.hotkeyPreset)) { sendJson(res, 400, { error: 'Invalid hotkeyPreset' }); return; }
      next.hotkeyPreset = body.hotkeyPreset;
    }
    if (body.voiceMode !== undefined) {
      if (!VALID_MODES.has(body.voiceMode)) { sendJson(res, 400, { error: 'Invalid voiceMode' }); return; }
      next.voiceMode = body.voiceMode;
    }
    if (typeof body.voiceAutoEnter === 'boolean') {
      next.voiceAutoEnter = body.voiceAutoEnter;
    }

    try {
      saveSettings(next);
    } catch {
      sendJson(res, 500, { error: 'Could not save settings' });
      return;
    }
    settings = next;
    const snapshot = JSON.stringify(buildStatusPayload());
    broadcastStatus(snapshot);
    sendJsonText(res, 200, snapshot);
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/session/clear') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    historyGeneration += 1;
    runtimeStats.sessionTurns = [];
    runtimeStats.recentItems = [];
    runtimeStats.lastItem = null;
    const snapshot = JSON.stringify(buildStatusPayload());
    broadcastStatus(snapshot);
    sendJsonText(res, 200, snapshot);
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/voice/transcribe') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    const acceptedGeneration = historyGeneration;
    const t0 = Date.now();
    let rawBuf;
    try {
      rawBuf = await readBodyBuffer(req);
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: err?.message || 'Failed to read audio payload' });
      return;
    }
    if (!rawBuf || rawBuf.length < 128) {
      sendJson(res, 400, { error: 'Audio payload too short' });
      return;
    }

    const isSpeculative = String(req.headers['x-speculative'] || '') === '1';
    const windowContext = decodeWindowContextHeader(req);
    const rawMime = String(req.headers['content-type'] || 'audio/wav').split(';')[0].trim().toLowerCase() || 'audio/wav';
    const isWav = rawMime.includes('wav') || (rawBuf.length > 44 && rawBuf.subarray(0, 4).toString('ascii') === 'RIFF');
    const fileExt = isWav ? 'wav' : rawMime.includes('ogg') ? 'ogg' : rawMime.includes('mp4') ? 'm4a' : 'webm';
    const blobType = isWav ? 'audio/wav' : rawMime;
    const wavBytesPerSec = (isWav && rawBuf.length >= 44) ? Math.max(8000, rawBuf.readUInt32LE(28) || 32000) : 32000;
    const hdrSec = Number(req.headers['x-audio-sec']);
    const audioSec = Number.isFinite(hdrSec) && hdrSec > 0
      ? Math.round(hdrSec * 10) / 10
      : isWav
        ? Math.max(0.5, Math.round((Math.max(0, rawBuf.length - 44) / wavBytesPerSec) * 10) / 10)
        : Math.max(0.5, Math.round((rawBuf.length / 16000) * 10) / 10);

    const reqMode = String(req.headers['x-voice-mode'] || urlObj.searchParams.get('mode') || settings.voiceMode).trim().toLowerCase();
    const effMode = VALID_MODES.has(reqMode) ? reqMode : settings.voiceMode;

    try {
      const cleanText = await transcribeAudioBuffer(rawBuf, blobType, fileExt, windowContext);
      let replyText = null;
      if (!isSpeculative && effMode === 'ask' && cleanText.length > 0) {
        replyText = await runTextAsk(cleanText);
        if (replyText) replyText = replyText.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '').trim();
      }

      const durationMs = Math.max(1, Date.now() - t0);
      if (!isSpeculative && cleanText.length > 0) {
        runtimeStats.totalCount += 1;
        runtimeStats.totalAudioSec = Math.round((runtimeStats.totalAudioSec + audioSec) * 10) / 10;
        // Keep the reply and lifetime counters, but do not restore history cleared during this request.
        if (acceptedGeneration === historyGeneration) {
          const item = {
            at: new Date().toISOString(),
            text: cleanText,
            reply: replyText,
            mode: effMode,
            audioSec,
            durationMs,
          };
          runtimeStats.lastItem = item;
          runtimeStats.recentItems.unshift(item);
          if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
        }
        broadcastStatus();
      }

      sendJson(res, 200, {
        ok: true,
        speculative: isSpeculative,
        text: cleanText,
        reply: replyText,
        mode: effMode,
        autoEnter: settings.voiceAutoEnter,
        audioSec,
        durationMs,
      });
    } catch (err) {
      sendJson(res, 502, { error: err?.message || 'Transcription failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/voice/agent-step') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    const t0 = Date.now();
    const wantNdjsonStream =
      urlObj.searchParams.get('stream') === '1' ||
      String(req.headers.accept || '').includes('application/x-ndjson');

    let payload = {};
    try {
      const raw = await readBodyBuffer(req);
      payload = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    const goal = String(payload.goal || '').trim();
    if (!goal) {
      sendJson(res, 400, { error: 'Missing goal' });
      return;
    }

    const isContinuous = !isStopAutopilotCommand(goal) && (Boolean(payload.continuous) || detectContinuousAgentIntent(goal));
    const step = Math.max(1, Math.min(500, Number(payload.step) || 1));
    const maxSteps = isContinuous
      ? Math.max(20, Math.min(500, Number(payload.maxSteps) || 240))
      : Math.max(1, Math.min(12, Number(payload.maxSteps) || 6));
    const fromSpeculative = Boolean(payload.fromSpeculative);
    const speculativeAudioSec = Math.max(0, Number(payload.audioSec) || 0);

    if (isContinuous) {
      runtimeStats.continuousSteps += 1;
    }

    if (step === 1 && fromSpeculative) {
      runtimeStats.speculativeHits += 1;
      if (speculativeAudioSec > 0) {
        runtimeStats.totalAudioSec = Math.round((runtimeStats.totalAudioSec + speculativeAudioSec) * 10) / 10;
      }
    }

    const nowMs = Date.now();
    runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => t && nowMs - (t.atMs || 0) <= 20 * 60_000).slice(-8);

    // Check <3ms Instant Local Router on Step 1
    if (step === 1) {
      const fastHit = tryInstantFastPath(goal);
      if (fastHit) {
        const fastDur = Math.max(1, Date.now() - t0);
        runtimeStats.fastPathHits += 1;
        recordSessionTurn(goal, fastHit.reply, fastHit.actions);
        if (runtimeStats.lastItem && runtimeStats.lastItem.text === goal) {
          runtimeStats.lastItem.reply = fastHit.reply;
          runtimeStats.lastItem.mode = 'agent';
          runtimeStats.lastItem.durationMs = (runtimeStats.lastItem.durationMs || 0) + fastDur;
        } else {
          const item = {
            at: new Date().toISOString(),
            text: goal,
            reply: fastHit.reply,
            mode: 'agent',
            audioSec: speculativeAudioSec,
            durationMs: fastDur,
          };
          runtimeStats.totalCount += 1;
          runtimeStats.lastItem = item;
          runtimeStats.recentItems.unshift(item);
          if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
        }
        broadcastStatus();

        const fastResult = {
          ok: true,
          step: 1,
          reply: fastHit.reply,
          done: Boolean(fastHit.done),
          continuous: false,
          stopAutopilot: Boolean(fastHit.stopAutopilot),
          fastPath: true,
          subgoals: fastHit.subgoals || [],
          actions: fastHit.actions,
          earlyCount: 0,
          durationMs: fastDur,
        };
        if (wantNdjsonStream) {
          const line = JSON.stringify({ type: 'plan_done', ...fastResult }) + '\n';
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(line);
        } else {
          sendJson(res, 200, fastResult);
        }
        return;
      }
    }

    const sw = Math.max(320, Number(payload.screenWidth) || 1920);
    const sh = Math.max(240, Number(payload.screenHeight) || 1080);
    const monIdx = Number.isInteger(payload.monitorIndex) ? payload.monitorIndex : 0;
    const activeWinTitle = String(payload.activeWindowTitle || '').trim().slice(0, 180);
    const normCurX = Math.max(0, Math.min(1000, Math.round(((Number(payload.cursorX) || 0) / sw) * 1000)));
    const normCurY = Math.max(0, Math.min(1000, Math.round(((Number(payload.cursorY) || 0) / sh) * 1000)));
    const frames = Array.isArray(payload.frames)
      ? payload.frames.filter(f => typeof f === 'string' && f.startsWith('data:image/')).slice(-2)
      : [];
    const focusCrop = (typeof payload.focusCrop === 'string' && payload.focusCrop.startsWith('data:image/'))
      ? payload.focusCrop
      : '';
    const focusCropLabel = String(payload.focusCropLabel || '').trim().slice(0, 160);
    const uiMarks = Array.isArray(payload.uiMarks)
      ? payload.uiMarks
          .filter(m => m && Number.isInteger(Number(m.id)) && Number(m.id) > 0)
          .slice(0, 36)
          .map(m => ({
            id: Number(m.id),
            role: String(m.role || 'Control').slice(0, 28),
            name: String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 72),
            x: Math.max(0, Math.min(1000, Math.round(Number(m.x) || 0))),
            y: Math.max(0, Math.min(1000, Math.round(Number(m.y) || 0))),
          }))
      : [];
    const hist = Array.isArray(payload.history)
      ? payload.history.map(x => String(x || '').trim()).filter(Boolean).slice(isContinuous ? -6 : -8)
      : [];
    const recentReplies = Array.isArray(payload.recentReplies)
      ? payload.recentReplies.map(x => String(x || '').trim()).filter(Boolean).slice(-3)
      : [];
    const prevSubgoals = Array.isArray(payload.subgoals)
      ? payload.subgoals
          .filter(sg => sg && typeof sg.title === 'string' && sg.title.trim())
          .slice(0, 8)
          .map(sg => ({ title: sg.title.trim().slice(0, 100), done: Boolean(sg.done) }))
      : [];
    const verificationNote = String(payload.verificationNote || '').trim().slice(0, 260);

    const priorTurnsBlock = runtimeStats.sessionTurns.length > 0
      ? 'Ngữ cảnh các câu hội thoại gần nhất trong phiên (dùng để hiểu mạch nói chuyện liên tiếp như "nó", "mở chưa?", "mở lại", "bài đầu tiên"):\n' +
        runtimeStats.sessionTurns
          .map((t, idx) => `  ${idx + 1}. Người dùng: "${t.userText}" -> Đã chạy: [${t.actionsSummary}] -> Trả lời: "${t.reply}"`)
          .join('\n') + '\n'
      : '';

    const uiaBlock = uiMarks.length > 0
      ? 'Danh sách phần tử tương tác thực tế từ Win32 UIAutomation [#ID] (trùng khớp nhãn vàng [#ID] trên ảnh — ưu tiên dùng `click_id` hoặc `type`/`type_enter` kèm `num=ID`):\n' +
        uiMarks.map(m => `  [#${m.id}] ${m.role}${m.name ? ` "${m.name}"` : ''} @ (${m.x}, ${m.y})`).join('\n') + '\n'
      : '';

    const subgoalBlock = prevSubgoals.length > 0
      ? 'Tiến độ subgoals hiện tại:\n' +
        prevSubgoals.map((sg, idx) => `  ${idx + 1}. [${sg.done ? 'DONE' : 'PENDING'}] ${sg.title}`).join('\n') + '\n'
      : '';

    const recentTacticsBlock = (isContinuous && recentReplies.length > 0)
      ? 'Trạng thái / Chiến thuật các nhịp gần nhất:\n' +
        recentReplies.map(r => `  - ${r}`).join('\n') + '\n'
      : '';

    const verifyBlock = verificationNote
      ? `Kiểm chứng hậu thao tác ngay trước bước này: ${verificationNote}\n`
      : '';

    const stepHeaderLine = isContinuous
      ? `Chế độ: AUTOPILOT TỰ HÀNH LIÊN TỤC (Nhịp #${step}, trần an toàn ${maxSteps}) | Màn hình #${monIdx + 1} (${sw}x${sh})${activeWinTitle ? ` | Cửa sổ Foreground: "${activeWinTitle}"` : ''} | Chuột (0..1000): (${normCurX}, ${normCurY})\n`
      : `Bước: ${step}/${maxSteps} | Màn hình #${monIdx + 1} (${sw}x${sh})${activeWinTitle ? ` | Cửa sổ Foreground: "${activeWinTitle}"` : ''} | Chuột (0..1000): (${normCurX}, ${normCurY})\n`;

    const userPromptText =
      priorTurnsBlock +
      `Yêu cầu hiện tại của người dùng: "${goal}"\n` +
      stepHeaderLine +
      `Lịch sử thao tác gần nhất: ${hist.length ? hist.join(' -> ') : '(nhịp đầu tiên)'}\n` +
      recentTacticsBlock +
      verifyBlock +
      subgoalBlock +
      uiaBlock +
      (isContinuous
        ? (step >= maxSteps
            ? 'Đã chạm trần an toàn của phiên tự hành, bắt buộc đặt done=true và tóm tắt trạng thái.'
            : 'CHẾ ĐỘ AUTOPILOT ĐANG BẬT: Giữ `done=false` để tiếp tục chơi/canh màn hình liên tục qua các vòng tiếp theo! Nếu đang giao tranh hoặc chờ tải chưa cần bấm ngay, xuất action `wait` với `num=3200` và `done=false`. Chỉ đặt `done=true` khi trận đấu/nhiệm vụ đã kết thúc hoàn toàn.')
        : (step >= maxSteps ? 'Đây là bước cuối cùng, bắt buộc đặt done=true và tóm tắt kết quả.' : ''));

    const antiLoop = buildAntiLoopContext(hist, goal, { isContinuous, verificationNote });
    const earlyDispatched = [];
    let inspectedRawCount = 0;
    let loopBlocked = false;

    if (wantNdjsonStream) {
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
    }

    const onPartialText = wantNdjsonStream
      ? partial => {
          if (res.destroyed || res.writableEnded) return;
          const extracted = extractCompletedActionsFromPartialJson(partial);
          while (inspectedRawCount < extracted.length && earlyDispatched.length < 6) {
            const cand = extracted[inspectedRawCount++];
            const check = antiLoop.filterAction(cand);
            if (check.blocked) {
              loopBlocked = true;
              continue;
            }
            if (!check.allowed) continue;
            // Stream the very first executable action immediately (300-500ms head start while reply generates!)
            if (earlyDispatched.length === 0 && check.normalized.kind !== 'wait') {
              earlyDispatched.push(check.normalized);
              runtimeStats.earlyStreamActions += 1;
              try {
                res.write(JSON.stringify({ type: 'early_action', index: 0, action: check.normalized }) + '\n');
              } catch {}
            }
          }
        }
      : null;

    try {
      const rawPlanText = await callVisionPlannerStream({
        frames,
        focusCrop,
        focusCropLabel,
        userPromptText,
        onPartialText,
      });

      let plan = null;
      try {
        plan = JSON.parse(rawPlanText);
      } catch {
        const m = rawPlanText.match(/\{[\s\S]*\}/);
        if (m) {
          try { plan = JSON.parse(m[0]); } catch {}
        }
      }
      if (!plan || typeof plan !== 'object') {
        const errPayload = { ok: false, error: 'Model did not return valid JSON plan', raw: rawPlanText.slice(0, 220) };
        if (wantNdjsonStream) {
          res.end(JSON.stringify({ type: 'plan_error', ...errPayload }) + '\n');
        } else {
          sendJson(res, 502, errPayload);
        }
        return;
      }

      const reply = String(plan.reply || '')
        .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

      const outSubgoals = Array.isArray(plan.subgoals)
        ? plan.subgoals
            .filter(sg => sg && typeof sg.title === 'string' && sg.title.trim())
            .slice(0, 8)
            .map(sg => ({ title: sg.title.trim().slice(0, 100), done: Boolean(sg.done) }))
        : prevSubgoals;

      const rawActions = Array.isArray(plan.actions) ? plan.actions.slice(0, 6) : [];
      const freshAntiLoop = buildAntiLoopContext(hist, goal, { isContinuous, verificationNote });
      const actions = [];

      if (earlyDispatched.length > 0) {
        actions.push(earlyDispatched[0]);
      }

      const startIdx = earlyDispatched.length > 0 ? 1 : 0;
      for (let idx = startIdx; idx < rawActions.length; idx++) {
        const check = freshAntiLoop.filterAction(rawActions[idx]);
        if (check.blocked) {
          loopBlocked = true;
          continue;
        }
        if (check.allowed) {
          actions.push(check.normalized);
        }
      }

      const nonWaitActions = actions.filter(a => a.kind !== 'wait');
      const onlyOpen = nonWaitActions.length > 0 && nonWaitActions.every(a => a.kind === 'open');
      const hasMultiStepIntent =
        isContinuous ||
        /\b(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then|soạn|gửi|điền|viết|bấm\s+vào|chọn|phát\s+bài)\b/iu.test(goal) ||
        outSubgoals.some(sg => !sg.done);
      let done = Boolean(plan.done);
      if (isContinuous) {
        if (step >= maxSteps) done = true;
        if (!done && actions.length === 0) {
          actions.push(makeAction('wait', { num: 2800 }));
        }
      } else if (step >= maxSteps || loopBlocked || nonWaitActions.length === 0 || (onlyOpen && !hasMultiStepIntent)) {
        done = true;
      }
      const finalActions = (!isContinuous && done && earlyDispatched.length === 0) ? nonWaitActions : actions;
      const durationMs = Math.max(1, Date.now() - t0);

      recordSessionTurn(goal, reply, finalActions);
      if (runtimeStats.lastItem && runtimeStats.lastItem.text === goal) {
        runtimeStats.lastItem.reply = reply || runtimeStats.lastItem.reply;
        runtimeStats.lastItem.mode = 'agent';
        runtimeStats.lastItem.durationMs = (runtimeStats.lastItem.durationMs || 0) + durationMs;
      } else if (step === 1) {
        const item = {
          at: new Date().toISOString(),
          text: goal,
          reply,
          mode: 'agent',
          audioSec: speculativeAudioSec,
          durationMs,
        };
        runtimeStats.totalCount += 1;
        runtimeStats.lastItem = item;
        runtimeStats.recentItems.unshift(item);
        if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
      }
      broadcastStatus();

      const donePayload = {
        ok: true,
        step,
        reply,
        done,
        continuous: isContinuous,
        subgoals: outSubgoals,
        actions: finalActions,
        earlyCount: earlyDispatched.length,
        durationMs,
      };

      if (wantNdjsonStream) {
        res.end(JSON.stringify({ type: 'plan_done', ...donePayload }) + '\n');
      } else {
        sendJson(res, 200, donePayload);
      }
    } catch (err) {
      const errMsg = err?.message || 'Agent execution failed';
      if (wantNdjsonStream) {
        res.end(JSON.stringify({ type: 'plan_error', ok: false, error: errMsg }) + '\n');
      } else {
        sendJson(res, 502, { error: errMsg });
      }
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  try { writeFileSync(PID_PATH, String(process.pid), 'ascii'); } catch {}
  console.log(`[skydive-desktop-agent v${APP_VERSION}] listening on http://${HOST}:${PORT}`);
});
