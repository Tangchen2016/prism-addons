/**
 * prism-addons/agy-openai-bridge.mjs — Loopback-only OpenAI-compatible HTTP bridge backed by local agy CLI
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveAgyCliBinary } from './title-generator.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 18731;
const DEFAULT_MODEL = 'gemini-3.8-flash-low';
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const STARTUP_TIMEOUT_MS = 25000;
const WARMUP_TIMEOUT_MS = 45000;
const REQUEST_TIMEOUT_MS = 14000;
const STOP_KILL_TIMEOUT_MS = 4000;
const MAX_TURNS_PER_WORKER = 40;
const MAX_BODY_BYTES = 512 * 1024;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

const FALLBACK_MODELS = [
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-minimal',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-high'
];

const WARMUP_PROMPT =
  '你是严格遵守指令的纯文本生成助手。规则：1. 绝对不要调用任何工具或命令；2. 不要输出思考过程、解释、前缀或 Markdown 包装；3. 严格按每次用户输入里的格式要求直接输出最终文本。收到请只回复：OK';

const ANTI_REPEAT_CONSTRAINT =
  '额外硬性约束：绝对不要重复或复读历史对话中用户最近 2 轮已发送过的原话；只输出一条简短直接的中文/对应语言下一步指令（无引号无句号），或若任务已完成且无明确下一步则只输出 NOTHING。';

function deriveEffortFromModelId(modelId) {
  const m = String(modelId || '')
    .trim()
    .toLowerCase()
    .match(/-(minimal|low|medium|high|xhigh|max)$/);
  return m ? m[1] : 'low';
}

function sanitizeModelId(rawModel, fallback = DEFAULT_MODEL) {
  const m = typeof rawModel === 'string' ? rawModel.trim() : '';
  return m && !m.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(m) ? m : fallback;
}

function stripAnsiAndCr(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r/g, '\n');
}

function parseAgyModelsOutput(raw) {
  const clean = stripAnsiAndCr(raw);
  const seen = new Set();
  const out = [];
  for (const line of clean.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([a-z0-9][a-z0-9._-]*-[a-z0-9._-]+)\s+\S/i);
    if (m && m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      out.push(m[1]);
    }
  }
  return out;
}

function stripThinkTags(text) {
  return String(text || '')
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .trim();
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function buildPromptFromMessages(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const sysParts = [];
  const nonSys = [];
  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || 'user').trim().toLowerCase();
    const txt = extractTextContent(msg.content).trim();
    if (!txt) continue;
    if (role === 'system' || role === 'developer') {
      sysParts.push(txt);
    } else {
      nonSys.push({ role: role === 'assistant' ? 'Assistant' : 'User', text: txt });
    }
  }

  const parts = ['[独立请求 — 仅基于下方对话作答，忽略此前轮次内容，不要调用任何工具]'];
  if (sysParts.length > 0) {
    parts.push(`[系统指令]\n${sysParts.join('\n\n')}`);
  }

  if (nonSys.length > 0) {
    const last = nonSys[nonSys.length - 1];
    const history = nonSys.slice(0, -1);
    if (history.length > 0) {
      parts.push(
        `[历史对话]\n${history.map((m) => `${m.role}: ${m.text}`).join('\n\n')}`
      );
    }
    if (last.text.includes('[SAMPLING_INSTRUCTION')) {
      parts.push(`[任务指令]\n${last.text}\n\n${ANTI_REPEAT_CONSTRAINT}`);
    } else {
      parts.push(`[当前输入]\n${last.role}: ${last.text}`);
    }
  }

  return parts.join('\n\n');
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        finish(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        finish(null, raw ? JSON.parse(raw) : {});
      } catch {
        finish(new Error('Invalid JSON body'));
      }
    });
    req.on('error', (err) => finish(err));
  });
}

function sendJson(res, statusCode, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

export function createAgyOpenAiBridge({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  defaultModel = DEFAULT_MODEL,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
} = {}) {
  const safeDefaultModel = sanitizeModelId(defaultModel, DEFAULT_MODEL);
  let activeModel = safeDefaultModel;
  let server = null;
  let proc = null;
  let warmed = false;
  let turns = 0;
  let pending = null;
  let starting = false;
  let pendingStart = false;
  let startupTimer = null;
  let idleTimer = null;
  let restartTimer = null;
  let stopped = false;
  let consecutivePreWarmupFailures = 0;
  let cachedModelsAt = 0;
  let cachedModels = null;

  const stoppingProcs = new Set();
  const stoppingKillTimers = new Map();
  const queue = [];

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleStop() {
    clearIdleTimer();
    if (!idleTimeoutMs || idleTimeoutMs <= 0 || !proc) return;
    if (pending || queue.length > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!pending && queue.length === 0) {
        stopWorker({ wantRestart: false });
      }
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function destroyChildStreams(child) {
    if (!child) return;
    try { child.stdin?.destroy?.(); } catch {}
    try { child.stdout?.destroy?.(); } catch {}
    try { child.stderr?.destroy?.(); } catch {}
  }

  function clearStoppingChild(child) {
    if (!child) return;
    stoppingProcs.delete(child);
    const kt = stoppingKillTimers.get(child);
    if (kt) {
      clearTimeout(kt);
      stoppingKillTimers.delete(child);
    }
    destroyChildStreams(child);
  }

  function maybeRestartAfterStopping() {
    if (stoppingProcs.size > 0 || !pendingStart || stopped) return;
    pendingStart = false;
    if (!proc && (queue.length > 0 || server?.listening)) {
      scheduleStart(120);
    }
  }

  function retireChild(child, { wantRestart = false } = {}) {
    if (!child) return;
    if (wantRestart) pendingStart = true;
    const alreadyExited =
      (child.exitCode !== null && child.exitCode !== undefined) ||
      (child.signalCode !== null && child.signalCode !== undefined);
    if (alreadyExited) {
      clearStoppingChild(child);
      maybeRestartAfterStopping();
      return;
    }

    if (!stoppingProcs.has(child)) {
      stoppingProcs.add(child);
      const finalizeStopped = () => {
        if (!stoppingProcs.has(child)) return;
        clearStoppingChild(child);
        maybeRestartAfterStopping();
      };
      child.once?.('exit', finalizeStopped);
      child.once?.('close', finalizeStopped);
      const killTimer = setTimeout(() => {
        stoppingKillTimers.delete(child);
        const stillAlive =
          (child.exitCode === null || child.exitCode === undefined) &&
          (child.signalCode === null || child.signalCode === undefined);
        if (stillAlive) {
          try { child.kill('SIGKILL'); } catch { finalizeStopped(); return; }
        } else {
          finalizeStopped();
          return;
        }
        destroyChildStreams(child);
      }, STOP_KILL_TIMEOUT_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      stoppingKillTimers.set(child, killTimer);
    }

    try { child.stdin?.end?.(); } catch {}
    try {
      child.kill('SIGTERM');
    } catch {
      clearStoppingChild(child);
      maybeRestartAfterStopping();
    }
  }

  function scheduleStart(delayMs) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!stopped) ensureStarted();
    }, delayMs);
    if (typeof restartTimer.unref === 'function') restartTimer.unref();
  }

  function stopWorker({ wantRestart = false } = {}) {
    clearIdleTimer();
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (!wantRestart) {
      pendingStart = false;
    } else {
      pendingStart = true;
    }
    const old = proc;
    proc = null;
    warmed = false;
    turns = 0;
    if (pending) {
      const cur = pending;
      pending = null;
      clearTimeout(cur.timer);
      if (!cur.settled) {
        cur.settled = true;
        cur.reject(new Error('agy worker restarted'));
      }
    }
    if (!wantRestart) {
      while (queue.length > 0) {
        const dropped = queue.shift();
        if (!dropped.settled) {
          dropped.settled = true;
          clearTimeout(dropped.waitTimer);
          dropped.reject(new Error('agy worker stopped'));
        }
      }
    }
    if (old) {
      retireChild(old, { wantRestart });
    } else if (wantRestart && stoppingProcs.size === 0 && !stopped) {
      pendingStart = false;
      scheduleStart(120);
    }
  }

  function sendWarmup(owner) {
    if (pending || warmed || proc !== owner) return;
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.isWarmup && pending.owner === owner) {
        pending = null;
        stopWorker({ wantRestart: queue.length > 0 });
      }
    }, WARMUP_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    pending = {
      owner,
      isWarmup: true,
      settled: true,
      chunks: [],
      resolve: () => {},
      reject: () => {},
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: WARMUP_PROMPT } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      if (proc === owner) stopWorker({ wantRestart: queue.length > 0 });
    }
  }

  function drain() {
    clearIdleTimer();
    if (pending || !warmed || queue.length === 0) {
      if (!pending && warmed && queue.length === 0) {
        scheduleIdleStop();
      }
      return;
    }
    if (!proc || proc.killed || proc.exitCode !== null) {
      ensureStarted();
      return;
    }

    const item = queue.shift();
    if (!item || item.settled) {
      drain();
      return;
    }

    if (item.model && item.model !== activeModel) {
      queue.unshift(item);
      activeModel = item.model;
      stopWorker({ wantRestart: true });
      return;
    }

    clearTimeout(item.waitTimer);
    const owner = proc;
    const remainingMs = Math.max(2500, item.deadlineAt - Date.now());
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.owner === owner && pending.id === item.id) {
        const cur = pending;
        pending = null;
        if (!cur.settled) {
          cur.settled = true;
          const err = new Error('agy CLI request timed out');
          err.code = 'TIMEOUT';
          cur.reject(err);
        }
        stopWorker({ wantRestart: queue.length > 0 });
      }
    }, remainingMs);
    if (typeof timer.unref === 'function') timer.unref();

    pending = {
      id: item.id,
      owner,
      isWarmup: false,
      settled: false,
      chunks: [],
      resolve: (val) => {
        if (item.settled) return;
        item.settled = true;
        item.resolve(val);
      },
      reject: (err) => {
        if (item.settled) return;
        item.settled = true;
        item.reject(err);
      },
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: item.promptText } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) {
        const cur = pending;
        pending = null;
        cur.reject(new Error('Failed to write to agy worker'));
      }
      if (proc === owner) stopWorker({ wantRestart: queue.length > 0 });
    }
  }

  function ensureStarted() {
    if (stopped) return false;
    clearIdleTimer();
    if (proc && !proc.killed && proc.exitCode === null) return true;
    if (stoppingProcs.size > 0) {
      pendingStart = true;
      return true;
    }
    if (starting) return true;

    const bin = resolveAgyCliBinary();
    if (!bin) return false;

    starting = true;
    pendingStart = false;
    warmed = false;
    turns = 0;

    let child;
    try {
      const isWin = process.platform === 'win32';
      const home = os.homedir();
      const extraPath = isWin
        ? ''
        : `${path.join(home, '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
      const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
      const effortFlag = deriveEffortFromModelId(activeModel);
      child = spawn(
        bin,
        [
          '--model',
          activeModel,
          '--effort',
          effortFlag,
          '--disable-slash-commands',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json'
        ],
        {
          cwd: os.tmpdir(),
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: useShell,
          windowsHide: true,
          env: {
            ...process.env,
            HOME: process.env.HOME || home,
            PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
          }
        }
      );
    } catch {
      starting = false;
      return false;
    }

    proc = child;
    starting = false;
    let childBuf = '';
    if (child.stderr && typeof child.stderr.resume === 'function') {
      child.stderr.resume();
    }

    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (proc === child && !warmed && !pending) {
        stopWorker({ wantRestart: queue.length > 0 });
      }
    }, STARTUP_TIMEOUT_MS);
    if (typeof startupTimer.unref === 'function') startupTimer.unref();

    child.stdout.on('data', (chunk) => {
      if (proc !== child) return;
      childBuf += chunk.toString('utf8');
      const lines = childBuf.split('\n');
      childBuf = lines.pop() || '';
      for (const line of lines) {
        if (proc !== child) return;
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        if (evt.event === 'init') {
          if (startupTimer) {
            clearTimeout(startupTimer);
            startupTimer = null;
          }
          sendWarmup(child);
        } else if (evt.event === 'step_update') {
          const su = evt.step_update;
          if (su && su.step_type === 'agent_response' && pending && pending.owner === child && !pending.isWarmup) {
            if (su.text_delta) pending.chunks.push(String(su.text_delta));
          }
        } else if (evt.event === 'result') {
          const cur = pending && pending.owner === child ? pending : null;
          if (cur) {
            pending = null;
            clearTimeout(cur.timer);
            if (!cur.isWarmup && !cur.settled) {
              cur.settled = true;
              if (evt.result && evt.result.status && evt.result.status !== 'SUCCESS') {
                const msg = String(evt.result.error || `agy CLI status: ${evt.result.status}`);
                cur.reject(new Error(msg));
              } else {
                const raw = String((evt.result && evt.result.response) || cur.chunks.join('') || '').trim();
                cur.resolve(raw);
              }
            }
          }
          if (!warmed) {
            warmed = true;
            consecutivePreWarmupFailures = 0;
          } else {
            turns += 1;
          }
          if (turns >= MAX_TURNS_PER_WORKER) {
            stopWorker({ wantRestart: true });
            return;
          }
          drain();
        }
      }
    });

    child.on('error', () => {
      if (proc !== child) return;
      stopWorker({ wantRestart: false });
    });

    child.on('exit', () => {
      destroyChildStreams(child);
      if (proc !== child) return;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      const wasWarmed = warmed;
      warmed = false;
      proc = null;
      if (pending && pending.owner === child) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        if (!cur.settled) {
          cur.settled = true;
          cur.reject(new Error('agy CLI exited unexpectedly'));
        }
      }
      if (!wasWarmed) {
        consecutivePreWarmupFailures += 1;
        if (consecutivePreWarmupFailures >= 3) {
          consecutivePreWarmupFailures = 0;
          while (queue.length > 0) {
            const dropped = queue.shift();
            if (!dropped.settled) {
              dropped.settled = true;
              clearTimeout(dropped.waitTimer);
              dropped.reject(new Error('agy CLI unavailable'));
            }
          }
          return;
        }
      }
      if (queue.length > 0 && !stopped) {
        scheduleStart(400);
      }
    });

    return true;
  }

  let reqSeq = 0;
  function completeWithWorker(promptText, requestedModel) {
    return new Promise((resolve, reject) => {
      const id = ++reqSeq;
      const deadlineAt = Date.now() + REQUEST_TIMEOUT_MS;
      const item = {
        id,
        promptText,
        model: requestedModel,
        deadlineAt,
        settled: false,
        resolve,
        reject,
        waitTimer: null
      };
      item.waitTimer = setTimeout(() => {
        const idx = queue.indexOf(item);
        if (idx !== -1) queue.splice(idx, 1);
        if (!item.settled) {
          item.settled = true;
          const err = new Error('agy CLI queue timed out');
          err.code = 'TIMEOUT';
          reject(err);
        }
      }, REQUEST_TIMEOUT_MS);
      if (typeof item.waitTimer.unref === 'function') item.waitTimer.unref();

      queue.push(item);

      if (!pending && warmed && proc && proc.exitCode === null && requestedModel !== activeModel) {
        activeModel = requestedModel;
        stopWorker({ wantRestart: true });
        return;
      }

      if (!proc && !starting && stoppingProcs.size === 0) {
        activeModel = requestedModel;
      }

      if (!ensureStarted()) {
        const idx = queue.indexOf(item);
        if (idx !== -1) queue.splice(idx, 1);
        clearTimeout(item.waitTimer);
        if (!item.settled) {
          item.settled = true;
          reject(new Error('agy CLI binary not found'));
        }
        return;
      }

      if (warmed) drain();
    });
  }

  let inflightModelsPromise = null;

  function listAvailableModels() {
    if (cachedModels && Date.now() - cachedModelsAt < MODELS_CACHE_TTL_MS) {
      return Promise.resolve(cachedModels);
    }
    if (inflightModelsPromise) return inflightModelsPromise;
    const bin = resolveAgyCliBinary();
    if (!bin) return Promise.resolve(FALLBACK_MODELS);

    inflightModelsPromise = new Promise((resolve) => {
      let stdout = '';
      let settled = false;
      const finish = (models) => {
        if (settled) return;
        settled = true;
        clearTimeout(tm);
        inflightModelsPromise = null;
        if (models && models.length > 0) {
          cachedModels = models;
          cachedModelsAt = Date.now();
          resolve(models);
        } else {
          resolve(FALLBACK_MODELS);
        }
      };

      const isWin = process.platform === 'win32';
      const home = os.homedir();
      const extraPath = isWin ? '' : `${path.join(home, '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
      let child;
      try {
        child = spawn(bin, ['models'], {
          cwd: os.tmpdir(),
          stdio: ['ignore', 'pipe', 'ignore'],
          shell: isWin && /\.(cmd|bat)$/i.test(bin),
          windowsHide: true,
          env: {
            ...process.env,
            HOME: process.env.HOME || home,
            PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
          }
        });
      } catch {
        finish([]);
        return;
      }

      const tm = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        finish(parseAgyModelsOutput(stdout));
      }, 12000);
      if (typeof tm.unref === 'function') tm.unref();

      child.stdout?.on('data', (d) => {
        if (stdout.length < 65536) stdout += d.toString('utf8');
      });
      child.on('error', () => finish([]));
      child.on('close', () => finish(parseAgyModelsOutput(stdout)));
    });
    return inflightModelsPromise;
  }

  async function handleRequest(req, res) {
    const urlPath = String(req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, {
        ok: true,
        host,
        port,
        model: activeModel,
        warmed,
        running: Boolean(proc && !proc.killed && proc.exitCode === null)
      });
      return;
    }

    if (req.method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models')) {
      const models = await listAvailableModels();
      const created = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: 'list',
        data: models.map((id) => ({
          id,
          object: 'model',
          created,
          owned_by: 'antigravity-cli'
        }))
      });
      return;
    }

    if (req.method === 'POST' && (urlPath === '/v1/chat/completions' || urlPath === '/chat/completions')) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { error: { message: err.message || 'Invalid request', type: 'invalid_request_error' } });
        return;
      }

      const requestedModel = sanitizeModelId(body?.model || safeDefaultModel, safeDefaultModel);
      const promptText = buildPromptFromMessages(body?.messages);
      if (!promptText) {
        sendJson(res, 400, { error: { message: 'messages array is required', type: 'invalid_request_error' } });
        return;
      }

      try {
        const rawText = await completeWithWorker(promptText, requestedModel);
        const content = stripThinkTags(rawText);
        const created = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          id: `chatcmpl-agy-${created}-${reqSeq}`,
          object: 'chat.completion',
          created,
          model: requestedModel,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content
              },
              finish_reason: 'stop'
            }
          ],
          usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0
          }
        });
      } catch (err) {
        const status = err?.code === 'TIMEOUT' ? 504 : 502;
        sendJson(res, status, {
          error: {
            message: String(err?.message || 'agy bridge failure'),
            type: err?.code === 'TIMEOUT' ? 'timeout_error' : 'upstream_error'
          }
        });
      }
      return;
    }

    sendJson(res, 404, { error: { message: 'Not found', type: 'not_found_error' } });
  }

  function start() {
    if (server) return true;
    stopped = false;
    server = http.createServer((req, res) => {
      void handleRequest(req, res).catch((err) => {
        sendJson(res, 500, { error: { message: String(err?.message || 'Internal bridge error') } });
      });
    });
    server.on('error', (err) => {
      console.error(`[prism-addons] agy-openai-bridge server error on ${host}:${port}:`, err?.message || err);
    });
    server.listen(port, host, () => {
      // Pre-warm default model & model catalog asynchronously after listening
      setTimeout(() => {
        if (!stopped && server?.listening) {
          ensureStarted();
          void listAvailableModels();
        }
      }, 50).unref?.();
    });
    server.unref?.();
    return true;
  }

  function stop() {
    stopped = true;
    stopWorker({ wantRestart: false });
    if (server) {
      const s = server;
      server = null;
      try { s.close(); } catch {}
    }
  }

  function isRunning() {
    return Boolean(server?.listening);
  }

  function getStatus() {
    return {
      running: isRunning(),
      host,
      port,
      activeModel,
      warmed,
      workerAlive: Boolean(proc && !proc.killed && proc.exitCode === null),
      turns
    };
  }

  return { start, stop, isRunning, getStatus };
}
