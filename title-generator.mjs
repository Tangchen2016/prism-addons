/**
 * prism-addons/title-generator.mjs — Persistent agy CLI worker & atomic state store for Chinese conversation titles
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const STARTUP_TIMEOUT_MS = 25000;
const WARMUP_TIMEOUT_MS = 60000;
const TURN_TIMEOUT_MS = 45000;
const STOP_KILL_TIMEOUT_MS = 4000;
const MAX_TURNS_PER_WORKER = 40;

const CJK_GLOBAL_RE = /[\u4e00-\u9fff]/g;

export const CHINESE_TITLE_SYSTEM_INSTRUCTION = [
  '你是对话标题生成器。根据对话的用户提问、助手回复摘要与原始英文标题，提炼一个准确的中文标题。',
  '严格遵守以下规则：',
  '1. 以简体中文为主，长度控制在 5~16 个字之间，直接概括核心任务或问题。',
  '2. 常见的技术缩写与专有名词可直接保留（例如 OCR、Codex、README、Tab、UI、MCP、Gemini、Antigravity、Claude 等）。',
  '3. 严禁把中文专有名词拼音化（若原始英文标题含拼音，必须根据上下文还原为真实中文名称）。',
  '4. 结合上下文判断真实意图：例如 /swarm 是多智能体协作而不是 Docker Swarm；开头只是“hi/你好”等打招呼时看后续真实任务，只有全程真的只是问候才写“简单问候”或“日常打招呼”。',
  '5. 单条生成时只输出标题本身：不要任何前缀、引号、书名号、序号、Markdown 标记、句号或换行；批量生成时只输出合法 JSON 对象，不要任何解释或代码块标记。',
  '6. 绝对不要调用任何工具，直接输出文本。'
].join('\n');

export function resolveAgyCliBinary({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const isWin = platform === 'win32';
  const candidates = [
    env.AGY_BIN,
    ...(isWin
      ? [
          path.join(homedir, '.local', 'bin', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.cmd'),
          path.join(env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'bin', 'agy.exe')
        ]
      : [
          path.join(homedir, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy'
        ])
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }

  try {
    const probe = spawnSync(isWin ? 'where' : 'which', ['agy'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true
    });
    if (probe.status === 0) {
      const found = String(probe.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (found) return found;
    }
  } catch {}

  return '';
}

export function cleanChineseTitle(raw) {
  if (!raw) return '';
  let text = String(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!text) return '';

  text = text
    .replace(/^(?:标题|中文标题|对话标题|title)\s*[:：\-]\s*/i, '')
    .replace(/^(?:\d+[.)、]|[-*+•])\s+/, '')
    .replace(/^[#>*`\s"“'‘《「【]+/, '')
    .replace(/[`\s"”'’》」】。.!！:：]+$/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text || text.length < 2 || text.length > 42) return '';
  const cjkCount = (text.match(CJK_GLOBAL_RE) || []).length;
  if (cjkCount < 2) return '';
  return text;
}

export function loadTitleState(statePath) {
  const empty = { version: 1, processed: {}, failed: {} };
  if (!statePath) return empty;
  try {
    if (!fs.existsSync(statePath)) return empty;
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      version: 1,
      processed: parsed.processed && typeof parsed.processed === 'object' ? parsed.processed : {},
      failed: parsed.failed && typeof parsed.failed === 'object' ? parsed.failed : {}
    };
  } catch {
    return empty;
  }
}

export function saveTitleState(statePath, state) {
  if (!statePath) return false;
  try {
    const dir = path.dirname(statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
    const normalized = {
      version: 1,
      processed: state?.processed && typeof state.processed === 'object' ? state.processed : {},
      failed: state?.failed && typeof state.failed === 'object' ? state.failed : {}
    };
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, statePath);
    return true;
  } catch {
    return false;
  }
}

function deriveEffortFromModelId(modelId) {
  const s = String(modelId || '').trim();
  if (/\((?:minimal|low|medium|high|xhigh|max)\)$/i.test(s)) return '';
  const m = s.toLowerCase().match(/-(minimal|low|medium|high|xhigh|max)$/);
  return m ? m[1] : '';
}

function sanitizeModelId(rawModel) {
  const m = typeof rawModel === 'string' ? rawModel.trim() : '';
  return m && !m.startsWith('-') && /^[a-zA-Z0-9._:/() -]+$/.test(m) ? m : 'Gemini 4 Hydrogen (High)';
}

function buildSinglePrompt({ currentTitle = '', userMessages = '', assistantReply = '' } = {}) {
  return [
    '请为下面这个对话生成一个简洁准确的中文标题（仅输出 5~16 字的中文标题本身，无引号无解释）：',
    currentTitle ? `当前英文标题：${currentTitle}` : '',
    userMessages ? `用户提问：\n${userMessages}` : '用户提问：（暂无）',
    assistantReply ? `助手回复摘要：\n${assistantReply}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');
}

function buildBatchPrompt(items) {
  const payload = items.map((item) => ({
    id: item.conversationId,
    currentTitle: item.title || '',
    userMessages: item.userMessages || '',
    assistantReply: item.assistantReply || ''
  }));
  return [
    '请为以下多个对话分别生成简洁准确的中文标题（每条 5~16 字）。',
    '严格只输出一个 JSON 对象，key 为每条的 id，value 为对应的中文标题字符串；不要输出 Markdown 代码块、解释或多余文本：',
    JSON.stringify(payload, null, 2)
  ].join('\n\n');
}

function extractJsonObject(raw) {
  const text = String(raw || '')
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first === -1 || last <= first) return null;
  try {
    const parsed = JSON.parse(text.slice(first, last + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function createChineseTitleGenerator({
  model = 'Gemini 4 Hydrogen (High)',
  idleTimeoutMs = 90000
} = {}) {
  const targetModel = sanitizeModelId(model);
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
        stop();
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
    if (queue.length > 0 && !proc) {
      scheduleStart(150);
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
      if (!stopped && queue.length > 0) ensureStarted();
    }, delayMs);
  }

  function stop({ wantRestart = false } = {}) {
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
      stopped = true;
    }
    pendingStart = Boolean(wantRestart);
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
        cur.resolve('');
      }
    }
    if (!wantRestart) {
      while (queue.length > 0) {
        const dropped = queue.shift();
        dropped.resolve('');
      }
    }
    if (old) {
      retireChild(old, { wantRestart });
    } else if (wantRestart && stoppingProcs.size === 0 && !stopped && queue.length > 0) {
      pendingStart = false;
      scheduleStart(150);
    }
  }

  function restart() {
    stop({ wantRestart: queue.length > 0 });
  }

  function sendWarmup(owner) {
    if (pending || warmed || proc !== owner) return;
    const warmupPrompt = `${CHINESE_TITLE_SYSTEM_INSTRUCTION}\n\n收到以上规则请只回复：OK`;
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.isWarmup && pending.owner === owner) {
        pending = null;
        restart();
      }
    }, WARMUP_TIMEOUT_MS);

    pending = {
      owner,
      isWarmup: true,
      settled: true,
      chunks: [],
      resolve: () => {},
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: warmupPrompt } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      if (proc === owner) restart();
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
    const owner = proc;
    const item = queue.shift();
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.owner === owner && pending.resolve === item.resolve) {
        const cur = pending;
        pending = null;
        if (!cur.settled) {
          cur.settled = true;
          item.resolve('');
        }
        restart();
      }
    }, TURN_TIMEOUT_MS);

    pending = {
      owner,
      isWarmup: false,
      settled: false,
      chunks: [],
      resolve: item.resolve,
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: item.promptText } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      item.resolve('');
      if (proc === owner) restart();
    }
  }

  function ensureStarted() {
    stopped = false;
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
      const effortFlag = deriveEffortFromModelId(targetModel);
      const args = ['--model', targetModel];
      if (effortFlag) {
        args.push('--effort', effortFlag);
      }
      args.push(
        '--disable-slash-commands',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json'
      );
      child = spawn(
        bin,
        args,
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
        if (queue.length > 0) {
          const failedItem = queue.shift();
          failedItem?.resolve('');
        }
        restart();
      }
    }, STARTUP_TIMEOUT_MS);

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
          if (su && su.step_type === 'agent_response' && pending && pending.owner === child) {
            if (su.text_delta) pending.chunks.push(String(su.text_delta));
            if (su.state === 'DONE' && !pending.settled && pending.chunks.length > 0) {
              pending.settled = true;
              pending.resolve(pending.chunks.join('').trim());
            }
          }
        } else if (evt.event === 'result') {
          const cur = pending && pending.owner === child ? pending : null;
          if (cur) {
            pending = null;
            clearTimeout(cur.timer);
            if (!cur.settled) {
              cur.settled = true;
              if (evt.result && evt.result.status && evt.result.status !== 'SUCCESS') {
                console.error('[prism-addons] agy result status:', evt.result.status, evt.result.error || '');
              }
              const raw = String((evt.result && evt.result.response) || cur.chunks.join('') || '').trim();
              cur.resolve(raw);
            }
          }
          if (!warmed) {
            warmed = true;
            consecutivePreWarmupFailures = 0;
          } else {
            turns += 1;
          }
          if (turns >= MAX_TURNS_PER_WORKER) {
            restart();
            return;
          }
          drain();
        }
      }
    });

    child.on('error', () => {
      if (proc !== child) return;
      stop({ wantRestart: false });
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
          cur.resolve('');
        }
      }
      if (!wasWarmed) {
        consecutivePreWarmupFailures += 1;
        if (consecutivePreWarmupFailures >= 3) {
          consecutivePreWarmupFailures = 0;
          while (queue.length > 0) {
            const dropped = queue.shift();
            dropped.resolve('');
          }
          return;
        }
      }
      if (queue.length > 0 && !stopped) {
        scheduleStart(500);
      }
    });

    return true;
  }

  function runPrompt(promptText) {
    return new Promise((resolve) => {
      queue.push({ promptText, resolve });
      if (!ensureStarted()) {
        const idx = queue.findIndex((q) => q.resolve === resolve);
        if (idx !== -1) queue.splice(idx, 1);
        resolve('');
        return;
      }
      if (warmed) drain();
    });
  }

  async function generateSingle(ctx) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const raw = await runPrompt(buildSinglePrompt(ctx));
      const cleaned = cleanChineseTitle(raw);
      if (cleaned) return cleaned;
      if (raw) {
        console.error(`[prism-addons] cleanChineseTitle rejected (attempt ${attempt + 1}): ${JSON.stringify(raw)}`);
      }
    }
    return '';
  }

  async function generateBatch(items, { chunkSize = 8, onChunkDone } = {}) {
    const results = new Map();
    if (!Array.isArray(items) || items.length === 0) return results;
    const step = Math.max(1, Math.min(12, Number(chunkSize) || 8));

    for (let i = 0; i < items.length; i += step) {
      const chunk = items.slice(i, i + step);
      const chunkMap = new Map();

      if (chunk.length > 1) {
        const raw = await runPrompt(buildBatchPrompt(chunk));
        const obj = extractJsonObject(raw);
        if (obj) {
          for (const item of chunk) {
            const candidate = obj[item.conversationId] || obj[item.conversationId.slice(0, 8)];
            const cleaned = cleanChineseTitle(candidate);
            if (cleaned) {
              chunkMap.set(item.conversationId, cleaned);
              results.set(item.conversationId, cleaned);
            }
          }
        }
      }

      for (const item of chunk) {
        if (chunkMap.has(item.conversationId)) continue;
        const single = await generateSingle({
          currentTitle: item.title,
          userMessages: item.userMessages,
          assistantReply: item.assistantReply
        });
        if (single) {
          chunkMap.set(item.conversationId, single);
          results.set(item.conversationId, single);
        }
      }

      if (typeof onChunkDone === 'function') {
        try {
          await onChunkDone(chunkMap, chunk);
        } catch {}
      }
    }

    return results;
  }

  return {
    generateSingle,
    generateBatch,
    stop: () => stop({ wantRestart: false })
  };
}
