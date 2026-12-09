// The a2ui_render toolview: renders the tool call's A2UI payload as a live
// interactive card, and sends actions back as ordinary user messages.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Box as XCardBox, Card as XCardSurface } from "@ant-design/x-card";
import { CATALOG, CardMirrorContext } from "./components.jsx";
import { VIZ_CATALOG } from "./components-viz.jsx";
import { Markdown } from "./markdown.jsx";
import { rich } from "./richtext.jsx";
import { computeFields, describeForm, updateForm, scanSession, invalidateScan, registerTodoCard, pingTodo } from "./todo.js";

const FULL_CATALOG = { ...CATALOG, ...VIZ_CATALOG, Markdown };

/**
 * Per-card store: dataModel snapshot mirror, per-field display texts (used to
 * compose the human-readable submission message), and a busy flag for buttons.
 */
function createMirror() {
	const listeners = new Set();
	let busy = false;
	let locked = false;
	const notify = () => {
		for (const listener of [...listeners]) listener();
	};
	const store = {
		data: {},
		sendState: { kind: "idle" },
		sendSnapshot: () => store.sendState,
		setSendState(next) {
			store.sendState = next;
			notify();
		},
		seeded: false,
		displays: new Map(), // normalized path -> { name?, text }
		get(path) {
			const parts = path.replace(/^\//, "").split("/");
			return parts.reduce((current, key) => (current !== null && current !== undefined ? current[key] : undefined), store.data);
		},
		set(path, value) {
			const parts = path.replace(/^\//, "").split("/");
			let current = store.data;
			for (let index = 0; index < parts.length - 1; index++) {
				const key = parts[index];
				if (current[key] === null || typeof current[key] !== "object") current[key] = {};
				current = current[key];
			}
			current[parts[parts.length - 1]] = value;
			store.draftHook?.();
		},
		setDisplay(path, entry) {
			store.displays.set(path.replace(/^\//, ""), entry);
			store.draftHook?.();
		},
		seed(dataModel) {
			if (store.seeded || dataModel === null || typeof dataModel !== "object") return;
			store.seeded = true;
			store.data = JSON.parse(JSON.stringify(dataModel));
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setBusy(next) {
			busy = next;
			notify();
		},
		disabledSnapshot: () => busy || locked,
		required: new Map(), // path (with slash) -> { label, test }
		invalid: new Set(),
		invalidRev: 0,
		invalidSnapshot: () => store.invalidRev,
		setInvalid(paths) {
			store.invalid = new Set(paths);
			store.invalidRev++;
			notify();
		},
		clearInvalid(path) {
			if (store.invalid.delete(path)) {
				store.invalidRev++;
				notify();
			}
		},
		extRev: 0,
		extSnapshot: () => store.extRev,
		bumpExt() {
			store.extRev++;
			notify();
		},
		lock() {
			if (locked) return;
			locked = true;
			notify();
		},
		unlock() {
			locked = false;
			notify();
		},
		uploads: []
	};
	return store;
}

// Keep the live mirror during a tool-row -> turn-tail handoff. In-flight
// submissions and uploads belong to the card, not to its current mount point.
// Release after effects settle, so a same-commit replacement can claim it.
const mountedMirrors = new Map();
function useCardMirror(key) {
	const mirror = useMemo(() => {
		if (!mountedMirrors.has(key)) {
			const value = createMirror();
			value.mounts = 0;
			mountedMirrors.set(key, value);
		}
		return mountedMirrors.get(key);
	}, [key]);
	useEffect(() => {
		mirror.mounts++;
		return () => {
			mirror.mounts--;
			queueMicrotask(() => {
				if (mirror.mounts === 0 && mountedMirrors.get(key) === mirror) mountedMirrors.delete(key);
			});
		};
	}, [key, mirror]);
	return mirror;
}

/** localStorage record of a card's submission; null when absent/unreadable. */
function readSubmissionRecord(storageKey) {
	try {
		const raw = localStorage.getItem(storageKey);
		if (raw === null) return null;
		const record = JSON.parse(raw);
		if (record !== null && typeof record === "object" && typeof record.text === "string") return record;
	} catch {
		// storage unavailable or corrupted — treat as no record
	}
	return null;
}

function writeSubmissionRecord(storageKey, record) {
	try {
		localStorage.setItem(storageKey, JSON.stringify(record));
		pruneStorage();
	} catch {
		// storage unavailable — the record still lives in the conversation
	}
}

// Submission/update records would otherwise accumulate forever; on every
// write, drop entries older than 30 days and cap the total at 300 newest.
const STORE_TTL_MS = 30 * 24 * 3600 * 1000;
const STORE_MAX = 300;
function pruneStorage() {
	try {
		const now = Date.now();
		const entries = [];
		for (let index = 0; index < localStorage.length; index++) {
			const key = localStorage.key(index);
			if (key === null || !key.startsWith("dsh-a2ui:")) continue;
			let at = 0;
			try {
				const value = JSON.parse(localStorage.getItem(key) ?? "null");
				if (Array.isArray(value)) at = Math.max(0, ...value.map((entry) => (entry !== null && typeof entry === "object" && typeof entry.at === "number" ? entry.at : 0)));
				else if (value !== null && typeof value === "object" && typeof value.at === "number") at = value.at;
			} catch { /* unparsable — treated as stale (at = 0) */ }
			entries.push({ key, at });
		}
		const keep = [];
		for (const entry of entries) {
			if (now - entry.at > STORE_TTL_MS) localStorage.removeItem(entry.key);
			else keep.push(entry);
		}
		keep.sort((a, b) => b.at - a.at);
		for (const entry of keep.slice(STORE_MAX)) localStorage.removeItem(entry.key);
	} catch { /* storage unavailable */ }
}

function readDraft(draftKey) {
	try {
		const raw = localStorage.getItem(draftKey);
		if (raw === null) return null;
		const draft = JSON.parse(raw);
		if (draft !== null && typeof draft === "object" && draft.data !== null && typeof draft.data === "object") return draft;
	} catch { /* storage unavailable */ }
	return null;
}

function formatTime(at) {
	if (typeof at !== "number") return "";
	const d = new Date(at);
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Close a truncated JSON prefix: balance strings/brackets outside strings. */
function closeJson(prefix) {
	let inString = false;
	let escaped = false;
	const stack = [];
	for (const ch of prefix) {
		if (escaped) { escaped = false; continue; }
		if (ch === "\\") { escaped = inString; continue; }
		if (ch === '"') { inString = !inString; continue; }
		if (inString) continue;
		if (ch === "{" || ch === "[") stack.push(ch);
		else if (ch === "}" || ch === "]") stack.pop();
	}
	let fixed = prefix;
	if (inString) fixed += '"';
	fixed = fixed.replace(/[,:]\s*$/, "");
	while (stack.length > 0) fixed += stack.pop() === "{" ? "}" : "]";
	return fixed;
}

/** Best-effort parse of a streaming (possibly truncated) args string. */
function tolerantParse(raw) {
	try { return JSON.parse(raw); } catch { /* keep repairing */ }
	let cut = raw.length;
	for (let attempt = 0; attempt < 24 && cut > 0; attempt++) {
		try { return JSON.parse(closeJson(raw.slice(0, cut))); } catch { /* trim to previous member */ }
		cut = raw.lastIndexOf(",", cut - 1);
	}
	return null;
}

/** Parse tool args from either lifecycle form; streaming args are repaired. */
function parseArgs(block) {
	const settled = "kind" in block;
	const argsRaw = (settled ? block.call?.argsRaw : block.argsRaw) ?? "";
	try {
		const value = JSON.parse(argsRaw);
		if (value !== null && typeof value === "object" && Array.isArray(value.components)) return value;
		return null;
	} catch {
		if (settled) return null;
	}
	const repaired = tolerantParse(argsRaw);
	if (repaired !== null && typeof repaired === "object" && Array.isArray(repaired.components)
		&& repaired.components.some((node) => node !== null && typeof node === "object" && node.id === "root")) {
		const complete = repaired.components.filter((node) => node !== null && typeof node === "object" && typeof node.id === "string" && typeof node.component === "string");
		return { ...repaired, components: complete, __streaming: true };
	}
	return null;
}

/**
 * Engine-resolved action context entries arrive as {value, label?} wrappers
 * for path bindings and bare values for literals; flatten into a uniform
 * [{key, label?, value}] list (the reserved __label entry is the button text).
 */
function contextEntries(context) {
	if (context === null || typeof context !== "object" || Array.isArray(context)) return [];
	const entries = [];
	for (const [key, value] of Object.entries(context)) {
		if (key === "__label" || key === "__submit") continue;
		if (value !== null && typeof value === "object" && !Array.isArray(value) && "value" in value && Object.keys(value).every((k) => k === "value" || k === "label")) {
			entries.push({ key, label: typeof value.label === "string" ? value.label : undefined, value: value.value });
		} else {
			entries.push({ key, value });
		}
	}
	return entries;
}

/** Render one submitted value as human-readable text. */
function formatValue(value) {
	if (value === null || value === undefined) return "";
	if (Array.isArray(value)) return value.map((item) => String(item)).join("、");
	if (typeof value === "boolean") return value ? "是" : "否";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

/**
 * Compose the plain-language submission message: the button label, then the
 * touched fields (with option labels from the mirror) plus any action-context
 * values not already covered. One field collapses onto the button line.
 */
function buildSubmissionText(buttonLabel, context, mirror) {
	const fields = [];
	const covered = new Set();
	for (const [path, display] of mirror.displays) {
		if (typeof display.text !== "string" || display.text === "") continue;
		fields.push({ name: display.name ?? path.split("/").pop(), text: display.text });
		covered.add(JSON.stringify(mirror.get(path)));
	}
	for (const entry of contextEntries(context)) {
		if (covered.has(JSON.stringify(entry.value))) continue;
		const text = formatValue(entry.value);
		if (text === "") continue;
		fields.push({ name: entry.label ?? entry.key, text });
	}
	if (fields.length === 0) return buttonLabel;
	if (fields.length === 1) return `${buttonLabel}：${fields[0].text}`;
	return `${buttonLabel}\n${fields.map((field) => `${field.name}：${field.text}`).join("\n")}`;
}

/** Live surface registry: update calls route to mounted cards by callId. */
const SURFACES = new Map();

function updatedData(updates) {
	return Object.fromEntries(updates.flatMap(({ dataModel }) =>
		dataModel !== null && typeof dataModel === "object" ? Object.entries(dataModel) : []));
}

function readUpdates(key) {
	try {
		const raw = localStorage.getItem(key);
		const list = raw === null ? [] : JSON.parse(raw);
		return Array.isArray(list) ? list.filter((entry) => typeof entry?.id === "string") : [];
	} catch { return []; }
}

/** The a2ui_update tool row: applies the update to the target card and records it. */
export function A2uiUpdateView({ callId, block, sessionId, t, quiet = false }) {
	const settled = "kind" in block;
	const argsRaw = (settled ? block.call?.argsRaw : block.argsRaw) ?? "";
	const update = useMemo(() => {
		try { return JSON.parse(argsRaw); } catch { return null; }
	}, [argsRaw]);
	useEffect(() => {
		if (!settled || block.isError === true || typeof update?.surfaceId !== "string") return;
		const storeKey = `dsh-a2ui:updates:${sessionId}:${update.surfaceId}`;
		const list = readUpdates(storeKey);
		let entry = list.find((item) => item.id === callId);
		if (entry === undefined) {
			entry = { id: callId, at: Date.now(), components: update.components, dataModel: update.dataModel };
			try {
				localStorage.setItem(storeKey, JSON.stringify([...list, entry]));
				pruneStorage();
			} catch { /* storage unavailable */ }
			invalidateScan(sessionId);
		}
		SURFACES.get(JSON.stringify([sessionId, update.surfaceId]))?.(entry);
	}, [settled, block.isError, callId, sessionId, update]);
	if (quiet) return null;
	if (update === null) return <div className="dsha2ui-skeleton"><span className="dsha2ui-pulse">↺</span></div>;
	const parts = [];
	if (Array.isArray(update.components) && update.components.length > 0) parts.push(`${update.components.length} 个组件`);
	if (update.dataModel !== null && typeof update.dataModel === "object") parts.push(`${Object.keys(update.dataModel).length} 项数据`);
	return <div className="dsha2ui-skeleton"><span>↺</span><span>{t("card.updated")}{parts.length > 0 ? `（${parts.join("、")}）` : ""}</span></div>;
}

export function A2uiToolView(props) {
	return <CardSurface key={JSON.stringify([props.sessionId, props.callId])} {...props} />;
}

function CardSurface({ callId, block, sessionId, api, t }) {
	const settled = "kind" in block;
	const isError = settled && block.isError === true;
	const args = useMemo(() => parseArgs(block), [block]);
	const updatesKey = `dsh-a2ui:updates:${sessionId}:${callId}`;
	const [updates, setUpdates] = useState(() => readUpdates(updatesKey));
	useEffect(() => {
		const key = JSON.stringify([sessionId, callId]);
		const applyUpdate = (entry) => {
			setUpdates((previous) => previous.some((item) => item.id === entry.id) ? previous : [...previous, entry]);
		};
		SURFACES.set(key, applyUpdate);
		// The update row can mount first when opening a saved conversation.
		readUpdates(updatesKey).forEach(applyUpdate);
		return () => { if (SURFACES.get(key) === applyUpdate) SURFACES.delete(key); };
	}, [callId, sessionId, updatesKey]);
	const form = useMemo(() => updates.reduce(updateForm, describeForm(args?.components)), [args, updates]);

	if (args === null || isError) {
		return (
			<div className="dsha2ui-skeleton">
				<span className={isError || settled ? "" : "dsha2ui-pulse"}>▤</span>
				<span>{isError || settled ? t("card.invalid") : t("card.building")}</span>
			</div>
		);
	}
	return <CardStep key={form.step ?? ""}
		{...{ callId, sessionId, api, t, args, form, updates }} />;
}

function CardStep({ callId, sessionId, api, t, args, form, updates }) {
	const submitMode = args.submitMode === "multi" ? "multi" : "once";
	const suffix = form.step === null ? "" : `:step:${form.step}`;
	const storageKey = `dsh-a2ui:submitted:${sessionId}:${callId}${suffix}`;
	const draftKey = `dsh-a2ui:draft:${sessionId}:${callId}${suffix}`;
	// Cards with input components are forms (a submission locks them); cards
	// without inputs are browse-style — their buttons are queries and stay live.
	const hasInputs = form.inputs.length > 0;

	const mirror = useCardMirror(storageKey);
	mirror.animStorageKey = `dsh-a2ui:animplayed:${sessionId}:${callId}`;
	const appliedUpdates = useRef(updates.length);

	// Restore a recorded submission synchronously so the inputs mount with the
	// submitted values and (in "once" mode) already locked. With no record,
	// an unsubmitted DRAFT (auto-saved as the user types) restores the values.
	const [record] = useState(() => readSubmissionRecord(storageKey));
	if (!mirror.seeded) {
		const draft = record === null ? readDraft(draftKey) : null;
		const saved = record ?? draft;
		if (args.dataModel != null || saved?.data != null || updates.length > 0) {
			mirror.seed({
				...args.dataModel,
				...updatedData(updates),
				...mirror.data,
				...saved?.data,
				...updatedData(updates.filter((entry) => entry.at > saved?.at))
			});
		}
		for (const [path, display] of Array.isArray(draft?.displays) ? draft.displays : []) mirror.displays.set(path, display);
		if (record?.lock === true) mirror.lock();
	}

	// Save immediately: a turn can close and move this card to the tail in
	// the same frame as an input, before a debounce timer would have fired.
	useEffect(() => {
		if (!hasInputs) return undefined;
		mirror.draftHook = () => {
			pingTodo();
			try {
				localStorage.setItem(draftKey, JSON.stringify({ at: Date.now(), data: mirror.data, displays: [...mirror.displays] }));
			} catch { /* storage unavailable */ }
		};
		return () => { mirror.draftHook = undefined; };
	}, [hasInputs, draftKey, mirror]);

	const surfaceId = callId;
	const commands = useMemo(() => {
		const data = { ...args.dataModel, ...mirror.data, ...updatedData(updates.slice(appliedUpdates.current)) };
		return [
			{ version: "v0.9", createSurface: { surfaceId } },
			{ version: "v0.9", updateComponents: { surfaceId, components: form.components } },
			...Object.entries(data).map(([key, value]) => ({ version: "v0.9", updateDataModel: { surfaceId, path: `/${key}`, value } }))
		];
	}, [args.dataModel, form, mirror, surfaceId, updates]);
	useEffect(() => {
		const patches = Object.entries(updatedData(updates.slice(appliedUpdates.current)));
		appliedUpdates.current = updates.length;
		for (const [key, value] of patches) mirror.set(`/${key}`, value);
		if (patches.length > 0) mirror.bumpExt();
	}, [mirror, updates]);

	const sendState = useSyncExternalStore(mirror.subscribe, mirror.sendSnapshot);
	const setSendState = mirror.setSendState;
	useEffect(() => {
		if (record !== null && mirror.sendSnapshot().kind === "idle") {
			setSendState({ kind: "sent", name: record.text.split("\n")[0] + (record.text.includes("\n") ? " …" : ""), at: record.at });
		}
	}, [mirror, record, setSendState]);

	// Cache-clear recovery: with no local record, reconstruct submitted-state
	// from the session transcript (render calls + submission messages).
	useEffect(() => {
		if (!hasInputs || record !== null) return;
		let cancelled = false;
		scanSession(api, sessionId).then((scan) => {
			const hit = scan.submitted.get(callId);
			if (cancelled || hit === undefined || hit.step !== form.step || mirror.sendSnapshot().kind !== "idle") return;
			if (submitMode === "once") mirror.lock();
			writeSubmissionRecord(storageKey, { text: hit.text, at: hit.at ?? Date.now(), lock: submitMode === "once" });
			setSendState({ kind: "sent", name: hit.text.split("\n")[0] + (hit.text.includes("\n") ? " …" : ""), at: hit.at });
		});
		return () => { cancelled = true; };
	}, [api, callId, form.step, hasInputs, mirror, record, sessionId, setSendState, storageKey, submitMode]);

	// Register on the 表单待办 drawer: forms carry fill state; browse cards
	// register too (kind "browse") so the 全部 tab can locate every card.
	const wrapRef = useRef(null);
	useEffect(() => {
		return registerTodoCard({
			sessionId,
			callId,
			api,
			kind: hasInputs ? "form" : "browse",
			title: typeof args.title === "string" && args.title !== "" ? args.title : t("card.title"),
			fields: computeFields(form.inputs),
			mirror,
			getNode: () => wrapRef.current,
			t
		});
	}, [api, args.title, callId, form.inputs, hasInputs, mirror, sessionId, t]);

	const [resubmitting, setResubmitting] = useState(false);
	const handleAction = useCallback(async (payload) => {
		if (mirror.disabledSnapshot()) return;
		const meta = payload.context !== null && typeof payload.context === "object" ? payload.context : {};
		const buttonLabel = typeof meta.__label === "string" && meta.__label !== "" ? meta.__label : "已提交";
		const isSuggestion = typeof meta.__suggestion === "string" && meta.__suggestion !== "";
		const shouldLock = isSuggestion ? false : submitMode === "multi" ? false : typeof meta.__submit === "boolean" ? meta.__submit : hasInputs;
		const baseText = isSuggestion ? meta.__suggestion : buildSubmissionText(buttonLabel, payload.context, mirror);
		const text = !isSuggestion && resubmitting ? `（修正）${baseText}` : baseText;
		if (!isSuggestion && hasInputs && meta.__submit !== false && mirror.required.size > 0) {
			const missing = [];
			const bad = [];
			for (const [path, entry] of mirror.required) {
				if (!entry.test(mirror.get(path))) {
					missing.push(entry.label);
					bad.push(path);
				}
			}
			if (missing.length > 0) {
				mirror.setInvalid(bad);
				setSendState({ kind: "error", name: buttonLabel, message: `${t("card.required")}${missing.join("、")}` });
				return;
			}
			mirror.setInvalid([]);
		}
		setSendState({ kind: "sending", name: buttonLabel });
		mirror.setBusy(true);
		try {
			let clientTimeZone;
			try {
				clientTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
			} catch {
				clientTimeZone = undefined;
			}
			const images = isSuggestion ? [] : mirror.uploads.map((file) => ({ type: "image", mediaType: file.mediaType, data: file.data, ...file.name !== undefined ? { name: file.name } : {} }));
			const response = await api?.sessions?.prompt?.({
				sessionId,
				mode: "queue",
				content: [{ type: "text", text }, ...images],
				...clientTimeZone !== undefined ? { clientTimeZone } : {}
			});
			const result = response?.result;
			if (result === undefined) throw new Error(t("card.sessionUnavailable"));
			if (!result.ok) throw new Error(result.error?.message ?? result.error?.code ?? "prompt rejected");
			const at = Date.now();
			if (!isSuggestion) {
				writeSubmissionRecord(storageKey, { text, at, data: mirror.data, lock: shouldLock });
				try { localStorage.removeItem(draftKey); } catch { /* storage unavailable */ }
				invalidateScan(sessionId);
			}
			if (shouldLock) mirror.lock();
			setResubmitting(false);
			if (isSuggestion) setSendState({ kind: "idle" });
			else setSendState({ kind: "sent", name: text.split("\n")[0] + (text.includes("\n") ? " …" : ""), at });
		} catch (error) {
			setSendState({ kind: "error", name: buttonLabel, message: String(error?.message ?? error) });
		} finally {
			mirror.setBusy(false);
		}
	}, [api, sessionId, storageKey, draftKey, callId, submitMode, hasInputs, mirror, resubmitting, setSendState, t]);

	return (
		<div className="dsha2ui-wrap" data-tool="a2ui_render" ref={wrapRef}>
			<div className="dsha2ui-head">
				<span aria-hidden>▤</span>
				<span className="dsha2ui-head-title">{typeof args.title === "string" && args.title !== "" ? args.title : t("card.title")}</span>
			</div>
			<div className="dsha2ui-body">
				<CardMirrorContext.Provider value={mirror}>
					<XCardBox commands={commands} components={FULL_CATALOG} onAction={handleAction}>
						<XCardSurface id={surfaceId} />
					</XCardBox>
				</CardMirrorContext.Provider>
			</div>
			{args.__streaming === true ? (
				<div className="dsha2ui-foot"><span className="dsha2ui-pulse">{t("card.building")}</span></div>
			) : sendState.kind !== "idle" ? (
				<div className="dsha2ui-foot" data-kind={sendState.kind} role="status">
					{sendState.kind === "sending" ? <span className="dsha2ui-pulse">{t("card.sending")}</span> : null}
					{sendState.kind === "sent" ? <span>✓ {rich(sendState.name)}{typeof sendState.at === "number" ? ` · ${formatTime(sendState.at)}` : ""}</span> : null}
					{sendState.kind === "sent" && hasInputs ? (
						<button type="button" className="dsha2ui-refill" onClick={() => {
							mirror.unlock();
							setResubmitting(true);
							setSendState({ kind: "idle" });
							try { localStorage.removeItem(storageKey); } catch { /* storage unavailable */ }
						}}>{t("card.refill")}</button>
					) : null}
					{sendState.kind === "error" ? <span>{t("card.error")} {sendState.message}</span> : null}
				</div>
			) : null}
		</div>
	);
}
