/**
 * dsh-session-purge —— 客户端插件（DSH 0.3.0-rc.5 至 0.4.0-rc.2）
 *
 * 两个落点：
 *   ctx.contextMenus.register({ target: "session" })  → 会话右键菜单新增一行
 *   ctx.slots "shell.overlay"                         → 确认/清单弹窗
 *
 * 会话菜单走 contextMenus 注册表：
 *   register({ id, target, order, observe?, resolve })
 *   resolve(targetValue) 返回 action[]，字段见下。
 * 弹窗与菜单项靠模块级 store 共享「当前会话 + 打开状态」。
 */

window.__ModuleLoader__.load({
  id: "dsh-session-purge",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useMemo, useRef } = React;

    const API = "/dsh-session-purge/api";

    /** 插件上下文句柄：归档与列表刷新都要靠它拿 cordis 服务 */
    let hostCtx = null;

    /** 读服务：客户端 cordis 用声明式 inject，服务挂在 ctx 上 */
    function svc(name) {
      try {
        if (hostCtx && hostCtx[name]) return hostCtx[name];
      } catch {
        /* 服务未就绪 */
      }
      return null;
    }

    const C = {
      text: "#1a1a1a",
      muted: "#6b6b6b",
      border: "rgba(0,0,0,0.12)",
      bg: "#ffffff",
      soft: "#fafaf8",
      danger: "#D93025",
      dangerBg: "#FCEBEB",
      ok: "#1D9E75",
      warn: "#B26A00",
      warnBg: "#FFF6E5",
    };

    /* ── 共享状态 ───────────────────────────────────────── */

    const store = {
      state: { open: false, sessionId: null, title: "" },
      subs: new Set(),
      set(patch) {
        const next = { ...this.state, ...patch };
        if (
          next.open === this.state.open &&
          next.sessionId === this.state.sessionId &&
          next.title === this.state.title
        ) {
          return;
        }
        this.state = next;
        for (const fn of this.subs) {
          try {
            fn(next);
          } catch {
            /* 单个订阅者异常不影响其他人 */
          }
        }
      },
      sub(fn) {
        this.subs.add(fn);
        return () => this.subs.delete(fn);
      },
    };

    function useStore() {
      const [v, setV] = useState(store.state);
      useEffect(() => {
        setV(store.state);
        return store.sub(store_set(setV));
      }, []);
      return v;
    }

    function store_set(setV) {
      return (next) => setV(next);
    }

    /* ── HTTP ───────────────────────────────────────────── */

    async function api(pathname, init) {
      const options = init || {};
      const res = await fetch(API + pathname, {
        credentials: "same-origin",
        ...options,
        headers: {
          "content-type": "application/json",
          "x-dsh-session-purge": "1",
          ...(options.headers || {}),
        },
      });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { ok: false, error: text.slice(0, 300) };
      }
      if (!res.ok && body.ok !== false) {
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      return body;
    }

    /* ── 弹窗 ───────────────────────────────────────────── */

    function fmtSize(n) {
      if (!n) return "0 B";
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
      return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
    }

    const ACTION_LABEL = {
      write: "新建/覆盖",
      edit: "修改",
      present: "交付",
      scan: "会话期间新增（命令/扫描）",
      "scan-dir": "会话期间新建的目录（整目录删除）",
    };

    function PurgeDialog() {
      const st = useStore();
      const [phase, setPhase] = useState("idle"); // idle | loading | ready | running | done | error
      const [error, setError] = useState("");
      const [errorCode, setErrorCode] = useState("");
      const [data, setData] = useState(null);
      const [picked, setPicked] = useState(() => new Set());
      const [deleteFiles, setDeleteFiles] = useState(true);
      const [allowOutside, setAllowOutside] = useState(false);
      const [report, setReport] = useState(null);
      const [sidebarError, setSidebarError] = useState("");
      const [refreshNote, setRefreshNote] = useState("");
      const dialogRef = useRef(null);

      const sessionId = st.sessionId;

      useEffect(() => {
        if (!st.open || !sessionId) return;
        let alive = true;
        setPhase("loading");
        setError("");
        setErrorCode("");
        setData(null);
        setReport(null);
        setSidebarError("");
        setRefreshNote("");
        setDeleteFiles(true);
        setAllowOutside(false);

        api(`/preview?sessionId=${encodeURIComponent(sessionId)}`)
          .then((r) => {
            if (!alive) return;
            if (!r.ok) {
              setError(r.error || "读取会话失败");
              setErrorCode(r.code || "");
              setPhase("error");
              return;
            }
            setData(r);
            setPicked(new Set((r.artifacts || []).filter((a) => a.deletable && a.defaultSelected === true && !a.outside).map((a) => a.path)));
            setPhase("ready");
          })
          .catch((e) => {
            if (!alive) return;
            setError(e.message || String(e));
            setPhase("error");
          });

        return () => {
          alive = false;
        };
      }, [st.open, sessionId]);

      const artifacts = (data && data.artifacts) || [];
      const session = data && data.session;

      const outsidePaths = useMemo(
        () => new Set(artifacts.filter((a) => a.outside).map((a) => a.path)),
        [artifacts],
      );

      useEffect(() => {
        if (!st.open) return;
        const timer = setTimeout(() => {
          if (dialogRef.current) dialogRef.current.focus();
        }, 0);
        const onKey = (event) => {
          if (event.key === "Escape" && phase !== "running") {
            store.set({ open: false, sessionId: null, title: "" });
            setPhase("idle");
          }
        };
        window.addEventListener("keydown", onKey);
        return () => {
          clearTimeout(timer);
          window.removeEventListener("keydown", onKey);
        };
      }, [st.open, phase]);

      if (!st.open) return null;

      const close = () => {
        if (phase === "running") return;
        store.set({ open: false, sessionId: null, title: "" });
        setPhase("idle");
      };

      const toggle = (p) => {
        const next = new Set(picked);
        if (next.has(p)) next.delete(p);
        else next.add(p);
        setPicked(next);
      };

      const toggleAll = () => {
        // “全选”是用户的显式操作：选中所有可删除的普通文件，包括扫描候选、
        // 已有文件与工作目录外文件；默认勾选仍只保留 defaultSelected 项。
        const existing = artifacts.filter((a) => a.deletable).map((a) => a.path);
        if (picked.size === existing.length) setPicked(new Set());
        else setPicked(new Set(existing));
      };

      const refreshSessionList = async () => {
        const ss = svc("sessions");
        if (!ss) return { ok: false, error: "sessions 服务未就绪" };
        try {
          if (typeof ss.refresh === "function") {
            await ss.refresh();
            return { ok: true };
          }
          const fn = ss.refreshList || (ss.manager && ss.manager.refreshList);
          if (typeof fn !== "function") return { ok: false, error: "当前客户端没有列表刷新接口" };
          await fn.call(ss.manager && !ss.refreshList ? ss.manager : ss);
          return { ok: true };
        } catch (error) {
          return { ok: false, error: (error && error.message) || String(error) };
        }
      };

      /**
       * 让当前窗口松开目标会话的写句柄。
       * 0.4.0 的 deleteSession 会在目标仍被打开的标签页/主视图持有时抛 SessionAlreadyOwnedError。
       * uiWorkspace.archiveSession 在目标为当前主视图时会清空选择并释放 mainView 引用；
       * 归档态同时让 recentViews 放弃该会话，等引用计数归零后再让 Host 删除。
       */
      const releaseUiHold = async () => {
        const uiWs = svc("uiWorkspace");
        const ws = uiWs || svc("workspaces");
        if (!ws || typeof ws.archiveSession !== "function") return { archivedByUs: false };
        let already = false;
        let wasPinned = false;
        const workspaces = svc("workspaces");
        const snapshot = workspaces && workspaces.list && workspaces.list.getSnapshot
          ? workspaces.list.getSnapshot()
          : null;
        if (!snapshot || !Array.isArray(snapshot.archivedSessionIds)) {
          throw new Error("工作区状态未就绪，无法确认会话归档状态");
        }
        already = snapshot.archivedSessionIds.includes(sessionId);
        wasPinned = Array.isArray(snapshot.pinnedSessionIds) && snapshot.pinnedSessionIds.includes(sessionId);
        await ws.archiveSession(sessionId);
        // 等客户端工作区快照收到归档状态：recentViews 只有在看到归档后才会释放该会话引用
        if (workspaces && workspaces.list && workspaces.list.getSnapshot) {
          const archiveDeadline = Date.now() + 1500;
          while (Date.now() < archiveDeadline) {
            try {
              const snapshot = workspaces.list.getSnapshot();
              if (snapshot && Array.isArray(snapshot.archivedSessionIds) && snapshot.archivedSessionIds.includes(sessionId)) break;
            } catch {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
        }
        const ss = svc("sessions");
        if (ss && typeof ss.retainInfo === "function") {
          const deadline = Date.now() + 2000;
          while (Date.now() < deadline) {
            try {
              const info = ss.retainInfo(sessionId).getSnapshot();
              if (!info || info.referenceCount === 0) break;
            } catch {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
        }
        return { archivedByUs: !already, wasPinned };
      };

      /** 让侧栏收走一行：归档走官方 Workspace 服务，再刷新列表 */
      const dropFromSidebar = async () => {
        let archiveError = "";
        try {
          const ws = svc("workspaces");
          if (ws && typeof ws.archiveSession === "function") {
            await ws.archiveSession(sessionId);
          } else {
            archiveError = "workspaces.archiveSession 未就绪";
          }
        } catch (error) {
          archiveError = (error && error.message) || String(error);
        }
        const refreshed = await refreshSessionList();
        if (archiveError) {
          if (refreshed.ok) return { ok: true };
          return { ok: false, error: `${archiveError}；刷新列表也失败：${refreshed.error}` };
        }
        if (!refreshed.ok) return { ok: false, error: `已归档，但刷新列表失败：${refreshed.error}` };
        return { ok: true };
      };

      const run = async () => {
        setPhase("running");
        setError("");
        setErrorCode("");
        setSidebarError("");
        setRefreshNote("");
        let archivedByUs = false;
        let wasPinned = false;
        const rollbackArchive = async () => {
          if (!archivedByUs) return "";
          archivedByUs = false;
          try {
            const uiWs = svc("uiWorkspace");
            const ws = uiWs || svc("workspaces");
            if (ws && typeof ws.unarchiveSession === "function") await ws.unarchiveSession(sessionId);
            if (wasPinned && uiWs && typeof uiWs.pinSession === "function") await uiWs.pinSession(sessionId);
            await refreshSessionList();
            return "";
          } catch (error) {
            return (error && error.message) || String(error);
          }
        };
        try {
          // 0.4.0 的 deleteSession 要求目标没有活跃写句柄：先让当前窗口归档并清空主视图，
          // 释放它对目标会话的引用；活动检查、删盘仍由 host 端按顺序执行。
          try {
            const released = await releaseUiHold();
            archivedByUs = released.archivedByUs === true;
            wasPinned = released.wasPinned === true;
          } catch (error) {
            const msg = (error && error.message) || String(error);
            setError(`无法释放当前窗口对会话的占用：${msg}`);
            setErrorCode("session-release-failed");
            setPhase("error");
            return;
          }
          const body = {
            sessionId,
            deleteFiles,
            allowOutside,
            paths: deleteFiles ? Array.from(picked) : [],
            expected: deleteFiles
              ? Array.from(picked).map((p) => {
                  const artifact = artifacts.find((item) => item.path === p);
                  return { path: p, identity: artifact ? artifact.identity : null };
                })
              : [],
          };
          let r = null;
          for (let attempt = 0; attempt < 6; attempt++) {
            r = await api("/purge", { method: "POST", body: JSON.stringify(body) });
            if (r && r.code === "session-open" && attempt < 5) {
              await new Promise((resolve) => setTimeout(resolve, 300));
              continue;
            }
            break;
          }
          if (!r.ok && !r.partial) {
            const rollbackError = await rollbackArchive();
            let message = r.error || "删除失败";
            if (rollbackError) message += `；回滚失败：${rollbackError}`;
            if (r.code === "session-open") {
              try {
                const ss = svc("sessions");
                const info = ss && typeof ss.retainInfo === "function" ? ss.retainInfo(sessionId).getSnapshot() : null;
                if (info && info.referenceCount > 0) {
                  const sources = Object.keys(info.retainedBy || {}).filter((key) => info.retainedBy[key] > 0).join("、");
                  message += `（当前窗口仍有 ${info.referenceCount} 个会话引用${sources ? `：${sources}` : ""}）`;
                }
              } catch {
                /* 诊断信息读取失败时保留原始错误 */
              }
            }
            setError(message);
            setErrorCode(r.code || "");
            setReport(r.report || null);
            setPhase("error");
            return;
          }
          const out = { ...r };
          const refreshed = await refreshSessionList();
          out.refresh = refreshed;
          setReport(out);
          setPhase("done");
          if (!refreshed.ok) setRefreshNote(`列表刷新失败：${refreshed.error}`);
        } catch (e) {
          const rollbackError = await rollbackArchive();
          setError(`${(e && e.message) || String(e)}${rollbackError ? `；回滚失败：${rollbackError}` : ""}`);
          setErrorCode("");
          setPhase("error");
        }
      };

      const blocked = deleteFiles && Array.from(picked).some((p) => outsidePaths.has(p)) && !allowOutside;

      /* ── 子块 ─────────────────────────────────────────── */

      const header = h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 10, marginBottom: 4 } },
        h(
          "span",
          { style: { color: C.danger, display: "inline-flex", fontSize: 16, lineHeight: 1 } },
          "🗑",
        ),
        h(
          "div",
          { id: "dsh-session-purge-title", style: { flex: 1, fontSize: 15, fontWeight: 600, color: C.text } },
          "删除对话与本次工作产生的文件",
        ),
        h(
          "button",
          {
            onClick: close,
            disabled: phase === "running",
            "aria-label": "关闭",
            style: {
              border: "none",
              background: "transparent",
              fontSize: 18,
              lineHeight: 1,
              cursor: phase === "running" ? "default" : "pointer",
              color: C.muted,
              opacity: phase === "running" ? 0.4 : 1,
            },
          },
          "×",
        ),
      );

      const subtitle = h(
        "div",
        { style: { fontSize: 12, color: C.muted, marginBottom: 14, lineHeight: 1.6 } },
        st.title ? `「${st.title}」` : sessionId || "",
        h("div", { style: { marginTop: 2 } }, "此操作不可撤销：会话记录、投影缓存与勾选的文件都会从磁盘删除。"),
        h(
          "div",
          { style: { marginTop: 4 } },
                "文件清单来自工具调用与工作目录扫描：write、edit、apply_patch、present 与子代理会话产物会列出；命令、MCP、子代理调用触发普通文件候选扫描，候选默认不勾选。只有勾选的普通文件会被删除，目录不递归删除。",
        ),
      );

      let body = null;

      if (phase === "loading") {
        body = h("div", { style: { fontSize: 13, color: C.muted, padding: "20px 0", textAlign: "center" } }, "正在读取会话记录…");
      } else if (phase === "error") {
        const gone = errorCode === "session-missing";
        const logMissing = errorCode === "log-missing";
        const sessionOpen = errorCode === "session-open";
        const sessionBusy = errorCode === "session-busy";
        const warn = logMissing || sessionOpen || sessionBusy;
        body = h(
          "div",
          {
            style: {
              background: gone ? "#EAF7F1" : warn ? C.warnBg : C.dangerBg,
              border: `1px solid ${gone ? C.ok : warn ? C.warn : C.danger}`,
              borderRadius: 8,
              padding: "10px 12px",
              fontSize: 12,
              color: C.text,
              lineHeight: 1.7,
              wordBreak: "break-all",
            },
          },
          h(
            "div",
            { style: { fontWeight: 600, color: gone ? C.ok : warn ? C.warn : C.danger, marginBottom: 4 } },
            gone
              ? "会话目录已不存在"
              : sessionOpen
                ? "会话还开着"
                : sessionBusy
                  ? "会话还在收尾"
                  : logMissing
                    ? "会话日志缺失"
                    : "出错了",
          ),
          gone
            ? h(
                "div",
                null,
                "会话目录已不在磁盘。侧栏旧行来自宿主列表，可归档后刷新列表。",
                h(
                  "button",
                  {
                    onClick: async (e) => {
                      const btn = e.currentTarget;
                      btn.disabled = true;
                      btn.textContent = "处理中…";
                      const result = await dropFromSidebar();
                      if (result.ok) {
                        store.set({ open: false, sessionId: null, title: "" });
                        setPhase("idle");
                      } else {
                        setSidebarError(result.error || "归档失败");
                        btn.disabled = false;
                        btn.textContent = "从侧栏移除这一行";
                      }
                    },
                    style: {
                      marginTop: 10,
                      fontSize: 12,
                      padding: "6px 14px",
                      borderRadius: 6,
                      border: `1px solid ${C.ok}`,
                      background: C.ok,
                      color: "#fff",
                      cursor: "pointer",
                      fontWeight: 600,
                    },
                  },
                  "从侧栏移除这一行",
                ),
                sidebarError
                  ? h("div", { style: { marginTop: 8, color: C.danger, wordBreak: "break-all" } }, sidebarError)
                  : null,
                h("div", { style: { marginTop: 8, color: C.muted } }, "归档失败时，重启 DSH 后宿主会按磁盘状态重建列表。"),
              )
            : logMissing
              ? h("div", null, error, h("div", { style: { marginTop: 6, color: C.muted } }, "会话目录仍在；先确认日志文件是否被移动或删除。"))
              : h("div", null, error),
        );
      } else if (phase === "done") {
        const f = (report && report.files) || { removed: [], failed: [], skipped: [] };
        const ws = (report && report.workspace) || {};
        const sd = (report && report.sessionDir) || {};
        const pc = (report && report.projcache) || {};
        const ok = !!(report && report.ok === true);
        const accent = ok ? C.ok : C.warn;
        const boxBg = ok ? "#EAF7F1" : C.warnBg;
        const wsLine =
          ws.status === "updated"
            ? ws.mode === "deleteSession"
              ? "工作区：已由官方 deleteSession 清理会话与引用"
              : "工作区：已移除会话引用"
            : ws.status === "rolled-back"
              ? "工作区：已回滚归档，会话保留"
              : ws.status === "failed"
                ? "工作区：清理失败"
                : "工作区：未执行";
        const sdLine =
          sd.status === "removed"
            ? "会话目录：已删除"
            : sd.status === "failed"
              ? `会话目录：删除失败${sd.error ? `（${sd.error}）` : ""}`
              : "会话目录：未执行";
        const pcRemoved = Array.isArray(pc.items)
          ? pc.items.filter((item) => item.status === "removed").length
          : 0;
        const pcLine =
          pc.status === "removed"
            ? pcRemoved > 1
              ? `投影缓存：已清理 ${pcRemoved} 条`
              : "投影缓存：已清理"
            : pc.status === "missing"
              ? "投影缓存：无需清理"
              : pc.status === "failed"
                ? `投影缓存：清理失败${pc.error ? `（${pc.error}）` : ""}`
                : "投影缓存：未执行";
        const problems = [];
        for (const item of (report && report.errors) || []) {
          if (!problems.includes(item)) problems.push(item);
        }
        for (const item of ws.errors || []) {
          if (!problems.includes(item)) problems.push(item);
        }
        for (const item of f.failed || []) {
          const text = `${item.path} —— ${item.error}`;
          if (!problems.includes(text)) problems.push(text);
        }
        for (const item of (report && report.warnings) || []) {
          const text = `日志解析：${item}`;
          if (!problems.includes(text)) problems.push(text);
        }
        if (report && report.refresh && report.refresh.ok === false) {
          problems.push(`列表刷新失败：${report.refresh.error}`);
        }

        body = h(
          "div",
          null,
          h(
            "div",
            {
              style: {
                background: boxBg,
                border: `1px solid ${accent}`,
                borderRadius: 8,
                padding: "10px 12px",
                fontSize: 12,
                lineHeight: 1.8,
                marginBottom: 12,
                color: C.text,
              },
            },
            h(
              "div",
              { style: { fontWeight: 600, color: accent, marginBottom: 4 } },
              ok ? "已删除" : report && report.partial ? "部分完成" : "删除未完成",
            ),
            h("div", null, wsLine),
            h("div", null, sdLine),
            h("div", null, pcLine),
            h(
              "div",
              null,
              `文件：成功 ${f.removed.length} 个，失败 ${f.failed.length} 个，跳过 ${f.skipped.length} 个`,
            ),
            report && report.workspace && report.workspace.detached
              ? h("div", null, `工作区成员引用：已移除 ${report.workspace.detached} 条`)
              : null,
            report && report.workspace && report.workspace.mode === "deleteSession"
              ? h(
                  "div",
                  null,
                  `官方删除：清理 ${(report.workspace.deleted || []).length} 个会话${
                    report.workspace.descendants
                      ? `（含子代理/侧会话 ${report.workspace.descendants} 个）`
                      : ""
                  }`,
                )
              : null,
            report && report.workspace && report.workspace.archivedFirst
              ? h("div", null, "归档：已由本插件临时收走并清理归档记录")
              : report && report.workspace && report.workspace.wasArchived
                ? h("div", null, "归档：会话原先已在归档集合，已清理该记录")
                : null,
          ),
          problems.length
            ? h(
                "div",
                { style: { fontSize: 11, color: C.danger, lineHeight: 1.7, marginBottom: 10, wordBreak: "break-all" } },
                problems.map((text, i) => h("div", { key: i }, text)),
              )
            : null,
          h(
            "div",
            { style: { fontSize: 11, color: C.muted, lineHeight: 1.7 } },
            "侧栏列表仍显示旧条目时，点「刷新列表」同步；刷新接口失败时重启 DSH，宿主会按磁盘状态重建列表。",
          ),
          refreshNote
            ? h("div", { style: { fontSize: 11, color: C.warn, lineHeight: 1.7, marginTop: 4 } }, refreshNote)
            : null,
        );
      } else if (phase === "ready" || phase === "running") {
        const existing = artifacts.filter((a) => a.deletable);
        const gone = artifacts.filter((a) => !a.exists).length;
        const dirs = artifacts.filter((a) => a.isDir).length;
        const defaultCandidates = existing.filter((a) => a.defaultSelected === true && !a.outside);
        const createdCount = defaultCandidates.length;
        const preExisting = existing.length - createdCount;
        const allChecked = existing.length > 0 && picked.size === existing.length;

        body = h(
          "div",
          null,
          h(
            "div",
            {
              style: {
                background: C.soft,
                border: `1px solid ${C.border}`,
                borderRadius: 8,
                padding: "9px 11px",
                fontSize: 12,
                lineHeight: 1.7,
                marginBottom: 12,
                wordBreak: "break-all",
              },
            },
            h("div", { style: { color: C.muted } }, "会话 ID"),
            h("div", { style: { fontFamily: "ui-monospace, Menlo, Consolas, monospace" } }, session ? session.id : sessionId),
            h("div", { style: { color: C.muted, marginTop: 6 } }, "工作目录"),
            h("div", { style: { fontFamily: "ui-monospace, Menlo, Consolas, monospace" } }, (session && session.cwd) || "（未知）"),
            h("div", { style: { color: C.muted, marginTop: 6 } }, "会话日志"),
            h("div", null, `${session ? session.recordCount : 0} 条记录 · ${fmtSize(session ? session.logSize : 0)}`),
            h(
              "div",
              { style: { color: C.muted, marginTop: 6 } },
              `文件候选：${existing.length} 个可删；默认勾选 ${createdCount} 个本会话直接写入的新文件${preExisting > 0 ? `，其余 ${preExisting} 个为已有文件/交付记录/命令扫描候选，默认不勾选` : ""}`,
            ),
          ),

          data && data.warnings && data.warnings.length
            ? h(
                "div",
                {
                  style: {
                    background: C.warnBg,
                    border: `1px solid ${C.warn}`,
                    borderRadius: 8,
                    padding: "8px 10px",
                    marginBottom: 10,
                    fontSize: 11,
                    lineHeight: 1.7,
                    color: C.text,
                    wordBreak: "break-all",
                  },
                },
                h("div", { style: { fontWeight: 600, color: C.warn, marginBottom: 2 } }, "会话日志解析提示"),
                data.warnings.map((warning, index) => h("div", { key: index }, warning)),
              )
            : null,

          data && data.notices && data.notices.length
            ? h(
                "div",
                {
                  style: {
                    background: C.soft,
                    border: `1px solid ${C.border}`,
                    borderRadius: 8,
                    padding: "8px 10px",
                    marginBottom: 10,
                    fontSize: 11,
                    lineHeight: 1.7,
                    color: C.text,
                    wordBreak: "break-all",
                  },
                },
                data.notices.map((notice, index) => h("div", { key: index }, notice)),
              )
            : null,

          h(
            "label",
            {
              style: {
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                fontSize: 13,
                padding: "8px 10px",
                border: `1px solid ${C.border}`,
                borderRadius: 8,
                marginBottom: 8,
                background: C.bg,
                cursor: "not-allowed",
                opacity: 0.85,
              },
            },
            h("input", { type: "checkbox", checked: true, readOnly: true, style: { marginTop: 2 } }),
            h(
              "span",
              null,
              h("span", { style: { fontWeight: 600, color: C.text } }, "删除会话记录"),
              h("span", { style: { color: C.muted, fontSize: 11, marginLeft: 6 } }, "必选"),
            ),
          ),

          h(
            "label",
            {
              style: {
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                fontSize: 13,
                padding: "8px 10px",
                border: `1px solid ${deleteFiles ? C.danger : C.border}`,
                borderRadius: 8,
                marginBottom: 8,
                background: C.bg,
                cursor: phase === "running" ? "default" : "pointer",
              },
            },
            h("input", {
              type: "checkbox",
              checked: deleteFiles,
              disabled: phase === "running" || existing.length === 0,
              onChange: (e) => setDeleteFiles(e.target.checked),
              style: { marginTop: 2 },
            }),
            h(
              "span",
              { style: { flex: 1 } },
              h(
                "span",
                { style: { fontWeight: 600, color: C.text } },
                `删除本次工作产生的文件（${existing.length} 个可删除）`,
              ),
              gone
                ? h("span", { style: { color: C.muted, fontSize: 11, marginLeft: 6 } }, `另有 ${gone} 个已不在磁盘`)
                : null,
              dirs
                ? h("span", { style: { color: C.muted, fontSize: 11, marginLeft: 6 } }, `另有 ${dirs} 个目录不删除`)
                : null,
            ),
          ),

          deleteFiles && existing.length > 0 && picked.size === 0
            ? h(
                "div",
                {
                  style: {
                    background: C.warnBg,
                    border: `1px solid ${C.warn}`,
                    borderRadius: 8,
                    padding: "7px 10px",
                    marginBottom: 8,
                    fontSize: 11,
                    lineHeight: 1.6,
                    color: C.text,
                  },
                },
                "未勾选任何文件：本次只删除会话记录、投影缓存与工作区记录，文件全部保留。",
              )
            : null,

          deleteFiles && existing.length === 0
            ? h(
                "div",
                {
                  style: {
                    background: C.soft,
                    border: `1px solid ${C.border}`,
                    borderRadius: 8,
                    padding: "7px 10px",
                    marginBottom: 8,
                    fontSize: 11,
                    lineHeight: 1.6,
                    color: C.muted,
                  },
                },
                "可删除文件清单为空：本次只删除会话记录、投影缓存与工作区记录。",
              )
            : null,

          deleteFiles && existing.length
            ? h(
                "div",
                {
                  style: {
                    border: `1px solid ${C.border}`,
                    borderRadius: 8,
                    maxHeight: 220,
                    overflow: "auto",
                    marginBottom: 8,
                    background: C.bg,
                  },
                },
                h(
                  "div",
                  {
                    style: {
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "6px 10px",
                      borderBottom: `1px solid ${C.border}`,
                      position: "sticky",
                      top: 0,
                      background: C.soft,
                      fontSize: 11,
                      color: C.muted,
                    },
                  },
                  h("input", {
                    type: "checkbox",
                    checked: allChecked,
                    disabled: phase === "running",
                    onChange: toggleAll,
                  }),
                  h("span", null, allChecked ? "全不选" : "全选"),
                  h("span", { style: { marginLeft: "auto" } }, `${picked.size} / ${existing.length}`),
                ),
                existing.map((a) =>
                  h(
                    "label",
                    {
                      key: a.path,
                      style: {
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "6px 10px",
                        borderBottom: `1px solid rgba(0,0,0,0.05)`,
                        cursor: phase === "running" ? "default" : "pointer",
                        fontSize: 12,
                        lineHeight: 1.5,
                      },
                    },
                    h("input", {
                      type: "checkbox",
                      checked: picked.has(a.path),
                      disabled: phase === "running",
                      onChange: () => toggle(a.path),
                      style: { marginTop: 2 },
                    }),
                    h(
                      "span",
                      { style: { flex: 1, minWidth: 0 } },
                      h(
                        "div",
                        {
                          style: {
                            fontFamily: "ui-monospace, Menlo, Consolas, monospace",
                            fontSize: 11,
                            wordBreak: "break-all",
                            color: C.text,
                          },
                        },
                        a.path,
                      ),
                      h(
                        "div",
                        { style: { color: C.muted, fontSize: 10, marginTop: 1 } },
                        `${ACTION_LABEL[a.action] || a.action} · ${fmtSize(a.size)}`,
                        a.isDir && typeof a.fileCount === "number" ? ` · ${a.fileCount} 个文件` : "",
                        a.defaultSelected === true ? "" : a.source === "scan" ? " · 命令扫描候选，默认不勾选" : a.source === "subagent" ? " · 来自子会话，默认不勾选" : a.action === "present" ? " · 仅交付记录，默认不勾选" : " · 已有文件或未确认新建，默认不勾选",
                        outsidePaths.has(a.path) ? " · 工作目录外" : "",
                      ),
                    ),
                  ),
                ),
              )
            : null,

          outsidePaths.size && deleteFiles
            ? h(
                "label",
                {
                  style: {
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    fontSize: 12,
                    padding: "8px 10px",
                    border: `1px solid ${C.warn}`,
                    background: C.warnBg,
                    borderRadius: 8,
                    marginBottom: 8,
                    cursor: phase === "running" ? "default" : "pointer",
                    lineHeight: 1.6,
                  },
                },
                h("input", {
                  type: "checkbox",
                  checked: allowOutside,
                  disabled: phase === "running",
                  onChange: (e) => setAllowOutside(e.target.checked),
                  style: { marginTop: 2 },
                }),
                h(
                  "span",
                  null,
                  h("span", { style: { fontWeight: 600, color: C.warn } }, "允许删除工作目录之外的文件"),
                  h("div", { style: { color: C.muted } }, "清单里有文件不在本次会话的工作目录内，默认拒绝删除。确认无误再勾选。"),
                ),
              )
            : null,
        );
      }

      const footer =
        phase === "ready" || phase === "running"
          ? h(
              "div",
              { style: { display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 } },
              h(
                "button",
                {
                  onClick: close,
                  disabled: phase === "running",
                  style: {
                    fontSize: 12,
                    padding: "6px 16px",
                    borderRadius: 6,
                    border: `1px solid ${C.border}`,
                    background: C.bg,
                    color: C.text,
                    cursor: phase === "running" ? "default" : "pointer",
                  },
                },
                "取消",
              ),
              h(
                "button",
                {
                  onClick: run,
                  disabled: phase === "running" || blocked,
                  title: blocked ? "清单里有工作目录外的文件，请先勾选允许" : "",
                  style: {
                    fontSize: 12,
                    padding: "6px 16px",
                    borderRadius: 6,
                    border: `1px solid ${C.danger}`,
                    background: blocked ? "#f0c9c6" : C.danger,
                    color: "#fff",
                    cursor: phase === "running" || blocked ? "default" : "pointer",
                    fontWeight: 600,
                  },
                },
                phase === "running" ? "删除中…" : "确认删除",
              ),
            )
          : phase === "done"
            ? h(
                "div",
                { style: { display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 } },
                h(
                  "button",
                  {
                    onClick: async (e) => {
                      const btn = e.currentTarget;
                      btn.disabled = true;
                      const result = await refreshSessionList();
                      setRefreshNote(result.ok ? "列表已刷新" : `列表刷新失败：${result.error}`);
                      if (report) setReport({ ...report, refresh: result });
                      btn.disabled = false;
                    },
                    style: {
                      fontSize: 12,
                      padding: "6px 16px",
                      borderRadius: 6,
                      border: `1px solid ${C.border}`,
                      background: C.bg,
                      color: C.text,
                      cursor: "pointer",
                    },
                  },
                  "刷新列表",
                ),
                h(
                  "button",
                  {
                    onClick: close,
                    style: {
                      fontSize: 12,
                      padding: "6px 16px",
                      borderRadius: 6,
                      border: `1px solid ${report && report.ok === true ? C.ok : C.warn}`,
                      background: report && report.ok === true ? C.ok : C.warn,
                      color: "#fff",
                      cursor: "pointer",
                      fontWeight: 600,
                    },
                  },
                  "完成",
                ),
              )
            : phase === "error"
              ? h(
                  "div",
                  { style: { display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 } },
                  h(
                    "button",
                    {
                      onClick: close,
                      style: {
                        fontSize: 12,
                        padding: "6px 16px",
                        borderRadius: 6,
                        border: `1px solid ${C.border}`,
                        background: C.bg,
                        color: C.text,
                        cursor: "pointer",
                      },
                    },
                    "关闭",
                  ),
                )
              : null;

      return h(
        "div",
        {
          onClick: (e) => {
            if (e.target === e.currentTarget) close();
          },
          style: {
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.35)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10050,
          },
        },
        h(
          "div",
          {
            ref: dialogRef,
            role: "dialog",
            "aria-modal": "true",
            "aria-labelledby": "dsh-session-purge-title",
            tabIndex: -1,
            onKeyDown: (event) => {
              if (event.key !== "Tab") return;
              const root = dialogRef.current;
              if (!root) return;
              const nodes = Array.from(
                root.querySelectorAll(
                  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
                ),
              ).filter((node) => node.offsetParent !== null);
              if (!nodes.length) return;
              const first = nodes[0];
              const last = nodes[nodes.length - 1];
              if (event.shiftKey && (document.activeElement === first || document.activeElement === root)) {
                event.preventDefault();
                last.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
              }
            },
            style: {
              width: "min(560px, calc(100vw - 32px))",
              maxHeight: "84vh",
              overflow: "auto",
              outline: "none",
              background: C.bg,
              color: C.text,
              borderRadius: 12,
              boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
              padding: 18,
              fontSize: 13,
            },
          },
          header,
          subtitle,
          body,
          footer,
        ),
      );
    }

    /* ── 注册 ───────────────────────────────────────────── */

    exports.name = "dsh-session-purge";

    // contextMenus 提供会话菜单注册表；workspaces / sessions 用于归档与刷列表；
    // uiWorkspace 用于在删除当前打开的会话前清空主视图、释放写句柄；slots 用于 shell.overlay 弹窗。
    exports.inject = ["slots", "contextMenus", "workspaces", "sessions", "uiWorkspace"];

    exports.apply = (ctx) => {
      hostCtx = ctx;

      const diag = { applied: true, hasCtx: !!ctx, steps: [] };
      try {
        window.__DSH_SESSION_PURGE__ = diag;
      } catch {
        /* 忽略 */
      }

      // ① 会话右键菜单：contextMenus 注册表
      try {
        ctx.effect(
          () =>
            ctx.contextMenus.register({
              id: "session.purge",
              target: "session",
              order: 500,
              resolve: (target) => {
                const value = (target && target.value) || target || {};
                const sessionId = value.sessionId || value.id;
                if (!sessionId) return [];
                return [
                  {
                    id: "purge",
                    label: "删除对话与本次工作产生的文件",
                    danger: true,
                    separatorBefore: true,
                    run: () => {
                      store.set({
                        open: true,
                        sessionId,
                        title: value.displayTitle || value.title || "",
                      });
                    },
                  },
                ];
              },
            }),
          "dsh-session-purge: session menu",
        );
        diag.steps.push("menu:ok");
      } catch (e) {
        diag.steps.push("menu:fail:" + (e && e.message));
      }

      // ② 确认弹窗
      try {
        ctx.slots.inject("shell.overlay", () =>
          ctx.slots.register(
            { name: "shell.overlay", id: "session-purge-dialog", order: 900 },
            PurgeDialog,
          ),
        );
        diag.steps.push("overlay:ok");
      } catch (e) {
        diag.steps.push("overlay:fail:" + (e && e.message));
      }

      // 诊断：归档 / 列表刷新能力
      try {
        const ws = svc("workspaces");
        const ss = svc("sessions");
        diag.canArchive = !!(ws && typeof ws.archiveSession === "function");
        diag.canDeleteSession = !!(ws && typeof ws.deleteSession === "function");
        diag.canRefreshList = !!(ss && (ss.refresh || ss.refreshList || (ss.manager && ss.manager.refreshList)));
        diag.hasContextMenus = !!svc("contextMenus");
      } catch {
        /* 忽略 */
      }
    };

    return module.exports;
  },
});
