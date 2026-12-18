#!/usr/bin/env node
/**
 * prism-addons/daemon.mjs — Standalone hot-reloading CDP addon injector for Antigravity + obsidian-prism
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readConversationPreviews,
  readRecentConversationPreviews,
  readConversationTimestamps,
  getSummariesDbSignature,
  listEnglishTitledConversations,
  getConversationSummaryTitle,
  readConversationTitleContext
} from './preview-reader.mjs';
import {
  createChineseTitleGenerator,
  loadTitleState,
  saveTitleState
} from './title-generator.mjs';
import { createAgyOpenAiBridge } from './agy-openai-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_PATH = path.join(__dirname, 'config.json');
const CSS_PATH = path.join(__dirname, 'addons.css');
const JS_PATH = path.join(__dirname, 'addons.js');
const STATE_PATH = path.join(__dirname, 'titles-state.json');
const SUGGESTER_CACHE_PATH = path.join(__dirname, 'suggester-cache.json');
const VERSION_META_PATH = path.join(__dirname, '.version.json');
const UPDATE_REPO_SLUG = 'Tangchen2016/prism-addons';
const UPDATE_BRANCH = 'main';
const UPDATE_FILES = [
  'package.json',
  'addons.js',
  'addons.css',
  'daemon.mjs',
  'ctl.mjs',
  'preview-reader.mjs',
  'title-generator.mjs',
  'agy-openai-bridge.mjs'
];
const PKG_PATH = path.join(__dirname, 'package.json');

function readPkgVersion() {
  try {
    if (!fs.existsSync(PKG_PATH)) return '1.0.0';
    const parsed = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    return typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '1.0.0';
  } catch {
    return '1.0.0';
  }
}
const MAX_SUGGESTER_CACHE_ENTRIES = 60;
const PID_FILE = path.join(os.tmpdir(), 'ag-prism-addons.pid');

const runOnce = process.argv.includes('--once');
const SYNC_INTERVAL_MS = 2000;
const AUTO_TITLE_POLL_MS = 4000;
const AUTO_TITLE_DEBOUNCE_MS = 4000;

function readMtimeSig(p) {
  try {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : '0:0';
  } catch {
    return '0:0';
  }
}

function readPortFromFile(p) {
  try {
    const first = fs.readFileSync(p, 'utf8').trim().split(/\r?\n/)[0];
    const port = parseInt(first, 10);
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function fetchTargets(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve(Array.isArray(parsed) ? parsed : []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
  });
}

function getPortCandidates() {
  const home = os.homedir();
  const specs = [
    {
      name: 'Antigravity',
      dataDir: path.join(home, '.gemini', 'antigravity'),
      fallbackPort: 9222
    },
    {
      name: 'Antigravity - Insiders',
      dataDir: path.join(home, '.gemini', 'antigravity-insiders'),
      fallbackPort: 9223
    }
  ];
  return specs.map((s) => {
    let portFile;
    if (process.platform === 'darwin') {
      portFile = path.join(home, 'Library', 'Application Support', s.name, 'DevToolsActivePort');
    } else if (process.platform === 'win32') {
      portFile = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), s.name, 'DevToolsActivePort');
    } else {
      portFile = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), s.name, 'DevToolsActivePort');
    }
    return {
      portFile,
      conversationsDir: path.join(s.dataDir, 'conversations'),
      summariesDbPath: path.join(s.dataDir, 'conversation_summaries.db'),
      fallbackPort: s.fallbackPort
    };
  });
}

let cachedSig = '';
let cachedVersion = '';
let cachedScript = '';
let cachedEnabled = true;
let cachedAddons = {
  sidebarHoverPeek: true,
  collapsedUnreadBadge: true,
  conversationPreviews: true,
  sidebarDateGroups: true,
  suggesterPersist: true,
  agyBridge: true,
  doubleEscStop: false,
  inlineMessageEdit: false,
  autoChineseTitles: true,
  quoteAutoFocus: true,
  sideQuestionBadge: true
};
let cachedTitleModel = 'gemini-3.8-flash-low';

let titleGen = null;
let titleGenModel = '';
let agyBridge = null;

function stopTitleGenerator() {
  if (titleGen) {
    try { titleGen.stop(); } catch {}
    titleGen = null;
    titleGenModel = '';
  }
}

function getTitleGenerator() {
  if (titleGen && titleGenModel === cachedTitleModel) {
    return titleGen;
  }
  stopTitleGenerator();
  titleGenModel = cachedTitleModel;
  titleGen = createChineseTitleGenerator({ model: cachedTitleModel, idleTimeoutMs: 90000 });
  return titleGen;
}

function stopAgyBridge() {
  if (agyBridge) {
    try { agyBridge.stop(); } catch {}
    agyBridge = null;
  }
}

function ensureAgyBridge() {
  if (runOnce || !cachedEnabled || cachedAddons.agyBridge === false) {
    stopAgyBridge();
    return;
  }
  if (!agyBridge) {
    agyBridge = createAgyOpenAiBridge({
      host: '127.0.0.1',
      port: 18731,
      defaultModel: 'gemini-3.8-flash-low'
    });
    agyBridge.start();
  }
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquirePidLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (oldPid && oldPid !== process.pid && isPidAlive(oldPid)) {
        try { process.kill(oldPid, 'SIGTERM'); } catch {}
      }
    }
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  } catch {}
  const release = () => {
    stopTitleGenerator();
    stopAgyBridge();
    try {
      if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(PID_FILE);
      }
    } catch {}
  };
  process.on('exit', release);
  process.on('SIGINT', () => { release(); process.exit(0); });
  process.on('SIGTERM', () => { release(); process.exit(0); });
}

function rebuildBundleIfNeeded() {
  const sig = `${readMtimeSig(CONFIG_PATH)}|${readMtimeSig(CSS_PATH)}|${readMtimeSig(JS_PATH)}`;
  if (sig === cachedSig && cachedScript) return false;

  let cfg = { enabled: true, addons: {} };
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {}
  const cssText = fs.existsSync(CSS_PATH) ? fs.readFileSync(CSS_PATH, 'utf8') : '';
  const jsTemplate = fs.existsSync(JS_PATH) ? fs.readFileSync(JS_PATH, 'utf8') : '';
  if (!jsTemplate.includes('__AG_PA_BOOT__')) return false;

  const enabled = cfg?.enabled !== false;
  const addons = Object.assign(
    {
      sidebarHoverPeek: true,
      collapsedUnreadBadge: true,
      conversationPreviews: true,
      sidebarDateGroups: true,
      suggesterPersist: true,
      agyBridge: true,
      doubleEscStop: true,
      inlineMessageEdit: true,
      autoChineseTitles: true,
      quoteAutoFocus: true,
      sideQuestionBadge: true
    },
    cfg?.addons && typeof cfg.addons === 'object' ? cfg.addons : {}
  );
  const nextTitleModel =
    typeof cfg?.titleModel === 'string' && cfg.titleModel.trim() ? cfg.titleModel.trim() : 'Gemini 4 Hydrogen (High)';

  cachedEnabled = enabled;
  cachedAddons = addons;
  cachedTitleModel = nextTitleModel;
  if (!enabled || addons.autoChineseTitles === false || (titleGen && titleGenModel !== nextTitleModel)) {
    stopTitleGenerator();
  }

  const hash = crypto
    .createHash('sha256')
    .update(String(enabled))
    .update(JSON.stringify(addons))
    .update(cssText)
    .update(jsTemplate)
    .digest('hex')
    .slice(0, 8);

  cachedVersion = enabled ? `1.0.0-${hash}` : `1.0.0-${hash}-disabled`;
  const payload = { version: cachedVersion, enabled, addons, cssText };
  cachedScript = jsTemplate.replace('})(__AG_PA_BOOT__);', () => `})(${JSON.stringify(payload)});`);
  cachedSig = sig;
  return true;
}

const attached = new Map();

function sanitizeSuggesterEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const suggestion = typeof raw.suggestion === 'string' ? raw.suggestion : '';
  const fp = typeof raw.fp === 'string' ? raw.fp : '';
  const dismissed = Boolean(raw.dismissed);
  const updatedAt = Number(raw.updatedAt || 0);
  if (!suggestion && !dismissed) return null;
  return {
    suggestion,
    fp,
    dismissed,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0
  };
}

function pruneSuggesterCacheObj(rawObj) {
  const entries = [];
  if (rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)) {
    for (const [cid, val] of Object.entries(rawObj)) {
      if (!cid || cid === '__proto__' || cid === 'constructor' || cid === 'prototype') continue;
      const clean = sanitizeSuggesterEntry(val);
      if (clean) entries.push([cid, clean]);
    }
  }
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const trimmed = entries.slice(-MAX_SUGGESTER_CACHE_ENTRIES);
  const out = {};
  for (const [cid, val] of trimmed) out[cid] = val;
  return out;
}

function loadSuggesterCache() {
  try {
    if (!fs.existsSync(SUGGESTER_CACHE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(SUGGESTER_CACHE_PATH, 'utf8'));
    return pruneSuggesterCacheObj(parsed);
  } catch {
    return {};
  }
}

function saveSuggesterCache(obj) {
  const pruned = pruneSuggesterCacheObj(obj);
  const tmpPath = `${SUGGESTER_CACHE_PATH}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(pruned, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, SUGGESTER_CACHE_PATH);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
  return pruned;
}

function broadcastSuggesterCache(cacheObj, excludePageId = '') {
  if (!cachedEnabled || cachedAddons.suggesterPersist === false) return;
  const expr = `if (typeof window.__ag_pa_hydrate_suggester_cache === 'function') window.__ag_pa_hydrate_suggester_cache(${JSON.stringify(cacheObj)});`;
  for (const [pid, entry] of attached.entries()) {
    if (excludePageId && pid === excludePageId) continue;
    if (!entry?.ws || entry.ws.readyState !== WebSocket.OPEN) continue;
    void entry.send('Runtime.evaluate', { expression: expr, returnByValue: false });
  }
}

function attachPage(page, conversationsDir, summariesDbPath) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    const attachTimer = setTimeout(() => done(false), 3000);
    try {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      let msgId = 1;
      let newDocScriptId = null;
      let hostConfirmed = false;
      const pending = new Map();

      const send = (method, params = {}, timeoutMs = 2500) =>
        new Promise((res) => {
          if (ws.readyState !== WebSocket.OPEN) return res(null);
          const id = msgId++;
          const tm = setTimeout(() => {
            pending.delete(id);
            res(null);
          }, timeoutMs);
          pending.set(id, (msg) => {
            clearTimeout(tm);
            res(msg);
          });
          ws.send(JSON.stringify({ id, method, params }));
        });

      const pushTimestamps = async () => {
        if (!hostConfirmed || !cachedEnabled || cachedAddons.sidebarDateGroups === false || !summariesDbPath) return;
        const tsMap = readConversationTimestamps(summariesDbPath);
        await send('Runtime.evaluate', {
          expression: `if (typeof window.__ag_pa_set_timestamps === 'function') window.__ag_pa_set_timestamps(${JSON.stringify(tsMap)});`,
          returnByValue: false
        });
      };

      const pushRecentPreviews = async () => {
        if (!hostConfirmed || !cachedEnabled || cachedAddons.conversationPreviews === false || !summariesDbPath || !conversationsDir) return;
        const previews = readRecentConversationPreviews(summariesDbPath, conversationsDir, 80);
        if (Object.keys(previews).length > 0) {
          await send('Runtime.evaluate', {
            expression: `if (typeof window.__ag_pa_render_previews === 'function') window.__ag_pa_render_previews(${JSON.stringify(previews)});`,
            returnByValue: false
          });
        }
      };

      const pushSuggesterCache = async () => {
        if (!hostConfirmed || !cachedEnabled || cachedAddons.suggesterPersist === false) return;
        const cacheObj = loadSuggesterCache();
        await send('Runtime.evaluate', {
          expression: `if (typeof window.__ag_pa_hydrate_suggester_cache === 'function') window.__ag_pa_hydrate_suggester_cache(${JSON.stringify(cacheObj)});`,
          returnByValue: false
        });
      };

      const injectCurrent = async () => {
        if (!hostConfirmed || !cachedScript) return false;
        if (newDocScriptId) {
          await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: newDocScriptId });
          newDocScriptId = null;
        }
        const addRes = await send('Page.addScriptToEvaluateOnNewDocument', { source: cachedScript });
        if (addRes?.result?.identifier) newDocScriptId = addRes.result.identifier;
        const evRes = await send('Runtime.evaluate', {
          expression: cachedScript,
          awaitPromise: false,
          returnByValue: false
        });
        if (evRes?.result?.exceptionDetails) {
          console.error('[prism-addons] Inject error:', evRes.result.exceptionDetails.text || 'exception');
          return false;
        }
        await pushTimestamps();
        void pushRecentPreviews();
        void pushSuggesterCache();
        return true;
      };

      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id && pending.has(msg.id)) {
            const cb = pending.get(msg.id);
            pending.delete(msg.id);
            cb(msg);
          } else if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
            injectCurrent();
          } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agPaRequestPreviews') {
            if (!hostConfirmed) return;
            let ids = [];
            try {
              const parsed = JSON.parse(String(msg.params?.payload || '[]'));
              if (Array.isArray(parsed)) ids = parsed.slice(0, 80);
            } catch {}
            if (ids.length > 0) {
              const previews = readConversationPreviews(ids, conversationsDir, 80);
              send('Runtime.evaluate', {
                expression: `if (typeof window.__ag_pa_render_previews === 'function') window.__ag_pa_render_previews(${JSON.stringify(previews)});`,
                returnByValue: false
              });
            }
            void pushTimestamps();
          } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agPaRequestTimestamps') {
            if (!hostConfirmed) return;
            void pushTimestamps();
          } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agPaSettingsRpc') {
            if (!hostConfirmed) return;
            let req = null;
            try {
              req = JSON.parse(String(msg.params?.payload || 'null'));
            } catch {}
            const reqId = String(req?.reqId || '');
            const action = String(req?.action || '');
            const reply = (resObj) => {
              if (!reqId) return;
              send('Runtime.evaluate', {
                expression: `if (typeof window.__ag_pa_on_settings_rpc === 'function') window.__ag_pa_on_settings_rpc(${JSON.stringify(reqId)}, ${JSON.stringify(resObj)});`,
                returnByValue: false
              });
            };
            (async () => {
              if (action === 'getState') {
                reply(getSettingsStatePayload());
              } else if (action === 'setConfig') {
                reply(updateLocalConfig(req?.payload || {}));
              } else if (action === 'checkUpdate') {
                reply(await checkRemoteUpdate());
              } else if (action === 'applyUpdate') {
                reply(await applyRemoteUpdate());
              } else {
                reply({ ok: false, error: `Unknown action: ${action}` });
              }
            })().catch((err) => reply({ ok: false, error: err?.message || String(err) }));
          } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agPaSyncSuggesterCache') {
            if (!hostConfirmed || !cachedEnabled || cachedAddons.suggesterPersist === false) return;
            let payload = null;
            try {
              payload = JSON.parse(String(msg.params?.payload || 'null'));
            } catch {}
            if (!payload || typeof payload !== 'object') return;
            const action = payload.action;
            if (action === 'load') {
              void pushSuggesterCache();
            } else if (action === 'upsert') {
              const cid = String(payload.cascadeId || '').trim();
              const clean = sanitizeSuggesterEntry(payload.entry);
              if (!cid || !clean) return;
              const disk = loadSuggesterCache();
              const prev = disk[cid];
              if (!prev || clean.updatedAt >= prev.updatedAt) {
                disk[cid] = clean;
                const saved = saveSuggesterCache(disk);
                broadcastSuggesterCache(saved, page.id);
              }
            } else if (action === 'delete') {
              const cid = String(payload.cascadeId || '').trim();
              if (!cid) return;
              const disk = loadSuggesterCache();
              if (cid in disk) {
                delete disk[cid];
                const saved = saveSuggesterCache(disk);
                broadcastSuggesterCache(saved, page.id);
              }
            } else if (action === 'merge') {
              const disk = loadSuggesterCache();
              let changed = false;
              const incoming = payload.entries && typeof payload.entries === 'object' ? payload.entries : {};
              for (const [k, rawVal] of Object.entries(incoming)) {
                const cid = String(k || '').trim();
                const clean = sanitizeSuggesterEntry(rawVal);
                if (!cid || !clean) continue;
                const prev = disk[cid];
                if (!prev || clean.updatedAt > prev.updatedAt) {
                  disk[cid] = clean;
                  changed = true;
                }
              }
              const merged = changed ? saveSuggesterCache(disk) : disk;
              void pushSuggesterCache();
              if (changed) broadcastSuggesterCache(merged, page.id);
            }
          }
        } catch {}
      });

      ws.addEventListener('open', async () => {
        clearTimeout(attachTimer);
        await send('Page.enable');
        await send('Runtime.enable');
        const probe = await send('Runtime.evaluate', {
          expression: `Boolean((window.location && window.location.protocol === 'vscode-file:') || (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') || document.querySelector('link[href*="/jetbox.css"], body[data-agy-theme], [id="antigravity.agentSidePanelInputBox"]'))`,
          returnByValue: true
        });
        if (probe?.result?.result?.value !== true) {
          try { ws.close(); } catch {}
          done(false);
          return;
        }
        hostConfirmed = true;
        await send('Runtime.addBinding', { name: '__agPaRequestPreviews' });
        await send('Runtime.addBinding', { name: '__agPaRequestTimestamps' });
        await send('Runtime.addBinding', { name: '__agPaSyncSuggesterCache' });
        await send('Runtime.addBinding', { name: '__agPaSettingsRpc' });
        attached.set(page.id, { ws, send, injectCurrent, conversationsDir, summariesDbPath });
        const ok = await injectCurrent();
        if (ok) {
          console.log(`[prism-addons] Injected (${cachedVersion}) -> ${page.id}`);
        }
        done(ok);
      });

      ws.addEventListener('close', () => {
        attached.delete(page.id);
        done(false);
      });
      ws.addEventListener('error', () => {
        attached.delete(page.id);
        done(false);
      });
    } catch {
      clearTimeout(attachTimer);
      done(false);
    }
  });
}

async function renameConversationOnAttachedPage(cascadeId, newTitle) {
  let lastError = 'no attached Antigravity page';
  for (const entry of attached.values()) {
    if (!entry?.ws || entry.ws.readyState !== WebSocket.OPEN) continue;
    const expr = `(async () => {
      if (typeof window.__ag_pa_rename_conversation !== 'function') {
        return { ok: false, error: 'rename hook unavailable' };
      }
      return await window.__ag_pa_rename_conversation(${JSON.stringify(cascadeId)}, ${JSON.stringify(newTitle)});
    })()`;
    const res = await entry.send(
      'Runtime.evaluate',
      { expression: expr, awaitPromise: true, returnByValue: true },
      10000
    );
    const val = res?.result?.result?.value;
    if (val && val.ok) {
      return val;
    }
    lastError =
      val?.error ||
      res?.result?.exceptionDetails?.text ||
      'Runtime.evaluate returned no result';
  }
  return { ok: false, error: lastError };
}

const lastSummariesSigByDb = new Map();
const firstSeenMap = new Map();
const ALLOWED_ADDON_KEYS = new Set([
  'sidebarHoverPeek',
  'collapsedUnreadBadge',
  'conversationPreviews',
  'sidebarDateGroups',
  'autoChineseTitles',
  'suggesterPersist',
  'agyBridge',
  'doubleEscStop',
  'inlineMessageEdit',
  'quoteAutoFocus',
  'sideQuestionBadge'
]);

function readVersionMeta() {
  try {
    if (!fs.existsSync(VERSION_META_PATH)) return { sha: '', updatedAt: '' };
    const parsed = JSON.parse(fs.readFileSync(VERSION_META_PATH, 'utf8'));
    return {
      sha: typeof parsed?.sha === 'string' ? parsed.sha.trim() : '',
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : '',
      message: typeof parsed?.message === 'string' ? parsed.message : ''
    };
  } catch {
    return { sha: '', updatedAt: '', message: '' };
  }
}

function saveVersionMeta(meta) {
  try {
    const tmp = `${VERSION_META_PATH}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, VERSION_META_PATH);
  } catch {}
}

function httpsGetText(rawUrl, headers = {}, timeoutMs = 10000, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      reject(err);
      return;
    }
    if (
      parsed.protocol !== 'https:' ||
      (parsed.hostname !== 'api.github.com' && parsed.hostname !== 'raw.githubusercontent.com')
    ) {
      reject(new Error(`Untrusted update host: ${parsed.hostname}`));
      return;
    }
    const req = https.get(
      {
        hostname: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          'User-Agent': 'prism-addons-updater/1.0',
          ...headers
        },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          httpsGetText(res.headers.location, headers, timeoutMs, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(body);
          } else {
            reject(new Error(`HTTP ${res.statusCode || 0}: ${body.slice(0, 160)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
  });
}

let updateInFlight = false;
let cachedUpdateCheck = null;

function gitLsRemoteHead(repoUrl, branch = UPDATE_BRANCH, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['ls-remote', repoUrl, `refs/heads/${branch}`],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve('');
          return;
        }
        const m = String(stdout).trim().match(/^([a-f0-9]{40})\s+/i);
        resolve(m ? m[1] : '');
      }
    );
  });
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

async function checkRemoteUpdate() {
  const local = readVersionMeta();
  const localVersion = readPkgVersion();
  const repoHttps = `https://github.com/${UPDATE_REPO_SLUG}.git`;
  try {
    // Rate-limit-free & cache-proof: resolve exact HEAD SHA via git ls-remote first,
    // then fetch immutable package.json by SHA so Fastly CDN never serves stale branch cache.
    const remoteSha = await gitLsRemoteHead(repoHttps, UPDATE_BRANCH, 8000);
    const ref = remoteSha || UPDATE_BRANCH;
    const pkgRaw = await httpsGetText(
      `https://raw.githubusercontent.com/${UPDATE_REPO_SLUG}/${ref}/package.json`,
      { 'Cache-Control': 'no-cache' },
      9000
    );

    let remoteVersion = '';
    try {
      const pkg = JSON.parse(pkgRaw);
      if (typeof pkg?.version === 'string') remoteVersion = pkg.version.trim();
    } catch {}

    const hasNewSha = Boolean(remoteSha && (!local.sha || local.sha.toLowerCase() !== remoteSha.toLowerCase()));
    const hasNewVer = Boolean(remoteVersion && compareSemver(remoteVersion, localVersion) > 0);
    const hasUpdate = hasNewVer || hasNewSha;

    cachedUpdateCheck = {
      ok: true,
      hasUpdate,
      pkgVersion: localVersion,
      localSha: local.sha,
      localShortSha: local.sha ? local.sha.slice(0, 7) : '',
      remoteSha,
      remoteShortSha: remoteSha ? remoteSha.slice(0, 7) : '',
      remoteVersion: remoteVersion || localVersion,
      remoteMessage: '',
      remoteDate: '',
      checkedAt: new Date().toISOString()
    };
    return cachedUpdateCheck;
  } catch (err) {
    return {
      ok: false,
      pkgVersion: localVersion,
      localSha: local.sha,
      localShortSha: local.sha ? local.sha.slice(0, 7) : '',
      error: err?.message || String(err)
    };
  }
}

async function applyRemoteUpdate() {
  if (updateInFlight) {
    return { ok: false, error: '正在更新中，请稍候' };
  }
  updateInFlight = true;
  try {
    const check = await checkRemoteUpdate();
    if (!check.ok) {
      return { ok: false, error: check.error || '无法获取远端最新版本' };
    }
    const sha = check.remoteSha || '';
    const ref = sha || UPDATE_BRANCH;
    const cacheBust = sha ? '' : `?t=${Date.now()}`;
    const downloaded = new Map();
    await Promise.all(
      UPDATE_FILES.map(async (file) => {
        const content = await httpsGetText(
          `https://raw.githubusercontent.com/${UPDATE_REPO_SLUG}/${ref}/${file}${cacheBust}`,
          { 'Cache-Control': 'no-cache' },
          15000
        );
        if (!content || content.length < 32) {
          throw new Error(`下载文件异常: ${file}`);
        }
        downloaded.set(file, content);
      })
    );

    const oldDaemon = fs.existsSync(path.join(__dirname, 'daemon.mjs'))
      ? fs.readFileSync(path.join(__dirname, 'daemon.mjs'), 'utf8')
      : '';
    const daemonChanged = downloaded.get('daemon.mjs') !== oldDaemon;

    for (const [file, content] of downloaded.entries()) {
      const dst = path.join(__dirname, file);
      const tmp = `${dst}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, dst);
    }

    saveVersionMeta({
      sha: sha || check.remoteSha || '',
      message: check.remoteMessage || '',
      updatedAt: new Date().toISOString()
    });
    const newVersion = readPkgVersion();
    cachedUpdateCheck = {
      ...check,
      hasUpdate: false,
      pkgVersion: newVersion,
      localSha: sha,
      localShortSha: sha ? sha.slice(0, 7) : ''
    };

    rebuildBundleIfNeeded();

    // Defer re-injection & daemon reload until after RPC response reaches the page
    // so pendingRpc never gets wiped mid-call and the card stays expanded.
    setTimeout(() => {
      for (const entry of attached.values()) {
        try { void entry.injectCurrent(); } catch {}
      }
      if (daemonChanged) {
        const ctlPath = path.join(__dirname, 'ctl.mjs');
        setTimeout(() => {
          try {
            const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ctlPath, 'reload'], {
              detached: true,
              stdio: 'ignore'
            });
            child.unref();
          } catch {}
        }, 250);
      }
    }, 220);

    return {
      ok: true,
      updated: true,
      restartedDaemon: daemonChanged,
      pkgVersion: newVersion,
      localSha: sha,
      localShortSha: sha ? sha.slice(0, 7) : '',
      remoteMessage: check.remoteMessage || '',
      version: cachedVersion
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    updateInFlight = false;
  }
}

function updateLocalConfig(patch) {
  let cfg = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
    }
  } catch {}
  if (!cfg.addons || typeof cfg.addons !== 'object') {
    cfg.addons = {};
  }
  if (typeof patch?.enabled === 'boolean') {
    cfg.enabled = patch.enabled;
  }
  if (typeof patch?.titleModel === 'string' && patch.titleModel.trim()) {
    cfg.titleModel = patch.titleModel.trim();
  }
  if (patch?.addons && typeof patch.addons === 'object') {
    for (const [k, v] of Object.entries(patch.addons)) {
      if (ALLOWED_ADDON_KEYS.has(k) && typeof v === 'boolean') {
        cfg.addons[k] = v;
      }
    }
  }
  const tmp = `${CONFIG_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
  rebuildBundleIfNeeded();
  for (const entry of attached.values()) {
    void entry.injectCurrent();
  }
  return getSettingsStatePayload();
}

function getSettingsStatePayload() {
  const local = readVersionMeta();
  return {
    ok: true,
    pkgVersion: readPkgVersion(),
    version: cachedVersion,
    enabled: cachedEnabled,
    titleModel: cachedTitleModel,
    addons: { ...cachedAddons },
    localSha: local.sha,
    localShortSha: local.sha ? local.sha.slice(0, 7) : '',
    localMessage: local.message || '',
    repoUrl: `https://github.com/${UPDATE_REPO_SLUG}`,
    lastCheck: cachedUpdateCheck
  };
}

let isRetitling = false;

async function pollAutoChineseTitlesOnce() {
  if (runOnce || !cachedEnabled || cachedAddons.autoChineseTitles === false || attached.size === 0) {
    return;
  }
  if (isRetitling) return;
  isRetitling = true;

  try {
    const dbTargets = new Map();
    for (const entry of attached.values()) {
      if (entry?.summariesDbPath && entry?.conversationsDir && !dbTargets.has(entry.summariesDbPath)) {
        dbTargets.set(entry.summariesDbPath, entry.conversationsDir);
      }
    }

    for (const [summariesDbPath, conversationsDir] of dbTargets.entries()) {
      const sig = getSummariesDbSignature(summariesDbPath);
      if (!sig) continue;
      const prevSig = lastSummariesSigByDb.get(summariesDbPath) || '';
      if (sig === prevSig && firstSeenMap.size === 0) {
        continue;
      }
      lastSummariesSigByDb.set(summariesDbPath, sig);

      const englishRows = listEnglishTitledConversations(summariesDbPath);
      const activeEnglishById = new Map();
      for (const r of englishRows) {
        activeEnglishById.set(r.conversationId, r.title);
      }

      for (const [cid, rec] of firstSeenMap.entries()) {
        if (!activeEnglishById.has(cid) || activeEnglishById.get(cid) !== rec.title) {
          firstSeenMap.delete(cid);
        }
      }

      if (englishRows.length === 0) continue;

      const state = loadTitleState(STATE_PATH);
      const now = Date.now();
      const eligible = [];

      for (const item of englishRows) {
        const cid = item.conversationId;
        if (state.processed[cid]) {
          firstSeenMap.delete(cid);
          continue;
        }
        const failInfo = state.failed[cid];
        if (failInfo && failInfo.title === item.title && Number(failInfo.count || 0) >= 2) {
          firstSeenMap.delete(cid);
          continue;
        }
        const seen = firstSeenMap.get(cid);
        if (!seen || seen.title !== item.title) {
          firstSeenMap.set(cid, { title: item.title, seenAt: now });
          continue;
        }
        if (now - seen.seenAt < AUTO_TITLE_DEBOUNCE_MS) {
          continue;
        }
        eligible.push(item);
      }

      for (const item of eligible) {
        if (!cachedEnabled || cachedAddons.autoChineseTitles === false || attached.size === 0) break;
        const cid = item.conversationId;
        const freshState = loadTitleState(STATE_PATH);
        if (freshState.processed[cid]) {
          firstSeenMap.delete(cid);
          continue;
        }
        const currentLiveTitle = getConversationSummaryTitle(summariesDbPath, cid);
        if (currentLiveTitle !== item.title) {
          firstSeenMap.delete(cid);
          continue;
        }

        const ctx = readConversationTitleContext(cid, conversationsDir);
        const newTitle = await getTitleGenerator().generateSingle({
          currentTitle: item.title,
          userMessages: ctx.userMessages,
          assistantReply: ctx.assistantReply
        });

        const latestTitleAfterGen = getConversationSummaryTitle(summariesDbPath, cid);
        if (latestTitleAfterGen !== item.title) {
          firstSeenMap.delete(cid);
          continue;
        }

        const latestState = loadTitleState(STATE_PATH);
        if (newTitle) {
          const renameRes = await renameConversationOnAttachedPage(cid, newTitle);
          if (renameRes?.ok) {
            latestState.processed[cid] = {
              oldTitle: item.title,
              newTitle,
              retitledAt: new Date().toISOString(),
              source: 'auto'
            };
            delete latestState.failed[cid];
            firstSeenMap.delete(cid);
            saveTitleState(STATE_PATH, latestState);
            console.log(`[prism-addons] Retitled ${cid.slice(0, 8)}: "${item.title}" -> "${newTitle}"`);
          } else {
            const prevFail = latestState.failed[cid];
            const nextCount = (prevFail && prevFail.title === item.title ? Number(prevFail.count || 0) : 0) + 1;
            latestState.failed[cid] = {
              title: item.title,
              count: nextCount,
              error: renameRes?.error || 'rename failed',
              updatedAt: new Date().toISOString()
            };
            saveTitleState(STATE_PATH, latestState);
            console.error(`[prism-addons] Rename failed for ${cid.slice(0, 8)}: ${renameRes?.error || 'unknown error'}`);
          }
        } else {
          const prevFail = latestState.failed[cid];
          const nextCount = (prevFail && prevFail.title === item.title ? Number(prevFail.count || 0) : 0) + 1;
          latestState.failed[cid] = {
            title: item.title,
            count: nextCount,
            error: 'empty or non-Chinese title from generator',
            updatedAt: new Date().toISOString()
          };
          saveTitleState(STATE_PATH, latestState);
        }
      }
    }
  } catch (err) {
    console.error('[prism-addons] autoChineseTitles poll error:', err?.message || err);
  } finally {
    isRetitling = false;
  }
}

async function syncOnce() {
  if (!runOnce) {
    try {
      if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, 'utf8').trim() !== String(process.pid)) {
        process.exit(0);
      }
    } catch {}
  }

  const changed = rebuildBundleIfNeeded();
  ensureAgyBridge();
  const specs = getPortCandidates();
  const probedPorts = new Set();
  const activeIds = new Set();
  const toAttach = [];

  for (const spec of specs) {
    const filePort = readPortFromFile(spec.portFile);
    const portCandidates = [filePort, spec.fallbackPort].filter((p) => p && !probedPorts.has(p));
    let targets = [];
    for (const port of portCandidates) {
      probedPorts.add(port);
      targets = await fetchTargets(port);
      if (targets.length > 0) break;
    }
    for (const t of targets) {
      if (
        t?.type === 'page' &&
        t.webSocketDebuggerUrl &&
        !String(t.url || '').startsWith('devtools://') &&
        !String(t.title || '').includes('Launchpad') &&
        !String(t.url || '').startsWith('plugin://swarm--')
      ) {
        activeIds.add(t.id);
        if (!attached.has(t.id)) {
          toAttach.push({
            page: t,
            conversationsDir: spec.conversationsDir,
            summariesDbPath: spec.summariesDbPath
          });
        }
      }
    }
  }

  for (const [id, entry] of attached.entries()) {
    if (!activeIds.has(id)) {
      try { entry.ws.close(); } catch {}
      attached.delete(id);
    } else if (changed) {
      await entry.injectCurrent();
    }
  }

  if (toAttach.length > 0) {
    await Promise.allSettled(
      toAttach.map((item) => attachPage(item.page, item.conversationsDir, item.summariesDbPath))
    );
  }
}

if (!runOnce) {
  acquirePidLock();
}

rebuildBundleIfNeeded();
ensureAgyBridge();
console.log(`[prism-addons] Started (${cachedVersion})${runOnce ? ' [once]' : ''}`);
await syncOnce();

if (runOnce) {
  if (attached.size > 0) {
    await new Promise((r) => setTimeout(r, 350));
  }
  for (const entry of attached.values()) {
    try { entry.ws.close(); } catch {}
  }
  process.exit(0);
} else {
  setInterval(() => {
    syncOnce().catch(() => {});
  }, SYNC_INTERVAL_MS);
  setInterval(() => {
    pollAutoChineseTitlesOnce().catch(() => {});
  }, AUTO_TITLE_POLL_MS);
}
