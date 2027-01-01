import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import fsp from "node:fs/promises";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(HERE, "test-home");
fs.rmSync(HOME, { recursive: true, force: true });
fs.mkdirSync(HOME, { recursive: true });
process.env.DSH_HOME = HOME;

const mod = await import("../index.js");
const { __testing } = mod;

const SESSIONS = path.join(HOME, "sessions");
const BUCKET = path.join(SESSIONS, "--test--");
const STORAGE = path.join(HOME, "storages", "session_projcache", "sessions");
const CWD = path.join(HOME, "work", "project");
const OUTSIDE = path.join(HOME, "outside");
fs.mkdirSync(BUCKET, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
fs.mkdirSync(CWD, { recursive: true });
fs.mkdirSync(OUTSIDE, { recursive: true });

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) });
    console.log(`FAIL ${name}: ${(error && error.message) || error}`);
  }
}

function touch(file, text = "x") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function callRecords(calls) {
  const records = [];
  let seq = 1;
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const callId = call.callId || `call_${i}_${Math.random().toString(16).slice(2)}`;
    records.push({
      type: "tool/call",
      seq: seq++,
      time: Date.now(),
      data: { callId, name: call.name, arguments: JSON.stringify(call.args || {}) },
    });
    records.push({
      type: "tool/result",
      seq: seq++,
      time: Date.now(),
      data: {
        message: {
          role: "tool",
          toolCallId: callId,
          isError: call.error === true,
          content: [{ type: "text", text: call.error ? "failed" : "ok" }],
        },
      },
    });
  }
  return records;
}

function writeSession(id, cwd, calls, options = {}) {
  const dir = path.join(options.bucket || BUCKET, id);
  fs.mkdirSync(dir, { recursive: true });
  const created = options.createdAt || Date.now();
  const records = [
    {
      type: "session",
      id,
      seq: 0,
      time: created,
      createdAt: created,
      cwd,
      title: `title-${id}`,
      ...(options.parentSession ? { parentSession: options.parentSession } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.isSeeded === true ? { isSeeded: true } : {}),
    },
    ...(options.prefixRecords || []),
    ...callRecords(calls),
  ];
  let frames = [];
  const count = options.frames || 1;
  for (let i = 0; i < count; i++) {
    const slice = records.filter((_, index) => index % count === i);
    const text = slice.map((record) => JSON.stringify(record)).join("\n") + "\n";
    frames.push(zlib.zstdCompressSync(Buffer.from(text, "utf8")));
  }
  if (options.tail) frames.push(options.tail);
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), Buffer.concat(frames));
  return dir;
}

function makeRegistry(activeIds = [], options = {}) {
  const state = {
    archived: [],
    pinned: [],
    calls: [],
    workspaces: [
      {
        id: "ws-1",
        sessionIds: options.attach === false ? [] : [],
        async detachSession(id) {
          state.calls.push(`detach:${id}`);
          if (options.detachFail) throw new Error("detach boom");
          this.sessionIds = this.sessionIds.filter((item) => item !== id);
        },
      },
    ],
  };
  const registry = {
    get archivedSessionIds() {
      return state.archived;
    },
    get pinnedSessionIds() {
      return state.pinned;
    },
    async archiveSession(id) {
      state.calls.push(`archive:${id}`);
      if (options.archiveFail) {
        const error = new Error(options.archiveFailMessage || "archive boom");
        if (options.archiveFailName) error.name = options.archiveFailName;
        throw error;
      }
      if (activeIds.includes(id)) {
        const error = new Error("session active");
        error.code = "workspace/session-active";
        throw error;
      }
      if (!state.archived.includes(id)) state.archived.push(id);
    },
    async unpinSession(id) {
      state.calls.push(`unpin:${id}`);
      state.pinned = state.pinned.filter((item) => item !== id);
    },
    async unarchiveSession(id) {
      state.calls.push(`unarchive:${id}`);
      state.archived = state.archived.filter((item) => item !== id);
    },
    list() {
      return state.workspaces;
    },
    state,
  };
  if (options.attach !== false) state.workspaces[0].sessionIds.push(options.sessionId || "");
  if (options.deleteSession) {
    registry.deleteSession = async (id) => {
      state.calls.push(`delete:${id}`);
      if (options.deleteFail) {
        const error = new Error(options.deleteFailMessage || "delete boom");
        if (options.deleteFailName) error.name = options.deleteFailName;
        if (options.deleteFailCode) error.code = options.deleteFailCode;
        throw error;
      }
      if (options.deleteReturnsEmpty) return [];
      const members = [id, ...(options.descendants || [])];
      const gone = [];
      for (const member of members) {
        const dir = path.join(BUCKET, member);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        gone.push(member);
        state.archived = state.archived.filter((item) => item !== member);
        state.pinned = state.pinned.filter((item) => item !== member);
        for (const workspace of state.workspaces) {
          workspace.sessionIds = workspace.sessionIds.filter((item) => item !== member);
        }
      }
      state.deleted = gone;
      return gone;
    };
  }
  return registry;
}

function makeDomain(id, file, options = {}) {
  const calls = [];
  const files = options.files || { [id]: file };
  const table = {
    get(key) {
      calls.push(`get:${key}`);
      return files[key] && fs.existsSync(files[key]) ? { id: key } : undefined;
    },
    async delete(key) {
      calls.push(`delete:${key}`);
      if (options.fail || (options.failKey && options.failKey === key)) throw new Error("cache boom");
      const target = files[key];
      try {
        if (target) fs.unlinkSync(target);
      } catch {
        /* 鏂囦欢宸蹭笉鍦?*/
      }
      return true;
    },
  };
  return {
    calls,
    storageDomain: {
      get(name) {
        return name === "session_projcache" ? { table: () => table } : undefined;
      },
    },
  };
}

/* 1. 闈炴硶 sessionId 涓嶈Е纰颁换浣曠洰褰?*/
await test("invalid sessionId rejected with zero deletion", async () => {
  const ids = ["", ".", "..", "session-..", "session-.", "../x", "session-1111/..", "..\\x"];
  for (const id of ids) {
    assert.equal(__testing.normalizeSessionId.bind(null, id).name.length >= 0, true);
    assert.throws(() => __testing.normalizeSessionId(id));
    const preview = mod.buildPreview(id);
    assert.equal(preview.ok, false);
    assert.equal(preview.code, "invalid-session-id");
    const out = await mod.runPurge({ sessionId: id, deleteFiles: true, paths: [] }, {});
    assert.equal(out.ok, false);
    assert.equal(out.code, "invalid-session-id");
  }
  assert.equal(fs.existsSync(SESSIONS), true);
  assert.equal(fs.existsSync(BUCKET), true);
});

/* 2. 鍚堟硶 id 鍙畾浣嶇洰鏍囩洰褰?*/
await test("locateSession resolves only direct session child", async () => {
  const id = "session-11111111-1111-4111-8111-111111111111";
  const dir = writeSession(id, CWD, []);
  const found = __testing.locateSession(id);
  assert.equal(found.dir, dir);
  assert.equal(found.sessionId, id);
  assert.equal(__testing.isDirectSessionDir(dir), true);
  assert.equal(__testing.isDirectSessionDir(SESSIONS), false);
  const bare = __testing.locateSession(id.slice("session-".length));
  assert.equal(bare.dir, dir);
});

/* 3. paths: [] 鍒犻櫎闆朵釜鏂囦欢锛屼絾浼氳瘽浠嶆竻鐞?*/
await test("empty paths deletes zero files", async () => {
  const id = "session-22222222-2222-4222-8222-222222222222";
  const file = path.join(CWD, "keep-empty-paths.txt");
  touch(file, "keep");
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id });
  const domain = makeDomain(id, path.join(STORAGE, `${id}.json`));
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, allowOutside: false, paths: [] },
    { workspaceRegistry: registry, storageDomain: domain.storageDomain },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.files.removed.length, 0);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), false);
});

/* 4. paths 缂虹渷鎵嶅垹闄ゅ叏閮ㄦ竻鍗曟枃浠?*/
await test("omitted paths deletes zero work files and preserves artifacts", async () => {
  const id = "session-33333333-3333-4333-8333-333333333333";
  const a = path.join(CWD, "all-a.txt");
  const b = path.join(CWD, "all-b.txt");
  touch(a);
  touch(b);
  const dir = writeSession(id, CWD, [
    { name: "write", args: { file_path: a } },
    { name: "edit", args: { file_path: b } },
  ]);
  const registry = makeRegistry([], { sessionId: id });
  const domain = makeDomain(id, path.join(STORAGE, `${id}.json`));
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, allowOutside: false },
    { workspaceRegistry: registry, storageDomain: domain.storageDomain },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.files.removed.length, 0);
  assert.equal(fs.existsSync(a), true);
  assert.equal(fs.existsSync(b), true);
  assert.equal(fs.existsSync(dir), false);
});

/* 5. 娓呭崟澶栬矾寰勯浂鍒犻櫎 */
await test("unlisted path rejected before any deletion", async () => {
  const id = "session-44444444-4444-4444-8444-444444444444";
  const listed = path.join(CWD, "listed.txt");
  const secret = path.join(CWD, "unlisted.txt");
  touch(listed);
  touch(secret);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: listed } }]);
  const registry = makeRegistry([], { sessionId: id });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [secret] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "invalid-paths");
  assert.equal(fs.existsSync(secret), true);
  assert.equal(fs.existsSync(listed), true);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(registry.state.calls.length, 0);
});

/* 6. 宸ヤ綔鐩綍澶栨枃浠讹細榛樿鎷掔粷锛屾樉寮忓厑璁告墠鍒?*/
await test("outside path requires explicit allowOutside", async () => {
  const id = "session-55555555-5555-4555-8555-555555555555";
  const outsideFile = path.join(OUTSIDE, "outside.txt");
  touch(outsideFile);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: outsideFile } }]);
  const registry = makeRegistry([], { sessionId: id });
  const denied = await mod.runPurge(
    { sessionId: id, deleteFiles: true, allowOutside: false, paths: [outsideFile] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "invalid-paths");
  assert.equal(fs.existsSync(outsideFile), true);
  assert.equal(fs.existsSync(dir), true);
  const allowed = await mod.runPurge(
    { sessionId: id, deleteFiles: true, allowOutside: true, paths: [outsideFile] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(allowed.ok, true, JSON.stringify(allowed.errors));
  assert.equal(fs.existsSync(outsideFile), false);
  assert.equal(fs.existsSync(dir), false);
});

/* 7. 鐩綍鐩爣鎷掔粷 */
await test("directory target rejected", async () => {
  const id = "session-66666666-6666-4666-8666-666666666666";
  const dirTarget = path.join(CWD, "artifact-dir");
  fs.mkdirSync(dirTarget, { recursive: true });
  touch(path.join(dirTarget, "inside.txt"));
  const sessionDir = writeSession(id, CWD, [{ name: "write", args: { file_path: dirTarget } }]);
  const registry = makeRegistry([], { sessionId: id });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [dirTarget] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "invalid-paths");
  assert.equal(fs.existsSync(dirTarget), true);
  assert.equal(fs.existsSync(sessionDir), true);
});

/* 8. junction 鐖剁洰褰曢€冮€告嫆缁?*/
await test("junction parent escape rejected", async () => {
  const id = "session-77777777-7777-4777-8777-777777777777";
  const link = path.join(CWD, "escape-link");
  const victim = path.join(OUTSIDE, "victim.txt");
  touch(victim);
  try {
    fs.symlinkSync(OUTSIDE, link, "junction");
  } catch (error) {
    console.log(`SKIP junction test: ${error.message}`);
    return;
  }
  const artifact = path.join(link, "victim.txt");
  const sessionDir = writeSession(id, CWD, [{ name: "write", args: { file_path: artifact } }]);
  const registry = makeRegistry([], { sessionId: id });
  const domain = makeDomain(id, path.join(STORAGE, `${id}.json`));
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [artifact] },
    { workspaceRegistry: registry, storageDomain: domain.storageDomain },
  );
  assert.equal(out.ok, false);
  assert.equal(out.files.failed.length, 1);
  assert.equal(fs.existsSync(victim), true);
  assert.equal(fs.existsSync(sessionDir), false);
  assert.equal(out.partial, true);
});

/* 9. 娲诲姩浼氳瘽褰掓。澶辫触 -> 闆跺垹鐩?*/
await test("active session aborts before deletion", async () => {
  const id = "session-88888888-8888-4888-8888-888888888888";
  const file = path.join(CWD, "active-file.txt");
  touch(file);
  const sessionDir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([id], { sessionId: id });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "session-active");
  assert.equal(out.httpStatus, 409);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(sessionDir), true);
  assert.deepEqual(registry.state.calls, [`archive:${id}`]);
});

/* 10. 姝ｅ父娓呯悊璧?workspaceRegistry 涓?storageDomain */
await test("workspace registry and projection cache use host services", async () => {
  const id = "session-99999999-9999-4999-8999-999999999999";
  const file = path.join(CWD, "service-file.txt");
  touch(file);
  const cache = path.join(STORAGE, `${id}.json`);
  touch(cache, "{}");
  const sessionDir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id });
  registry.state.pinned.push(id);
  const domain = makeDomain(id, cache);
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: domain.storageDomain },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.workspace.status, "updated");
  assert.equal(out.workspace.archivedFirst, true);
  assert.equal(out.workspace.detached, 1);
  assert.equal(out.workspace.unarchived, true);
  assert.equal(out.workspace.unpinned, true);
  assert.equal(out.projcache.status, "removed");
  assert.equal(fs.existsSync(cache), false);
  assert.equal(fs.existsSync(sessionDir), false);
  assert.deepEqual(registry.state.calls, [`archive:${id}`, `unpin:${id}`, `detach:${id}`, `unarchive:${id}`]);
  assert.deepEqual(domain.calls, [`get:${id}`, `delete:${id}`]);
});

/* 11. apply_patch 澶氭枃浠舵彁鍙栵紱澶辫触宸ュ叿缁撴灉涓嶈鍏ワ紱present 淇濈暀 */
await test("apply_patch and failed tool result extraction", async () => {
  const id = "session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const add = path.join(CWD, "patch-add.txt");
  const update = path.join(CWD, "patch-update.txt");
  const move = path.join(CWD, "patch-moved.txt");
  const del = path.join(CWD, "patch-delete.txt");
  const failed = path.join(CWD, "failed-write.txt");
  const present = path.join(CWD, "present.txt");
  for (const file of [add, update, move, del, present]) touch(file);
  const patch = [
    "*** Begin Patch",
    `*** Add File: ${add}`,
    "+hello",
    `*** Update File: ${update}`,
    "@@",
    "-old",
    "+new",
    `*** Move to: ${move}`,
    `*** Delete File: ${del}`,
    "*** End Patch",
  ].join("\n");
  writeSession(id, CWD, [
    { name: "apply_patch", args: { input: patch } },
    { name: "write", args: { file_path: failed }, error: true },
    { name: "present", args: { files: [{ path: present }] } },
  ]);
  const preview = mod.buildPreview(id);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const byPath = new Map(preview.artifacts.map((item) => [item.path, item]));
  assert.equal(byPath.has(add), true);
  assert.equal(byPath.has(update), true);
  assert.equal(byPath.has(move), true);
  assert.equal(byPath.has(del), false);
  assert.equal(byPath.has(failed), false);
  assert.equal(byPath.get(add).action, "write");
  assert.equal(byPath.get(update).action, "edit");
  assert.equal(byPath.get(move).action, "move");
  assert.equal(byPath.get(present).action, "present");
});

/* 12. 澶氬抚 zstd 涓庡熬閮ㄦ崯鍧忔彁绀?*/
await test("multi-frame zstd and torn tail warning", async () => {
  const id = "session-dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const file = path.join(CWD, "multiframe.txt");
  touch(file);
  writeSession(id, CWD, [{ name: "write", args: { file_path: file } }], {
    frames: 2,
    tail: Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]),
  });
  const parsed = __testing.readSessionRecords(path.join(BUCKET, id, "session.v4.jsonl.zstd"));
  assert.equal(parsed.records.length, 3);
  assert.equal(parsed.warnings.length, 1);
  const preview = mod.buildPreview(id);
  assert.equal(preview.ok, true);
  assert.equal(preview.artifacts.some((item) => item.path === file), true);
  assert.equal(preview.warnings.length, 1);
});

/* 13. 鎶曞奖缂撳瓨鍒犻櫎澶辫触 -> 閮ㄥ垎瀹屾垚 */
await test("projection cache failure reports partial", async () => {
  const id = "session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const file = path.join(CWD, "cache-fail.txt");
  touch(file);
  const cache = path.join(STORAGE, `${id}.json`);
  touch(cache, "{}");
  writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id });
  const domain = makeDomain(id, cache, { fail: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: domain.storageDomain },
  );
  assert.equal(out.ok, false);
  assert.equal(out.partial, true);
  assert.equal(out.projcache.status, "failed");
  assert.equal(fs.existsSync(cache), true);
});

/* 14. 宸ヤ綔鍖?detach 澶辫触 -> 閮ㄥ垎瀹屾垚 */
await test("workspace detach failure reports partial", async () => {
  const id = "session-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const file = path.join(CWD, "detach-fail.txt");
  touch(file);
  writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id, detachFail: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.partial, true);
  assert.equal(out.workspace.status, "failed");
  assert.equal(out.workspace.errors.some((item) => item.includes("detach boom")), true);
});

/* 15. HTTP 瀹夊叏澶翠笌 CSRF */
await test("HTTP loopback, origin, CSRF and content type checks", async () => {
  const id = "session-cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const file = path.join(CWD, "http-file.txt");
  touch(file);
  writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id });
  const domain = makeDomain(id, path.join(STORAGE, `${id}.json`));
  const server = http.createServer(mod.makeHandler({ workspaceRegistry: registry, storageDomain: domain.storageDomain }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/dsh-session-purge/api`;
  try {
    const ping = await fetch(`${base}/ping`);
    assert.equal(ping.status, 200);
    const pingBody = await ping.json();
    assert.equal(pingBody.ok, true);
    assert.equal("home" in pingBody, false);
    assert.equal("node" in pingBody, false);

    const wrongType = await fetch(`${base}/purge`, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-dsh-session-purge": "1" },
      body: JSON.stringify({ sessionId: id, deleteFiles: true, paths: [file] }),
    });
    assert.equal(wrongType.status, 415);

    const noCsrf = await fetch(`${base}/purge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: id, deleteFiles: true, paths: [file] }),
    });
    assert.equal(noCsrf.status, 403);

    const badOrigin = await fetch(`${base}/purge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dsh-session-purge": "1",
        origin: "http://evil.example",
      },
      body: JSON.stringify({ sessionId: id, deleteFiles: true, paths: [file] }),
    });
    assert.equal(badOrigin.status, 403);

    const forwarded = await fetch(`${base}/purge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dsh-session-purge": "1",
        "x-forwarded-for": "127.0.0.1",
      },
      body: JSON.stringify({ sessionId: id, deleteFiles: true, paths: [file] }),
    });
    assert.equal(forwarded.status, 403);

    assert.equal(
      __testing.isLocalRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:59129" } }),
      true,
    );
    assert.equal(
      __testing.isLocalRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "evil.example" } }),
      false,
    );
    assert.equal(
      __testing.isLocalRequest({ socket: { remoteAddress: "10.0.0.2" }, headers: { host: "127.0.0.1:59129" } }),
      false,
    );
    assert.equal(fs.existsSync(file), true);

    const good = await fetch(`${base}/purge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dsh-session-purge": "1",
        origin: base.slice(0, base.indexOf("/dsh-session-purge")),
      },
      body: JSON.stringify({ sessionId: id, deleteFiles: true, paths: [file] }),
    });
    assert.equal(good.status, 200);
    const goodBody = await good.json();
    assert.equal(goodBody.ok, true, JSON.stringify(goodBody.errors));
    assert.equal(fs.existsSync(file), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/* 16. 缂虹渷 allowOutside=false 鏃堕粯璁ゆ竻鍗曡烦杩囧閮ㄦ枃浠?*/
await test("default artifact selection skips outside files", async () => {
  const id = "session-ffffffff-ffff-4fff-8fff-ffffffffffff";
  const inside = path.join(CWD, "default-inside.txt");
  const outside = path.join(OUTSIDE, "default-outside.txt");
  touch(inside);
  touch(outside);
  writeSession(id, CWD, [
    { name: "write", args: { file_path: inside } },
    { name: "write", args: { file_path: outside } },
  ]);
  const preview = mod.buildPreview(id);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.artifacts.find((a) => a.path === outside).defaultSelected, false);
  const registry = makeRegistry([], { sessionId: id });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [inside] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(fs.existsSync(inside), false);
  assert.equal(fs.existsSync(outside), true);
});

/* 17. workspaceRegistry 缂哄け鏃朵腑姝紝闆跺垹鐩?*/
await test("missing workspace service aborts with zero deletion", async () => {
  const id = "session-12121212-1212-4212-8212-121212121212";
  const file = path.join(CWD, "no-service.txt");
  touch(file);
  const sessionDir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const out = await mod.runPurge({ sessionId: id, deleteFiles: true, paths: [file] }, {});
  assert.equal(out.ok, false);
  assert.equal(out.code, "workspace-service-missing");
  assert.equal(out.httpStatus, 503);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(sessionDir), true);
});

/* 18. 浼氳瘽鐩綍鍒犻櫎澶辫触锛氬洖婊氬綊妗ｃ€佹枃浠跺凡鍒犮€佹姤鍛婇潪鎴愬姛 */
await test("session directory failure rolls back archive and is not green", async () => {
  const id = "session-13131313-1313-4313-8313-131313131313";
  const file = path.join(CWD, "rm-fail.txt");
  touch(file);
  const sessionDir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id });
  const original = fsp.rm;
  fsp.rm = async () => {
    throw new Error("rm boom");
  };
  try {
    const out = await mod.runPurge(
      { sessionId: id, deleteFiles: true, paths: [file] },
      { workspaceRegistry: registry, storageDomain: {} },
    );
    assert.equal(out.ok, false);
    assert.equal(out.partial, false);
    assert.equal(out.sessionDir.status, "failed");
    assert.equal(out.workspace.status, "rolled-back");
    assert.equal(out.workspace.rollback, "unarchived");
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.existsSync(sessionDir), true);
    assert.equal(registry.state.calls.includes(`unarchive:${id}`), true);
  } finally {
    fsp.rm = original;
  }
});

/* 19. 鏃ュ織缂哄け涓庣洰褰曠己澶卞垎寮€鎶ュ憡 */
await test("missing log has its own code and preserves session dir", async () => {
  const id = "session-14141414-1414-4414-8414-141414141414";
  const sessionDir = path.join(BUCKET, id);
  fs.mkdirSync(sessionDir, { recursive: true });
  const registry = makeRegistry([], { sessionId: id });
  const withFiles = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(withFiles.ok, false);
  assert.equal(withFiles.code, "log-missing");
  assert.equal(withFiles.httpStatus, 404);
  assert.equal(fs.existsSync(sessionDir), true);
  const withoutFiles = await mod.runPurge(
    { sessionId: id, deleteFiles: false, paths: [] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(withoutFiles.ok, true, JSON.stringify(withoutFiles.errors));
  assert.equal(fs.existsSync(sessionDir), false);
});

/* 20. 0.4.0：官方 deleteSession 一次清理根会话、子会话与工作区引用 */
await test("0.4.0 deleteSession removes descendants and uses official registry", async () => {
  const id = "session-15151515-1515-4515-8515-151515151515";
  const child = "session-15151515-1515-4515-8515-151515151516";
  const file = path.join(CWD, "official-file.txt");
  touch(file);
  const rootDir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const childDir = writeSession(child, CWD, []);
  const rootCache = path.join(STORAGE, `${id}.json`);
  const childCache = path.join(STORAGE, `${child}.json`);
  touch(rootCache, "{}");
  touch(childCache, "{}");
  const registry = makeRegistry([], { sessionId: id, deleteSession: true, descendants: [child] });
  registry.state.pinned.push(id, child);
  registry.state.workspaces[0].sessionIds.push(child);
  const domain = makeDomain(id, rootCache, { files: { [id]: rootCache, [child]: childCache } });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: domain.storageDomain },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.workspace.mode, "deleteSession");
  assert.equal(out.workspace.status, "updated");
  assert.equal(out.workspace.descendants, 1);
  assert.deepEqual(out.workspace.deleted, [id, child]);
  assert.deepEqual(registry.state.calls, [`archive:${id}`, `delete:${id}`]);
  assert.equal(fs.existsSync(rootDir), false);
  assert.equal(fs.existsSync(childDir), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(rootCache), false);
  assert.equal(fs.existsSync(childCache), false);
  assert.equal(out.projcache.status, "removed");
  assert.equal(out.projcache.items.length, 2);
  assert.deepEqual(out.projcache.items.map((item) => item.id), [id, child]);
  assert.equal(out.workspace.detached, 0);
  assert.equal(out.workspace.unpinned, false);
});

/* 21. 0.4.0：deleteSession 失败回滚归档，文件与会话目录都保留 */
await test("0.4.0 deleteSession failure rolls back archive with zero file deletion", async () => {
  const id = "session-16161616-1616-4616-8616-161616161616";
  const file = path.join(CWD, "official-fail.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true, deleteFail: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "delete-failed");
  assert.equal(out.httpStatus, 500);
  assert.equal(out.workspace.status, "rolled-back");
  assert.equal(out.workspace.rollback, "unarchived");
  assert.deepEqual(registry.state.calls, [`archive:${id}`, `delete:${id}`, `unarchive:${id}`]);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(out.files.removed.length, 0);
});

/* 22. 0.4.0：deleteSession 被其它持有者占用时返回 409 并回滚 */
await test("0.4.0 deleteSession busy maps to 409 and rolls back", async () => {
  const id = "session-17171717-1717-4717-8717-171717171717";
  const file = path.join(CWD, "official-busy.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], {
    sessionId: id,
    deleteSession: true,
    deleteFail: true,
    deleteFailCode: "workspace/session-release-timeout",
    deleteFailMessage: "session still owned by another process",
  });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "session-busy");
  assert.equal(out.httpStatus, 409);
  assert.equal(out.workspace.status, "rolled-back");
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
});

/* 23. 0.4.0：活动会话在归档检查阶段中止，不调用 deleteSession */
await test("0.4.0 active session aborts before deleteSession", async () => {
  const id = "session-18181818-1818-4818-8818-181818181818";
  const file = path.join(CWD, "official-active.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([id], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "session-active");
  assert.equal(out.httpStatus, 409);
  assert.deepEqual(registry.state.calls, [`archive:${id}`]);
  assert.equal(out.workspace.deleted.length, 0);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
});

/* 24. 0.4.0：deleteSession 未确认删除根会话时按失败处理并回滚 */
await test("0.4.0 deleteSession without root confirmation is a failure", async () => {
  const id = "session-19191919-1919-4919-8919-191919191919";
  const file = path.join(CWD, "official-unconfirmed.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true, deleteReturnsEmpty: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "delete-failed");
  assert.equal(out.workspace.status, "rolled-back");
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
});

/* 25. 0.4.0：子会话投影缓存删除失败 -> partial，根缓存仍清掉 */
await test("0.4.0 descendant projection cache failure reports partial", async () => {
  const id = "session-20202020-2020-4020-8020-202020202020";
  const child = "session-20202020-2020-4020-8020-202020202021";
  const file = path.join(CWD, "official-partial.txt");
  touch(file);
  const rootDir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const childDir = writeSession(child, CWD, []);
  const rootCache = path.join(STORAGE, `${id}.json`);
  const childCache = path.join(STORAGE, `${child}.json`);
  touch(rootCache, "{}");
  touch(childCache, "{}");
  const registry = makeRegistry([], { sessionId: id, deleteSession: true, descendants: [child] });
  registry.state.workspaces[0].sessionIds.push(child);
  const domain = makeDomain(id, rootCache, {
    files: { [id]: rootCache, [child]: childCache },
    failKey: child,
  });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: domain.storageDomain },
  );
  assert.equal(out.ok, false);
  assert.equal(out.partial, true);
  assert.equal(out.code, "partial");
  assert.equal(out.workspace.status, "updated");
  assert.equal(out.sessionDir.removed, true);
  assert.equal(out.projcache.status, "failed");
  assert.equal(out.projcache.items.length, 2);
  assert.equal(out.projcache.items[0].status, "removed");
  assert.equal(out.projcache.items[1].status, "failed");
  assert.equal(fs.existsSync(rootDir), false);
  assert.equal(fs.existsSync(childDir), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(rootCache), false);
  assert.equal(fs.existsSync(childCache), true);
});

/* 26. 0.4.0：非破坏性活动检查通过时直接走 deleteSession，不写归档 */
await test("0.4.0 activity check passes and deleteSession runs without archiving", async () => {
  const id = "session-21212121-2121-4121-8121-212121212121";
  const file = path.join(CWD, "activity-idle.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.deepEqual(registry.state.calls, [`delete:${id}`]);
  assert.equal(out.workspace.archivedFirst, false);
  assert.equal(out.workspace.wasArchived, false);
  assert.equal(out.workspace.mode, "deleteSession");
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(file), false);
});

/* 27. 0.4.0：活动检查发现运行中会话 -> 409 零删盘，不调用 deleteSession */
await test("0.4.0 activity check rejects running session with zero registry writes", async () => {
  const id = "session-22222222-2222-4222-8222-222222222222";
  const file = path.join(CWD, "activity-running.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => ["agent"] },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "session-active");
  assert.equal(out.httpStatus, 409);
  assert.deepEqual(registry.state.calls, []);
  assert.equal(out.workspace.deleted.length, 0);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
});

/* 28. 0.4.0：会话仍被打开的标签页/另一个进程持有写句柄 -> 中文指引，零删盘 */
await test("0.4.0 active write handle maps to session-open with actionable guidance", async () => {
  const id = "session-23232323-2323-4323-8323-232323232323";
  const file = path.join(CWD, "owned-handle.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], {
    sessionId: id,
    deleteSession: true,
    deleteFail: true,
    deleteFailName: "SessionAlreadyOwnedError",
    deleteFailMessage: `session "${id}" is already owned by an active write handle`,
  });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "session-open");
  assert.equal(out.httpStatus, 409);
  assert.equal(out.error.includes("会话还开着"), true);
  assert.equal(out.error.includes("标签页"), true);
  assert.equal(out.detail.includes("active write handle"), true);
  assert.equal(out.workspace.status, "failed");
  assert.deepEqual(registry.state.calls, [`delete:${id}`]);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(out.workspace.deleted.length, 0);
});

/* 29. 0.4.0：活动检查接口异常时回退归档检查，再走 deleteSession */
await test("0.4.0 activity check failure falls back to archive then deleteSession", async () => {
  const id = "session-24242424-2424-4424-8424-242424242424";
  const file = path.join(CWD, "activity-fallback.txt");
  touch(file);
  writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    {
      workspaceRegistry: registry,
      storageDomain: {},
      checkActivity: async () => {
        throw new Error("activity waterfall unavailable");
      },
    },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.deepEqual(registry.state.calls, [`archive:${id}`, `delete:${id}`]);
  assert.equal(out.workspace.archivedFirst, true);
  assert.equal(fs.existsSync(file), false);
});

/* 30. 0.4.0：存储后端不支持永久删除 -> 501，根会话保留 */
await test("0.4.0 unsupported backend maps to delete-unsupported", async () => {
  const id = "session-25252525-2525-4525-8525-252525252525";
  const file = path.join(CWD, "unsupported-backend.txt");
  touch(file);
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  const registry = makeRegistry([], {
    sessionId: id,
    deleteSession: true,
    deleteFail: true,
    deleteFailName: "WorkspaceSessionDeleteUnsupportedError",
    deleteFailMessage: "session persistence does not support delete",
  });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "delete-unsupported");
  assert.equal(out.httpStatus, 501);
  assert.equal(out.error.includes("不支持永久删除"), true);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
});

/* 31. 插件版本号来自 package.json，不再写死旧版本 */
await test("plugin version matches package.json", async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(__testing.PLUGIN_VERSION, pkg.version);
  assert.equal(/^\d+\.\d+\.\d+$/.test(pkg.version), true);
});

/* 32. 命令类调用：扫描只提供普通文件候选，默认不勾选；取消或未选的目录内容必须保留 */
await test("shell scan lists manual file candidates without recursive directory deletion", async () => {
  const id = "session-26262626-2626-4626-8626-262626262626";
  const cwd = path.join(HOME, "work", "scan-project");
  fs.mkdirSync(cwd, { recursive: true });
  const direct = path.join(cwd, "direct.txt");
  touch(direct, "direct");
  const dir = writeSession(id, cwd, [
    { name: "pwsh", args: { command: "adb pull /data/app/base.apk out/base.apk" } },
    { name: "write", args: { file_path: direct } },
  ]);
  const outDir = path.join(cwd, "out");
  fs.mkdirSync(outDir, { recursive: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const pulled = path.join(outDir, "base.apk");
  touch(pulled, "apk");
  const keep = path.join(outDir, "keep.txt");
  touch(keep, "keep");
  const preview = mod.buildPreview(id);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const byPath = new Map(preview.artifacts.map((item) => [item.path, item]));
  assert.equal(byPath.has(outDir), false);
  assert.equal(byPath.has(pulled), true);
  assert.equal(byPath.get(pulled).action, "scan");
  assert.equal(byPath.get(pulled).source, "scan");
  assert.equal(byPath.get(pulled).created, "unknown");
  assert.equal(byPath.get(pulled).defaultSelected, false);
  assert.equal(byPath.get(pulled).deletable, true);
  assert.equal(preview.notices.some((item) => item.includes("工作目录扫描补充")), true);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [direct, pulled] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(fs.existsSync(direct), false);
  assert.equal(fs.existsSync(pulled), false);
  assert.equal(fs.existsSync(keep), true);
  assert.equal(fs.existsSync(outDir), true);
  assert.equal(out.files.removed.includes(outDir), false);
  assert.equal(fs.existsSync(dir), false);
});

/* 33. 修改已有文件：标记 created=false，默认不勾选、不删除 */
await test("pre-existing edited file is not deleted by default", async () => {
  const id = "session-27272727-2727-4727-8727-272727272727";
  const cwd = path.join(HOME, "work", "old-project");
  fs.mkdirSync(cwd, { recursive: true });
  const old = path.join(cwd, "old.txt");
  touch(old, "old");
  const dir = writeSession(id, cwd, [{ name: "edit", args: { file_path: old } }], {
    createdAt: Date.now() + 60000,
  });
  const preview = mod.buildPreview(id);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const artifact = preview.artifacts.find((item) => item.path === old);
  assert.equal(artifact.created, false);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.files.removed.length, 0);
  assert.equal(fs.existsSync(old), true);
  assert.equal(fs.existsSync(dir), false);
});

/* 34. 修改已有文件：用户显式勾选后仍可删除 */
await test("pre-existing edited file can still be deleted when explicitly selected", async () => {
  const id = "session-28282828-2828-4828-8828-282828282828";
  const cwd = path.join(HOME, "work", "old-project");
  const old = path.join(cwd, "old.txt");
  assert.equal(fs.existsSync(old), true);
  writeSession(id, cwd, [{ name: "edit", args: { file_path: old } }], {
    createdAt: Date.now() + 60000,
  });
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [old] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.files.removed.length, 1);
  assert.equal(fs.existsSync(old), false);
});

/* 35. 子代理独立会话写出的文件合并进根会话清单 */
await test("subagent session artifacts are merged into root preview and purge", async () => {
  const rootId = "session-29292929-2929-4929-8929-292929292929";
  const childId = "session-29292929-2929-4929-8929-292929292930";
  const cwd = path.join(HOME, "work", "sub-project");
  fs.mkdirSync(cwd, { recursive: true });
  const childOut = path.join(cwd, "child-output.txt");
  const childDir = writeSession(childId, cwd, [{ name: "write", args: { file_path: childOut } }], {
    parentSession: rootId,
    origin: "subagent",
  });
  touch(childOut, "child");
  const rootDir = writeSession(rootId, cwd, [
    { name: "subagent", args: { description: "helper", name: "helper", prompt: "write file" } },
  ]);
  const preview = mod.buildPreview(rootId);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const artifact = preview.artifacts.find((item) => item.path === childOut);
  assert.equal(!!artifact, true);
  assert.equal(artifact.source, "subagent");
  assert.equal(artifact.sessionId, childId);
  assert.equal(artifact.created, true);
  assert.equal(artifact.defaultSelected, false);
  const registry = makeRegistry([], { sessionId: rootId, deleteSession: true, descendants: [childId] });
  const out = await mod.runPurge(
    { sessionId: rootId, deleteFiles: true, paths: [childOut] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.workspace.descendants, 1);
  assert.equal(out.files.removed.includes(childOut), true);
  assert.equal(fs.existsSync(childOut), false);
  assert.equal(fs.existsSync(rootDir), false);
  assert.equal(fs.existsSync(childDir), false);
});

/* 36. 预览后文件身份变化：确认请求被拒，文件与会话都保留 */
await test("preview identity mismatch rejects purge and preserves file", async () => {
  const id = "session-30303030-3030-4030-8030-303030303030";
  const cwd = path.join(HOME, "work", "identity-project");
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, "changing.txt");
  const dir = writeSession(id, cwd, [{ name: "write", args: { file_path: file } }]);
  touch(file, "v1");
  const preview = mod.buildPreview(id);
  const artifact = preview.artifacts.find((item) => item.path === file);
  assert.equal(!!artifact, true);
  fs.writeFileSync(file, "version-two", "utf8");
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file], expected: [{ path: file, identity: artifact.identity }] },
    { workspaceRegistry: registry, storageDomain: {}, checkActivity: async () => [] },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "file-changed");
  assert.equal(out.httpStatus, 409);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
  assert.deepEqual(registry.state.calls, []);
});

/* 37. 归档抛 unknown/not-found 也必须中止，禁止降级手动删盘 */
await test("archive unknown error aborts and never falls back to manual delete", async () => {
  const id = "session-31313131-3131-4131-8131-313131313131";
  const file = path.join(CWD, "archive-unknown.txt");
  const dir = writeSession(id, CWD, [{ name: "write", args: { file_path: file } }]);
  touch(file, "x");
  const registry = makeRegistry([], {
    sessionId: id,
    deleteSession: true,
    archiveFail: true,
    archiveFailName: "WorkspaceUnknownSessionError",
    archiveFailMessage: "unknown session",
  });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, false);
  assert.equal(out.code, "archive-failed");
  assert.deepEqual(registry.state.calls, [`archive:${id}`]);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(dir), true);
});

/* 38. fork/seed 继承前缀里的 tool/call 不能算成本会话产物 */
await test("seeded inherited tool calls are excluded from artifacts", async () => {
  const id = "session-32323232-3232-4232-8232-323232323232";
  const cwd = path.join(HOME, "work", "seed-project");
  fs.mkdirSync(cwd, { recursive: true });
  const inherited = path.join(cwd, "inherited.txt");
  const own = path.join(cwd, "own.txt");
  const callId = "call_inherited_1";
  writeSession(id, cwd, [{ name: "write", args: { file_path: own } }], {
    isSeeded: true,
    prefixRecords: [
      { type: "tool/call", seq: 1, time: Date.now(), data: { callId, name: "write", arguments: JSON.stringify({ file_path: inherited }) } },
      { type: "tool/result", seq: 2, time: Date.now(), data: { message: { role: "tool", toolCallId: callId, content: [{ type: "text", text: "ok" }] } } },
      { type: "session/end-seed", seq: 3, time: Date.now(), data: { inherited: true } },
    ],
  });
  touch(inherited, "old");
  touch(own, "new");
  const preview = mod.buildPreview(id);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.artifacts.some((item) => item.path === inherited), false);
  assert.equal(preview.artifacts.some((item) => item.path === own), true);
});

/* 39. 子会话位于不同 bucket 也能通过 parentSession 找到 */
await test("subagent session in another bucket is discovered", async () => {
  const otherBucket = path.join(SESSIONS, "--other-bucket--");
  fs.mkdirSync(otherBucket, { recursive: true });
  const rootId = "session-33333333-3333-4333-8333-333333333333";
  const childId = "session-33333333-3333-4333-8333-333333333334";
  const cwd = path.join(HOME, "work", "cross-bucket");
  fs.mkdirSync(cwd, { recursive: true });
  const outFile = path.join(cwd, "cross.txt");
  writeSession(childId, cwd, [{ name: "write", args: { file_path: outFile } }], {
    bucket: otherBucket,
    parentSession: rootId,
    origin: "subagent",
  });
  touch(outFile, "cross");
  writeSession(rootId, cwd, [{ name: "subagent", args: { description: "x", name: "x", prompt: "x" } }]);
  const preview = mod.buildPreview(rootId);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const artifact = preview.artifacts.find((item) => item.path === outFile);
  assert.equal(!!artifact, true);
  assert.equal(artifact.source, "subagent");
});

/* 40. 旧版只删根会话：子会话产物即使被请求也必须保留 */
await test("legacy root-only purge preserves descendant session artifacts", async () => {
  const otherBucket = path.join(SESSIONS, "--other-legacy--");
  fs.mkdirSync(otherBucket, { recursive: true });
  const rootId = "session-34343434-3434-4434-8434-343434343434";
  const childId = "session-34343434-3434-4434-8434-343434343435";
  const cwd = path.join(HOME, "work", "legacy-child");
  fs.mkdirSync(cwd, { recursive: true });
  const outFile = path.join(cwd, "legacy-child.txt");
  writeSession(childId, cwd, [{ name: "write", args: { file_path: outFile } }], {
    bucket: otherBucket,
    parentSession: rootId,
    origin: "subagent",
  });
  touch(outFile, "legacy");
  const rootDir = writeSession(rootId, cwd, [{ name: "subagent", args: { description: "x", name: "x", prompt: "x" } }]);
  const registry = makeRegistry([], { sessionId: rootId });
  const out = await mod.runPurge(
    { sessionId: rootId, deleteFiles: true, paths: [outFile] },
    { workspaceRegistry: registry, storageDomain: {} },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.files.removed.length, 0);
  assert.equal(fs.existsSync(outFile), true);
  assert.equal(fs.existsSync(rootDir), false);
  assert.equal(out.files.skipped.some((item) => item.reason.includes("旧版只删除根会话")), true);
});

/* 41. Host 侧 live Agent 的写句柄在 deleteSession 前被显式释放 */
await test("host releases live agent scope before official deleteSession", async () => {
  const id = "session-35353535-3535-4535-8535-353535353535";
  const cwd = path.join(HOME, "work", "live-agent");
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, "live.txt");
  const dir = writeSession(id, cwd, [{ name: "write", args: { file_path: file } }]);
  touch(file, "live");
  const disposed = [];
  const liveAgents = new Map([
    [id, { scope: { async dispose() { disposed.push(id); liveAgents.delete(id); } } }],
  ]);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    {
      workspaceRegistry: registry,
      storageDomain: {},
      checkActivity: async () => [],
      agents: { get: (sessionId) => liveAgents.get(sessionId) },
    },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.deepEqual(disposed, [id]);
  assert.equal(out.workspace.liveAgentReleased, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(dir), false);
});

/* 42. AgentLoop live teardown 优先于 scope.dispose，完整释放写句柄 */
await test("host prefers AgentLoop live teardown closure", async () => {
  const id = "session-36363636-3636-4636-8636-363636363636";
  const cwd = path.join(HOME, "work", "agent-loop-teardown");
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, "teardown.txt");
  writeSession(id, cwd, [{ name: "write", args: { file_path: file } }]);
  touch(file, "x");
  let present = true;
  let scopeCalled = false;
  const disposed = [];
  const agent = { scope: { async dispose() { scopeCalled = true; } } };
  const liveSet = new Set();
  const disposer = async () => {
    disposed.push(id);
    present = false;
    liveSet.delete(disposer);
  };
  liveSet.add(disposer);
  const registry = makeRegistry([], { sessionId: id, deleteSession: true });
  const out = await mod.runPurge(
    { sessionId: id, deleteFiles: true, paths: [file] },
    {
      workspaceRegistry: registry,
      storageDomain: {},
      checkActivity: async () => [],
      agents: {
        get: () => (present ? agent : undefined),
        list: () => (present ? [agent] : []),
      },
      agentLoop: { ownership: { liveAgents: liveSet } },
    },
  );
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.deepEqual(disposed, [id]);
  assert.equal(scopeCalled, false);
  assert.equal(out.workspace.liveAgentReleased, true);
  assert.equal(fs.existsSync(file), false);
});

const failed = results.filter((item) => !item.ok);
fs.writeFileSync(path.join(HERE, "regression-result.json"), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
