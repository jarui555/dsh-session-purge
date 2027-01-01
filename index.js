/**
 * dsh-session-purge —— 会话彻底删除（host 端）
 *
 * 官方只提供归档与移除会话引用。本插件补上会话目录、投影缓存与会话产物的清理。
 * 工作区状态全部走 Host 的 workspaceRegistry 与 storageDomain，不直接改 workspace.json。
 *
 * 持久化位置（由 dsh-session-persistence-jsonl / dsh-workspace 决定）：
 *   ~/.dsh/sessions/<编码后的 cwd>/session-<id>/session.v4.jsonl.zstd
 *   ~/.dsh/storages/session_projcache/sessions/<sessionId>.json
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

/** Cordis 插件名 */
export const name = "session-purge";

const PLUGIN_VERSION = (() => {
  try {
    const manifest = fileURLToPath(new URL("./package.json", import.meta.url));
    return JSON.parse(fs.readFileSync(manifest, "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const SESSIONS_DIR = path.join(DSH_HOME, "sessions");
const STORAGE_DIR = path.join(DSH_HOME, "storages");
const PROJCACHE_DIR = path.join(STORAGE_DIR, "session_projcache", "sessions");
const API_PATH = "/dsh-session-purge/api";
const IS_WINDOWS = process.platform === "win32";
const MAX_LOG_BYTES = 512 * 1024 * 1024;
const CREATED_TOLERANCE_MS = 10000;
const SESSION_ID_RE =
  /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZSTD_MAGIC = 0xfd2fb528;

/* ── 工具名 → 文件动作 ─────────────────────────────────── */

const WRITE_TOOLS = new Set([
  "write",
  "write_file",
  "create_file",
  "new_file",
  "create",
]);

const EDIT_TOOLS = new Set([
  "edit",
  "edit_file",
  "multiedit",
  "multi_edit",
  "str_replace",
  "str_replace_editor",
  "replace",
  "insert",
]);

const PATCH_TOOLS = new Set(["apply_patch", "patch"]);
const PRESENT_TOOLS = new Set(["present", "present_files", "deliverables"]);
const SHELL_TOOLS = new Set([
  "pwsh",
  "powershell",
  "bash",
  "shell",
  "sh",
  "zsh",
  "cmd",
  "terminal",
  "run_command",
  "exec_command",
  "execute_command",
  "cua_run_code",
]);
const SUBAGENT_TOOLS = new Set(["subagent", "subagent_fork"]);
const SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".dsh",
]);
const SCAN_MAX_ENTRIES = 20000;
const SCAN_MAX_FILES = 5000;
const SCAN_MAX_CANDIDATES = 5000;

/* ── 基础工具 ──────────────────────────────────────────── */

function errText(error) {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  return String(error.message || error);
}

function pathKey(value) {
  const normalized = path.normalize(String(value || ""));
  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isStrictlyInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function canonicalSessionId(raw) {
  const id = normalizeSessionId(raw);
  const uuid = id.replace(/^session-/i, "").toLowerCase();
  return `session-${uuid}`;
}

function fileIdentity(stat) {
  return JSON.stringify({
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
    birthtimeMs: Number(stat.birthtimeMs),
    mode: Number(stat.mode),
    file: stat.isFile(),
    directory: stat.isDirectory(),
    symlink: stat.isSymbolicLink(),
  });
}

/* ── zstd 多帧读取 ─────────────────────────────────────── */

/**
 * 返回一帧的结束位置；帧头或块结构不完整时返回 null。
 * 标准帧与 skippable 帧都按格式长度前进，不靠搜索 magic 猜边界。
 */
function zstdFrameEnd(buf, offset) {
  if (offset + 4 > buf.length) return null;
  const magic = buf.readUInt32LE(offset);
  if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
    if (offset + 8 > buf.length) return null;
    const size = buf.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    return end <= buf.length ? end : null;
  }
  if (magic !== ZSTD_MAGIC) return null;

  let pos = offset + 4;
  if (pos >= buf.length) return null;
  const descriptor = buf[pos++];
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const hasChecksum = (descriptor >> 2) & 1;
  const dictFlag = descriptor & 3;

  if (!singleSegment) {
    if (pos >= buf.length) return null;
    pos += 1;
  }
  const dictSize = [0, 1, 2, 4][dictFlag];
  if (pos + dictSize > buf.length) return null;
  pos += dictSize;

  let fcsSize = 0;
  if (fcsFlag === 0) fcsSize = singleSegment ? 1 : 0;
  else if (fcsFlag === 1) fcsSize = 2;
  else if (fcsFlag === 2) fcsSize = 4;
  else fcsSize = 8;
  if (pos + fcsSize > buf.length) return null;
  pos += fcsSize;

  for (;;) {
    if (pos + 3 > buf.length) return null;
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
    pos += 3;
    const last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >> 3;
    if (type === 3) return null;
    const payload = type === 1 ? 1 : size;
    if (pos + payload > buf.length) return null;
    pos += payload;
    if (last) break;
  }
  if (hasChecksum) {
    if (pos + 4 > buf.length) return null;
    pos += 4;
  }
  return pos;
}

function splitZstdFrames(buf) {
  const frames = [];
  let offset = 0;
  let invalidBytes = 0;
  while (offset < buf.length) {
    const end = zstdFrameEnd(buf, offset);
    if (end === null) {
      invalidBytes = buf.length - offset;
      break;
    }
    frames.push({ start: offset, end });
    offset = end;
  }
  return { frames, invalidBytes };
}

/** 读取一份会话日志的全部记录。解析问题显式返回，不静默丢弃。 */
export function readSessionRecords(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_LOG_BYTES) {
    throw new Error(`会话日志超过 ${MAX_LOG_BYTES} 字节上限：${stat.size}`);
  }
  const buf = fs.readFileSync(file);
  const { frames, invalidBytes } = splitZstdFrames(buf);
  const warnings = [];
  if (!frames.length) throw new Error("会话日志没有完整的 zstd 帧");
  if (invalidBytes > 0) warnings.push(`日志尾部有 ${invalidBytes} 字节不完整帧，已跳过`);

  const chunks = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (buf.readUInt32LE(frame.start) !== ZSTD_MAGIC) continue;
    try {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)));
    } catch (error) {
      warnings.push(`第 ${i + 1} 帧解压失败：${errText(error)}`);
    }
  }
  if (!chunks.length) throw new Error("会话日志没有可解压的 zstd 帧");

  const text = Buffer.concat(chunks).toString("utf8");
  const records = [];
  let badLines = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      badLines += 1;
    }
  }
  if (badLines > 0) warnings.push(`${badLines} 行 JSON 解析失败，已跳过`);
  return { records, warnings };
}

/* ── 会话定位 ──────────────────────────────────────────── */

/** 会话 id 在磁盘上既会以 `session-<uuid>` 出现，也会以裸 uuid 出现。 */
export function normalizeSessionId(raw) {
  const id = String(raw ?? "").trim();
  if (!SESSION_ID_RE.test(id)) throw new Error("sessionId 非法");
  return id;
}

function isDirectSessionDir(dir) {
  const rel = path.relative(SESSIONS_DIR, dir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  if (parts.length !== 2 || !SESSION_ID_RE.test(parts[1])) return false;
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** 在 ~/.dsh/sessions/<任意 cwd 目录>/<session-id>/ 中定位会话目录。 */
export function locateSession(sessionId) {
  const id = normalizeSessionId(sessionId);
  const candidates = [id];
  if (id.startsWith("session-")) candidates.push(id.slice("session-".length));
  else candidates.push(`session-${id}`);

  let dirs = [];
  try {
    dirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
  } catch {
    dirs = [];
  }

  for (const cand of candidates) {
    if (!SESSION_ID_RE.test(cand)) continue;
    const matches = [];
    for (const d of dirs) {
      if (!d.isDirectory() || d.isSymbolicLink() || d.name.includes("~deleting-")) continue;
      const root = path.join(SESSIONS_DIR, d.name);
      const dir = path.join(root, cand);
      if (path.dirname(dir) !== root || path.basename(dir) !== cand) continue;
      if (!isDirectSessionDir(dir)) continue;
      matches.push({ sessionId: cand, dir, root });
    }
    if (matches.length > 1) {
      const error = new Error(`会话 id 在多个存储目录中重复，拒绝猜测目标：${cand}`);
      error.code = "SESSION_ID_AMBIGUOUS";
      throw error;
    }
    if (matches.length === 1) {
      const match = matches[0];
      const log = path.join(match.dir, "session.v4.jsonl.zstd");
      if (!fs.existsSync(log)) {
        // The caller decides whether a missing log is fatal (file deletion
        // needs the manifest) or acceptable (session-only cleanup).
        return match;
      }
      const header = readSessionHeader(log);
      if (!header || typeof header.id !== "string") {
        const error = new Error(`会话日志头无法验证 id：${match.dir}`);
        error.code = "SESSION_HEADER_UNVERIFIED";
        throw error;
      }
      if (canonicalSessionId(header.id) !== canonicalSessionId(cand)) {
        const error = new Error(`会话目录与日志 header id 不一致：${match.dir}`);
        error.code = "SESSION_ID_MISMATCH";
        throw error;
      }
      match.sessionId = normalizeSessionId(header.id);
      return match;
    }
  }
  return null;
}

/** 读会话日志的 header（第一条 `type: session` 记录）。 */
function readHeader(records) {
  for (const record of records) {
    if (record && record.type === "session") return record;
  }
  return null;
}

/** 取会话标题：优先 session/title 事件，退回首条用户消息，最后退回 id。 */
function readTitle(records, sessionId) {
  let title = null;
  for (const record of records) {
    if (!record || record.type !== "session/title") continue;
    const value = (record.data && (record.data.title || record.data.value)) || record.title || null;
    if (typeof value === "string" && value.trim()) title = value.trim();
  }
  if (title) return title;

  for (const record of records) {
    if (!record || record.type !== "user/message") continue;
    const content = record.data && record.data.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((part) => part && typeof part.text === "string")
              .map((part) => part.text)
              .join(" ")
          : "";
    const clean = String(text).replace(/\s+/g, " ").trim();
    if (clean) return clean.slice(0, 60);
  }
  return sessionId;
}

/* ── 文件清单提取 ──────────────────────────────────────── */

/** 从工具参数里挖出路径字段（各家工具命名不统一，全部兜一遍）。 */
function pickPath(args) {
  if (!args || typeof args !== "object") return null;
  for (const key of ["file_path", "filePath", "path", "filename", "file"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function pickPatchText(args) {
  if (!args || typeof args !== "object") return null;
  for (const key of ["input", "patch", "diff"]) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key];
  }
  return null;
}

/** 解析 apply_patch 的 *** Add File / Update File / Delete File / Move to 行。 */
export function parsePatchPaths(text) {
  const out = [];
  if (typeof text !== "string") return out;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.*\S)\s*$/.exec(line);
    if (!match) continue;
    let rawPath = match[2].trim();
    if (rawPath.startsWith('"') && rawPath.endsWith('"') && rawPath.length > 1) {
      rawPath = rawPath.slice(1, -1);
    }
    if (!rawPath) continue;
    const action = match[1] === "Add File" ? "write" : match[1] === "Move to" ? "move" : match[1] === "Delete File" ? "delete" : "edit";
    out.push({ path: rawPath, action });
  }
  return out;
}

function parseArgs(raw) {
  if (typeof raw !== "string") return raw;
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function toolResultState(records) {
  const calls = new Map();
  const results = new Map();
  for (const record of records) {
    if (!record || !record.data) continue;
    const data = record.data;
    if (record.type === "tool/call" && data.callId) calls.set(data.callId, data);
    if (record.type === "tool/result") {
      const message = data.message || {};
      const callId = message.toolCallId || data.callId || message.source?.callId;
      if (callId) results.set(callId, { data, message });
    }
  }
  const succeeded = new Set();
  const failed = new Set();
  for (const [callId, result] of results) {
    const { data, message } = result;
    const isError = message.isError === true || data.isError === true;
    if (isError) failed.add(callId);
    else succeeded.add(callId);
  }
  return { calls, results, succeeded, failed };
}

function ownEventRecords(records, header) {
  if (!Array.isArray(records)) return [];
  if (!header || header.isSeeded !== true) return records;
  const markerIndex = records.findIndex((record) =>
    record && record.type === "session/end-seed" && record.data && record.data.inherited === true,
  );
  if (markerIndex >= 0) return records.slice(markerIndex + 1);
  // A seeded log without its inherited boundary is not safe for automatic
  // artifact attribution. Return no inherited tool calls; other own history
  // can still be previewed by the UI as an incomplete manifest.
  return [];
}

/**
 * 汇总会话里被写过的文件。
 * - write / apply_patch 新增 → 记为「新建/覆盖」
 * - edit / apply_patch 修改 → 记为「修改」
 * - present 的 files[] → 记为「交付」
 * 失败的工具结果不计入；同一路径只保留最早一次动作。
 */
export function collectArtifacts(records, cwd, options = {}) {
  const createdAt = options.createdAt ? Number(options.createdAt) : null;
  const source = options.source || "tool";
  const sessionId = options.sessionId || null;
  const ownRecords = ownEventRecords(records, options.header);
  const state = toolResultState(ownRecords);

  const seen = new Map();
  const note = (rawPath, action, callId) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    let abs = rawPath.trim();
    if (!path.isAbsolute(abs)) {
      if (!cwd) return;
      abs = path.resolve(cwd, abs);
    }
    abs = path.normalize(abs);
    const key = pathKey(abs);
    if (seen.has(key)) return;
    seen.set(key, { path: abs, action, source, sessionId, callId: callId || null });
  };

  for (const record of ownRecords) {
    if (!record || record.type !== "tool/call") continue;
    const data = record.data || {};
    if (!data.callId || !state.succeeded.has(data.callId) || state.failed.has(data.callId)) continue;
    const tool = String(data.name || "").toLowerCase();
    const args = parseArgs(data.arguments);

    if (PATCH_TOOLS.has(tool)) {
      const patchText = pickPatchText(args);
      const patchPaths = parsePatchPaths(patchText);
      if (patchPaths.length) {
        for (const item of patchPaths) {
          if (item.action === "delete") continue;
          note(item.path, item.action, data.callId);
        }
      } else {
        note(pickPath(args), "edit", data.callId);
      }
    } else if (WRITE_TOOLS.has(tool)) {
      note(pickPath(args), "write", data.callId);
    } else if (EDIT_TOOLS.has(tool)) {
      note(pickPath(args), "edit", data.callId);
    } else if (PRESENT_TOOLS.has(tool)) {
      const files = args && Array.isArray(args.files) ? args.files : [];
      for (const file of files) {
        note(file && (file.path || file.file_path || file.filePath), "present", data.callId);
      }
    }
  }

  const rows = [];
  for (const item of seen.values()) {
    let stat = null;
    try {
      stat = fs.lstatSync(item.path);
    } catch {
      stat = null;
    }
    const exists = !!stat;
    const isDir = !!stat && stat.isDirectory();
    const inside = cwd ? isStrictlyInside(cwd, item.path) : false;
    let created = false;
    if (createdAt && stat) {
      const born = stat.birthtimeMs || 0;
      if (born > 0) created = born >= createdAt && born <= Date.now() + 1000;
    }
    rows.push({
      ...item,
      exists,
      size: stat && stat.isFile() ? stat.size : 0,
      isDir,
      isSymlink: !!stat && stat.isSymbolicLink(),
      deletable: exists && !isDir && !item.isSymlink,
      outside: !inside,
      created,
      defaultSelected: source === "tool" && created && inside && ["write", "edit"].includes(item.action),
      identity: stat ? fileIdentity(stat) : null,
    });
  }
  return rows;
}

function idKey(value) {
  try {
    return canonicalSessionId(value).toLowerCase();
  } catch {
    return null;
  }
}

/** 只解压日志第一帧读取会话 header，用于快速建立父子会话索引。 */
function readSessionHeader(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const max = Math.min(size, 4 * 1024 * 1024);
    for (const cap of [256 * 1024, 1024 * 1024, 4 * 1024 * 1024]) {
      const length = Math.min(max, cap);
      if (length <= 0) continue;
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, 0);
      const view = buf.subarray(0, read);
      const { frames } = splitZstdFrames(view);
      if (!frames.length) continue;
      try {
        const text = Buffer.concat(frames.map((frame) => {
          try {
            return zlib.zstdDecompressSync(view.subarray(frame.start, frame.end));
          } catch {
            return Buffer.alloc(0);
          }
        })).toString("utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          let record;
          try {
            record = JSON.parse(line);
          } catch {
            continue;
          }
          if (record && record.type === "session") return record;
        }
      } catch {
        /* 当前读取长度还不足以解出第一帧，继续放大 */
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 忽略关闭错误 */
      }
    }
  }
  return null;
}

/** 找出 parentSession 指向当前会话、origin 为 subagent 或 side 的全部后代会话。 */
function collectDescendantSessions(rootId) {
  let entries = [];
  try {
    entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const records = [];
  const rootKey = idKey(rootId);
  if (!rootKey) return [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.includes("~deleting-")) continue;
    const bucket = path.join(SESSIONS_DIR, entry.name);
    let sessionEntries = [];
    try {
      sessionEntries = fs.readdirSync(bucket, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of sessionEntries) {
      if (!child.isDirectory() || child.isSymbolicLink() || !SESSION_ID_RE.test(child.name)) continue;
      const dir = path.join(bucket, child.name);
      const log = path.join(dir, "session.v4.jsonl.zstd");
      if (!fs.existsSync(log)) continue;
      const header = readSessionHeader(log);
      if (!header || typeof header.id !== "string") continue;
      let headerKey;
      try {
        headerKey = idKey(header.id);
      } catch {
        continue;
      }
      if (!headerKey || headerKey !== idKey(child.name)) continue;
      records.push({ id: normalizeSessionId(header.id), dir, log, header });
    }
  }
  const children = new Map();
  for (const record of records) {
    if (record.header.origin !== "subagent" && record.header.origin !== "side") continue;
    if (!record.header.parentSession) continue;
    const parent = idKey(record.header.parentSession);
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(record);
  }
  const out = [];
  const seen = new Set([rootKey]);
  const queue = [rootKey];
  while (queue.length) {
    const current = queue.shift();
    for (const child of children.get(current) || []) {
      const key = idKey(child.id);
      if (!key) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(child);
      queue.push(key);
    }
  }
  return out;
}

/** 工作目录扫描只提供待确认的普通文件候选，不提供目录删除权限。 */
function scanRecentFiles(cwd, createdAt, seenKeys) {
  const artifacts = [];
  const notices = [];
  if (!cwd || !createdAt) return { artifacts, notices };
  let rootStat;
  try {
    rootStat = fs.statSync(cwd);
  } catch {
    return { artifacts, notices };
  }
  if (!rootStat.isDirectory()) return { artifacts, notices };
  const cutoff = createdAt - CREATED_TOLERANCE_MS;
  const root = path.resolve(cwd);
  const queue = [root];
  let queueIndex = 0;
  let entries = 0;
  let files = 0;
  let truncated = false;
  while (queueIndex < queue.length && !truncated) {
    const dir = queue[queueIndex++];
    let list;
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of list) {
      entries += 1;
      if (entries > SCAN_MAX_ENTRIES) {
        truncated = true;
        break;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(entry.name)) continue;
        queue.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files >= SCAN_MAX_FILES || artifacts.length >= SCAN_MAX_CANDIDATES) {
        truncated = true;
        break;
      }
      const key = pathKey(abs);
      if (seenKeys.has(key)) continue;
      let stat;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const born = stat.birthtimeMs || 0;
      if (!born || born < cutoff) continue;
      seenKeys.add(key);
      files += 1;
      artifacts.push({
        path: abs,
        action: "scan",
        source: "scan",
        sessionId: null,
        exists: true,
        size: stat.size,
        isDir: false,
        isSymlink: false,
        deletable: true,
        outside: false,
        // A timestamp window cannot prove which process/session created this
        // path. These rows are candidates only and are never default-selected.
        created: "unknown",
        defaultSelected: false,
        identity: fileIdentity(stat),
      });
    }
  }
  if (truncated) {
    notices.push(`工作目录扫描达到上限（${SCAN_MAX_ENTRIES} 项 / ${SCAN_MAX_FILES} 个文件），其余新增文件未列出`);
  }
  return { artifacts, notices };
}

/**
 * 汇总一次会话的全部产物：
 * - 根会话的 write / edit / apply_patch / present
 * - subagent / side 后代会话的直接文件工具
 * - 出现命令、MCP、子代理调用时，扫描 cwd 中会话期间新建的文件
 */
function collectSessionArtifacts(sessionId, located, rootRecords, rootHeader, options = {}) {
  const cwd = (rootHeader && rootHeader.cwd) || null;
  const createdAt = rootHeader && rootHeader.createdAt ? Number(rootHeader.createdAt) : null;
  const warnings = [];
  const notices = [];
  const artifacts = collectArtifacts(rootRecords, cwd, { createdAt, source: "tool", sessionId, header: rootHeader });
  const seen = new Set(artifacts.map((item) => pathKey(item.path)));

  const counts = { shell: 0, subagent: 0, mcp: 0 };
  for (const record of rootRecords) {
    if (!record || record.type !== "tool/call") continue;
    const name = String((record.data && record.data.name) || "").toLowerCase();
    if (SHELL_TOOLS.has(name)) counts.shell += 1;
    else if (SUBAGENT_TOOLS.has(name)) counts.subagent += 1;
    else if (name.startsWith("mcp__")) counts.mcp += 1;
  }

  const descendants = options.includeDescendants === false
    ? []
    : collectDescendantSessions(sessionId, located.dir);
  for (const child of descendants) {
    try {
      const parsed = readSessionRecords(child.log);
      const childCwd = (child.header && child.header.cwd) || cwd;
      const childCreatedAt = child.header && child.header.createdAt ? Number(child.header.createdAt) : createdAt;
      const rows = collectArtifacts(parsed.records, cwd, {
        createdAt: childCreatedAt,
        source: "subagent",
        sessionId: child.id,
        header: child.header,
      });
      for (const row of rows) {
        const key = pathKey(row.path);
        if (seen.has(key)) continue;
        seen.add(key);
        artifacts.push(row);
      }
      for (const warning of parsed.warnings) warnings.push(`子会话 ${child.id}：${warning}`);
    } catch (error) {
      warnings.push(`子会话 ${child.id} 日志读取失败：${errText(error)}`);
    }
  }

  if (counts.shell > 0 || counts.subagent > 0 || counts.mcp > 0) {
    const scan = scanRecentFiles(cwd, createdAt, seen);
    for (const row of scan.artifacts) artifacts.push(row);
    notices.push(...scan.notices);
    if (scan.artifacts.length > 0) {
      notices.push(`工作目录扫描补充了 ${scan.artifacts.length} 个会话期间新增的文件`);
    }
    const total = counts.shell + counts.subagent + counts.mcp;
    notices.push(
      `检测到 ${total} 次命令/MCP/子代理类调用（shell ${counts.shell}、MCP ${counts.mcp}、子代理 ${counts.subagent}）；命令写到工作目录之外的文件不在自动扫描范围`,
    );
  }

  return { artifacts, warnings, notices, descendants: descendants.map((child) => child.id), counts };
}

/* ── 删除校验 ──────────────────────────────────────────── */

function validateDeletionPlan({ wanted, artifacts, cwd, allowOutside, expected = [] }) {
  const byKey = new Map();
  for (const artifact of artifacts) byKey.set(pathKey(artifact.path), artifact);
  const expectedById = new Map();
  if (Array.isArray(expected)) {
    for (const item of expected) {
      if (item && typeof item.path === "string" && typeof item.identity === "string") {
        expectedById.set(pathKey(item.path), item.identity);
      }
    }
  }

  // Omitting paths is an explicit request to delete no work files. Every
  // artifact deletion must come from the exact list the user checked.
  const requested = wanted === null ? [] : wanted;
  const seen = new Set();
  const plan = [];
  const skipped = [];
  const base = cwd ? path.resolve(cwd) : null;

  for (const raw of requested) {
    if (typeof raw !== "string") return { ok: false, error: "paths 只能包含字符串" };
    const rawPath = raw.trim();
    if (!rawPath) return { ok: false, error: "paths 包含空路径" };
    const key = pathKey(rawPath);
    const artifact = byKey.get(key);
    if (!artifact) return { ok: false, error: `路径不在本次会话的文件清单内：${rawPath}` };
    if (seen.has(key)) continue;
    seen.add(key);
    if (expectedById.has(key) && expectedById.get(key) !== artifact.identity) {
      return { ok: false, code: "file-changed", error: `文件在预览后已变化，请关闭弹窗重新预览：${artifact.path}` };
    }

    if (artifact.isDir) {
      return { ok: false, error: `目标是目录，拒绝删除：${artifact.path}` };
    }
    if (!artifact.exists) {
      skipped.push({ path: artifact.path, reason: "文件已不存在" });
      continue;
    }
    if (artifact.deletable !== true) {
      return { ok: false, error: `目标不是可删除的普通文件：${artifact.path}` };
    }

    const abs = path.resolve(artifact.path);
    const inside = base ? isStrictlyInside(base, abs) : false;
    if (!inside && !allowOutside) {
      return { ok: false, error: `文件在工作目录之外，需显式允许：${artifact.path}` };
    }
    plan.push({ ...artifact, abs, inside });
  }
  return { ok: true, plan, skipped };
}

async function removeFiles(plan, cwd, allowOutside, createdAt = null) {
  const removed = [];
  const failed = [];
  const skipped = [];
  const dirsRemoved = [];
  let realCwd = null;
  if (cwd) {
    try {
      realCwd = await fsp.realpath(cwd);
    } catch {
      realCwd = null;
    }
  }

  for (const item of plan) {
    const abs = item.abs;
    try {
      const stat = await fsp.lstat(abs);
      if (stat.isDirectory()) throw new Error("目标是目录，拒绝删除");
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("目标不是普通文件");
      if (!item.identity || fileIdentity(stat) !== item.identity) {
        throw new Error("文件在预览后已变化，请关闭弹窗重新预览后再确认");
      }
      if (item.inside) {
        if (!realCwd) throw new Error("会话工作目录不存在，拒绝删除");
        const realParent = await fsp.realpath(path.dirname(abs));
        if (!isWithin(realCwd, realParent)) throw new Error("父目录指向工作目录之外");
      } else if (!allowOutside) {
        throw new Error("文件在工作目录之外，需显式允许");
      }
      await fsp.unlink(abs);
      removed.push(abs);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        skipped.push({ path: abs, reason: "文件已不存在" });
      } else {
        failed.push({ path: abs, error: errText(error) });
      }
    }
  }
  return { removed, failed, skipped, dirsRemoved };
}

/* ── Host 工作区与投影缓存 ─────────────────────────────── */

function isActiveError(error) {
  const text = `${error && error.name} ${error && error.code} ${errText(error)}`.toLowerCase();
  return text.includes("active") || text.includes("activity");
}

async function archiveForPurge(registry, sessionId) {
  const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [];
  if (archived.includes(sessionId)) {
    return { ok: true, wasArchived: true, archivedFirst: false, unknown: false };
  }
  if (typeof registry.archiveSession !== "function") {
    return { ok: false, code: "archive-unavailable", error: "workspaceRegistry.archiveSession 不可用" };
  }
  try {
    await registry.archiveSession(sessionId);
    return { ok: true, wasArchived: false, archivedFirst: true, unknown: false };
  } catch (error) {
    if (isActiveError(error)) {
      return {
        ok: false,
        code: "session-active",
        error: "会话仍在运行，先切换到其他会话或停止它的工作后再删除",
      };
    }
    return { ok: false, code: "archive-failed", error: `归档失败：${errText(error)}` };
  }
}

async function finalizeWorkspace(registry, sessionId) {
  const errors = [];
  let detached = 0;
  let unarchived = false;
  let unpinned = false;

  if (typeof registry.unpinSession === "function") {
    try {
      await registry.unpinSession(sessionId);
      unpinned = true;
    } catch (error) {
      errors.push(`取消置顶失败：${errText(error)}`);
    }
  } else {
    const pinned = Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds : [];
    if (!pinned.includes(sessionId)) unpinned = true;
    else errors.push("workspaceRegistry.unpinSession 不可用");
  }

  let list = [];
  try {
    list = registry.list() || [];
  } catch (error) {
    errors.push(`读取工作区失败：${errText(error)}`);
  }
  for (const workspace of list) {
    let ids = [];
    try {
      ids = workspace.sessionIds || [];
    } catch (error) {
      errors.push(`读取工作区 ${workspace && workspace.id} 失败：${errText(error)}`);
      continue;
    }
    if (!ids.includes(sessionId)) continue;
    if (typeof workspace.detachSession !== "function") {
      errors.push(`工作区 ${workspace && workspace.id} 不支持 detachSession`);
      continue;
    }
    try {
      await workspace.detachSession(sessionId);
      detached += 1;
    } catch (error) {
      errors.push(`工作区 ${workspace && workspace.id} 移除会话失败：${errText(error)}`);
    }
  }

  try {
    const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [];
    if (archived.includes(sessionId)) {
      if (typeof registry.unarchiveSession !== "function") {
        errors.push("workspaceRegistry.unarchiveSession 不可用");
      } else {
        await registry.unarchiveSession(sessionId);
        unarchived = true;
      }
    }
  } catch (error) {
    errors.push(`清理归档记录失败：${errText(error)}`);
  }

  const residual = [];
  try {
    const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [];
    if (archived.includes(sessionId)) residual.push("archivedSessionIds");
    const pinned = Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds : [];
    if (pinned.includes(sessionId)) residual.push("pinnedSessionIds");
    for (const workspace of registry.list() || []) {
      if ((workspace.sessionIds || []).includes(sessionId)) residual.push(`workspace:${workspace.id}`);
    }
  } catch (error) {
    errors.push(`复核工作区状态失败：${errText(error)}`);
  }
  if (residual.length) errors.push(`工作区仍有残留引用：${residual.join(", ")}`);
  return { ok: errors.length === 0, detached, unarchived, unpinned, errors };
}

function verifyWorkspaceCleared(registry, ids) {
  const errors = [];
  const residual = [];
  try {
    const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [];
    const pinned = Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds : [];
    for (const id of ids) {
      if (archived.includes(id)) residual.push(`archivedSessionIds:${id}`);
      if (pinned.includes(id)) residual.push(`pinnedSessionIds:${id}`);
    }
    for (const workspace of registry.list() || []) {
      const members = workspace.sessionIds || [];
      for (const id of ids) {
        if (members.includes(id)) residual.push(`workspace:${workspace.id}:${id}`);
      }
    }
  } catch (error) {
    errors.push(`复核工作区状态失败：${errText(error)}`);
  }
  if (residual.length) errors.push(`工作区仍有残留引用：${residual.join(", ")}`);
  return { ok: errors.length === 0, residual, errors };
}

async function deleteViaRegistry(registry, sessionId) {
  try {
    const result = await registry.deleteSession(sessionId);
    const deleted = Array.isArray(result) ? result.filter((item) => typeof item === "string") : [];
    if (!deleted.includes(sessionId)) {
      return {
        ok: false,
        code: "delete-failed",
        error: "workspaceRegistry.deleteSession 未确认删除根会话",
        deleted,
      };
    }
    return { ok: true, deleted, descendants: Math.max(0, deleted.length - 1) };
  } catch (error) {
    const name = String((error && error.name) || "");
    const code = String((error && error.code) || "");
    const message = errText(error);
    const text = `${name} ${code} ${message}`.toLowerCase();
    const fail = (outCode, httpStatus, friendly) => ({
      ok: false,
      code: outCode,
      httpStatus,
      error: friendly,
      detail: message,
      deleted: [],
    });
    if (
      name === "SessionAlreadyOwnedError" ||
      text.includes("active write handle") ||
      text.includes("already owned")
    ) {
      return fail(
        "session-open",
        409,
        "这个会话还开着：当前窗口或另一个 DSH 进程正持有它的写入句柄。先关闭这个会话的标签页，或关闭占用它的另一个 DSH 窗口，再重新打开本菜单删除。",
      );
    }
    if (
      name === "WorkspaceSessionReleaseTimeoutError" ||
      text.includes("release-timeout") ||
      text.includes("release timeout") ||
      text.includes("did not finish")
    ) {
      return fail(
        "session-busy",
        409,
        "会话还在收尾，写入锁没有及时释放。等几秒再试；如果它正在跑任务，先停止任务。",
      );
    }
    if (
      name === "WorkspaceSessionDeleteOriginError" ||
      text.includes("delete-origin") ||
      text.includes("subagent")
    ) {
      return fail("delete-origin", 409, "这是子代理或侧会话，请到它的主会话执行删除。");
    }
    if (
      name === "WorkspaceSessionDeleteUnsupportedError" ||
      text.includes("delete-unsupported") ||
      text.includes("delete_unsupported") ||
      text.includes("not supported")
    ) {
      return fail("delete-unsupported", 501, "当前会话存储后端不支持永久删除。");
    }
    if (
      name === "WorkspaceUnknownSessionError" ||
      text.includes("unknown session") ||
      text.includes("not found")
    ) {
      return fail("session-missing", 404, "会话已经不存在，刷新列表后再看。");
    }
    if (name === "WorkspaceSessionDeleteFailedError" || text.includes("delete-failed")) {
      return fail("delete-failed", 500, "删除会话失败，可能有部分会话已清理；请刷新列表核对状态，工作文件已保留。");
    }
    return fail("delete-failed", 500, `官方删除失败：${message}`);
  }
}

/**
 * DSH 0.4.0 的 workspaceRegistry.deleteSession 会取消运行中的回合，但不会主动
 * 释放本进程仍存活的根 Agent；它的写入句柄会让 reserveDeletion 报
 * SessionAlreadyOwnedError。这里在活动检查通过后显式关闭该 Agent 的 scope。
 */
async function releaseLiveAgent(services, sessionId) {
  const agents = services && services.agents;
  if (!agents || typeof agents.get !== "function") return { ok: true, released: false };
  const agent = agents.get(sessionId);
  if (!agent) return { ok: true, released: false };
  try {
    // AgentLoop tracks the real teardown closure (cancel -> scope dispose ->
    // data.close -> detach registries) in its private liveAgents Set. When the
    // registry and the Set have the same size and order, the target's teardown
    // is the closure at the same index. This is the only path that releases
    // the session write handle for an already-open root Agent.
    const agentLoop = services.agentLoop;
    const liveSet = agentLoop && agentLoop.ownership && agentLoop.ownership.liveAgents;
    let liveList = typeof agents.list === "function" ? agents.list() : [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (liveSet && typeof liveSet[Symbol.iterator] === "function" && liveList.length === liveSet.size) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
      liveList = typeof agents.list === "function" ? agents.list() : [];
    }
    if (liveSet && typeof liveSet[Symbol.iterator] === "function" && liveList.length === liveSet.size) {
      const index = liveList.indexOf(agent);
      const disposer = index >= 0 ? [...liveSet][index] : undefined;
      if (typeof disposer === "function") {
        await disposer();
        if (agents.get(sessionId) === undefined) return { ok: true, released: true, method: "agentLoop.teardown" };
      }
    }
    if (agent.scope && typeof agent.scope.dispose === "function") {
      await agent.scope.dispose();
      return { ok: true, released: true, method: "scope" };
    } else if (agent.ctx && agent.ctx.fiber && typeof agent.ctx.fiber.dispose === "function") {
      await agent.ctx.fiber.dispose();
      return { ok: true, released: true, method: "fiber" };
    } else {
      return { ok: false, released: false, error: "live agent has no disposable scope" };
    }
  } catch (error) {
    return { ok: false, released: false, error: errText(error) };
  }
}

async function removeProjectionCache(sessionId, file, services) {
  let fileExists = false;
  try {
    fileExists = fs.existsSync(file);
  } catch {
    fileExists = false;
  }
  const domain = services && services.storageDomain && services.storageDomain.get
    ? services.storageDomain.get("session_projcache")
    : null;
  if (domain && typeof domain.table === "function") {
    try {
      const table = domain.table("sessions");
      if (table && typeof table.delete === "function") {
        let hadRow = false;
        if (typeof table.get === "function") hadRow = table.get(sessionId) !== undefined;
        const deleted = await table.delete(sessionId);
        if (!fs.existsSync(file)) {
          return {
            status: hadRow || fileExists || deleted ? "removed" : "missing",
            removed: !!(hadRow || fileExists || deleted),
            path: file,
            error: null,
          };
        }
        if (!hadRow && !deleted) {
          await fsp.unlink(file);
          return { status: "removed", removed: true, path: file, error: null };
        }
        return { status: "failed", removed: false, path: file, error: "投影缓存记录已删除但文件仍存在" };
      }
    } catch (error) {
      return { status: "failed", removed: false, path: file, error: `投影缓存删除失败：${errText(error)}` };
    }
  }
  if (fileExists) {
    try {
      await fsp.unlink(file);
      return { status: "removed", removed: true, path: file, error: null };
    } catch (error) {
      return { status: "failed", removed: false, path: file, error: `投影缓存删除失败：${errText(error)}` };
    }
  }
  return { status: "missing", removed: false, path: file, error: null };
}

/* ── 预览与清理 ────────────────────────────────────────── */

export function buildPreview(sessionId) {
  let id;
  try {
    id = normalizeSessionId(sessionId);
  } catch (error) {
    return { ok: false, code: "invalid-session-id", error: errText(error) };
  }
  let located;
  try {
    located = locateSession(id);
  } catch (error) {
    if (error && error.code === "SESSION_LOG_MISSING") {
      return { ok: false, code: "log-missing", error: errText(error) };
    }
    if (error && (error.code === "SESSION_HEADER_UNVERIFIED" || error.code === "SESSION_ID_MISMATCH")) {
      return { ok: false, code: "log-unreadable", error: errText(error) };
    }
    return { ok: false, code: error.code || "session-lookup-failed", error: errText(error) };
  }
  if (!located) {
    return { ok: false, code: "session-missing", error: `会话目录已不存在：${id}` };
  }
  const logFile = path.join(located.dir, "session.v4.jsonl.zstd");
  if (!fs.existsSync(logFile)) {
    return { ok: false, code: "log-missing", error: `会话日志不存在：${logFile}` };
  }

  let parsed;
  try {
    parsed = readSessionRecords(logFile);
  } catch (error) {
    return { ok: false, code: "log-unreadable", error: `读取会话日志失败：${errText(error)}` };
  }
  const header = readHeader(parsed.records);
  const cwd = (header && header.cwd) || null;
  const title = readTitle(parsed.records, located.sessionId);
  const createdAt = (header && header.createdAt) || null;
  const collected = collectSessionArtifacts(located.sessionId, located, parsed.records, header);
  const artifacts = collected.artifacts;
  const warnings = [...parsed.warnings, ...collected.warnings];

  let logSize = 0;
  try {
    logSize = fs.statSync(logFile).size;
  } catch {
    logSize = 0;
  }
  const projcacheFile = path.join(PROJCACHE_DIR, `${located.sessionId}.json`);

  return {
    ok: true,
    session: {
      id: located.sessionId,
      title,
      cwd,
      createdAt,
      dir: located.dir,
      logFile,
      logSize,
      projcacheFile,
      projcacheExists: fs.existsSync(projcacheFile),
      recordCount: parsed.records.length,
      descendantCount: collected.descendants.length,
    },
    artifacts,
    warnings,
    notices: collected.notices,
  };
}

function finishReport(report) {
  if (report.files.failed.length) {
    report.errors.push(`${report.files.failed.length} 个文件删除失败`);
  }
  if (report.warnings.length) {
    for (const warning of report.warnings) report.errors.push(`日志解析：${warning}`);
  }
  if (report.workspace.status === "failed" && report.workspace.errors.length) {
    for (const item of report.workspace.errors) {
      if (!report.errors.includes(item)) report.errors.push(item);
    }
  }

  const failed =
    report.errors.length > 0 ||
    report.sessionDir.status !== "removed" ||
    report.projcache.status === "failed" ||
    report.workspace.status !== "updated";
  report.ok = !failed;
  report.partial = failed && report.sessionDir.status === "removed";
  report.code = report.ok ? "ok" : report.partial ? "partial" : "failed";
  report.error = report.ok
    ? ""
    : report.partial
      ? "操作已执行，但存在未完成项，请查看报告"
      : report.errors[0] || "删除失败";
  report.httpStatus = report.ok || report.partial ? 200 : 500;
  return report;
}

export async function runPurge(body, services = {}) {
  let sessionId;
  try {
    sessionId = normalizeSessionId(body && body.sessionId);
  } catch (error) {
    return { ok: false, code: "invalid-session-id", error: errText(error), httpStatus: 400 };
  }
  if (body.paths !== undefined && !Array.isArray(body.paths)) {
    return { ok: false, code: "invalid-paths", error: "paths 必须是数组", httpStatus: 400 };
  }
  if (Array.isArray(body.paths) && body.paths.some((item) => typeof item !== "string")) {
    return { ok: false, code: "invalid-paths", error: "paths 只能包含字符串", httpStatus: 400 };
  }

  const deleteFiles = body.deleteFiles === true;
  const allowOutside = body.allowOutside === true;
  const wanted = Array.isArray(body.paths) ? body.paths : null;
  const expected = Array.isArray(body.expected) ? body.expected : [];
  let located;
  try {
    located = locateSession(sessionId);
  } catch (error) {
    if (error && error.code === "SESSION_LOG_MISSING") {
      return { ok: false, code: "log-missing", error: errText(error), httpStatus: 404 };
    }
    if (error && (error.code === "SESSION_HEADER_UNVERIFIED" || error.code === "SESSION_ID_MISMATCH")) {
      return { ok: false, code: "log-unreadable", error: errText(error), httpStatus: 422 };
    }
    return { ok: false, code: error.code || "session-lookup-failed", error: errText(error), httpStatus: 409 };
  }
  if (!located) {
    return {
      ok: false,
      code: "session-missing",
      error: `会话目录已不存在：${sessionId}`,
      httpStatus: 404,
    };
  }
  sessionId = located.sessionId;

  const logFile = path.join(located.dir, "session.v4.jsonl.zstd");
  let cwd = null;
  let artifacts = [];
  const warnings = [];
  let notices = [];
  let createdAt = null;
  if (fs.existsSync(logFile)) {
    try {
      const parsed = readSessionRecords(logFile);
      warnings.push(...parsed.warnings);
      const header = readHeader(parsed.records);
      cwd = (header && header.cwd) || null;
      createdAt = (header && header.createdAt) || null;
      const collected = collectSessionArtifacts(located.sessionId, located, parsed.records, header);
      artifacts = collected.artifacts;
      warnings.push(...collected.warnings);
      notices = collected.notices;
    } catch (error) {
      if (deleteFiles) {
        return {
          ok: false,
          code: "log-unreadable",
          error: `读取会话日志失败：${errText(error)}`,
          httpStatus: 422,
        };
      }
      warnings.push(`读取会话日志失败：${errText(error)}`);
    }
  } else if (deleteFiles) {
    return {
      ok: false,
      code: "log-missing",
      error: `会话日志不存在，读取不到文件清单：${logFile}`,
      httpStatus: 404,
    };
  }

  const projcacheFile = path.join(PROJCACHE_DIR, `${located.sessionId}.json`);
  const report = {
    ok: false,
    partial: false,
    code: "",
    error: "",
    session: { id: located.sessionId, dir: located.dir, cwd },
    files: { removed: [], failed: [], skipped: [], dirsRemoved: [] },
    sessionDir: { status: "pending", removed: false, error: null },
    projcache: { status: "pending", removed: false, path: projcacheFile, error: null, items: [] },
    workspace: {
      status: "pending",
      mode: "pending",
      archivedFirst: false,
      wasArchived: false,
      detached: 0,
      unarchived: false,
      unpinned: false,
      deleted: [],
      descendants: 0,
      errors: [],
    },
    warnings,
    notices,
    errors: [],
  };

  let plan = [];
  if (deleteFiles) {
    const validation = validateDeletionPlan({ wanted, artifacts, cwd, allowOutside, expected });
    if (!validation.ok) {
      return {
        ...report,
        code: validation.code || "invalid-paths",
        error: validation.error,
        httpStatus: validation.code === "file-changed" ? 409 : 400,
      };
    }
    plan = validation.plan;
    report.files.skipped.push(...validation.skipped);
  } else if (wanted && wanted.length) {
    report.files.skipped.push(...wanted.map((item) => ({ path: item, reason: "未选择删除文件" })));
  }

  const registry = services.workspaceRegistry;
  if (!registry) {
    return {
      ...report,
      code: "workspace-service-missing",
      error: "workspaceRegistry 服务不可用，已中止删除",
      httpStatus: 503,
    };
  }

  const officialAvailable = typeof registry.deleteSession === "function";
  let activityChecked = false;
  if (officialAvailable && typeof services.checkActivity === "function") {
    try {
      const activity = await services.checkActivity(sessionId);
      if (Array.isArray(activity) && activity.length > 0) {
        const message = "会话仍在运行，先停止它的工作或切换到其他会话后再删除";
        report.workspace.status = "failed";
        report.workspace.errors.push(message);
        return { ...report, code: "session-active", error: message, httpStatus: 409 };
      }
      activityChecked = true;
    } catch {
      activityChecked = false;
    }
  }

  let archive = { ok: true, wasArchived: false, archivedFirst: false, unknown: false };
  if (!officialAvailable || !activityChecked) {
    archive = await archiveForPurge(registry, sessionId);
    report.workspace.wasArchived = archive.wasArchived === true;
    report.workspace.archivedFirst = archive.archivedFirst === true;
    if (!archive.ok) {
      report.workspace.status = "failed";
      report.workspace.errors.push(archive.error);
      return {
        ...report,
        code: archive.code,
        error: archive.error,
        httpStatus: archive.code === "session-active" ? 409 : 500,
      };
    }
    report.workspace.status = "archived";
  }

  if (officialAvailable && !archive.unknown) {
    report.workspace.mode = "deleteSession";
    const live = await releaseLiveAgent(services, sessionId);
    report.workspace.liveAgentReleased = live.released === true;
    if (!live.ok) report.workspace.errors.push(`释放会话写句柄失败：${live.error}`);
    const official = await deleteViaRegistry(registry, sessionId);
    if (!official.ok) {
      report.workspace.status = "failed";
      report.workspace.errors.push(official.error);
      report.sessionDir.status = "unknown";
      report.sessionDir.error = official.error;
      report.sessionDir.removed = false;
      if (report.workspace.archivedFirst && typeof registry.unarchiveSession === "function") {
        try {
          await registry.unarchiveSession(sessionId);
          report.workspace.archivedFirst = false;
          report.workspace.rollback = "unarchived";
          report.workspace.status = "rolled-back";
        } catch (rollbackError) {
          report.workspace.errors.push(`回滚归档失败：${errText(rollbackError)}`);
        }
      }
      return {
        ...report,
        code: official.code,
        error: official.error,
        detail: official.detail || "",
        httpStatus: official.httpStatus || 500,
      };
    }

    report.workspace.deleted = official.deleted;
    report.workspace.descendants = official.descendants;

    if (fs.existsSync(located.dir)) {
      report.sessionDir.status = "failed";
      report.sessionDir.error = "会话目录仍存在";
      report.errors.push(`会话目录删除失败：${report.sessionDir.error}`);
      report.workspace.status = "failed";
    } else {
      report.sessionDir.status = "removed";
      report.sessionDir.removed = true;
      const verified = verifyWorkspaceCleared(registry, official.deleted);
      report.workspace.errors.push(...verified.errors);
      report.workspace.status = verified.ok ? "updated" : "failed";
      if (!verified.ok) report.errors.push(...verified.errors);
    }

    if (deleteFiles && report.sessionDir.removed) {
      const deletedKeys = new Set((official.deleted || []).map(idKey));
      const effectivePlan = [];
      for (const item of plan) {
        const ownerKey = item.sessionId ? idKey(item.sessionId) : idKey(sessionId);
        if (ownerKey && deletedKeys.has(ownerKey)) effectivePlan.push(item);
        else report.files.skipped.push({ path: item.abs, reason: "所属会话未被官方删除，保留该文件" });
      }
      const result = await removeFiles(effectivePlan, cwd, allowOutside, createdAt);
      report.files.removed = result.removed;
      report.files.failed = result.failed;
      report.files.skipped.push(...result.skipped);
      report.files.dirsRemoved = [];
    }

    if (report.sessionDir.removed) {
      const items = [];
      for (const memberId of official.deleted) {
        const memberFile = path.join(PROJCACHE_DIR, `${memberId}.json`);
        const item = await removeProjectionCache(memberId, memberFile, services);
        items.push({ id: memberId, ...item });
      }
      const failedItems = items.filter((item) => item.status === "failed");
      const removedItems = items.filter((item) => item.status === "removed");
      report.projcache = {
        status: failedItems.length ? "failed" : removedItems.length ? "removed" : "missing",
        removed: removedItems.length > 0,
        path: projcacheFile,
        error: failedItems.length ? failedItems[0].error : null,
        items,
      };
      for (const item of failedItems) {
        if (item.error) report.errors.push(item.error);
      }
    } else {
      report.projcache.status = "skipped";
    }

    return finishReport(report);
  }

  report.workspace.mode = "archive-manual";
  const live = await releaseLiveAgent(services, sessionId);
  report.workspace.liveAgentReleased = live.released === true;
  if (!live.ok) report.workspace.errors.push(`释放会话写句柄失败：${live.error}`);

  try {
    if (!isDirectSessionDir(located.dir)) throw new Error("会话目录归属校验失败");
    await fsp.rm(located.dir, { recursive: true, force: true });
    if (fs.existsSync(located.dir)) throw new Error("会话目录仍存在");
    report.sessionDir.status = "removed";
    report.sessionDir.removed = true;
  } catch (error) {
    report.sessionDir.status = "failed";
    report.sessionDir.error = errText(error);
    report.errors.push(`会话目录删除失败：${report.sessionDir.error}`);
    if (report.workspace.archivedFirst) {
      try {
        if (typeof registry.unarchiveSession === "function") {
          await registry.unarchiveSession(sessionId);
          report.workspace.archivedFirst = false;
          report.workspace.rollback = "unarchived";
        }
      } catch (rollbackError) {
        report.workspace.errors.push(`回滚归档失败：${errText(rollbackError)}`);
      }
    }
    report.workspace.status = report.workspace.rollback === "unarchived" ? "rolled-back" : "failed";
  }

  if (report.sessionDir.removed) {
    if (deleteFiles) {
      const rootKey = idKey(sessionId);
      const effectivePlan = [];
      for (const item of plan) {
        const ownerKey = item.sessionId ? idKey(item.sessionId) : rootKey;
        if (ownerKey === rootKey) effectivePlan.push(item);
        else report.files.skipped.push({ path: item.abs, reason: "旧版只删除根会话，子会话产物保留" });
      }
      const result = await removeFiles(effectivePlan, cwd, allowOutside, createdAt);
      report.files.removed = result.removed;
      report.files.failed = result.failed;
      report.files.skipped.push(...result.skipped);
      report.files.dirsRemoved = [];
    }
    const finalized = await finalizeWorkspace(registry, sessionId);
    report.workspace.detached = finalized.detached;
    report.workspace.unarchived = finalized.unarchived;
    report.workspace.unpinned = finalized.unpinned;
    report.workspace.errors.push(...finalized.errors);
    report.workspace.status = finalized.ok ? "updated" : "failed";
    if (!finalized.ok) report.errors.push(...finalized.errors);

    const cache = await removeProjectionCache(sessionId, projcacheFile, services);
    report.projcache = cache;
    if (cache.status === "failed") report.errors.push(cache.error);
  } else {
    report.projcache.status = "skipped";
    if (report.workspace.status === "archived") report.workspace.status = "failed";
  }

  return finishReport(report);
}

/* ── HTTP 路由 ─────────────────────────────────────────── */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new Error(`请求体不是有效 JSON：${error.message}`));
      }
    });
    req.on("error", reject);
  });
}

function isLoopbackAddress(address) {
  const value = String(address || "").toLowerCase();
  return (
    value === "127.0.0.1" ||
    value === "::1" ||
    value === "::ffff:127.0.0.1" ||
    value === "::ffff:7f00:1"
  );
}

function isLocalHost(hostHeader) {
  const host = String(hostHeader || "").toLowerCase();
  if (!host) return false;
  let hostname = host;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end < 0) return false;
    hostname = host.slice(1, end);
  } else {
    hostname = host.split(":")[0];
  }
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

/** 只接受本机直连回环请求；带转发头或非本机 Host 的请求直接拒绝。 */
export function isLocalRequest(req) {
  if (!req || !req.socket || !isLoopbackAddress(req.socket.remoteAddress)) return false;
  const headers = req.headers || {};
  if (headers.forwarded || headers["x-forwarded-for"] || headers["x-forwarded-host"] || headers["x-real-ip"]) {
    return false;
  }
  return isLocalHost(headers.host);
}

function isSameOrigin(req) {
  const headers = req.headers || {};
  const origin = headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === String(headers.host || "").toLowerCase();
  } catch {
    return false;
  }
}

function isAllowedFetchSite(req) {
  const site = String((req.headers && req.headers["sec-fetch-site"]) || "").toLowerCase();
  return !site || site === "same-origin" || site === "none";
}

export function makeHandler(services = {}) {
  return async function handler(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    if (!url.pathname.startsWith(API_PATH)) {
      sendJson(res, 404, { ok: false, code: "not-found", error: "未知接口" });
      return;
    }
    if (!isLocalRequest(req)) {
      sendJson(res, 403, { ok: false, code: "forbidden", error: "只接受本机回环直连请求" });
      return;
    }
    if (!isSameOrigin(req) || !isAllowedFetchSite(req)) {
      sendJson(res, 403, { ok: false, code: "origin-rejected", error: "请求来源与当前页面不一致" });
      return;
    }

    const endpoint = url.pathname.slice(API_PATH.length).replace(/^\/+/, "").replace(/\/+$/, "");
    try {
      if (endpoint === "ping" && req.method === "GET") {
        sendJson(res, 200, { ok: true, plugin: "dsh-session-purge", api: 1 });
        return;
      }
      if (endpoint === "preview" && req.method === "GET") {
        const out = buildPreview(url.searchParams.get("sessionId") || "");
        const status = out.ok
          ? 200
          : out.code === "session-missing" || out.code === "log-missing"
            ? 404
            : out.code === "invalid-session-id"
              ? 400
              : 422;
        sendJson(res, status, out);
        return;
      }
      if (endpoint === "purge" && req.method === "POST") {
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        if (!contentType.startsWith("application/json")) {
          sendJson(res, 415, { ok: false, code: "unsupported-media-type", error: "Content-Type 必须是 application/json" });
          return;
        }
        if (String(req.headers["x-dsh-session-purge"] || "") !== "1") {
          sendJson(res, 403, { ok: false, code: "csrf", error: "缺少同源请求标记" });
          return;
        }
        let body;
        try {
          body = await readBody(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, code: "invalid-json", error: errText(error) });
          return;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, code: "invalid-body", error: "请求体必须是 JSON 对象" });
          return;
        }
        const out = await runPurge(body, services);
        sendJson(res, out.httpStatus || 200, out);
        return;
      }
      sendJson(res, 404, { ok: false, code: "not-found", error: `未知端点：${endpoint || "(空)"}` });
    } catch (error) {
      sendJson(res, 500, { ok: false, code: "internal", error: errText(error) });
    }
  };
}

/* ── 插件入口 ──────────────────────────────────────────── */

export function apply(ctx) {
  try {
    const dir = path.join(DSH_HOME, "dsh-session-purge");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "loaded.json"),
      JSON.stringify({
        at: new Date().toISOString(),
        pid: process.pid,
        node: process.versions.node,
        version: PLUGIN_VERSION,
      }),
      "utf8",
    );
  } catch {
    /* 只读环境忽略 */
  }

  ctx.inject(["webServer"], (webCtx) => {
    const services = {
      get workspaceRegistry() {
        return typeof webCtx.get === "function" ? webCtx.get("workspaceRegistry") : webCtx.workspaceRegistry;
      },
      get storageDomain() {
        return typeof webCtx.get === "function" ? webCtx.get("storageDomain") : webCtx.storageDomain;
      },
      get agents() {
        return typeof webCtx.get === "function" ? webCtx.get("agents") : webCtx.agents;
      },
      get agentLoop() {
        return typeof webCtx.get === "function" ? webCtx.get("agentLoop") : webCtx.agentLoop;
      },
      checkActivity:
        typeof webCtx.waterfall === "function"
          ? (sessionId) => webCtx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([]))
          : undefined,
    };
    const route = { kind: "prefix", path: API_PATH, handler: makeHandler(services) };
    webCtx.effect(() => webCtx.webServer.register(route), "dsh-session-purge: api route");
  });
}

export default apply;

export const __testing = {
  SESSIONS_DIR,
  PROJCACHE_DIR,
  PLUGIN_VERSION,
  normalizeSessionId,
  locateSession,
  isDirectSessionDir,
  readSessionRecords,
  splitZstdFrames,
  parsePatchPaths,
  collectArtifacts,
  readSessionHeader,
  collectDescendantSessions,
  scanRecentFiles,
  collectSessionArtifacts,
  validateDeletionPlan,
  removeFiles,
  archiveForPurge,
  finalizeWorkspace,
  removeProjectionCache,
  isLocalRequest,
  isSameOrigin,
  isAllowedFetchSite,
};

/* ── 自检入口（不经过宿主也能验证解析逻辑） ──────────────
 *   node index.js preview <sessionId>   打印会话信息 + 文件清单
 *   node index.js list                  列出所有会话 id
 */
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const [, , cmd, arg] = process.argv;
  try {
    if (cmd === "list") {
      const rows = [];
      for (const d of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
        if (!d.isDirectory() || d.isSymbolicLink()) continue;
        const root = path.join(SESSIONS_DIR, d.name);
        for (const s of fs.readdirSync(root, { withFileTypes: true })) {
          if (s.isDirectory() && !s.isSymbolicLink() && SESSION_ID_RE.test(s.name)) rows.push(s.name);
        }
      }
      console.log(rows.join("\n"));
    } else if (cmd === "preview") {
      console.log(JSON.stringify(buildPreview(arg), null, 2));
    } else {
      console.log("usage: node index.js preview <sessionId> | node index.js list");
    }
  } catch (error) {
    console.error("FAILED:", error && error.stack);
    process.exitCode = 1;
  }
}
