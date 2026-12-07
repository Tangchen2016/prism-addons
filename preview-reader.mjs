/**
 * prism-addons/preview-reader.mjs — Read-only SQLite + Protobuf extractor for sidebar 2-line previews & title context
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseProtoList(buf) {
  let i = 0;
  const out = [];
  while (i < buf.length) {
    let tag = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn <= 0 || fn > 10000) break;
    if (wt === 0) {
      let val = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        val += (b & 0x7f) * Math.pow(2, s);
        if (!(b & 0x80)) break;
        s += 7;
      }
      out.push({ fn, wt, val });
    } else if (wt === 2) {
      let len = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        len |= (b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7;
      }
      if (len < 0 || i + len > buf.length) break;
      out.push({ fn, wt, buf: buf.subarray(i, i + len) });
      i += len;
    } else if (wt === 1) {
      if (i + 8 > buf.length) break;
      out.push({ fn, wt, buf: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wt === 5) {
      if (i + 4 > buf.length) break;
      out.push({ fn, wt, buf: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

function parseProto(buf) {
  const out = new Map();
  for (const field of parseProtoList(buf)) {
    out.set(field.fn, field.wt === 0 ? field.val : field.buf);
  }
  return out;
}

function stripSkillBoilerplate(text) {
  return String(text || '')
    .replace(/<SKILL>[\s\S]*?<\/SKILL>/gi, ' ')
    .replace(/<SKILL>[\s\S]*$/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractStep14UserText(buf) {
  if (!buf || !buf.length) return '';
  try {
    const top = parseProtoList(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    const f19 = top.find((item) => item.fn === 19 && item.wt === 2);
    if (!f19) return '';
    const inner = parseProtoList(f19.buf);
    const bodyParts = [];
    const cmdParts = [];
    for (const item of inner) {
      if (item.fn === 3 && item.wt === 2) {
        const sub = parseProtoList(item.buf);
        for (const sf of sub) {
          if (sf.fn === 1 && sf.wt === 2) {
            const cleaned = stripSkillBoilerplate(sf.buf.toString('utf8'));
            if (cleaned) bodyParts.push(cleaned);
          }
        }
      } else if (item.fn === 1 && item.wt === 2) {
        const cleaned = stripSkillBoilerplate(item.buf.toString('utf8'));
        if (cleaned) bodyParts.push(cleaned);
      } else if (item.fn === 2 && item.wt === 2) {
        const rawCmd = stripSkillBoilerplate(item.buf.toString('utf8'));
        if (rawCmd) cmdParts.push(rawCmd);
      }
    }
    const body = bodyParts.join(' ').replace(/\s+/g, ' ').trim();
    const cmd = cmdParts.join(' ').replace(/\s+/g, ' ').trim();
    if (!cmd) return body;
    if (!body) return cmd;
    return body.includes(cmd) ? body : `${cmd} ${body}`;
  } catch {
    return '';
  }
}

function extractStep15ReplyText(buf) {
  if (!buf || !buf.length) return '';
  try {
    const top = parseProto(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    const f20 = top.get(20);
    if (!Buffer.isBuffer(f20) || !f20.length) return '';
    const inner = parseProto(f20);
    const rawBuf = inner.get(1) || inner.get(8);
    return Buffer.isBuffer(rawBuf) ? rawBuf.toString('utf8').trim() : '';
  } catch {
    return '';
  }
}

function cleanPreviewSnippet(rawText, maxLen = 140) {
  const s = String(rawText || '').trim();
  if (!s) return '';
  const text = s
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/```[\s\S]*$/g, ' [代码] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => (alt ? alt : ''))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+•]|\d+\.)\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length > maxLen) {
    return text.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
  }
  return text;
}

function getDbSignature(dbPath) {
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.mtimeMs}:${wst.size}` : '0:0';
    return `${st.mtimeMs}:${st.size}|${walSig}`;
  } catch {
    return null;
  }
}

const previewCache = new Map();
const MAX_PREVIEW_CACHE_SIZE = 200;

function setPreviewCache(dbPath, entry) {
  if (previewCache.has(dbPath)) previewCache.delete(dbPath);
  previewCache.set(dbPath, entry);
  if (previewCache.size > MAX_PREVIEW_CACHE_SIZE) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey) previewCache.delete(oldestKey);
  }
}

export function readConversationPreviews(cascadeIds, conversationsDir, maxCount = 80) {
  const out = {};
  if (!Array.isArray(cascadeIds) || !conversationsDir) return out;
  const limit = Number.isInteger(Number(maxCount)) && Number(maxCount) > 0 ? Number(maxCount) : 80;
  const seen = new Set();
  for (let i = 0; i < cascadeIds.length && seen.size < limit; i++) {
    const cid = String(cascadeIds[i] || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(cid) || seen.has(cid)) continue;
    seen.add(cid);
    const dbPath = path.join(conversationsDir, `${cid}.db`);
    const sig = getDbSignature(dbPath);
    if (!sig) {
      out[cid] = '';
      continue;
    }
    const cached = previewCache.get(dbPath);
    if (cached && cached.sig === sig) {
      out[cid] = cached.preview;
      continue;
    }
    let db;
    let preview = '';
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 200 });
      const stmt15 = db.prepare('SELECT step_payload FROM steps WHERE step_type = 15 ORDER BY idx DESC LIMIT 600');
      for (const row of stmt15.iterate()) {
        const payload = row && row.step_payload;
        if (!payload) continue;
        const rawReply = extractStep15ReplyText(Buffer.from(payload));
        if (rawReply) {
          preview = cleanPreviewSnippet(rawReply, 140);
          if (preview) break;
        }
      }
      if (!preview) {
        const stmt14 = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 5');
        for (const row of stmt14.iterate()) {
          const payload = row && row.step_payload;
          if (!payload) continue;
          const rawUser = extractStep14UserText(Buffer.from(payload));
          if (rawUser) {
            preview = cleanPreviewSnippet(rawUser, 140);
            if (preview) break;
          }
        }
      }
      if (!preview && cached?.preview) {
        preview = cached.preview;
      }
      setPreviewCache(dbPath, { sig, preview });
    } catch {
      preview = cached ? cached.preview : '';
    } finally {
      try {
        db?.close();
      } catch {}
    }
    out[cid] = preview;
  }
  return out;
}

export function readRecentConversationPreviews(summariesDbPath, conversationsDir, limit = 80) {
  if (!summariesDbPath || !conversationsDir || !fs.existsSync(summariesDbPath)) return {};
  const maxRows = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(200, Number(limit)) : 80;
  let db;
  const ids = [];
  try {
    db = new DatabaseSync(summariesDbPath, { open: true, readOnly: true, timeout: 200 });
    const rows = db
      .prepare(
        "SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = '' ORDER BY last_modified_time DESC LIMIT ?"
      )
      .all(maxRows);
    for (let i = 0; i < rows.length; i++) {
      const cid = String(rows[i]?.conversation_id || '').trim();
      if (cid) ids.push(cid);
    }
  } catch {
    return {};
  } finally {
    try {
      db?.close();
    } catch {}
  }
  if (ids.length === 0) return {};
  return readConversationPreviews(ids, conversationsDir, maxRows);
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

export function getSummariesDbSignature(summariesDbPath) {
  if (!summariesDbPath) return null;
  return getDbSignature(summariesDbPath);
}

export function listEnglishTitledConversations(summariesDbPath) {
  if (!summariesDbPath || !fs.existsSync(summariesDbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(summariesDbPath, { open: true, readOnly: true, timeout: 200 });
    const rows = db
      .prepare(
        "SELECT conversation_id, title, last_modified_time, step_count FROM conversation_summaries WHERE parent_conversation_id = '' AND source = '' AND title != '' ORDER BY last_modified_time DESC"
      )
      .all();
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const title = String(r?.title || '').trim();
      if (!title || title === 'Untitled Conversation') continue;
      if (CJK_CHAR_RE.test(title)) continue;
      out.push({
        conversationId: String(r.conversation_id || '').trim(),
        title,
        lastModifiedTime: r.last_modified_time,
        stepCount: Number(r.step_count || 0)
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function getConversationSummaryTitle(summariesDbPath, cascadeId) {
  const cid = String(cascadeId || '').trim();
  if (!summariesDbPath || !cid || !fs.existsSync(summariesDbPath)) return '';
  let db;
  try {
    db = new DatabaseSync(summariesDbPath, { open: true, readOnly: true, timeout: 200 });
    const row = db
      .prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
      .get(cid);
    return String(row?.title || '').trim();
  } catch {
    return '';
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function readConversationTitleContext(cascadeId, conversationsDir) {
  const cid = String(cascadeId || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(cid) || !conversationsDir) {
    return { userMessages: '', assistantReply: '' };
  }
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  if (!fs.existsSync(dbPath)) {
    return { userMessages: '', assistantReply: '' };
  }
  let db;
  let userMessages = '';
  let assistantReply = '';
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 200 });
    const uRows = db
      .prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 3')
      .all();
    const userParts = [];
    let totalLen = 0;
    for (let i = 0; i < uRows.length && totalLen < 450; i++) {
      const payload = uRows[i]?.step_payload;
      if (!payload) continue;
      let txt = extractStep14UserText(Buffer.from(payload));
      if (!txt) continue;
      if (txt.length > 220) txt = txt.slice(0, 219).trimEnd() + '…';
      const remaining = 450 - totalLen;
      if (txt.length > remaining) txt = txt.slice(0, Math.max(1, remaining - 1)).trimEnd() + '…';
      userParts.push(txt);
      totalLen += txt.length + 1;
    }
    userMessages = userParts.join('\n').trim();

    const firstAssistantRows = db
      .prepare('SELECT step_payload FROM steps WHERE step_type = 15 ORDER BY idx ASC LIMIT 25')
      .all();
    for (let i = 0; i < firstAssistantRows.length; i++) {
      const payload = firstAssistantRows[i]?.step_payload;
      if (!payload) continue;
      const rawReply = extractStep15ReplyText(Buffer.from(payload));
      if (rawReply) {
        assistantReply = cleanPreviewSnippet(rawReply, 240);
        if (assistantReply) break;
      }
    }
    if (!assistantReply) {
      const lastAssistantRows = db
        .prepare('SELECT step_payload FROM steps WHERE step_type = 15 ORDER BY idx DESC LIMIT 15')
        .all();
      for (let i = 0; i < lastAssistantRows.length; i++) {
        const payload = lastAssistantRows[i]?.step_payload;
        if (!payload) continue;
        const rawReply = extractStep15ReplyText(Buffer.from(payload));
        if (rawReply) {
          assistantReply = cleanPreviewSnippet(rawReply, 240);
          if (assistantReply) break;
        }
      }
    }
  } catch {
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return { userMessages, assistantReply };
}

let cachedTimestampsSig = '';
let cachedTimestampsMap = {};

function parseIsoTimestampMs(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function readConversationTimestamps(summariesDbPath) {
  if (!summariesDbPath || !fs.existsSync(summariesDbPath)) return {};
  const sig = getDbSignature(summariesDbPath);
  if (sig && sig === cachedTimestampsSig) {
    return cachedTimestampsMap;
  }
  let db;
  const out = {};
  try {
    db = new DatabaseSync(summariesDbPath, { open: true, readOnly: true, timeout: 200 });
    const rows = db
      .prepare(
        "SELECT conversation_id, last_modified_time FROM conversation_summaries WHERE parent_conversation_id = '' ORDER BY last_modified_time DESC LIMIT 500"
      )
      .all();
    for (let i = 0; i < rows.length; i++) {
      const cid = String(rows[i]?.conversation_id || '').trim();
      const ms = parseIsoTimestampMs(rows[i]?.last_modified_time);
      if (cid && ms > 0) {
        out[cid] = ms;
      }
    }
    if (sig) {
      cachedTimestampsSig = sig;
      cachedTimestampsMap = out;
    }
    return out;
  } catch {
    return cachedTimestampsMap;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
