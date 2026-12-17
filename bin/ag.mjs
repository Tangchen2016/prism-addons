#!/usr/bin/env node
/**
 * ag — Open Antigravity desktop app and start a new conversation for a local directory.
 *
 * Usage:
 *   ag              # open Antigravity with current directory
 *   ag /path/to/dir # open Antigravity with specified directory
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(`Usage: ag [dir]

Open Antigravity desktop app and start a new conversation for the given directory
(defaults to current working directory).

Examples:
  ag
  ag .
  ag ~/Mine/obsidian-prism`);
  process.exit(0);
}

function resolveTargetDir(rawArg) {
  let target = rawArg ? String(rawArg).trim() : process.cwd();
  if (target === '~') target = os.homedir();
  else if (target.startsWith('~/')) target = path.join(os.homedir(), target.slice(2));
  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) {
    console.error(`[ag] Directory not found: ${resolved}`);
    process.exit(1);
  }
  const st = fs.statSync(resolved);
  const dirPath = st.isDirectory() ? resolved : path.dirname(resolved);
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return dirPath;
  }
}

function getActiveCdpPort() {
  const portFile = path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  try {
    if (fs.existsSync(portFile)) {
      const firstLine = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0];
      const p = parseInt(firstLine, 10);
      if (p > 0 && p < 65536) return p;
    }
  } catch {}
  return 9222;
}

function fetchJsonList(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(body);
          resolve(Array.isArray(arr) ? arr : []);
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForAntigravityPage(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const port = getActiveCdpPort();
    const list = await fetchJsonList(port);
    const page = list.find(
      (p) =>
        p &&
        p.type === 'page' &&
        p.webSocketDebuggerUrl &&
        typeof p.url === 'string' &&
        /^https?:\/\/127\.0\.0\.1:\d+\//.test(p.url) &&
        !p.url.startsWith('http://127.0.0.1:4199/')
    );
    if (page) return page;
    await sleep(300);
  }
  return null;
}

async function cdpEval(wsUrl, expression) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP connect timeout')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(t);
      resolve();
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
  try {
    const id = Math.floor(Math.random() * 1e9);
    const res = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP eval timeout')), 10000);
      const onMsg = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === id) {
            clearTimeout(t);
            ws.removeEventListener('message', onMsg);
            resolve(msg);
          }
        } catch {}
      };
      ws.addEventListener('message', onMsg);
      ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: true }
        })
      );
    });
    if (res?.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.text || 'Renderer evaluation error');
    }
    return res?.result?.result?.value;
  } finally {
    try {
      ws.close();
    } catch {}
  }
}

async function main() {
  const absDir = resolveTargetDir(args[0]);
  const fileUri = pathToFileURL(absDir).href.replace(/\/+$/, '');

  // Bring Antigravity.app to front (or launch it if not running)
  if (process.platform === 'darwin') {
    spawnSync('open', ['-a', 'Antigravity'], { stdio: 'ignore' });
  }

  const page = await waitForAntigravityPage(15000);
  if (!page) {
    console.error('[ag] Could not connect to Antigravity (CDP port unavailable). Make sure Antigravity is running with remote debugging enabled.');
    process.exit(1);
  }

  const expr = `(async (targetUri, targetDir) => {
    const normUri = (u) => {
      try { return decodeURIComponent(String(u || '')).replace(/\\/+$/, '').toLowerCase(); }
      catch { return String(u || '').replace(/\\/+$/, '').toLowerCase(); }
    };
    const want = normUri(targetUri);

    const findContext = () => {
      const root = document.getElementById('root') || document.body;
      if (!root) return {};
      const rk = Object.keys(root).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
      if (!rk || !root[rk]) return {};
      const q = [root[rk]];
      let qi = 0;
      let store = null, router = null, ls = null;
      while (qi < q.length && qi < 14000) {
        const f = q[qi++];
        if (!f) continue;
        const s = f.memoizedProps?.store || f.memoizedProps?.value?.store;
        if (!store && s && typeof s.getState === 'function') store = s;
        const v = f.memoizedProps?.value;
        if (v && typeof v === 'object') {
          if (!router && typeof v.navigate === 'function' && v.routesByPath) router = v;
          if (!ls && typeof v.getUserStatus === 'function' && typeof v.startCascade === 'function') ls = v;
        }
        if (store && router && ls) break;
        if (f.child) q.push(f.child);
        if (f.sibling) q.push(f.sibling);
      }
      return { store, router, ls };
    };

    // Wait briefly if app just cold-started and React tree / projects are still hydrating
    let ctx = findContext();
    for (let i = 0; i < 20 && (!ctx.store || !ctx.router); i++) {
      await new Promise((r) => setTimeout(r, 250));
      ctx = findContext();
    }
    const { store, router, ls } = ctx;
    if (!store || !router) return { ok: false, error: 'renderer_context_unavailable' };

    const focusComposer = () => {
      const ed = document.querySelector('[data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
      if (!ed) return false;
      try { window.__agPrismStrictInputFocus?.allowReturnFocus?.(document, ed, 500); } catch {}
      try { ed.focus({ preventScroll: false }); } catch { try { ed.focus(); } catch {} }
      try {
        window.__agPrismStrictInputFocus?.allowReturnFocus?.(document, ed, 500);
        ed.__lexicalEditor?.focus?.(undefined, { defaultSelection: 'rootEnd' });
      } catch {}
      return document.activeElement === ed;
    };

    const projects = store.getState()?.sidebarProjects?.projects || [];
    let matched = null;
    let bestLen = -1;
    for (const p of projects) {
      const uris = Array.isArray(p?.folderUris) ? p.folderUris : [];
      for (const raw of uris) {
        const nu = normUri(raw);
        if (!nu) continue;
        if (nu === want) {
          matched = p;
          bestLen = Infinity;
          break;
        }
        if (want.startsWith(nu + '/') && nu.length > bestLen) {
          matched = p;
          bestLen = nu.length;
        }
      }
      if (bestLen === Infinity) break;
    }

    if (matched && matched.id) {
      await router.navigate({ to: '/', search: { project: matched.id } });
      await new Promise((r) => setTimeout(r, 140));
      const focused = focusComposer();
      return { ok: true, mode: 'project', projectId: matched.id, projectName: matched.name, focused };
    }

    if (ls && typeof ls.startCascade === 'function') {
      const res = await ls.startCascade({ workspaceUris: [targetUri] });
      const cid = res?.cascadeId || res?.response?.cascadeId;
      if (cid) {
        await router.navigate({ to: '/c/' + cid });
        await new Promise((r) => setTimeout(r, 160));
        const focused = focusComposer();
        return { ok: true, mode: 'workspace_uri', cascadeId: cid, focused };
      }
    }

    return { ok: false, error: 'no_matching_project_and_startCascade_failed', dir: targetDir };
  })(${JSON.stringify(fileUri)}, ${JSON.stringify(absDir)})`;

  const result = await cdpEval(page.webSocketDebuggerUrl, expr);
  if (!result?.ok) {
    console.error('[ag] Failed:', result?.error || 'unknown error');
    process.exit(1);
  }
  if (result.mode === 'project') {
    console.log(`✓ Antigravity 已打开项目「${result.projectName}」的新会话 (${absDir})`);
  } else {
    console.log(`✓ Antigravity 已为目录创建新会话 (${absDir}) -> ${result.cascadeId}`);
  }
}

main().catch((err) => {
  console.error('[ag] Error:', err?.message || err);
  process.exit(1);
});
