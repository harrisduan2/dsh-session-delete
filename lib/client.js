/**
 * dsh-session-delete —— 浏览器半侧（client bundle）。
 *
 * 这是一个由 `@deepseek-ai/dsh-client-modules` 按需加载的动态 bundle：包内
 * `dsh.client.platform = 'web'` 让它出现在启动图里，`exports['./client']` 是本体。
 * bundle 只注册 factory，模块副作用在 factory 被调用（物化）时才发生，因此文件
 * 末尾的 `window.__ModuleLoader__.load({...})` 是唯一的顶层语句。
 *
 * 它只做三件事：
 * 1. 往 `sidebar.workspaces.session.menu.item` 里加一行「删除会话」；
 * 2. 在 `shell.overlay` 里渲染确认框与结果通知；
 * 3. 通过同源的 `POST /session-delete/*` 调 Host 半侧，然后刷新会话目录。
 *
 * @module dsh-session-delete/client
 */

window.__ModuleLoader__.load({
	id: "dsh-session-delete",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const React = require("react");
		const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		const { createSnapshotStore } = require("@deepseek-ai/dsh-client-store");
		const h = React.createElement;

		/** 本地化命名空间：与包名解耦，纯客户端字典。 */
		const NS = "session-delete";
		/** Host 半侧认领的 webserver 前缀路由。 */
		const ROUTE = "/session-delete";
		/** 侧边栏面板 id：同时是 `sidebar.panellist` 的条目 id 与 `main` keyed slot 的键。 */
		const PANEL_ID = "session-trash";
		/** 批量面板的面板 id：同样同时用作 panellist 条目 id 与 main 的 key。 */
		const BATCH_PANEL_ID = "session-batch";
		/**
		 * 批量面板一次最多渲染多少行。会话可能有上千个，全量铺 DOM 会把首帧拖死；
		 * 勾选与批量操作仍以完整列表为准，这里只限制「画出来多少行」。
		 */
		const BATCH_RENDER_LIMIT = 300;
		/**
		 * 批量请求的兜底超时。串行处理 200 个会话、每个都可能要等宿主收敛，几分钟是正常的；
		 * 这个值只用来兜住「Host 彻底卡死」，不该在正常批量里触发。
		 */
		const BATCH_TIMEOUT_MS = 10 * 60 * 1000;
		/** 面板样式只依赖框架的 --dsw-* token，随主题自动切换。 */
		const CSS = `
.dsd-page{display:flex;flex-direction:column;height:100%;min-height:0;padding:24px 28px;gap:16px;color:var(--dsw-alias-label-primary)}
.dsd-head{display:flex;align-items:flex-start;gap:16px}
.dsd-headText{flex:1;min-width:0}
.dsd-title{margin:0;font-size:16px;font-weight:600;line-height:24px}
.dsd-desc{margin:4px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.dsd-actions{display:flex;gap:8px;flex-shrink:0}
.dsd-list{flex:1;min-height:0;overflow:auto;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1)}
.dsd-row{display:flex;align-items:center;gap:12px;padding:10px 14px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.dsd-row:last-child{border-bottom:none}
.dsd-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsd-rowMain{flex:1;min-width:0}
.dsd-rowTitle{font-size:13px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsd-rowMeta{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsd-rowActions{display:flex;gap:8px;flex-shrink:0}
.dsd-empty{flex:1;display:flex;align-items:center;justify-content:center;font-size:13px;color:var(--dsw-alias-label-tertiary);border:.5px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg)}
.dsd-error{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary)}
.dsb-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsb-toolbarSpacer{flex:1;min-width:8px}
.dsb-count{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dsb-search{flex:1;min-width:160px;max-width:280px}
.dsb-row{display:flex;align-items:center;gap:12px;padding:8px 14px;border-bottom:.5px solid var(--dsw-alias-border-l1);cursor:pointer}
.dsb-row:last-child{border-bottom:none}
.dsb-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsb-row[data-selected="true"]{background:var(--dsw-alias-bg-multi-select)}
.dsb-rowCheck{flex-shrink:0;display:flex;align-items:center}
.dsb-rowMain{flex:1;min-width:0}
.dsb-rowTitle{display:flex;align-items:center;gap:6px;font-size:13px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsb-rowName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsb-rowBadge{flex-shrink:0;font-size:11px;line-height:16px;padding:0 6px;border-radius:var(--dsw-radius-xs);color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-2)}
.dsb-rowMeta{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsb-more{margin-top:8px;text-align:center;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsb-result{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);word-break:break-word}
.dsb-result[data-tone="danger"] .dsb-resultText:first-child{color:var(--dsw-alias-state-error-primary)}
.dsb-resultText{margin:0;font-size:12px;line-height:18px}
.dsb-resultList{margin:4px 0 0;padding-left:18px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-secondary);max-height:96px;overflow:auto}
`;
		const CSS_TAG = "dsh-session-delete/trash.css";

		const inject = ["slots", "locale", "sessions"];

		const zh = {
			"menu.deleteSession": "删除会话",
			"dialog.title": "删除会话",
			"dialog.description": "把这段对话从本机移除。默认先放进回收站，可以撤销。",
			"dialog.target": "会话：{name}",
			"dialog.location": "位置：{path}",
			"dialog.size": "占用磁盘：{size}",
			"dialog.unknown": "（正在读取…）",
			"dialog.notOnDisk": "这个会话还没有落盘文件，删除只会清掉它的记账。",
			"dialog.missing": "找不到这个会话，它可能已经被删除。",
			"dialog.modeTrash": "移入回收站（可在通知里撤销）",
			"dialog.modePurge": "彻底删除（不可恢复）",
			"dialog.activity": "这个会话还有正在运行的工作：",
			"dialog.activity.turn": "进行中的回合",
			"dialog.activity.subagent": "运行中的子智能体",
			"dialog.activity.job": "后台任务",
			"dialog.activity.schedule": "定时提醒",
			"dialog.activity.other": "其它运行中的工作",
			"dialog.stopActivity": "先停止这些工作，再删除",
			"dialog.cancel": "取消",
			"dialog.confirm": "删除",
			"dialog.confirmPurge": "彻底删除",
			"dialog.working": "正在删除…",
			"dialog.close": "关闭",
			"error.active": "这个会话还有正在运行的工作，请勾选「先停止这些工作」后重试。",
			"error.live": "DSH 没能把这个会话从内存里放掉，暂时删不了。稍后重试，或重启 DSH 后再删。",
			"error.notFound": "找不到这个会话，它可能已经被删除。",
			"error.unreachable": "调用不到删除接口：请确认 dsh-session-delete 的 Host 半侧已随 DSH 启动。",
			"error.generic": "删除失败：{message}",
			"toast.trashed": "已把「{name}」移入回收站",
			"toast.purged": "已彻底删除「{name}」",
			"toast.undo": "撤销",
			"toast.undoPrefix": "，",
			"toast.openTrash": "打开回收站",
			"toast.openTrashPrefix": "，",
			"toast.undone": "已恢复「{name}」",
			"toast.undoFailed": "恢复失败：{message}",
			"panel.label": "回收站",
			"panel.title": "回收站",
			"panel.description": "删除会话时默认移到这里。可以恢复回侧边栏，也可以彻底销毁。",
			"panel.count": "{count} 项",
			"panel.refresh": "刷新",
			"panel.emptyTrash": "清空回收站",
			"panel.restore": "恢复",
			"panel.purge": "彻底删除",
			"panel.loading": "正在读取…",
			"panel.empty": "回收站是空的。",
			"panel.loadFailed": "读取回收站失败：{message}",
			"panel.confirmPurgeTitle": "彻底删除这一项？",
			"panel.confirmPurgeBody": "「{name}」会被永久删除，无法恢复。",
			"panel.confirmEmptyTitle": "清空回收站？",
			"panel.confirmEmptyBody": "回收站里的 {count} 项会被永久删除，无法恢复。",
			"panel.confirm": "确定",
			"panel.cancel": "取消",
			"panel.restored": "已恢复「{name}」",
			"panel.purged": "已彻底删除「{name}」",
			"panel.emptied": "回收站已清空（{count} 项）",
			"panel.failed": "操作失败：{message}",
			"panel.gone": "这一项已经不在了，可能刚被恢复或删除。",
			"batch.label": "批量管理",
			"batch.title": "批量管理会话",
			"batch.description": "勾选多个会话，一次归档、取消归档或删除。删除默认进回收站，可以恢复。",
			"batch.loading": "正在读取会话列表…",
			"batch.empty": "还没有任何会话。",
			"batch.noMatch": "没有匹配的会话。",
			"batch.search": "搜索标题…",
			"batch.searchLabel": "按标题搜索会话",
			"batch.selectAll": "全选",
			"batch.selectNone": "取消选择",
			"batch.selected": "已选 {count} 项",
			"batch.total": "共 {count} 个会话",
			"batch.shown": "只显示前 {shown} 个，共 {total} 个；用搜索缩小范围。",
			"batch.badge.archived": "已归档",
			"batch.badge.running": "运行中",
			"batch.badge.child": "子会话",
			"batch.meta.child": "子会话",
			"batch.meta.running": "正在运行",
			"batch.archive": "归档所选",
			"batch.unarchive": "取消归档",
			"batch.delete": "删除所选",
			"batch.stopActivity": "若有正在运行的工作，先停止它再执行",
			"batch.purge": "删除时直接销毁（不进回收站）",
			"batch.working": "正在处理…",
			"batch.confirmTitle": "删除所选的 {count} 个会话？",
			"batch.confirmTrashBody": "这些会话会被移入回收站，可以在回收站里恢复。",
			"batch.confirmPurgeBody": "这些会话会被永久删除，无法恢复。",
			"batch.confirm": "删除",
			"batch.cancel": "取消",
			"batch.progress": "正在处理第 {done}/{total} 个…",
			"batch.done.archive": "批量归档完成：{succeeded} 项成功，{failed} 项失败。",
			"batch.done.unarchive": "批量取消归档完成：{succeeded} 项成功，{failed} 项失败。",
			"batch.done.delete": "批量删除完成：{succeeded} 项成功，{failed} 项失败。",
			"batch.doneAll": "已处理 {count} 项。",
			"batch.failedHeading": "失败原因：",
			"batch.failedItem": "{name}：{message}",
			"batch.noSelection": "先勾选至少一个会话。",
			"batch.tooMany": "一次最多处理 {limit} 个会话，请分批操作。",
			"batch.selectFailed": "打开面板后再勾选会话。",
		};

		const en = {
			"menu.deleteSession": "Delete session",
			"dialog.title": "Delete session",
			"dialog.description": "Remove this conversation from this machine. It goes to the trash first, so you can undo it.",
			"dialog.target": "Session: {name}",
			"dialog.location": "Location: {path}",
			"dialog.size": "On disk: {size}",
			"dialog.unknown": "(reading…)",
			"dialog.notOnDisk": "This session has no files on disk yet; deleting only clears its bookkeeping.",
			"dialog.missing": "This session cannot be found — it may already be deleted.",
			"dialog.modeTrash": "Move to trash (undoable)",
			"dialog.modePurge": "Delete permanently (cannot be undone)",
			"dialog.activity": "This session still has running work:",
			"dialog.activity.turn": "a turn in progress",
			"dialog.activity.subagent": "running subagents",
			"dialog.activity.job": "background jobs",
			"dialog.activity.schedule": "active schedules",
			"dialog.activity.other": "other running work",
			"dialog.stopActivity": "Stop that work, then delete",
			"dialog.cancel": "Cancel",
			"dialog.confirm": "Delete",
			"dialog.confirmPurge": "Delete permanently",
			"dialog.working": "Deleting…",
			"dialog.close": "Close",
			"error.active": "This session still has running work. Tick “Stop that work, then delete” and retry.",
			"error.live": "DSH could not release this session from memory, so it cannot be deleted yet. Retry later, or restart DSH.",
			"error.notFound": "This session cannot be found — it may already be deleted.",
			"error.unreachable": "Cannot reach the delete endpoint: make sure dsh-session-delete's host half started with DSH.",
			"error.generic": "Delete failed: {message}",
			"toast.trashed": "Moved “{name}” to the trash",
			"toast.purged": "Permanently deleted “{name}”",
			"toast.undo": "Undo",
			"toast.undoPrefix": ", ",
			"toast.openTrash": "Open the trash",
			"toast.openTrashPrefix": ", ",
			"toast.undone": "Restored “{name}”",
			"toast.undoFailed": "Restore failed: {message}",
			"panel.label": "Trash",
			"panel.title": "Trash",
			"panel.description": "Deleted sessions land here first. Restore them to the sidebar, or destroy them for good.",
			"panel.count": "{count} items",
			"panel.refresh": "Refresh",
			"panel.emptyTrash": "Empty trash",
			"panel.restore": "Restore",
			"panel.purge": "Delete permanently",
			"panel.loading": "Loading…",
			"panel.empty": "The trash is empty.",
			"panel.loadFailed": "Could not read the trash: {message}",
			"panel.confirmPurgeTitle": "Delete this permanently?",
			"panel.confirmPurgeBody": "“{name}” will be removed from disk for good.",
			"panel.confirmEmptyTitle": "Empty the trash?",
			"panel.confirmEmptyBody": "All {count} items will be removed from disk for good.",
			"panel.confirm": "Confirm",
			"panel.cancel": "Cancel",
			"panel.restored": "Restored “{name}”",
			"panel.purged": "Permanently deleted “{name}”",
			"panel.emptied": "Trash emptied ({count} items)",
			"panel.failed": "Action failed: {message}",
			"panel.gone": "That item is gone — it was just restored or deleted.",
			"batch.label": "Bulk",
			"batch.title": "Bulk manage sessions",
			"batch.description": "Tick several sessions to archive, unarchive or delete them in one go. Deletions go to the trash first, so you can restore them.",
			"batch.loading": "Loading sessions…",
			"batch.empty": "There are no sessions yet.",
			"batch.noMatch": "No sessions match that search.",
			"batch.search": "Search titles…",
			"batch.searchLabel": "Search sessions by title",
			"batch.selectAll": "Select all",
			"batch.selectNone": "Clear selection",
			"batch.selected": "{count} selected",
			"batch.total": "{count} sessions",
			"batch.shown": "Showing the first {shown} of {total}; search to narrow it down.",
			"batch.badge.archived": "Archived",
			"batch.badge.running": "Running",
			"batch.badge.child": "Child",
			"batch.meta.child": "child session",
			"batch.meta.running": "running",
			"batch.archive": "Archive selected",
			"batch.unarchive": "Unarchive",
			"batch.delete": "Delete selected",
			"batch.stopActivity": "Stop running work before acting",
			"batch.purge": "Destroy outright (skip the trash)",
			"batch.working": "Working…",
			"batch.confirmTitle": "Delete {count} selected sessions?",
			"batch.confirmTrashBody": "They go to the trash first, where you can restore them.",
			"batch.confirmPurgeBody": "They will be deleted permanently. This cannot be undone.",
			"batch.confirm": "Delete",
			"batch.cancel": "Cancel",
			"batch.progress": "Working on {done}/{total}…",
			"batch.done.archive": "Bulk archive finished: {succeeded} succeeded, {failed} failed.",
			"batch.done.unarchive": "Bulk unarchive finished: {succeeded} succeeded, {failed} failed.",
			"batch.done.delete": "Bulk delete finished: {succeeded} succeeded, {failed} failed.",
			"batch.doneAll": "Handled {count} sessions.",
			"batch.failedHeading": "Why some failed:",
			"batch.failedItem": "{name}: {message}",
			"batch.noSelection": "Tick at least one session first.",
			"batch.tooMany": "At most {limit} sessions at a time; please split the work.",
			"batch.selectFailed": "Open the panel before selecting sessions.",
		};

		const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

		/** 把字节数说成人话。 */
		function formatBytes(bytes) {
			if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
			const units = ["B", "KB", "MB", "GB", "TB"];
			let value = bytes;
			let unit = 0;
			while (value >= 1024 && unit < units.length - 1) {
				value /= 1024;
				unit += 1;
			}
			return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
		}

		/**
		 * 调用 Host 半侧；失败时抛出带 code 的错误。
		 *
		 * @param path - 相对 ROUTE 的路径，例如 `/batch-delete`。
		 * @param body - 请求体；省略时发 `{}`。
		 * @param options - `{ timeoutMs }`：批量请求要等一串串行删除，默认时长不够。
		 *   超时只用来兜住「Host 卡死」，正常失败仍是 Host 返回的错误码。
		 */
		async function hostCall(path, body, options) {
			const timeoutMs = options?.timeoutMs ?? 0;
			const controller = timeoutMs > 0 && typeof AbortController === "function" ? new AbortController() : null;
			const timer = controller === null ? null : setTimeout(() => controller.abort(), timeoutMs);
			let response;
			try {
				response = await fetch(`${ROUTE}${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body ?? {}),
					credentials: "same-origin",
					...(controller === null ? {} : { signal: controller.signal }),
				});
			} catch (reason) {
				// 已经知道自己是谁的错误（例如宿主归档服务抛的 WorkspaceArchiveError）
				// 原样传出去，否则上层只看到「连不上」，用户永远读不到真实原因。
				if (typeof reason?.code === "string" || typeof reason?.name === "string" && reason.name !== "TypeError") throw reason;
				const error = new Error(String(reason?.message ?? reason));
				// 主动 abort 与网络断开都归成 unreachable：用户能做的动作是同一个。
				error.code = "session-delete/unreachable";
				throw error;
			} finally {
				if (timer !== null) clearTimeout(timer);
			}
			const payload = await response.json().catch(() => null);
			if (payload === null || typeof payload !== "object") {
				const error = new Error(`HTTP ${response.status}`);
				error.code = response.status === 404 ? "session-delete/unreachable" : "session-delete/internal";
				throw error;
			}
			if (payload.ok !== true) {
				const error = new Error(payload.error?.message ?? `HTTP ${response.status}`);
				error.code = payload.error?.code ?? "session-delete/internal";
				error.details = payload.error?.details;
				throw error;
			}
			return payload.value;
		}

		/** 把错误翻译成当前语言的一句话。 */
		function describeError(error, t) {
			const code = error?.code;
			if (code === "session-delete/active") return t("error.active");
			if (code === "session-delete/live") return t("error.live");
			if (code === "session-delete/not-found" || code === "session-delete/trash-missing") return t("error.notFound");
			if (code === "session-delete/unreachable") return t("error.unreachable");
			return t("error.generic", { message: String(error?.message ?? error) });
		}

		/** 活动家族 → 文案键。 */
		function activityKey(kind) {
			return kind === "turn" || kind === "subagent" || kind === "job" || kind === "schedule"
				? `dialog.activity.${kind}`
				: "dialog.activity.other";
		}

		//#region 菜单项

		/**
		 * 会话行「⋯」菜单里的一行：删除会话。
		 * 父级（ui-workspace）为这个 list slot 注入了 `useMenuOpenState`。
		 */
		function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState, requestDelete, t }) {
			const [, setMenuOpen] = useMenuOpenState();
			return h(
				primitives.MenuItemButton,
				{
					icon: h(primitives.IconTrashOutlineRegular, { size: 14 }),
					danger: true,
					separatorBefore: true,
					onSelect: () => {
						setMenuOpen(false);
						requestDelete(sessionId, displayTitle);
					},
				},
				t("menu.deleteSession"),
			);
		}

		//#endregion

		//#region 确认框

		/** 确认框外壳：没有待处理请求时什么都不渲染。 */
		function DeleteSessionDialog({ useDeleteRequest, settleDelete, probeSession, deleteSession, t }) {
			const request = useDeleteRequest((value) => value);
			if (request === null) return null;
			return h(DeleteSessionForm, {
				key: request.sessionId,
				request,
				settleDelete,
				probeSession,
				deleteSession,
				t,
			});
		}

		/** 单个请求的确认框：读取探针、选择模式、执行删除。 */
		function DeleteSessionForm({ request, settleDelete, probeSession, deleteSession, t }) {
			const [probe, setProbe] = React.useState(null);
			const [mode, setMode] = React.useState("trash");
			const [stopActivity, setStopActivity] = React.useState(false);
			const [busy, setBusy] = React.useState(false);
			const [error, setError] = React.useState(null);
			const [missing, setMissing] = React.useState(false);

			React.useEffect(() => {
				let alive = true;
				probeSession(request.sessionId).then(
					(value) => {
						if (!alive) return;
						setProbe(value);
						if (Array.isArray(value.activity) && value.activity.length > 0) setStopActivity(true);
					},
					(reason) => {
						if (!alive) return;
						if (reason?.code === "session-delete/not-found") setMissing(true);
					},
				);
				return () => {
					alive = false;
				};
			}, [request.sessionId, probeSession]);

			const activity = Array.isArray(probe?.activity) ? probe.activity : [];
			const confirm = React.useCallback(async () => {
				setBusy(true);
				setError(null);
				try {
					await deleteSession(request, { mode, stopActivity, canRelease: probe?.canRelease });
					settleDelete();
				} catch (reason) {
					setError(describeError(reason, t));
					setBusy(false);
				}
			}, [deleteSession, mode, request, settleDelete, stopActivity, t]);

			const close = React.useCallback(() => {
				if (!busy) settleDelete();
			}, [busy, settleDelete]);

			if (missing) {
				return h(
					primitives.Modal,
					{
						open: true,
						onClose: close,
						title: t("dialog.title"),
						closeLabel: t("dialog.close"),
						footer: h(primitives.Button, { variant: "primary", onClick: close }, t("dialog.close")),
					},
					h("p", null, t("dialog.missing")),
				);
			}

			const name = request.displayTitle || request.sessionId;
			const lines = [
				h("p", { key: "target" }, t("dialog.target", { name })),
				h("p", { key: "description" }, t("dialog.description")),
			];
			if (probe !== null) {
				if (probe.exists === true && typeof probe.dir === "string") {
					lines.push(h("p", { key: "location" }, t("dialog.location", { path: probe.dir })));
					lines.push(h("p", { key: "size" }, t("dialog.size", { size: formatBytes(probe.sizeBytes) })));
				} else {
					lines.push(h("p", { key: "nofile" }, t("dialog.notOnDisk")));
				}
			} else {
				lines.push(h("p", { key: "loading" }, t("dialog.unknown")));
			}

			const body = [
				h("div", { key: "body" }, lines),
				h(
					"div",
					{ key: "options" },
					activity.length > 0
						? h(
								"div",
								null,
								h("p", null, t("dialog.activity")),
								h(
									"ul",
									null,
									activity.map((entry, index) =>
										h(
											"li",
											{ key: `${entry?.kind ?? "unknown"}-${index}` },
											t(activityKey(entry?.kind)) +
												(Array.isArray(entry?.items) && entry.items.length > 0
													? `：${entry.items.map((item) => item?.label ?? item?.id ?? "").filter(Boolean).join("、")}`
													: ""),
										),
									),
								),
								h(primitives.Checkbox, {
									checked: stopActivity,
									onChange: setStopActivity,
									label: t("dialog.stopActivity"),
								}),
							)
						: null,
					h(primitives.Checkbox, {
						checked: mode === "purge",
						onChange: (next) => setMode(next ? "purge" : "trash"),
						label: t("dialog.modePurge"),
					}),
					mode === "purge" ? null : h("p", null, t("dialog.modeTrash")),
					error === null ? null : h("p", { role: "alert" }, error),
				),
			];

			return h(
				primitives.Modal,
				{
					open: true,
					onClose: close,
					title: t("dialog.title"),
					description: t("dialog.description"),
					closeLabel: t("dialog.close"),
					footer: [
						h(primitives.Button, { key: "cancel", variant: "ghost", onClick: close, disabled: busy }, t("dialog.cancel")),
						h(
							primitives.Button,
							{
								key: "confirm",
								variant: "primary",
								onClick: confirm,
								disabled: busy || probe === null,
								"data-modal-autofocus": true,
							},
							busy ? t("dialog.working") : mode === "purge" ? t("dialog.confirmPurge") : t("dialog.confirm"),
						),
					],
				},
				body,
			);
		}

		//#endregion

		//#region 回收站面板

		/** 往文档里塞一次面板样式（按 tag id 去重，HMR 重挂也不会重复）。 */
		function ensureTrashStyles() {
			if (typeof document === "undefined") return;
			if (document.querySelector(`style[data-plugin-css="${CSS_TAG}"]`) !== null) return;
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-session-delete";
			tag.dataset.pluginCss = CSS_TAG;
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}

		/** 侧边栏面板列表里的垃圾桶按钮。 */
		function TrashPanelIcon({ size, active }) {
			// 两态同图标：primitives 里没有垃圾桶的「实心/大号」变体，靠外壳给的
			// active 只是换个尺寸来表达选中，硬凑别的图标会让人认不出这个面板。
			return h(primitives.IconTrashOutlineRegular, { size: active ? 18 : size });
		}

		/** 一行回收站条目的操作确认框。 */
		function TrashConfirm({ request, onCancel, onConfirm, t }) {
			return h(
				primitives.Modal,
				{
					open: true,
					onClose: onCancel,
					title: request.kind === "empty" ? t("panel.confirmEmptyTitle") : t("panel.confirmPurgeTitle"),
					closeLabel: t("panel.cancel"),
					footer: [
						h(primitives.Button, { key: "cancel", variant: "ghost", onClick: onCancel }, t("panel.cancel")),
						h(
							primitives.Button,
							{ key: "confirm", variant: "primary", onClick: onConfirm, "data-modal-autofocus": true },
							t("panel.confirm"),
						),
					],
				},
				h("p", null, request.kind === "empty" ? t("panel.confirmEmptyBody", { count: request.count }) : t("panel.confirmPurgeBody", { name: request.name })),
			);
		}

		/**
		 * 回收站主面板：列出已删除的会话，支持恢复 / 彻底删除 / 清空。
		 * 注册在 `main` keyed slot 的 `PANEL_ID` 键上，由侧边栏的 `sidebar.panellist` 条目打开。
		 */
		function SessionTrashPage({ api, notifyTrash, t }) {
			const [entries, setEntries] = React.useState(null);
			const [error, setError] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			const [confirm, setConfirm] = React.useState(null);

			const load = React.useCallback(() => {
				api.list().then(
					(value) => {
						setEntries(value.entries ?? []);
						setError(null);
					},
					(reason) => setError(t("panel.loadFailed", { message: String(reason?.message ?? reason) })),
				);
			}, [api, t]);

			React.useEffect(() => {
				ensureTrashStyles();
				load();
			}, [load]);

			const run = React.useCallback(
				(operation, onDone) => {
					setBusy(true);
					setError(null);
					operation().then(
						(value) => {
							setBusy(false);
							setConfirm(null);
							onDone?.(value);
							load();
						},
						(reason) => {
							setBusy(false);
							setConfirm(null);
							const gone = reason?.code === "session-delete/trash-missing";
							setError(gone ? t("panel.gone") : t("panel.failed", { message: String(reason?.message ?? reason) }));
							if (gone) load();
						},
					);
				},
				[load, t],
			);

			const restore = (entry) =>
				run(
					() => api.restore(entry.trashDir),
					() => notifyTrash(t("panel.restored", { name: entry.displayTitle || entry.sessionId }), "success"),
				);
			const purge = (entry) =>
				run(
					() => api.purge(entry.trashDir),
					() => notifyTrash(t("panel.purged", { name: entry.displayTitle || entry.sessionId }), "success"),
				);
			const emptyTrash = () =>
				run(
					() => api.empty(),
					(value) => notifyTrash(t("panel.emptied", { count: value.removed ?? 0 }), "success"),
				);

			const rows = (entries ?? []).map((entry, index) =>
				h(
					"div",
					{ className: "dsd-row", key: entry.trashDir ?? index },
					h(
						"div",
						{ className: "dsd-rowMain" },
						h("div", { className: "dsd-rowTitle" }, entry.displayTitle || entry.sessionId || entry.trashDir),
						h(
							"div",
							{ className: "dsd-rowMeta" },
							`${formatBytes(entry.sizeBytes)} · ${entry.deletedAt === undefined ? "" : new Date(entry.deletedAt).toLocaleString()}` +
								(typeof entry.originalDir === "string" ? ` · ${entry.originalDir}` : ""),
						),
					),
					h(
						"div",
						{ className: "dsd-rowActions" },
						h(
							primitives.Button,
							{ size: "sm", variant: "outline", disabled: busy, onClick: () => restore(entry) },
							t("panel.restore"),
						),
						h(
							primitives.Button,
							{
								size: "sm",
								variant: "ghost",
								disabled: busy,
								onClick: () =>
									setConfirm({
										kind: "purge",
										trashDir: entry.trashDir,
										name: entry.displayTitle || entry.sessionId || entry.trashDir,
										run: () => purge(entry),
									}),
							},
							t("panel.purge"),
						),
					),
				),
			);

			const count = entries?.length ?? 0;
			return h(
				"div",
				{ className: "dsd-page" },
				h(
					"div",
					{ className: "dsd-head" },
					h(
						"div",
						{ className: "dsd-headText" },
						h(
							"h2",
							{ className: "dsd-title" },
							entries === null ? t("panel.title") : `${t("panel.title")} · ${t("panel.count", { count })}`,
						),
						h("p", { className: "dsd-desc" }, t("panel.description")),
					),
					h(
						"div",
						{ className: "dsd-actions" },
						h(primitives.Button, { size: "sm", variant: "outline", disabled: busy, onClick: load }, t("panel.refresh")),
						h(
							primitives.Button,
							{
								size: "sm",
								variant: "ghost",
								disabled: busy || count === 0,
								onClick: () => setConfirm({ kind: "empty", count, run: emptyTrash }),
							},
							t("panel.emptyTrash"),
						),
					),
				),
				error === null ? null : h("p", { className: "dsd-error", role: "alert" }, error),
				entries === null
					? h("div", { className: "dsd-empty" }, t("panel.loading"))
					: count === 0
						? h("div", { className: "dsd-empty" }, t("panel.empty"))
						: h("div", { className: "dsd-list" }, rows),
				confirm === null
					? null
					: h(TrashConfirm, {
							request: confirm,
							onCancel: () => setConfirm(null),
							onConfirm: () => confirm.run(),
							t,
						}),
			);
		}

		//#endregion

		//#region 批量面板

		/** 根槽位缺某个标准 hook 时的占位：恒定返回 undefined，且不调用任何 React hook。 */
		function absentHook() {
			return undefined;
		}

		/**
		 * 批量失败的两种来源：路由返回的 `DeleteError` 信封（已归一成 session-delete/*），
		 * 以及客户端直接调宿主归档服务时抛出的 `WorkspaceArchiveError`。
		 */
		function describeBatchFailure(error, t) {
			if (typeof error?.code === "string" && error.code.startsWith("session-delete/")) return describeError(error, t);
			if (error?.name === "WorkspaceArchiveError") return t("error.active");
			return t("error.generic", { message: String(error?.message ?? error) });
		}

		/** 侧边栏面板列表里的批量管理按钮。 */
		function BatchPanelIcon({ size }) {
			return h(primitives.IconFlatListOutlineRegular, { size });
		}

		/** 批量删除的二次确认框。 */
		function BatchConfirm({ request, busy, purge, onCancel, onConfirm, t }) {
			return h(
				primitives.Modal,
				{
					open: true,
					onClose: onCancel,
					title: t("batch.confirmTitle", { count: request.count }),
					closeLabel: t("batch.cancel"),
					footer: [
						h(primitives.Button, { key: "cancel", variant: "ghost", onClick: onCancel, disabled: busy }, t("batch.cancel")),
						h(
							primitives.Button,
							{ key: "confirm", variant: "primary", onClick: onConfirm, disabled: busy, "data-modal-autofocus": true },
							busy ? t("batch.working") : t("batch.confirm"),
						),
					],
				},
				h("p", null, purge ? t("batch.confirmPurgeBody") : t("batch.confirmTrashBody")),
			);
		}

		/**
		 * 批量面板：把会话目录摊平成可勾选的行，一次性归档 / 取消归档 / 删除。
		 *
		 * 数据只读：`useSessions` 给会话目录，`useWorkspaces` 给归档集合；两者都由根槽位提供，
		 * 宿主侧一改，这里自动重渲染，不需要自己轮询。写操作走 Host 的批量路由——串行执行、
		 * 逐条汇报，一条失败不牵连其它条。
		 */
		function SessionBatchPage({ useSessions, useWorkspaces, batchApi, t }) {
			const snapshot = (useSessions ?? absentHook)((value) => value);
			const workspaceState = (useWorkspaces ?? absentHook)((value) => value);

			const [selected, setSelected] = React.useState([]);
			const [query, setQuery] = React.useState("");
			const [stopActivity, setStopActivity] = React.useState(false);
			const [purge, setPurge] = React.useState(false);
			const [busy, setBusy] = React.useState(false);
			const [error, setError] = React.useState(null);
			const [result, setResult] = React.useState(null);
			const [confirm, setConfirm] = React.useState(null);

			React.useEffect(() => {
				ensureTrashStyles();
			}, []);

			const archivedIds = Array.isArray(workspaceState?.archivedSessionIds) ? workspaceState.archivedSessionIds : [];
			const rows = React.useMemo(() => {
				const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : [];
				const byId = snapshot?.byId ?? {};
				const needle = query.trim().toLowerCase();
				const out = [];
				for (const id of ids) {
					const row = byId[id];
					if (row === undefined) continue;
					const name = String(row.displayTitle || row.title || id);
					if (needle.length > 0 && !name.toLowerCase().includes(needle) && !String(id).toLowerCase().includes(needle)) continue;
					out.push({
						id,
						name,
						archived: archivedIds.includes(id),
						running: row.running === true,
						child: row.parentId !== undefined || row.origin === "subagent",
					});
				}
				return out;
			}, [snapshot, query, archivedIds.join("\u0000")]);

			const chosen = new Set(selected);
			const rendered = rows.slice(0, BATCH_RENDER_LIMIT);
			// 「一条都没有」有三种原因，各说各的：还在读、搜索没命中、确实还没建过会话。
			// 全说「还没有任何会话」会让搜索框看起来像坏了。
			const listing = Array.isArray(snapshot?.ids) ? snapshot.ids : null;
			const emptyText =
				listing === null
					? t("batch.loading")
					: rows.length === 0 && query.trim().length > 0
						? t("batch.noMatch")
						: t("batch.empty");
			// 失败项的名字要按全量会话查，不能用刚过滤过的 rows——否则用户在搜索框里
			// 敲了几个字之后，失败清单里的名字会退化成裸 id。
			const names = React.useMemo(() => {
				const byId = snapshot?.byId ?? {};
				const out = new Map();
				for (const id of Array.isArray(snapshot?.ids) ? snapshot.ids : []) {
					const row = byId[id];
					out.set(id, String(row?.displayTitle || row?.title || id));
				}
				return out;
			}, [snapshot]);

			const toggle = (id) => {
				setSelected((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
			};

			const run = (kind, operation) => {
				if (selected.length === 0) {
					setError(t("batch.noSelection"));
					return;
				}
				setBusy(true);
				setError(null);
				setResult(null);
				operation(selected.slice()).then(
					(value) => {
						const failures = (Array.isArray(value?.results) ? value.results : []).filter((entry) => entry?.ok !== true);
						setBusy(false);
						setConfirm(null);
						// 成功的从勾选里摘掉，失败的留着：失败的那几个正是用户接下来要重试的，
						// 一把清空等于逼他重新找一遍。
						const failed = new Set(failures.map((entry) => entry.sessionId));
						setSelected((current) => current.filter((id) => failed.has(id)));
						setResult({
							kind,
							succeeded: value?.succeeded ?? 0,
							failed: value?.failed ?? failures.length,
							failures: failures.map((entry) => ({
								id: entry.sessionId,
								name: names.get(entry.sessionId) ?? entry.sessionId,
								message: describeBatchFailure({ code: entry.code, message: entry.message }, t),
							})),
						});
						// 归档集合由宿主推送，删除改的是磁盘上的目录，必须主动重拉会话目录。
						// 刷新失败不该盖掉刚刚的结果面板，所以只吞掉自己的错误。
						if (kind === "delete") {
							try {
								batchApi.refresh?.()?.catch?.(() => {});
							} catch {
								/* 刷新是尽力而为，结果已经在上面写好了 */
							}
						}
					},
					(reason) => {
						setBusy(false);
						setConfirm(null);
						setError(describeBatchFailure(reason, t));
					},
				);
			};

			const archive = () => run("archive", (ids) => batchApi.archive(ids, { stopActivity }));
			const unarchive = () => run("unarchive", (ids) => batchApi.unarchive(ids));
			const remove = () => run("delete", (ids) => batchApi.remove(ids, { mode: purge ? "purge" : "trash", stopActivity }));

			const rowNodes = rendered.map((row) =>
				h(
					"div",
					{
						className: "dsb-row",
						key: row.id,
						"data-selected": chosen.has(row.id) ? "true" : "false",
						onClick: () => toggle(row.id),
					},
					h(
						"div",
						{
							className: "dsb-rowCheck",
							// 整行都可点是便利，但勾选框自己的 click 会冒泡回行上，
							// 结果是「勾一次又取消一次」，看起来像点了没反应。
							onClick: (event) => event.stopPropagation(),
						},
						h(primitives.Checkbox, {
							checked: chosen.has(row.id),
							onChange: () => toggle(row.id),
							"aria-label": row.name,
						}),
					),
					h(
						"div",
						{ className: "dsb-rowMain" },
						h(
							"div",
							{ className: "dsb-rowTitle" },
							h("span", { className: "dsb-rowName" }, row.name),
							row.archived ? h("span", { className: "dsb-rowBadge" }, t("batch.badge.archived")) : null,
							row.running ? h("span", { className: "dsb-rowBadge" }, t("batch.badge.running")) : null,
							row.child ? h("span", { className: "dsb-rowBadge" }, t("batch.badge.child")) : null,
						),
						h("div", { className: "dsb-rowMeta" }, row.id),
					),
				),
			);

			const summary =
				result === null
					? null
					: h(
							"div",
							{ className: "dsb-result", "data-tone": result.failed > 0 ? "danger" : "plain", role: "status" },
							h(
								"p",
								{ className: "dsb-resultText" },
								t(`batch.done.${result.kind}`, { succeeded: result.succeeded, failed: result.failed }),
							),
							result.failures.length === 0
								? null
								: h(
										"div",
										null,
										h("p", { className: "dsb-resultText" }, t("batch.failedHeading")),
										h(
											"ul",
											{ className: "dsb-resultList" },
											result.failures.map((failure, index) =>
												h("li", { key: `${failure.id}-${index}` }, t("batch.failedItem", { name: failure.name, message: failure.message })),
											),
										),
									),
						);

			return h(
				"div",
				{ className: "dsd-page" },
				h(
					"div",
					{ className: "dsd-head" },
					h(
						"div",
						{ className: "dsd-headText" },
						h("h2", { className: "dsd-title" }, t("batch.title")),
						h("p", { className: "dsd-desc" }, t("batch.description")),
					),
					h(
						"div",
						{ className: "dsd-actions" },
						h(primitives.Button, { size: "sm", variant: "outline", disabled: busy, onClick: () => setSelected(rows.map((row) => row.id)) }, t("batch.selectAll")),
						h(
							primitives.Button,
							{ size: "sm", variant: "ghost", disabled: busy || selected.length === 0, onClick: () => setSelected([]) },
							t("batch.selectNone"),
						),
					),
				),
				h(
					"div",
					{ className: "dsb-toolbar" },
					h(primitives.Input, {
						type: "search",
						className: "dsb-search",
						placeholder: t("batch.search"),
						"aria-label": t("batch.searchLabel"),
						value: query,
						onChange: (event) => setQuery(event.target.value),
					}),
					h("div", { className: "dsb-toolbarSpacer" }),
					h("span", { className: "dsb-count" }, t("batch.selected", { count: selected.length })),
					h("span", { className: "dsb-count" }, t("batch.total", { count: rows.length })),
				),
				h(
					"div",
					{ className: "dsb-toolbar" },
					h(primitives.Checkbox, { checked: stopActivity, onChange: setStopActivity, label: t("batch.stopActivity") }),
					h(primitives.Checkbox, { checked: purge, onChange: setPurge, label: t("batch.purge") }),
					h("div", { className: "dsb-toolbarSpacer" }),
					h(
						primitives.Button,
						{ size: "sm", variant: "outline", disabled: busy || selected.length === 0, onClick: archive },
						t("batch.archive"),
					),
					h(
						primitives.Button,
						{ size: "sm", variant: "outline", disabled: busy || selected.length === 0, onClick: unarchive },
						t("batch.unarchive"),
					),
					h(
						primitives.Button,
						{
							size: "sm",
							variant: "ghost",
							disabled: busy || selected.length === 0,
							onClick: () => setConfirm({ count: selected.length }),
						},
						t("batch.delete"),
					),
				),
				error === null ? null : h("p", { className: "dsd-error", role: "alert" }, error),
				summary,
				rows.length === 0
					? h("div", { className: "dsd-empty" }, emptyText)
					: h(
							"div",
							{ className: "dsd-list" },
							rowNodes,
							rows.length > rendered.length
								? h("div", { className: "dsb-more" }, t("batch.shown", { shown: rendered.length, total: rows.length }))
								: null,
						),
				confirm === null
					? null
					: h(BatchConfirm, {
							request: confirm,
							busy,
							purge,
							onCancel: () => {
								if (!busy) setConfirm(null);
							},
							onConfirm: remove,
							t,
						}),
			);
		}

		//#endregion

		//#region 通知

		/** 结果通知：一条 Toast，可能带「撤销」。 */
		function DeleteSessionToast({ useDeleteToast, dismissDeleteToast }) {
			const toast = useDeleteToast((value) => value);
			if (toast === null) return null;
			return h(primitives.Toast, {
				key: toast.seq,
				text: toast.text,
				tone: toast.tone,
				holdMs: toast.holdMs,
				actions: toast.actions,
				onDone: () => {
					dismissDeleteToast(toast.seq);
				},
			});
		}

		//#endregion

		function apply(ctx) {
			const t = ctx.locale.bind(NS);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-session-delete: dictionaries");

			const deleteRequest = createSnapshotStore(null);
			const deleteToast = createSnapshotStore(null);
			let toastSeq = 0;
			const notify = (toast) => {
				deleteToast.set({ ...toast, seq: (toastSeq += 1) });
			};

			/** 读取探针：让确认框能显示大小、位置和仍在运行的工作。 */
			const probeSession = (sessionId) => hostCall("/probe", { sessionId });

			/**
			 * 执行删除：必要时先从当前会话切走，好让 Host 释放它，然后刷新会话目录。
			 * @returns Host 的收据（含 `trashDir`，供撤销使用）。
			 */
			const deleteSession = async (request, options) => {
				const sessions = ctx.get("sessions");
				const uiWorkspace = ctx.get("uiWorkspace");
				const isCurrent = (sessions?.list?.getSnapshot?.()?.byId?.[request.sessionId]?.retainedBy?.mainView ?? 0) > 0;
				const clearMain = () => {
					if (isCurrent && typeof uiWorkspace?.clearMain === "function") uiWorkspace.clearMain();
				};
				const body = {
					sessionId: request.sessionId,
					mode: options.mode,
					stopActivity: options.stopActivity,
					displayTitle: request.displayTitle,
				};
				// Host 侧能主动拆除内存里的会话时（canRelease），先删再切视图：删除失败时
				// 用户不会被莫名甩到空白页。只有走不了主动拆除的兜底路径，才先切走，
				// 靠客户端释放引用、等 Host 自己回收。
				if (options.canRelease === false) {
					clearMain();
					await sleep(600);
				}
				let receipt;
				try {
					receipt = await hostCall("/delete", body);
				} catch (reason) {
					if (reason?.code !== "session-delete/live") throw reason;
					clearMain();
					await sleep(900);
					receipt = await hostCall("/delete", body);
				}
				clearMain();
				await sessions?.refresh?.().catch(() => {});
				const name = request.displayTitle || request.sessionId;
				notify({
					text: receipt.mode === "purge" ? t("toast.purged", { name }) : t("toast.trashed", { name }),
					tone: "success",
					holdMs: 6000,
					actions:
						receipt.mode === "purge" || typeof receipt.trashDir !== "string"
							? undefined
							: [
									{
										prefix: t("toast.undoPrefix"),
										label: t("toast.undo"),
										onClick: () => {
											hostCall("/restore", { entry: receipt.trashDir }).then(
												async () => {
													await ctx.get("sessions")?.refresh?.().catch(() => {});
													notify({ text: t("toast.undone", { name }), tone: "success", holdMs: 4000 });
												},
												(reason) => {
													notify({ text: t("toast.undoFailed", { message: String(reason?.message ?? reason) }), holdMs: 6000 });
												},
											);
										},
									},
									{
										prefix: t("toast.openTrashPrefix"),
										label: t("toast.openTrash"),
										onClick: () => ctx.get("layout")?.selectPanel?.(PANEL_ID),
									},
								],
				});
				return receipt;
			};

			/** 回收站面板要用的几个调用；恢复后顺手刷新会话目录，行才会回到侧边栏。 */
			const trashApi = {
				list: () => hostCall("/trash", {}),
				restore: async (entry) => {
					const value = await hostCall("/restore", { entry });
					await ctx.get("sessions")?.refresh?.().catch(() => {});
					return value;
				},
				purge: (entry) => hostCall("/purge", { entry }),
				empty: () => hostCall("/empty", {}),
			};
			const notifyTrash = (text, tone) => notify({ text, tone, holdMs: 4000 });

			/**
			 * 批量面板要用的几个调用。
			 *
			 * 归档走 Host 的批量路由而不是客户端 `uiWorkspace.archiveSession`：这里的
			 * `stopActivity` 是用户对整个批次的一次授权，路由会把它传给宿主的
			 * `archiveSession`，语义与侧栏单条归档完全一致；同时批量结果要逐条汇报，
			 * 客户端服务一次只处理一个会话，凑不出这份汇总。
			 */
			const batchApi = {
				archive: (sessionIds, options) => hostCall("/batch-archive", { sessionIds, stopActivity: options.stopActivity }, { timeoutMs: BATCH_TIMEOUT_MS }),
				unarchive: (sessionIds) => hostCall("/batch-unarchive", { sessionIds }, { timeoutMs: BATCH_TIMEOUT_MS }),
				remove: (sessionIds, options) =>
					hostCall(
						"/batch-delete",
						{ sessionIds, mode: options.mode, stopActivity: options.stopActivity },
						{ timeoutMs: BATCH_TIMEOUT_MS },
					),
				/** 删除动的是磁盘目录，归档集合则由宿主推送，所以只在这时重拉会话目录。 */
				refresh: () => ctx.get("sessions")?.refresh?.(),
			};

			const requestDelete = (sessionId, displayTitle) => {
				deleteRequest.set({ sessionId, displayTitle });
			};
			const settleDelete = () => {
				deleteRequest.set(null);
			};
			const dismissDeleteToast = (seq) => {
				if (deleteToast.getSnapshot()?.seq === seq) deleteToast.set(null);
			};

			// 会话行菜单：目标 slot 由 ui-workspace 声明，用 slots.inject 保证声明先后无关。
			ctx.slots.inject("sidebar.workspaces.session.menu.item", function* () {
				yield ctx.slots.register(
					{
						name: "sidebar.workspaces.session.menu.item",
						id: "session-delete",
						order: 500,
						locale: NS,
						inject: () => ({ requestDelete }),
					},
					DeleteSessionMenuItem,
				);
			});

			// 侧边栏的「回收站」入口：panellist 里一个图标 + main keyed slot 里同 id 的面板。
			ctx.slots.inject("sidebar.panellist", () =>
				ctx.slots.register(
					{
						name: "sidebar.panellist",
						id: PANEL_ID,
						order: 40,
						label: () => t("panel.label"),
						locale: NS,
					},
					TrashPanelIcon,
				),
			);
			ctx.slots.inject("main", function* () {
				yield ctx.slots.register(
					{
						name: "main",
						key: PANEL_ID,
						locale: NS,
						inject: () => ({ api: trashApi, notifyTrash }),
					},
					SessionTrashPage,
				);
			});

			// 批量管理：第二个侧边栏图标 + 同 id 的 main 面板。两者必须成对，否则
			// layout 的 retainMainPanels 会在无人认领该键时把激活面板悄悄清掉。
			ctx.slots.inject("sidebar.panellist", () =>
				ctx.slots.register(
					{
						name: "sidebar.panellist",
						id: BATCH_PANEL_ID,
						order: 41,
						label: () => t("batch.label"),
						locale: NS,
					},
					BatchPanelIcon,
				),
			);
			ctx.slots.inject("main", function* () {
				yield ctx.slots.register(
					{
						name: "main",
						key: BATCH_PANEL_ID,
						locale: NS,
						// 会话目录与归档集合由框架按根槽位的标准 hook 注入（useSessions / useWorkspaces）。
						// 这里只补自己的批量调用；不要在这里给那两个 hook 留 undefined 键，
						// 它们会覆盖掉框架传下来的座位。
						inject: () => ({ batchApi }),
					},
					SessionBatchPage,
				);
			});

			// 确认框与通知都挂在 shell.overlay（root scope 的 list slot）。
			ctx.slots.inject("shell.overlay", function* () {
				yield ctx.slots.register(
					{
						name: "shell.overlay",
						id: "session-delete.confirm",
						locale: NS,
						inject: () => ({ hooks: { deleteRequest }, settleDelete, probeSession, deleteSession }),
					},
					DeleteSessionDialog,
				);
				yield ctx.slots.register(
					{
						name: "shell.overlay",
						id: "session-delete.toast",
						locale: NS,
						inject: () => ({ hooks: { deleteToast }, dismissDeleteToast }),
					},
					DeleteSessionToast,
				);
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
