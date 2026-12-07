#!/usr/bin/env node
/**
 * prism-addons/ctl.mjs — Install, Uninstall, Reload, Status & Retitle helper for ~/.gemini/antigravity/prism-addons
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  listEnglishTitledConversations,
  getConversationSummaryTitle,
  readConversationTitleContext
} from './preview-reader.mjs';
import {
  createChineseTitleGenerator,
  loadTitleState,
  saveTitleState
} from './title-generator.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SERVICE_LABEL = 'com.antigravity.prism-addons';
const DAEMON_PATH = path.join(__dirname, 'daemon.mjs');
const CONFIG_PATH = path.join(__dirname, 'config.json');
const STATE_PATH = path.join(__dirname, 'titles-state.json');
const PID_FILE = path.join(os.tmpdir(), 'ag-prism-addons.pid');
const LOG_OUT = '/tmp/ag-prism-addons.log';
const LOG_ERR = '/tmp/ag-prism-addons.err';
const PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);

const cmd = (process.argv[2] || 'status').toLowerCase();

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getNodePath() {
  try {
    return fs.realpathSync(process.execPath);
  } catch {
    return process.execPath;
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

function stopServiceAndProcess() {
  if (process.platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    try { execSync(`launchctl bootout gui/${uid}/${SERVICE_LABEL} 2>/dev/null || true`); } catch {}
  }
  try {
    if (fs.existsSync(PID_FILE)) {
      const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (isPidAlive(pid)) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
        for (let i = 0; i < 15 && isPidAlive(pid); i++) sleepSync(100);
        if (isPidAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
      if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
    }
  } catch {}
}

function installService() {
  stopServiceAndProcess();
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_PATH, '--once'], { stdio: 'inherit' });

  if (process.platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const nodePath = getNodePath();
    fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${SERVICE_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${nodePath}</string>
        <string>--disable-warning=ExperimentalWarning</string>
        <string>${DAEMON_PATH}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${LOG_OUT}</string>
    <key>StandardErrorPath</key>
    <string>${LOG_ERR}</string>
</dict>
</plist>
`;
    fs.writeFileSync(PLIST_PATH, plist, 'utf8');
    let loaded = false;
    for (let i = 0; i < 5; i++) {
      try {
        execSync(`launchctl bootstrap gui/${uid} "${PLIST_PATH}" 2>/dev/null || launchctl load -w "${PLIST_PATH}" 2>/dev/null`);
        loaded = true;
        break;
      } catch {
        sleepSync(200);
      }
    }
    if (loaded) {
      try { execSync(`launchctl kickstart -k gui/${uid}/${SERVICE_LABEL} 2>/dev/null || true`); } catch {}
    }
  }
}

function getActivePort() {
  const portFile = path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  let port = 9222;
  try {
    if (fs.existsSync(portFile)) {
      const p = parseInt(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0], 10);
      if (p > 0) port = p;
    }
  } catch {}
  return port;
}

async function listCdpPageCandidates() {
  const port = getActivePort();
  const targets = await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: 700 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(data);
          resolve(Array.isArray(arr) ? arr : []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });

  const candidates = targets.filter(
    (t) =>
      t?.type === 'page' &&
      t.webSocketDebuggerUrl &&
      !String(t.url || '').startsWith('devtools://') &&
      !String(t.url || '').startsWith('data:') &&
      !String(t.title || '').includes('Launchpad') &&
      !String(t.url || '').startsWith('plugin://swarm--')
  );
  return { port, candidates };
}

async function queryLiveState() {
  const { port, candidates } = await listCdpPageCandidates();
  if (candidates.length === 0) return { reachable: false, port };

  const evalPage = (page) =>
    new Promise((resolve) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const tm = setTimeout(() => { try { ws.close(); } catch {} resolve({ reachable: true, port, targetId: page.id, title: page.title, state: null }); }, 2000);
      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression: `(() => ({ state: window.__ag_prism_addons_state || null, hasStyle: !!document.getElementById('ag-prism-addons-style'), hasPrismStyle: !!document.getElementById('ag-prism-css'), hasRenameHook: typeof window.__ag_pa_rename_conversation === 'function', previewCount: document.querySelectorAll('.ag-pa-preview').length, editBtns: document.querySelectorAll('.ag-pa-edit-btn').length }))()`,
              returnByValue: true
            }
          })
        );
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            clearTimeout(tm);
            ws.close();
            resolve({ reachable: true, port, targetId: page.id, title: page.title, ...(msg.result?.result?.value || {}) });
          }
        } catch {}
      });
      ws.addEventListener('error', () => { clearTimeout(tm); resolve({ reachable: true, port, targetId: page.id, title: page.title, state: null }); });
    });

  let fallback = null;
  for (const page of candidates) {
    const res = await evalPage(page);
    if (res.state) return res;
    if (!fallback || String(page.title || '').includes('Antigravity')) fallback = res;
  }
  return fallback || { reachable: false, port };
}

async function openRenameSession() {
  const { port, candidates } = await listCdpPageCandidates();
  if (candidates.length === 0) {
    throw new Error(`No live Antigravity CDP page found on port ${port}`);
  }

  for (const page of candidates) {
    const session = await new Promise((resolve) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      let nextId = 1;
      const pending = new Map();
      const openTimer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve(null);
      }, 2500);

      const evalExpr = (expression, { awaitPromise = false, timeoutMs = 10000 } = {}) =>
        new Promise((res) => {
          if (ws.readyState !== WebSocket.OPEN) return res({ ok: false, error: 'WebSocket closed' });
          const id = nextId++;
          const tm = setTimeout(() => {
            pending.delete(id);
            res({ ok: false, error: 'CDP evaluation timed out' });
          }, timeoutMs);
          pending.set(id, (msg) => {
            clearTimeout(tm);
            if (msg.result?.exceptionDetails) {
              res({ ok: false, error: msg.result.exceptionDetails.text || 'Runtime exception' });
              return;
            }
            res({ ok: true, value: msg.result?.result?.value });
          });
          ws.send(
            JSON.stringify({
              id,
              method: 'Runtime.evaluate',
              params: { expression, awaitPromise, returnByValue: true }
            })
          );
        });

      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id && pending.has(msg.id)) {
            const cb = pending.get(msg.id);
            pending.delete(msg.id);
            cb(msg);
          }
        } catch {}
      });

      ws.addEventListener('open', async () => {
        clearTimeout(openTimer);
        const probe = await evalExpr(`typeof window.__ag_pa_rename_conversation === 'function'`, { timeoutMs: 2000 });
        if (probe.ok && probe.value === true) {
          resolve({
            pageId: page.id,
            rename: async (cascadeId, newTitle) => {
              const r = await evalExpr(
                `window.__ag_pa_rename_conversation(${JSON.stringify(cascadeId)}, ${JSON.stringify(newTitle)})`,
                { awaitPromise: true, timeoutMs: 10000 }
              );
              if (!r.ok) return { ok: false, error: r.error };
              return r.value || { ok: false, error: 'empty result' };
            },
            close: () => {
              try { ws.close(); } catch {}
            }
          });
        } else {
          try { ws.close(); } catch {}
          resolve(null);
        }
      });

      ws.addEventListener('error', () => {
        clearTimeout(openTimer);
        resolve(null);
      });
    });

    if (session) return session;
  }

  throw new Error('No Antigravity page has window.__ag_pa_rename_conversation loaded (try ctl.mjs reload first)');
}

function parseRetitleArgs(argv) {
  const out = { dryRun: false, limit: 0, id: '', force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') {
      out.dryRun = true;
    } else if (a === '--force') {
      out.force = true;
    } else if (a === '--limit' && i + 1 < argv.length) {
      const n = parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) out.limit = n;
    } else if (a.startsWith('--limit=')) {
      const n = parseInt(a.slice('--limit='.length), 10);
      if (Number.isFinite(n) && n > 0) out.limit = n;
    } else if (a === '--id' && i + 1 < argv.length) {
      out.id = String(argv[++i] || '').trim();
    } else if (a.startsWith('--id=')) {
      out.id = String(a.slice('--id='.length) || '').trim();
    }
  }
  return out;
}

async function runRetitle(argv) {
  const opts = parseRetitleArgs(argv);
  let cfg = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {}
  const model =
    typeof cfg?.titleModel === 'string' && cfg.titleModel.trim()
      ? cfg.titleModel.trim()
      : 'Gemini 4 Hydrogen (High)';

  const dataDir = path.join(os.homedir(), '.gemini', 'antigravity');
  const summariesDbPath = path.join(dataDir, 'conversation_summaries.db');
  const conversationsDir = path.join(dataDir, 'conversations');

  if (!opts.dryRun) {
    const live = await queryLiveState();
    if (!live.reachable || !live.hasRenameHook) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            action: 'retitle',
            error: !live.reachable
              ? 'Antigravity CDP target unreachable'
              : 'window.__ag_pa_rename_conversation not loaded on live page (run ctl.mjs reload first)',
            live
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
  }

  const state = loadTitleState(STATE_PATH);
  let candidates = [];
  let skipped = 0;

  if (opts.id) {
    const title = getConversationSummaryTitle(summariesDbPath, opts.id);
    if (!title) {
      console.error(JSON.stringify({ ok: false, action: 'retitle', error: `Conversation not found or empty title: ${opts.id}` }, null, 2));
      process.exitCode = 1;
      return;
    }
    candidates = [{ conversationId: opts.id, title }];
  } else {
    const allEnglish = listEnglishTitledConversations(summariesDbPath);
    for (const row of allEnglish) {
      if (!opts.force && state.processed[row.conversationId]) {
        skipped++;
        continue;
      }
      candidates.push(row);
    }
  }

  if (opts.limit > 0 && candidates.length > opts.limit) {
    candidates = candidates.slice(0, opts.limit);
  }

  if (candidates.length === 0) {
    console.log(JSON.stringify({ ok: true, action: 'retitle', dryRun: opts.dryRun, totalCandidates: 0, renamed: 0, failed: 0, skipped, results: [] }, null, 2));
    return;
  }

  const items = candidates.map((c) => {
    const ctx = readConversationTitleContext(c.conversationId, conversationsDir);
    return {
      conversationId: c.conversationId,
      title: c.title,
      userMessages: ctx.userMessages,
      assistantReply: ctx.assistantReply
    };
  });

  const titleGen = createChineseTitleGenerator({ model, idleTimeoutMs: 120000 });
  let generatedMap;
  try {
    generatedMap = await titleGen.generateBatch(items, { chunkSize: 8 });
  } finally {
    titleGen.stop();
  }

  const results = [];
  let renamed = 0;
  let failed = 0;
  let cdpSession = null;

  try {
    if (!opts.dryRun) {
      cdpSession = await openRenameSession();
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const newTitle = generatedMap.get(item.conversationId) || '';
      if (!newTitle) {
        failed++;
        results.push({
          conversationId: item.conversationId,
          oldTitle: item.title,
          newTitle: '',
          ok: false,
          error: 'failed to generate Chinese title'
        });
        continue;
      }

      if (opts.dryRun) {
        results.push({
          conversationId: item.conversationId,
          oldTitle: item.title,
          newTitle,
          ok: true,
          dryRun: true
        });
        continue;
      }

      const renameRes = await cdpSession.rename(item.conversationId, newTitle);
      if (renameRes?.ok) {
        renamed++;
        const latestState = loadTitleState(STATE_PATH);
        latestState.processed[item.conversationId] = {
          oldTitle: item.title,
          newTitle,
          retitledAt: new Date().toISOString(),
          source: 'manual'
        };
        delete latestState.failed[item.conversationId];
        saveTitleState(STATE_PATH, latestState);
        results.push({
          conversationId: item.conversationId,
          oldTitle: item.title,
          newTitle,
          ok: true
        });
      } else {
        failed++;
        results.push({
          conversationId: item.conversationId,
          oldTitle: item.title,
          newTitle,
          ok: false,
          error: renameRes?.error || 'rename failed'
        });
      }

      if (i + 1 < items.length) {
        await sleepAsync(120);
      }
    }
  } finally {
    try { cdpSession?.close(); } catch {}
  }

  console.log(
    JSON.stringify(
      {
        ok: failed === 0,
        action: 'retitle',
        dryRun: opts.dryRun,
        model,
        totalCandidates: items.length,
        renamed,
        failed,
        skipped,
        results
      },
      null,
      2
    )
  );
  if (failed > 0 && renamed === 0) {
    process.exitCode = 1;
  }
}

if (cmd === 'install' || cmd === 'reload') {
  installService();
  sleepSync(300);
  const live = await queryLiveState();
  const pid = fs.existsSync(PID_FILE) ? parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10) : null;
  console.log(JSON.stringify({ ok: true, action: cmd, serviceLoaded: fs.existsSync(PLIST_PATH), daemonPid: isPidAlive(pid) ? pid : null, live }, null, 2));
} else if (cmd === 'uninstall') {
  stopServiceAndProcess();
  try { if (fs.existsSync(PLIST_PATH)) fs.unlinkSync(PLIST_PATH); } catch {}
  if (fs.existsSync(CONFIG_PATH)) {
    const orig = fs.readFileSync(CONFIG_PATH, 'utf8');
    try {
      const cfg = JSON.parse(orig);
      cfg.enabled = false;
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_PATH, '--once'], { stdio: 'ignore' });
    } finally {
      fs.writeFileSync(CONFIG_PATH, orig, 'utf8');
    }
  }
  const live = await queryLiveState();
  console.log(JSON.stringify({ ok: true, action: 'uninstall', serviceRemoved: !fs.existsSync(PLIST_PATH), live }, null, 2));
} else if (cmd === 'retitle') {
  await runRetitle(process.argv.slice(3));
} else {
  const pid = fs.existsSync(PID_FILE) ? parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10) : null;
  const live = await queryLiveState();
  console.log(JSON.stringify({ ok: true, action: 'status', plistInstalled: fs.existsSync(PLIST_PATH), daemonRunning: isPidAlive(pid), pid: isPidAlive(pid) ? pid : null, live }, null, 2));
}
