// src/queue-store.ts
var EMPTY = {
	rows: [],
	recovery: [],
	loading: true
};
var BACKSTOP = 9e5;
var RETRY_INITIAL = 5e3;
var RETRY_MAX = 3e5;
var jitter = (delay) => delay * (.8 + Math.random() * .4);
function describeError(cause, fallback = "Could not update this message.") {
	return cause instanceof Error && cause.message ? cause.message : fallback;
}
/** A page and a conversation dialog share a reader for an exact queue identity. */
function createQueueStore(queue, owner) {
	let snapshot = EMPTY;
	const listeners = /* @__PURE__ */ new Set();
	let request;
	let invalidated = false;
	let timer;
	let visit;
	let stopRows;
	let stopRecovery;
	let retryDelay = RETRY_INITIAL;
	function emit(next) {
		snapshot = next;
		for (const listener of listeners) listener();
	}
	function plan(delay) {
		clearTimeout(timer);
		if (listeners.size && !owner.aborted) timer = setTimeout(refresh, delay);
	}
	function retryLater() {
		plan(Math.min(jitter(retryDelay), RETRY_MAX));
		retryDelay = Math.min(retryDelay * 2, RETRY_MAX);
	}
	function planRefresh() {
		const now = Date.now();
		let next = Infinity;
		for (const row of snapshot.rows) if (row.status === "scheduled") next = Math.min(next, row.sendAt);
		if (next <= now) {
			retryLater();
			return;
		}
		retryDelay = RETRY_INITIAL;
		plan(Math.min(next - now + 3e3, jitter(BACKSTOP)));
	}
	async function read(controller) {
		const { signal } = controller;
		try {
			const rows = await queue.list(signal);
			if (signal.aborted) return;
			request = void 0;
			emit({
				...snapshot,
				rows,
				recovery: queue.recovery(),
				loading: false,
				error: void 0
			});
			if (invalidated) {
				invalidated = false;
				refresh();
			} else planRefresh();
		} catch (cause) {
			if (signal.aborted) return;
			request = void 0;
			invalidated = false;
			emit({
				...snapshot,
				loading: false,
				error: describeError(cause, "Could not load scheduled messages.")
			});
			retryLater();
		}
	}
	function refresh() {
		if (!listeners.size || owner.aborted || document.visibilityState === "hidden") return;
		if (request) return;
		clearTimeout(timer);
		request = new AbortController();
		emit({
			...snapshot,
			loading: true,
			error: void 0
		});
		read(request);
	}
	function invalidate() {
		if (request) invalidated = true;
		else refresh();
	}
	function stopRead() {
		request?.abort();
		request = void 0;
		invalidated = false;
		clearTimeout(timer);
	}
	function focused() {
		if (document.visibilityState === "hidden") stopRead();
		else refresh();
	}
	function readRecovery() {
		const recovery = queue.recovery();
		if (recovery !== snapshot.recovery) emit({
			...snapshot,
			recovery
		});
	}
	async function recover({ signal }) {
		try {
			const outcome = await queue.recoverOne(signal);
			if (signal.aborted || !outcome) return;
			emit({
				...snapshot,
				recoveryNotice: outcome === "move" ? "Message moved to drafts." : "Scheduling change saved."
			});
			refresh();
		} catch (cause) {
			if (!signal.aborted) emit({
				...snapshot,
				recoveryNotice: describeError(cause)
			});
		}
	}
	function stop() {
		stopRead();
		visit?.abort();
		visit = void 0;
		stopRows?.();
		stopRows = void 0;
		stopRecovery?.();
		stopRecovery = void 0;
		window.removeEventListener("focus", focused);
		document.removeEventListener("visibilitychange", focused);
		owner.removeEventListener("abort", stop);
		snapshot = EMPTY;
		retryDelay = RETRY_INITIAL;
	}
	return {
		snapshot: () => snapshot,
		refresh,
		subscribe(listener) {
			if (owner.aborted) return () => {};
			listeners.add(listener);
			if (listeners.size === 1) {
				owner.addEventListener("abort", stop, { once: true });
				visit = new AbortController();
				stopRows = queue.subscribe(invalidate);
				stopRecovery = queue.subscribeRecovery(readRecovery);
				window.addEventListener("focus", focused);
				document.addEventListener("visibilitychange", focused);
				readRecovery();
				refresh();
				recover(visit);
			}
			return () => {
				listeners.delete(listener);
				if (!listeners.size) stop();
			};
		}
	};
}
// src/schedule-time.ts
var DAY = 864e5;
function localScheduleTime(time) {
	const date = new Date(time), pad = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function parseScheduleTime(value) {
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return NaN;
	const time = new Date(value).getTime();
	return Number.isFinite(time) && localScheduleTime(time) === value ? time : NaN;
}
var clockLabel = (time) => new Date(time).toLocaleTimeString(void 0, {
	hour: "numeric",
	minute: "2-digit"
});
function dateLabel(time, now = Date.now()) {
	const date = new Date(time), today = new Date(now), tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	if (date.toDateString() === today.toDateString()) return "Today";
	if (date.toDateString() === tomorrow.toDateString()) return "Tomorrow";
	return date.toLocaleDateString(void 0, date.getFullYear() === today.getFullYear() ? {
		month: "short",
		day: "numeric"
	} : {
		month: "numeric",
		day: "numeric",
		year: "numeric"
	});
}
function scheduledLabel(time) {
	const day = dateLabel(time);
	return `${day === "Today" || day === "Tomorrow" ? day.toLowerCase() : day} at ${clockLabel(time)}`;
}
function schedulePresets(now = Date.now()) {
	const later = new Date(now);
	later.setHours(later.getHours() + 4, 0, 0, 0);
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	tomorrow.setHours(9, 0, 0, 0);
	const monday = new Date(now);
	monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7));
	monday.setHours(9, 0, 0, 0);
	return [
		...later.toDateString() === new Date(now).toDateString() ? [{
			label: `Later today at ${clockLabel(later.getTime())}`,
			time: later.getTime()
		}] : [],
		{
			label: `Tomorrow at ${clockLabel(tomorrow.getTime())}`,
			time: tomorrow.getTime()
		},
		{
			label: `Monday at ${clockLabel(monday.getTime())}`,
			time: monday.getTime()
		}
	];
}
function scheduleZoneLabel(time) {
	const valid = Number.isFinite(time);
	const when = new Date(valid ? time : Date.now());
	const zoneName = (timeZoneName) => new Intl.DateTimeFormat(void 0, { timeZoneName }).formatToParts(when).find((part) => part.type === "timeZoneName")?.value;
	const zone = zoneName("longGeneric") ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const offset = valid ? zoneName("shortOffset") : void 0;
	return offset ? `${zone} (${offset})` : zone;
}
function scheduleError(time, now = Date.now()) {
	return !Number.isFinite(time) || Math.floor(time / 1e3) <= Math.floor(now / 1e3) || time > now + 120 * DAY ? "Choose a future time within 120 days." : void 0;
}
function timeOfDay(value) {
	const match = value.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i);
	if (!match) return;
	let hour = Number(match[1]);
	const minute = Number(match[2] ?? 0), period = match[3]?.toUpperCase();
	if (minute > 59 || (period ? hour < 1 || hour > 12 : hour > 23)) return;
	if (period) hour = hour % 12 + (period === "PM" ? 12 : 0);
	return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
function nextQuarterHour(now = Date.now()) {
	return Math.ceil((now + 6e4) / 9e5) * 9e5;
}
function dateBounds(now = Date.now()) {
	return {
		min: localScheduleTime(now).slice(0, 10),
		max: localScheduleTime(now + 120 * DAY).slice(0, 10)
	};
}
// src/ui.tsx
function sharedUi(ui) {
	return typeof ui?.Menu === "function" && typeof ui.Dialog === "function" && typeof ui.Button === "function" && typeof ui.Field === "function" && typeof ui.Input === "function";
}
function createUseLifetime(React, owner) {
	return function useLifetime(parent) {
		const current = React.useRef(null);
		React.useLayoutEffect(() => {
			const controller = new AbortController();
			const abort = () => controller.abort();
			current.current = controller;
			if (owner.aborted || parent?.aborted) abort();
			owner.addEventListener("abort", abort, { once: true });
			parent?.addEventListener("abort", abort, { once: true });
			return () => {
				abort();
				owner.removeEventListener("abort", abort);
				parent?.removeEventListener("abort", abort);
			};
		}, [parent]);
		return current;
	};
}
var stack = {
	display: "grid",
	gap: "var(--space-3)"
};
var quiet = { color: "var(--text-secondary)" };
var danger = { color: "var(--text-danger)" };
function createTimeControls(React, ui, owner) {
	const { Button, Dialog, Field, Input } = ui;
	const useLifetime = createUseLifetime(React, owner);
	function DateTime({ initialTime, disabled, onChange }) {
		const [date, setDate] = React.useState(() => localScheduleTime(initialTime).slice(0, 10));
		const [text, setText] = React.useState(() => clockLabel(initialTime));
		const [clock, setClock] = React.useState(() => localScheduleTime(initialTime).slice(11, 16));
		const bounds = dateBounds();
		function change(nextDate, nextClock) {
			onChange(nextClock ? parseScheduleTime(`${nextDate}T${nextClock}`) : NaN);
		}
		return /* @__PURE__ */ React.createElement("div", { style: {
			...stack,
			gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 10rem), 1fr))"
		} }, /* @__PURE__ */ React.createElement("label", { style: {
			display: "grid",
			gap: "var(--space-1)",
			alignContent: "start"
		} }, "Schedule date", /* @__PURE__ */ React.createElement("input", {
			type: "date",
			style: {
				font: "inherit",
				color: "var(--text-standard)",
				background: "var(--surface-inset)",
				border: "1px solid var(--border-standard)",
				borderRadius: "0.5rem",
				padding: "var(--space-2)",
				minWidth: 0,
				maxWidth: "100%"
			},
			min: bounds.min,
			max: bounds.max,
			value: date,
			disabled,
			onChange: (event) => {
				setDate(event.currentTarget.value);
				change(event.currentTarget.value, clock);
			}
		})), /* @__PURE__ */ React.createElement(Field, { label: "Schedule time" }, /* @__PURE__ */ React.createElement(Input, {
			value: text,
			disabled,
			placeholder: "9:15 AM",
			onValueChange: (value) => {
				const parsed = timeOfDay(value);
				setText(value);
				setClock(parsed);
				change(date, parsed);
			}
		})));
	}
	function TimeDialog({ title, submitLabel, initialTime, close, commit, parentSignal }) {
		const [time, setTime] = React.useState(initialTime);
		const [error, setError] = React.useState();
		const [busy, setBusy] = React.useState(false);
		const pending = React.useRef(false);
		const formId = React.useId();
		const lifetime = useLifetime(parentSignal);
		const invalid = scheduleError(time);
		async function submit() {
			const signal = lifetime.current?.signal;
			if (!signal || signal.aborted || pending.current) return;
			const reason = scheduleError(time);
			if (reason) {
				setError(reason);
				return;
			}
			pending.current = true;
			setBusy(true);
			setError(void 0);
			try {
				await commit(time, signal);
				if (!signal.aborted) close();
			} catch (cause) {
				if (!signal.aborted) setError(describeError(cause));
			} finally {
				if (!signal.aborted) {
					pending.current = false;
					setBusy(false);
				}
			}
		}
		return /* @__PURE__ */ React.createElement(Dialog, {
			open: true,
			title,
			description: /* @__PURE__ */ React.createElement(React.Fragment, null, "Time zone: ", scheduleZoneLabel(time)),
			dismissOnOutsideClick: false,
			preventClose: busy,
			onOpenChange: (open) => {
				if (!open && !pending.current) close();
			},
			actions: /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Button, {
				disabled: busy,
				onClick: close
			}, "Cancel"), /* @__PURE__ */ React.createElement(Button, {
				variant: "prominent",
				type: "submit",
				form: formId,
				loading: busy,
				disabled: !!invalid
			}, submitLabel))
		}, /* @__PURE__ */ React.createElement("form", {
			id: formId,
			noValidate: true,
			style: stack,
			onSubmit: (event) => {
				event.preventDefault();
				event.stopPropagation();
				submit();
			}
		}, /* @__PURE__ */ React.createElement(DateTime, {
			initialTime,
			disabled: busy,
			onChange: (value) => {
				setTime(value);
				setError(void 0);
			}
		}), (invalid || error) && /* @__PURE__ */ React.createElement("p", {
			role: "alert",
			style: danger
		}, invalid || error)));
	}
	return {
		DateTime,
		TimeDialog
	};
}
// src/queue.tsx
var recoveryLabels = {
	"move-unconfirmed": "Cancellation unconfirmed",
	"move-needs-space": "Draft needs space",
	"move-superseded": "The schedule changed",
	"write-unconfirmed": "Schedule change unconfirmed",
	"write-refused": "Message change was refused"
};
var card = {
	...stack,
	minWidth: 0,
	padding: "var(--space-3)"
};
var actions = {
	display: "flex",
	flexWrap: "wrap",
	gap: "var(--space-2)"
};
var summary = {
	margin: 0,
	whiteSpace: "pre-wrap",
	overflowWrap: "anywhere"
};
var refOf = ({ id, revision }) => ({
	id,
	revision
});
function createQueueView(React, ui, owner) {
	const { Button, Dialog } = ui;
	const { DateTime, TimeDialog } = createTimeControls(React, ui, owner);
	const useLifetime = createUseLifetime(React, owner);
	const stores = /* @__PURE__ */ new WeakMap();
	function EditDialog({ queue, action, current, done, close, onBusy }) {
		const [sendAt, setSendAt] = React.useState(() => scheduleError(action.row.sendAt) ? nextQuarterHour() : void 0);
		const [error, setError] = React.useState();
		const [busy, setBusy] = React.useState(false);
		const editorRef = React.useMemo(() => refOf(action.row), [action]);
		const Editor = queue.Editor;
		const invalid = sendAt === void 0 ? void 0 : scheduleError(sendAt);
		return /* @__PURE__ */ React.createElement(Dialog, {
			open: true,
			title: "Edit scheduled message",
			description: `Scheduled for ${scheduledLabel(action.row.sendAt)}`,
			preventClose: busy,
			dismissOnOutsideClick: false,
			onOpenChange: (open) => {
				if (!open) close();
			}
		}, /* @__PURE__ */ React.createElement("div", {
			style: stack,
			onSubmit: (event) => event.stopPropagation()
		}, /* @__PURE__ */ React.createElement(Editor, {
			item: editorRef,
			sendAt,
			onNeedsTime: () => {
				if (!current()) return;
				setError({ message: "Choose a new send time before saving this message." });
				setSendAt((selected) => selected ?? nextQuarterHour());
			},
			onSaved: () => {
				if (current()) done();
			},
			onError: (message) => {
				if (current()) setError({ message });
			},
			onBusyChange: (value) => {
				if (!current()) return;
				onBusy(value);
				setBusy(value);
				if (value) setError(void 0);
			}
		}), sendAt !== void 0 && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: quiet }, "Choose a new send time for this edit. Time zone:", " ", scheduleZoneLabel(sendAt)), /* @__PURE__ */ React.createElement(DateTime, {
			initialTime: sendAt,
			disabled: busy,
			onChange: (time) => {
				setSendAt(time);
				setError(void 0);
			}
		})), (invalid || error) && /* @__PURE__ */ React.createElement("p", {
			role: "alert",
			style: danger
		}, error?.message || invalid)));
	}
	function QueueView({ queue, openTarget, live, signal }) {
		let store = stores.get(queue);
		if (!store) {
			store = createQueueStore(queue, owner);
			stores.set(queue, store);
		}
		const { rows, recovery, loading, error, recoveryNotice } = React.useSyncExternalStore(store.subscribe, store.snapshot);
		const { refresh } = store;
		const [action, setAction] = React.useState();
		const [notice, setNotice] = React.useState();
		const [failure, setFailure] = React.useState();
		const [busy, setBusy] = React.useState(false);
		const active = React.useRef(void 0);
		const pending = React.useRef(false);
		const generation = React.useRef(0);
		const navigation = React.useRef(0);
		const lifetime = useLifetime(signal);
		const sorted = React.useMemo(() => [...rows].sort((a, b) => Number(a.status === "sent") - Number(b.status === "sent") || (a.status === "sent" ? b.sendAt - a.sendAt : a.sendAt - b.sendAt)), [rows]);
		const pendingMoves = new Set(recovery.filter((record) => record.state.startsWith("move-")).map(({ id }) => id));
		function current(selected) {
			return lifetime.current?.signal.aborted === false && live() && active.current === selected;
		}
		function setPending(value) {
			pending.current = value;
			setBusy(value);
		}
		function choose(row, kind) {
			if (!current() || pending.current || pendingMoves.has(row.id)) return;
			const selected = {
				row,
				kind,
				generation: ++generation.current
			};
			active.current = selected;
			setAction(selected);
			setFailure(void 0);
			setNotice(void 0);
		}
		function dismiss() {
			active.current = void 0;
			setAction(void 0);
			setFailure(void 0);
		}
		function close() {
			if (!pending.current) dismiss();
		}
		function saved(selected, text) {
			if (!current(selected)) return;
			setPending(false);
			dismiss();
			setNotice(text);
			refresh();
		}
		async function run(selected, work, success) {
			const scope = lifetime.current?.signal;
			if (!scope || !current(selected) || pending.current) return;
			setPending(true);
			setFailure(void 0);
			setNotice(void 0);
			try {
				await work(scope);
				if (!scope.aborted && current(selected)) {
					dismiss();
					setNotice(success);
					refresh();
				}
			} catch (cause) {
				if (!scope.aborted && current(selected)) {
					const message = describeError(cause);
					if (selected) setFailure(message);
					else setNotice(message);
					refresh();
				}
			} finally {
				if (!scope.aborted && live()) setPending(false);
			}
		}
		async function open(target) {
			const attempt = ++navigation.current;
			const scope = lifetime.current?.signal;
			if (!scope || scope.aborted || !live()) return;
			try {
				await openTarget(target);
			} catch (cause) {
				if (!scope.aborted && live() && attempt === navigation.current) setNotice(describeError(cause, "The conversation could not be opened."));
			}
		}
		return /* @__PURE__ */ React.createElement("div", {
			style: stack,
			onSubmit: (event) => event.stopPropagation()
		}, notice || recoveryNotice ? /* @__PURE__ */ React.createElement("p", { role: "status" }, notice || recoveryNotice) : null, error && /* @__PURE__ */ React.createElement("p", {
			role: "alert",
			style: danger
		}, error), /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement(Button, {
			size: "sm",
			onClick: refresh,
			disabled: loading && !error
		}, error ? "Try again" : "Refresh")), loading && !sorted.length && !recovery.length ? /* @__PURE__ */ React.createElement("p", { role: "status" }, "Loading scheduled messages…") : null, !loading && !error && !sorted.length && !recovery.length && /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement("strong", null, "No scheduled messages"), /* @__PURE__ */ React.createElement("p", { style: quiet }, "Use the arrow beside Send to schedule a message.")), sorted.length || recovery.length ? /* @__PURE__ */ React.createElement("ul", {
			role: "list",
			"aria-label": "Scheduled messages",
			style: {
				...stack,
				listStyle: "none",
				padding: 0,
				margin: 0
			}
		}, recovery.map((record) => {
			const move = record.state.startsWith("move-");
			const { openTarget } = record;
			const dismiss = record.state === "move-superseded" || record.state === "write-refused";
			return /* @__PURE__ */ React.createElement("li", {
				className: "ui-card",
				style: card,
				key: record.handle
			}, /* @__PURE__ */ React.createElement("strong", null, recoveryLabels[record.state]), /* @__PURE__ */ React.createElement("p", { style: summary }, record.content || "Attachment"), /* @__PURE__ */ React.createElement("div", { style: actions }, openTarget && /* @__PURE__ */ React.createElement(Button, {
				size: "sm",
				onClick: () => void open(openTarget)
			}, "Open draft"), /* @__PURE__ */ React.createElement(Button, {
				size: "sm",
				disabled: busy,
				onClick: () => void run(void 0, (signal) => dismiss ? queue.dismissRecovery(record.handle) : queue.retryRecovery(record.handle, signal), dismiss ? "Recovery item dismissed." : move ? "Message moved to drafts." : "Scheduling change saved.")
			}, dismiss ? move ? "Dismiss move" : "Dismiss change" : move ? "Retry move" : "Retry change")));
		}), sorted.map((row) => {
			const blocked = busy || pendingMoves.has(row.id);
			const { openTarget } = row;
			return /* @__PURE__ */ React.createElement("li", {
				className: "ui-card",
				style: card,
				key: row.id
			}, /* @__PURE__ */ React.createElement("div", { style: {
				...actions,
				justifyContent: "space-between",
				alignItems: "baseline"
			} }, /* @__PURE__ */ React.createElement("strong", null, row.destinationName, row.thread ? " · Thread" : ""), /* @__PURE__ */ React.createElement("time", {
				dateTime: new Date(row.sendAt).toISOString(),
				style: quiet
			}, scheduledLabel(row.sendAt))), /* @__PURE__ */ React.createElement("p", { style: summary }, row.content || "Attachment"), row.status === "failed" && /* @__PURE__ */ React.createElement("p", { style: danger }, row.error ?? "Delivery failed."), /* @__PURE__ */ React.createElement("div", { style: actions }, row.status === "sent" ? openTarget ? /* @__PURE__ */ React.createElement(Button, {
				size: "sm",
				onClick: () => void open(openTarget)
			}, "Sent") : /* @__PURE__ */ React.createElement("span", null, "Sent") : /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Button, {
				size: "sm",
				"aria-label": "Edit scheduled message",
				disabled: blocked,
				onClick: () => choose(row, "edit")
			}, "Edit"), /* @__PURE__ */ React.createElement(Button, {
				size: "sm",
				disabled: blocked,
				onClick: () => choose(row, "reschedule")
			}, "Change time"), /* @__PURE__ */ React.createElement(Button, {
				size: "sm",
				disabled: blocked,
				onClick: () => choose(row, "move")
			}, "Move to drafts"), /* @__PURE__ */ React.createElement(Button, {
				size: "sm",
				"aria-label": "Cancel scheduled message",
				disabled: blocked,
				onClick: () => choose(row, "cancel")
			}, "Cancel schedule"))));
		})) : null, action?.kind === "edit" && /* @__PURE__ */ React.createElement(EditDialog, {
			key: action.generation,
			queue,
			action,
			current: () => current(action),
			close,
			done: () => saved(action, "Scheduling change saved."),
			onBusy: setPending
		}), action?.kind === "reschedule" && /* @__PURE__ */ React.createElement(TimeDialog, {
			key: action.generation,
			title: "Reschedule message",
			parentSignal: lifetime.current?.signal,
			submitLabel: "Save changes",
			initialTime: action.row.sendAt,
			close,
			commit: async (time, signal) => {
				if (!current(action)) return;
				try {
					await queue.reschedule(refOf(action.row), time, signal);
					if (!signal.aborted) saved(action, "Send time changed.");
				} catch (cause) {
					if (!signal.aborted && current(action)) refresh();
					throw cause;
				}
			}
		}), (action?.kind === "cancel" || action?.kind === "move") && /* @__PURE__ */ React.createElement(Dialog, {
			open: true,
			size: "compact",
			title: action.kind === "move" ? "Move this message to drafts?" : "Cancel this scheduled message?",
			description: action.kind === "move" ? "Buzz cancels the scheduled send before saving a draft on this device." : "This removes the message from the queue.",
			preventClose: busy,
			dismissOnOutsideClick: false,
			onOpenChange: (open) => {
				if (!open) close();
			},
			actions: /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Button, {
				disabled: busy,
				onClick: close
			}, "Keep scheduled"), /* @__PURE__ */ React.createElement(Button, {
				variant: action.kind === "move" ? "prominent" : "destructive",
				loading: busy,
				onClick: () => void run(action, (signal) => action.kind === "move" ? queue.moveToDraft(refOf(action.row), signal) : queue.cancel(refOf(action.row), signal), action.kind === "move" ? "Message moved to drafts." : "Scheduled message cancelled.")
			}, action.kind === "move" ? "Move to drafts" : "Cancel message"))
		}, failure && /* @__PURE__ */ React.createElement("p", {
			role: "alert",
			style: danger
		}, failure)));
	}
	return QueueView;
}
// src/index.tsx
var inject = [
	"react",
	"pages",
	"conversation",
	"relay",
	"navigation"
];
var PLUGIN_ID = "buzz.scheduled-messages";
var PAGE_ID = "scheduled";
var dialogTitle = "Scheduled messages";
function apply(ctx) {
	const { react: React, relay, pages, conversation, navigation } = ctx;
	const owner = new AbortController();
	ctx.effect(() => () => owner.abort());
	const ui = ctx.reflect.get("ui");
	const supported = sharedUi(ui) && typeof conversation.registerSendMenu === "function" && typeof conversation.scheduling === "function";
	const QueueView = supported ? createQueueView(React, ui, owner.signal) : void 0;
	const controls = supported ? createTimeControls(React, ui, owner.signal) : void 0;
	const useLifetime = createUseLifetime(React, owner.signal);
	const keys = /* @__PURE__ */ new WeakMap();
	let nextKey = 0;
	function queueKey(queue) {
		if (!keys.has(queue)) keys.set(queue, ++nextKey);
		return keys.get(queue);
	}
	function selected(snapshot = relay.snapshot()) {
		if (!supported || owner.signal.aborted || snapshot.status !== "ready" || snapshot.cached || !snapshot.viewer || !snapshot.origin) return;
		const queue = conversation.scheduling?.(snapshot.session);
		if (!queue) return;
		return {
			queue,
			scope: {
				viewer: snapshot.viewer,
				communityOrigin: snapshot.origin
			}
		};
	}
	function sameScope(left, right) {
		return left.viewer === right.viewer && left.communityOrigin === right.communityOrigin;
	}
	async function openConversation(queue, target, opened, live = () => !owner.signal.aborted) {
		const selection = selected();
		if (!live() || selection?.queue !== queue || !sameScope(selection.scope, target.scope)) return;
		const result = await navigation.open(target);
		if (!live() || selected()?.queue !== queue) return;
		if (result.status === "opened") opened?.();
		if (result.status === "failed") throw new Error("The conversation could not be opened.");
	}
	const ScheduledPage = ({ navigation: visit }) => {
		const snapshot = React.useSyncExternalStore(relay.subscribe, relay.snapshot);
		const selection = selected(snapshot);
		const target = visit?.target;
		const scope = target && (target.kind === "page" || target.kind === "plugin") ? target.scope : void 0;
		const signal = visit?.signal;
		const queue = React.useSyncExternalStore(React.useCallback((listener) => {
			signal?.addEventListener("abort", listener, { once: true });
			return () => signal?.removeEventListener("abort", listener);
		}, [signal]), () => !signal?.aborted) && selection && scope !== null && (scope === void 0 || sameScope(scope, selection.scope)) ? selection.queue : void 0;
		return /* @__PURE__ */ React.createElement("section", { style: {
			padding: "var(--space-panel-inset)",
			maxWidth: "48rem",
			width: "100%",
			boxSizing: "border-box",
			marginInline: "auto",
			...stack
		} }, /* @__PURE__ */ React.createElement("h1", null, "Scheduled"), queue && QueueView ? /* @__PURE__ */ React.createElement(QueueView, {
			key: `${queueKey(queue)}:${visit?.entryId ?? ""}`,
			queue,
			signal,
			live: () => !visit?.signal.aborted && selected()?.queue === queue,
			openTarget: (target) => openConversation(queue, target, void 0, () => !visit?.signal.aborted)
		}) : /* @__PURE__ */ React.createElement("p", null, !supported ? "Update Buzz to use scheduled messages." : snapshot.status === "ready" && scope !== null ? "This community does not support scheduled messages." : "Connect to a community to see its scheduled messages."));
	};
	pages.register({
		id: PAGE_ID,
		title: "Scheduled",
		primary: true,
		layout: "document",
		component: ScheduledPage
	});
	if (!supported || !QueueView || !controls) return;
	const ActiveQueue = QueueView;
	const { Menu, Dialog } = ui;
	const { TimeDialog } = controls;
	function SendMenu({ queue, canSchedule, schedule }) {
		return queue ? /* @__PURE__ */ React.createElement(ScheduleMenu, {
			key: queueKey(queue),
			queue,
			canSchedule,
			schedule
		}) : null;
	}
	function ScheduleMenu({ queue, canSchedule, schedule }) {
		const [dialog, setDialog] = React.useState();
		const [busy, setBusy] = React.useState(false);
		const [notice, setNotice] = React.useState();
		const [error, setError] = React.useState();
		const pending = React.useRef(false);
		const generation = React.useRef(0);
		const host = React.useRef(null);
		const frame = React.useRef(void 0);
		const lifetime = useLifetime();
		const live = () => lifetime.current?.signal.aborted === false && selected()?.queue === queue;
		React.useLayoutEffect(() => {
			const signal = lifetime.current?.signal;
			const cancel = () => {
				if (frame.current !== void 0) cancelAnimationFrame(frame.current);
			};
			signal?.addEventListener("abort", cancel, { once: true });
			return () => {
				cancel();
				signal?.removeEventListener("abort", cancel);
			};
		}, [lifetime]);
		const disabled = !canSchedule || !schedule || busy;
		function show(kind, attempt = ++generation.current) {
			if (!live()) return;
			if (frame.current !== void 0) cancelAnimationFrame(frame.current);
			frame.current = requestAnimationFrame(() => {
				frame.current = void 0;
				if (!live() || attempt !== generation.current) return;
				host.current?.querySelector("button[aria-haspopup=\"menu\"]")?.focus();
				setDialog(kind);
			});
		}
		async function scheduleAt(time, custom = false) {
			const signal = lifetime.current?.signal;
			if (!signal || !live() || !schedule || pending.current) return;
			const invalid = scheduleError(time);
			if (invalid) throw new Error(invalid);
			pending.current = true;
			setNotice(void 0);
			setError(void 0);
			setBusy(true);
			try {
				const result = await schedule(time);
				if (signal.aborted || !live() || result.status === "inactive") return;
				if (result.status === "blocked") {
					if (custom) throw new Error(result.reason || "Could not schedule this message. Your draft is still here.");
					return;
				}
				setNotice(result.draft === "newer-kept" ? "Message scheduled. Your newer draft was kept." : result.draft === "recovery-needed" ? "Message scheduled. Draft cleanup needs attention." : `Your message will be sent ${scheduledLabel(time)}.`);
			} finally {
				if (!signal.aborted && live()) {
					pending.current = false;
					setBusy(false);
				}
			}
		}
		async function viewScheduled() {
			const attempt = ++generation.current;
			const selection = selected();
			if (!live() || selection?.queue !== queue) return;
			setError(void 0);
			if (!pages.snapshot().some((page) => page.pluginId === PLUGIN_ID && page.id === PAGE_ID)) {
				show("queue", attempt);
				return;
			}
			try {
				const result = await navigation.open({
					version: 1,
					kind: "plugin",
					pluginId: PLUGIN_ID,
					pageId: PAGE_ID,
					scope: selection.scope
				});
				if (!live() || attempt !== generation.current || result.status !== "failed") return;
				if (result.reason === "unavailable" || result.reason === "not-found") show("queue", attempt);
				else setError("Scheduled messages could not be opened.");
			} catch (cause) {
				if (live() && attempt === generation.current) setError(describeError(cause, "Scheduled messages could not be opened."));
			}
		}
		return /* @__PURE__ */ React.createElement("div", {
			ref: host,
			onSubmit: (event) => event.stopPropagation(),
			style: { display: "contents" }
		}, /* @__PURE__ */ React.createElement(Menu, {
			"aria-label": "Schedule message",
			align: "end",
			icon: /* @__PURE__ */ React.createElement("span", { "aria-hidden": "true" }, "▾"),
			items: [
				...schedulePresets().map(({ label, time }) => ({
					label,
					disabled,
					onSelect: () => void scheduleAt(time).catch((cause) => {
						if (live()) setError(describeError(cause, "Could not schedule this message."));
					})
				})),
				{
					label: "Custom time",
					disabled,
					onSelect: () => show("time")
				},
				{
					label: "View scheduled messages",
					onSelect: () => void viewScheduled()
				}
			]
		}), notice && /* @__PURE__ */ React.createElement("p", {
			role: "status",
			style: {
				position: "absolute",
				insetInlineEnd: 0,
				insetBlockEnd: "100%",
				padding: "var(--space-2)",
				background: "var(--surface-popover)",
				margin: 0
			}
		}, notice), error && /* @__PURE__ */ React.createElement("p", {
			role: "alert",
			style: {
				position: "absolute",
				insetInlineEnd: 0,
				insetBlockEnd: "100%",
				padding: "var(--space-2)",
				color: "var(--text-danger)",
				background: "var(--surface-popover)",
				margin: 0
			}
		}, error), dialog === "time" && /* @__PURE__ */ React.createElement(TimeDialog, {
			title: "Schedule message",
			submitLabel: "Schedule message",
			initialTime: nextQuarterHour(),
			parentSignal: lifetime.current?.signal,
			close: () => setDialog(void 0),
			commit: (time) => scheduleAt(time, true)
		}), dialog === "queue" && /* @__PURE__ */ React.createElement(Dialog, {
			open: true,
			title: dialogTitle,
			dismissOnOutsideClick: false,
			onOpenChange: (open) => {
				if (!open) setDialog(void 0);
			}
		}, /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement(ActiveQueue, {
			queue,
			live,
			openTarget: (target) => openConversation(queue, target, () => setDialog(void 0), live)
		}))));
	}
	conversation.registerSendMenu?.({
		id: "schedule",
		component: SendMenu
	});
}
export { apply, inject };
