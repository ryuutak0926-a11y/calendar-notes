import { App, Component, Notice, moment, requestUrl } from "obsidian";
import type CalendarNotesPlugin from "../main";
import { buildOccurrences } from "../views/renderers/shared";
import { WEEKDAY_LABELS_JA } from "../constants";
import type { OccurrenceInstance } from "../data/types";

/** ntfy accepts scheduled delivery between 10 seconds and 3 days ahead. */
const MIN_DELAY_SEC = 15;
const MAX_DELAY_SEC = 3 * 24 * 60 * 60 - 120;
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
const CHANGE_DEBOUNCE_MS = 10 * 1000;
const REQUEST_SPACING_MS = 250;

export interface ScheduledReminder {
	/** Unix seconds the push is due. */
	fireAt: number;
	/** Hash of what was sent; a change means the scheduled message must be replaced. */
	sig: string;
}

export interface ReminderState {
	server: string;
	topic: string;
	items: Record<string, ScheduledReminder>;
}

export const EMPTY_REMINDER_STATE: ReminderState = { server: "", topic: "", items: {} };

interface DesiredReminder {
	seqId: string;
	fireAt: number;
	title: string;
	message: string;
	sig: string;
}

function hashParts(input: string): string {
	let a = 5381;
	let b = 0;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		a = (a * 33) ^ c;
		b = (Math.imul(b, 31) + c) | 0;
	}
	return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

export function generateTopic(): string {
	const bytes = new Uint8Array(12);
	crypto.getRandomValues(bytes);
	return "calendar-notes-" + Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Pre-schedules ntfy push notifications (ntfy's server-side delayed delivery) for the next ~3 days of
 * events. Delivery is done by the ntfy server, so notifications arrive on the phone even while Obsidian
 * is closed. Each reminder has a deterministic sequence id (note path + date), so re-sending replaces
 * the scheduled message and DELETE cancels it.
 */
export class ReminderScheduler extends Component {
	private running = false;
	private again = false;
	private debounceTimer: number | null = null;

	constructor(private app: App, private plugin: CalendarNotesPlugin) {
		super();
	}

	onload(): void {
		this.register(this.plugin.eventStore.onChange(() => this.scheduleSync()));
		this.app.workspace.onLayoutReady(() => {
			window.setTimeout(() => void this.sync(), 5000);
		});
		this.registerInterval(window.setInterval(() => void this.sync(), SYNC_INTERVAL_MS));
	}

	onunload(): void {
		if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
	}

	private scheduleSync(): void {
		if (!this.plugin.settings.remindersEnabled) return;
		if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
		this.debounceTimer = window.setTimeout(() => {
			this.debounceTimer = null;
			void this.sync();
		}, CHANGE_DEBOUNCE_MS);
	}

	private get server(): string {
		return (this.plugin.settings.ntfyServer || "https://ntfy.sh").trim().replace(/\/+$/, "");
	}

	private get topic(): string {
		return this.plugin.settings.ntfyTopic.trim();
	}

	/** Reconcile ntfy's scheduled messages with the calendar. Safe to call often; only diffs are sent. */
	async sync(opts: { notify?: boolean } = {}): Promise<void> {
		if (this.running) {
			this.again = true;
			return;
		}
		this.running = true;
		try {
			await this.doSync(opts.notify ?? false);
		} catch (err) {
			console.warn("[calendar-notes] reminder sync failed", err);
			if (opts.notify) new Notice("通知の同期に失敗しました。コンソールを確認してください");
		} finally {
			this.running = false;
			if (this.again) {
				this.again = false;
				this.scheduleSync();
			}
		}
	}

	private async doSync(notify: boolean): Promise<void> {
		const settings = this.plugin.settings;

		// Server/topic changed, or reminders turned off: cancel whatever is still scheduled on the old target.
		const old = settings.reminderState;
		const targetChanged = old.topic !== "" && (old.topic !== this.topic || old.server !== this.server);
		if (!settings.remindersEnabled || !this.topic || targetChanged) {
			await this.cancelAll();
			if (!settings.remindersEnabled || !this.topic) {
				if (notify) new Notice("プッシュ通知が無効、またはトピックが未設定です");
				return;
			}
		}

		const state = settings.reminderState; // re-read: cancelAll() replaces the object
		const desired = this.computeDesired();
		const nowSec = Math.floor(Date.now() / 1000);
		state.server = this.server;
		state.topic = this.topic;

		let sent = 0;
		let cancelled = 0;
		let failed = false;

		for (const [seqId, item] of Object.entries(state.items)) {
			if (desired.has(seqId)) continue;
			if (item.fireAt > nowSec) {
				const ok = await this.cancel(state.server, state.topic, seqId);
				if (!ok) {
					failed = true;
					continue;
				}
				cancelled++;
			}
			delete state.items[seqId];
		}

		for (const want of desired.values()) {
			if (state.items[want.seqId]?.sig === want.sig) continue;
			const ok = await this.schedule(want);
			if (!ok) {
				failed = true;
				break; // likely rate-limited or offline; the next sync retries the rest
			}
			state.items[want.seqId] = { fireAt: want.fireAt, sig: want.sig };
			sent++;
			await new Promise((resolve) => window.setTimeout(resolve, REQUEST_SPACING_MS));
		}

		// Drop entries whose time has passed so the state doesn't grow forever.
		for (const [seqId, item] of Object.entries(state.items)) {
			if (item.fireAt <= nowSec && !desired.has(seqId)) delete state.items[seqId];
		}

		await this.plugin.saveSettings();
		if (notify) {
			new Notice(
				failed
					? `通知の同期が一部失敗しました(予約 ${sent} 件 / 取消 ${cancelled} 件)`
					: `通知を同期しました(予約 ${sent} 件 / 取消 ${cancelled} 件 / 予約中 ${Object.keys(state.items).length} 件)`
			);
		}
	}

	/** Cancels every scheduled message recorded in state (against the target it was sent to) and clears it. */
	async cancelAll(): Promise<void> {
		const state = this.plugin.settings.reminderState;
		const nowSec = Math.floor(Date.now() / 1000);
		if (state.topic) {
			for (const [seqId, item] of Object.entries(state.items)) {
				if (item.fireAt > nowSec) await this.cancel(state.server, state.topic, seqId);
			}
		}
		this.plugin.settings.reminderState = { server: "", topic: "", items: {} };
		await this.plugin.saveSettings();
	}

	async sendTest(): Promise<boolean> {
		if (!this.topic) {
			new Notice("トピックが未設定です");
			return false;
		}
		const ok = await this.post({ topic: this.topic, title: "Calendar Notes", message: "テスト通知です" });
		new Notice(ok ? "テスト通知を送信しました" : "テスト通知の送信に失敗しました");
		return ok;
	}

	private computeDesired(): Map<string, DesiredReminder> {
		const { settings } = this.plugin;
		const out = new Map<string, DesiredReminder>();
		const nowSec = Math.floor(Date.now() / 1000);

		const rangeStart = moment().startOf("day");
		const rangeEnd = moment().add(4, "days").startOf("day");
		const occurrences = buildOccurrences(this.plugin.eventStore.getAllEvents(), rangeStart, rangeEnd);

		for (const occ of occurrences) {
			const { event } = occ;
			if (event.remind === "off") continue;
			if (event.kind === "task" && event.completed.type === "complete") continue;
			// Multi-day events notify once, on their first day. Recurring events notify on every occurrence.
			if (!occ.isRecurring && occ.occurrenceDate !== event.date) continue;

			const timed = !event.allDay && event.startTime !== null;
			const lead = event.remind ?? (timed ? settings.reminderLeadMinutes : 0);
			const base = timed
				? moment(`${occ.occurrenceDate} ${event.startTime}`, "YYYY-MM-DD H:mm")
				: moment(`${occ.occurrenceDate} ${settings.allDayReminderTime}`, "YYYY-MM-DD H:mm");
			if (!base.isValid()) continue;

			const fireAt = base.subtract(lead, "minutes").unix();
			const delay = fireAt - nowSec;
			if (delay < MIN_DELAY_SEC || delay > MAX_DELAY_SEC) continue;

			const kindLabel = event.kind === "task" ? "タスク" : "予定";
			let message: string;
			if (timed) message = lead > 0 ? `${event.startTime} 開始(${lead}分前)` : `${event.startTime} 開始`;
			else if (lead > 0) message = `${kindLabel}(終日): ${moment(occ.occurrenceDate, "YYYY-MM-DD").format("M/D")}`;
			else message = `今日の${kindLabel}`;

			const seqId = `cn-${hashParts(`${event.filePath}|${occ.occurrenceDate}`)}`;
			out.set(seqId, { seqId, fireAt, title: event.title, message, sig: hashParts(`${fireAt}|${event.title}|${message}`) });
		}

		if (settings.dailyDigestEnabled) this.addDigests(out, occurrences, nowSec);
		return out;
	}

	/** One summary push per day (all-day + timed) at the configured morning time, only for days that have entries. */
	private addDigests(out: Map<string, DesiredReminder>, occurrences: OccurrenceInstance[], nowSec: number): void {
		const { settings } = this.plugin;
		const byDate = new Map<string, OccurrenceInstance[]>();
		for (const occ of occurrences) {
			const { event } = occ;
			if (event.remind === "off") continue;
			if (event.kind === "task" && event.completed.type === "complete") continue;
			const bucket = byDate.get(occ.occurrenceDate);
			if (bucket) bucket.push(occ);
			else byDate.set(occ.occurrenceDate, [occ]);
		}

		const todayKey = moment().format("YYYY-MM-DD");
		for (const [date, occs] of byDate) {
			const fire = moment(`${date} ${settings.dailyDigestTime}`, "YYYY-MM-DD H:mm");
			if (!fire.isValid()) continue;
			const fireAt = fire.unix();
			const delay = fireAt - nowSec;
			if (delay < MIN_DELAY_SEC || delay > MAX_DELAY_SEC) continue;

			const sorted = [...occs].sort((a, b) => {
				const at = !a.event.allDay && a.event.startTime ? a.event.startTime : "";
				const bt = !b.event.allDay && b.event.startTime ? b.event.startTime : "";
				if (!at !== !bt) return at ? 1 : -1; // all-day first
				return at.localeCompare(bt);
			});
			const MAX_LINES = 30;
			const lines = sorted.slice(0, MAX_LINES).map((occ) => {
				const { event } = occ;
				const timed = !event.allDay && event.startTime;
				const when = timed ? `${event.startTime}${event.endTime ? `-${event.endTime}` : ""}` : "終日";
				return `${event.kind === "task" ? "☐ " : ""}${when} ${event.title}`;
			});
			if (sorted.length > MAX_LINES) lines.push(`ほか ${sorted.length - MAX_LINES} 件`);

			const day = moment(date, "YYYY-MM-DD");
			const label = date === todayKey ? "今日" : `${day.format("M/D")}(${WEEKDAY_LABELS_JA[day.day()]})`;
			const title = `${label}の予定 ${sorted.length}件`;
			const message = lines.join("\n");
			const seqId = `cn-digest-${date}`;
			out.set(seqId, { seqId, fireAt, title, message, sig: hashParts(`${fireAt}|${title}|${message}`) });
		}
	}

	private async schedule(want: DesiredReminder): Promise<boolean> {
		return this.post({
			topic: this.topic,
			title: want.title,
			message: want.message,
			delay: String(want.fireAt),
			sequence_id: want.seqId,
			tags: ["calendar"],
		});
	}

	private async post(body: Record<string, unknown>): Promise<boolean> {
		try {
			const res = await requestUrl({
				url: `${this.server}/`,
				method: "POST",
				contentType: "application/json",
				body: JSON.stringify(body),
				throw: false,
			});
			if (res.status >= 200 && res.status < 300) return true;
			console.warn(`[calendar-notes] ntfy publish failed: HTTP ${res.status}`);
			return false;
		} catch (err) {
			console.warn("[calendar-notes] ntfy publish error", err);
			return false;
		}
	}

	private async cancel(server: string, topic: string, seqId: string): Promise<boolean> {
		try {
			const res = await requestUrl({
				url: `${server}/${encodeURIComponent(topic)}/${encodeURIComponent(seqId)}`,
				method: "DELETE",
				throw: false,
			});
			return (res.status >= 200 && res.status < 300) || res.status === 404;
		} catch (err) {
			console.warn("[calendar-notes] ntfy cancel error", err);
			return false;
		}
	}
}
