// dsh-a2ui client half: registers the a2ui_render toolview and its locale.
import { A2uiToolView, A2uiUpdateView } from "./toolview.jsx";
import { A2uiInlineView, A2uiTurnTail } from "./turn-tail.jsx";
import { injectStyles } from "./styles.js";

injectStyles();

const NS = "a2ui";

const zh = {
	"card.title": "交互卡片",
	"card.building": "正在生成界面…",
	"card.invalid": "界面描述解析失败",
	"card.sending": "正在提交…",
	"card.sent": "已提交",
	"card.error": "提交失败：",
	"card.sessionUnavailable": "当前会话无法接收卡片提交。请打开这张卡片所在的会话后重试。",
	"card.refill": "重新填写",
	"card.updated": "已更新卡片",
	"card.required": "请先完成：",
	"todo.title": "会话导航",
	"todo.close": "关闭会话导航",
	"todo.handle": "待办",
	"todo.tab.tasks": "任务",
	"todo.tab.pending": "待提交",
	"todo.sec.pending": "待提交任务",
	"todo.sec.done": "已提交任务",
	"todo.tab.all": "全部",
	"todo.unfilled": "未填写",
	"todo.skip": "无需填写",
	"todo.restore": "恢复",
	"todo.skipped": "已标记无需填写",
	"todo.empty": "没有待提交的表单 🎉",
	"todo.pending": "待填",
	"todo.done": "已交",
	"todo.filled": "已填",
	"todo.alldone": "已全部提交"
};

const en = {
	"card.title": "Interactive card",
	"card.building": "Building interface…",
	"card.invalid": "Could not parse the UI payload",
	"card.sending": "Submitting…",
	"card.sent": "Submitted",
	"card.error": "Submit failed:",
	"card.sessionUnavailable": "Open the conversation that contains this card and try again.",
	"card.refill": "Refill",
	"card.updated": "Card updated",
	"card.required": "Please complete: ",
	"todo.title": "Session navigator",
	"todo.close": "Close session navigator",
	"todo.handle": "To-dos",
	"todo.tab.tasks": "Tasks",
	"todo.tab.pending": "Pending",
	"todo.sec.pending": "To submit",
	"todo.sec.done": "Submitted",
	"todo.tab.all": "All",
	"todo.unfilled": "Not filled",
	"todo.skip": "Not needed",
	"todo.restore": "Restore",
	"todo.skipped": "Marked not needed",
	"todo.empty": "Nothing pending 🎉",
	"todo.pending": "To fill",
	"todo.done": "Submitted",
	"todo.filled": "Filled",
	"todo.alldone": "All submitted"
};

export const name = "a2ui-client";
export const inject = ["slots", "locale"];

// Exposed for harness/tests; dsh itself only consumes apply/inject.
export { A2uiToolView, A2uiUpdateView, A2uiInlineView, A2uiTurnTail };

export function apply(ctx) {
	ctx.effect(() => ctx.locale.register(NS, { zh, en }), "a2ui: dictionaries");
	// Resolve the binding at submit time, since cards can outlive a session view.
	const api = {
		sessions: {
			async prompt(request) {
				const sessions = ctx.get("sessions");
				if (typeof sessions?.binding !== "function") {
					return ctx.get("connection")?.api?.sessions?.prompt?.(request);
				}
				const session = sessions.binding(request.sessionId)?.session;
				if (session === undefined) return;
				return { result: await session.prompt(request.content, request.mode) };
			},
			async history(request) {
				const remote = ctx.get("remote.session");
				if (typeof remote?.events !== "function") {
					return ctx.get("connection")?.api?.sessions?.history?.(request);
				}
				const { sessionId, maxMessages } = request;
				const session = ctx.get("sessions")?.binding?.(sessionId)?.session;
				const subagent = session?.getSnapshot().subagent?.address;
				const address = subagent ? { kind: "subagent", ...subagent } : { kind: "session", sessionId };
				return { result: await remote.events({ address, maxMessages }) };
			}
		}
	};
	const View = (props) => <A2uiInlineView {...props} api={api} />;
	ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
		name: "tool.call.toolview",
		key: "a2ui_render",
		locale: NS
	}, View));
	ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
		name: "tool.call.toolview",
		key: "a2ui_update",
		locale: NS
	}, A2uiUpdateView));
	ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({
		name: "conversation.chat.turnTail",
		id: "a2ui-cards",
		order: 30,
		locale: NS
	}, (props) => <A2uiTurnTail {...props} api={api} />));
}
