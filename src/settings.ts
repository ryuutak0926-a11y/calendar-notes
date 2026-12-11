import { App, Notice, PluginSettingTab, Setting, normalizePath } from "obsidian";
import type CalendarNotesPlugin from "./main";
import { DEFAULT_COLOR_PALETTE, DEFAULT_TIME_GRID_INTERVAL } from "./constants";
import type { CategoryKind } from "./data/types";
import { colorForKey } from "./utils/colorHash";
import { EMPTY_REMINDER_STATE, generateTopic, type ReminderState } from "./reminders/ReminderScheduler";

export interface CalendarCategory {
	id: string;
	name: string;
	/** vault-relative, normalizePath()'d */
	folder: string;
	kind: CategoryKind;
	/** null = auto-color via colorForKey(id, colorPalette) */
	color: string | null;
}

export interface CalendarPluginSettings {
	categories: CalendarCategory[];
	/** 0 = Sunday, 1 = Monday */
	firstDayOfWeek: 0 | 1;
	showHolidays: boolean;
	colorPalette: string[];
	/** Minute granularity for the Week/Day timeline grid and slot-click snapping. */
	timeGridInterval: 15 | 30;
	/** Push reminders via ntfy scheduled delivery (works while Obsidian is closed). */
	remindersEnabled: boolean;
	ntfyServer: string;
	/** Acts as the shared secret on a public ntfy server — keep it unguessable. */
	ntfyTopic: string;
	/** Default minutes before a timed event/task. */
	reminderLeadMinutes: number;
	/** "HH:mm" at which all-day events/tasks notify. */
	allDayReminderTime: string;
	/** Bookkeeping of what is currently scheduled on the ntfy server (not a user setting). */
	reminderState: ReminderState;
	/** Morning summary push listing the day's events (all-day and timed). */
	dailyDigestEnabled: boolean;
	/** "HH:mm" at which the daily summary is sent. */
	dailyDigestTime: string;
}

export const DEFAULT_SETTINGS: CalendarPluginSettings = {
	categories: [],
	firstDayOfWeek: 0,
	showHolidays: true,
	colorPalette: [...DEFAULT_COLOR_PALETTE],
	timeGridInterval: DEFAULT_TIME_GRID_INTERVAL,
	remindersEnabled: false,
	ntfyServer: "https://ntfy.sh",
	ntfyTopic: "",
	reminderLeadMinutes: 10,
	allDayReminderTime: "09:00",
	reminderState: { ...EMPTY_REMINDER_STATE, items: {} },
	dailyDigestEnabled: true,
	dailyDigestTime: "08:00",
};

function generateCategoryId(): string {
	return `cat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export class CalendarSettingTab extends PluginSettingTab {
	plugin: CalendarNotesPlugin;

	constructor(app: App, plugin: CalendarNotesPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("First day of week")
			.setDesc("Which day starts each week in the calendar grid.")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("0", "Sunday")
					.addOption("1", "Monday")
					.setValue(String(this.plugin.settings.firstDayOfWeek))
					.onChange(async (value) => {
						this.plugin.settings.firstDayOfWeek = (value === "1" ? 1 : 0) as 0 | 1;
						await this.plugin.saveSettings();
						this.plugin.refreshCalendarViews();
					})
			);

		new Setting(containerEl)
			.setName("Show Japanese holidays")
			.setDesc("Overlay national holidays computed for the displayed year.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.showHolidays).onChange(async (value) => {
					this.plugin.settings.showHolidays = value;
					await this.plugin.saveSettings();
					this.plugin.refreshCalendarViews();
				})
			);

		new Setting(containerEl)
			.setName("Time grid interval")
			.setDesc("Minute granularity for the Week/Day timeline and slot-click snapping.")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("15", "15 minutes")
					.addOption("30", "30 minutes")
					.setValue(String(this.plugin.settings.timeGridInterval))
					.onChange(async (value) => {
						this.plugin.settings.timeGridInterval = (value === "15" ? 15 : 30) as 15 | 30;
						await this.plugin.saveSettings();
						this.plugin.refreshCalendarViews();
					})
			);

		this.renderReminderSettings(containerEl);

		containerEl.createEl("h3", { text: "Categories" });
		containerEl.createEl("p", {
			text: "Each category maps one vault folder to a calendar source: schedule notes are date-fixed and passive, task notes need active work and may have an unset date. Notes in a folder with no matching category are ignored.",
			cls: "setting-item-description",
		});

		const categoriesEl = containerEl.createDiv();
		this.renderCategories(categoriesEl);

		new Setting(containerEl).addButton((button) =>
			button.setButtonText("Add category").onClick(async () => {
				this.plugin.settings.categories.push({
					id: generateCategoryId(),
					name: "New category",
					folder: "",
					kind: "schedule",
					color: null,
				});
				await this.plugin.saveSettings();
				this.renderCategories(categoriesEl);
				await this.plugin.rebuildEventIndex();
				this.plugin.refreshCalendarViews();
			})
		);
	}

	private renderReminderSettings(containerEl: HTMLElement): void {
		const settings = this.plugin.settings;
		containerEl.createEl("h3", { text: "プッシュ通知 (ntfy)" });
		containerEl.createEl("p", {
			text: "スマホの ntfy アプリでこのトピックを購読すると、Obsidian を閉じていても予定の開始前に通知が届きます。予約は直近3日分で、Obsidian を開いたとき・予定の変更時・30分ごとに更新されます。予定のタイトルと時刻が ntfy のサーバーに送信されます。",
			cls: "setting-item-description",
		});

		new Setting(containerEl).setName("プッシュ通知を有効にする").addToggle((toggle) =>
			toggle.setValue(settings.remindersEnabled).onChange(async (value) => {
				settings.remindersEnabled = value;
				if (value && !settings.ntfyTopic) settings.ntfyTopic = generateTopic();
				await this.plugin.saveSettings();
				await this.plugin.reminders.sync();
				this.display();
			})
		);
		if (!settings.remindersEnabled) return;

		new Setting(containerEl)
			.setName("トピック名")
			.setDesc("ntfy アプリで購読する名前。公開サーバーではこの名前が秘密の代わりなので、推測されにくいものを使ってください。")
			.addText((text) =>
				text.setValue(settings.ntfyTopic).onChange(async (value) => {
					settings.ntfyTopic = value.trim();
					await this.plugin.saveSettings();
				})
			)
			.addExtraButton((button) =>
				button
					.setIcon("refresh-cw")
					.setTooltip("ランダムなトピック名を再生成")
					.onClick(async () => {
						settings.ntfyTopic = generateTopic();
						await this.plugin.saveSettings();
						this.display();
					})
			);

		new Setting(containerEl)
			.setName("ntfy サーバー URL")
			.setDesc("自前サーバーを使う場合に変更。")
			.addText((text) =>
				text.setValue(settings.ntfyServer).onChange(async (value) => {
					settings.ntfyServer = value.trim() || "https://ntfy.sh";
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("通知のタイミング(分前)")
			.setDesc("時刻付きの予定・タスクの既定値。ノートの frontmatter `remind: 30` で個別指定、`remind: false` で無効化。")
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = "0";
				text.setValue(String(settings.reminderLeadMinutes)).onChange(async (value) => {
					const n = parseInt(value, 10);
					if (Number.isFinite(n) && n >= 0) {
						settings.reminderLeadMinutes = n;
						await this.plugin.saveSettings();
					}
				});
			});

		new Setting(containerEl)
			.setName("終日の通知時刻")
			.setDesc("終日の予定・タスクを当日に通知する時刻。")
			.addText((text) => {
				text.inputEl.type = "time";
				text.setValue(settings.allDayReminderTime).onChange(async (value) => {
					if (/^\d{1,2}:\d{2}$/.test(value)) {
						settings.allDayReminderTime = value;
						await this.plugin.saveSettings();
					}
				});
			});

		new Setting(containerEl)
			.setName("毎朝の予定まとめ通知")
			.setDesc("その日に予定・タスクがある日だけ、終日・時刻付きをまとめて1通で通知します。")
			.addToggle((toggle) =>
				toggle.setValue(settings.dailyDigestEnabled).onChange(async (value) => {
					settings.dailyDigestEnabled = value;
					await this.plugin.saveSettings();
					await this.plugin.reminders.sync();
				})
			)
			.addText((text) => {
				text.inputEl.type = "time";
				text.setValue(settings.dailyDigestTime).onChange(async (value) => {
					if (/^\d{1,2}:\d{2}$/.test(value)) {
						settings.dailyDigestTime = value;
						await this.plugin.saveSettings();
					}
				});
			});

		new Setting(containerEl)
			.setName("確認")
			.setDesc("設定の変更後は「今すぐ同期」で予約を更新します。")
			.addButton((button) => button.setButtonText("テスト通知を送信").onClick(() => void this.plugin.reminders.sendTest()))
			.addButton((button) =>
				button.setButtonText("今すぐ同期").onClick(async () => {
					await this.plugin.saveSettings();
					await this.plugin.reminders.sync({ notify: true });
				})
			);
	}

	private renderCategories(container: HTMLElement): void {
		container.empty();
		const { categories } = this.plugin.settings;

		const folderCounts = new Map<string, number>();
		for (const category of categories) {
			const normalized = normalizePath(category.folder || "");
			folderCounts.set(normalized, (folderCounts.get(normalized) ?? 0) + 1);
		}

		for (const category of categories) {
			const setting = new Setting(container);
			setting.settingEl.addClass("calendar-notes-category-row");

			const commit = async (): Promise<void> => {
				await this.plugin.saveSettings();
				await this.plugin.rebuildEventIndex();
				this.plugin.refreshCalendarViews();
			};

			setting.addText((text) =>
				text
					.setPlaceholder("Name")
					.setValue(category.name)
					.onChange(async (value) => {
						category.name = value;
						await commit();
					})
			);

			setting.addText((text) =>
				text
					.setPlaceholder("Folder path")
					.setValue(category.folder)
					.onChange(async (value) => {
						category.folder = normalizePath(value.trim());
						const normalized = category.folder;
						const count = categories.filter((c) => normalizePath(c.folder || "") === normalized).length;
						if (normalized && count > 1) {
							new Notice(`複数のカテゴリが同じフォルダ "${normalized}" を指しています`);
						}
						await commit();
					})
			);

			setting.addDropdown((dropdown) =>
				dropdown
					.addOption("schedule", "Schedule")
					.addOption("task", "Task")
					.setValue(category.kind)
					.onChange(async (value) => {
						category.kind = value === "task" ? "task" : "schedule";
						await commit();
					})
			);

			setting.addColorPicker((picker) =>
				picker
					.setValue(category.color ?? colorForKey(category.id, this.plugin.settings.colorPalette))
					.onChange(async (value) => {
						category.color = value;
						await commit();
					})
			);

			setting.addExtraButton((button) =>
				button
					.setIcon("rotate-ccw")
					.setTooltip("自動色にリセット")
					.onClick(async () => {
						category.color = null;
						await commit();
						this.renderCategories(container);
					})
			);

			setting.addExtraButton((button) =>
				button
					.setIcon("trash")
					.setTooltip("カテゴリを削除")
					.onClick(async () => {
						const index = categories.indexOf(category);
						if (index >= 0) categories.splice(index, 1);
						await commit();
						this.renderCategories(container);
					})
			);
		}

		if (categories.length === 0) {
			container.createEl("p", {
				text: "カテゴリが未設定です。追加するまで予定・タスクの作成/表示はできません。",
				cls: "setting-item-description",
			});
		}
	}
}
