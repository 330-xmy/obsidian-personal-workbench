const { Component, ItemView, MarkdownRenderer, Modal, Notice, SuggestModal, Platform, Plugin, PluginSettingTab, Setting, getAllTags, parseYaml, setIcon, stringifyYaml, requestUrl } = require("obsidian");

const VIEW = "personal-workbench-next";
const libraryLabel = name => ({ "生活资料": "资料库", "软件配置": "软件手册" })[name] || name;
const LIFE_SKILLS = "生活资料/生活技能";
const HOME_MAINTENANCE = LIFE_SKILLS + "/家庭维护";
const LEGACY_HOME_MAINTENANCE = "生活资料/家庭维护";
const sectionLabels = { task: "待办清单", reference: "手工参考", inbox: "暂存", event: "日程" };

function dayKey(date = new Date()) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, "0")).join("-");
}

function occurs(record, date) {
  if (!record.plan || record.plan > date) return false;
  if (record.plan === date || record.repeat === "daily") return true;
  if (record.repeat === "weekly") {
    return new Date(record.plan + "T12:00:00").getDay() === new Date(date + "T12:00:00").getDay();
  }
  if (record.repeat === "monthly") return record.plan.slice(-2) === date.slice(-2);
  return record.repeat === "yearly" && record.plan.slice(5) === date.slice(5);
}

function isScheduleRecord(record) {
  return record.kind === "event" || (record.kind === "task" && !record.completed && Boolean(record.plan));
}

function allSchedules(records) {
  return records.filter(isScheduleRecord).sort((a, b) =>
    (a.plan || "9999").localeCompare(b.plan || "9999") ||
    a.time.localeCompare(b.time) || a.title.localeCompare(b.title, "zh-CN"));
}

function resolveCaptureSchedule(schedule, today = dayKey()) {
  if (schedule.plan || (schedule.kind !== "event" && !(schedule.kind === "task" && schedule.time))) return schedule;
  return { ...schedule, plan: today };
}

function monthDays(month) {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const offset = (new Date(year, monthIndex, 1).getDay() + 6) % 7;
  const count = new Date(year, monthIndex + 1, 0).getDate();
  return { offset, dates: Array.from({ length: count }, (_, i) => dayKey(new Date(year, monthIndex, i + 1))) };
}

function applySchedule(data, { kind, plan, due, time }) {
  const set = (key, value) => {
    if (value) data[key] = value;
    else delete data[key];
  };
  if (kind !== "task" && kind !== "event") return;
  if (kind === "event" && !plan) throw new Error("请选择日程日期");
  if (time && !plan) throw new Error("填写时间前请先选择计划日期");
  set("scheduled_date", plan);
  set("scheduled_time", time);
  if (kind === "task") set("due_date", due);
  if (kind === "event") {
    data.all_day = !time;
    if (!time) delete data.scheduled_end;
  } else if (Object.hasOwn(data, "all_day")) {
    data.all_day = !time;
  }
  if (Object.hasOwn(data, "scheduled")) set("scheduled", plan && (time ? plan + "T" + time : plan));
  if (kind === "task" && Object.hasOwn(data, "due")) set("due", due);
}

function createSwitch(parent, label) {
  const button = parent.createEl("button", { cls: "pwn-switch", attr: {
    type: "button", role: "switch", "aria-label": label, "aria-checked": "false",
  } });
  const text = button.createSpan({ text: label });
  button.createSpan({ cls: "pwn-switch-track", attr: { "aria-hidden": "true" } });
  return { button, text, set(checked) { button.setAttribute("aria-checked", String(checked)); } };
}

function scheduleFields(parent, defaults = {}) {
  const fields = parent.createDiv({ cls: "pwn-fields" });
  const add = (label, type, value) => {
    const input = fields.createEl("label", { text: label }).createEl("input", { attr: { type } });
    input.value = value ?? "";
    return input;
  };
  const plan = add("计划日期", "date", defaults.plan);
  const due = add("截止日期", "date", defaults.due);
  const time = add("时间", "time", defaults.time);
  return {
    controls: [plan, due, time],
    show(kind) {
      plan.parentElement.hidden = time.parentElement.hidden = kind !== "task" && kind !== "event";
      due.parentElement.hidden = kind !== "task";
    },
    read(kind) {
      return { kind, plan: plan.parentElement.hidden ? "" : plan.value,
        due: due.parentElement.hidden ? "" : due.value, time: time.parentElement.hidden ? "" : time.value };
    },
  };
}

function localTimestamp(date = new Date()) {
  const clock = [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, "0")).join(":");
  return dayKey(date) + "T" + clock;
}

function timelineFallback(file, yaml) {
  const data = yaml ? parseYaml(yaml) || {} : {};
  const namedDate = /(?:^|[^\d])(\d{4}-\d{2}-\d{2})(?:[^\d]|$)/.exec(file?.basename || "")?.[1];
  for (const value of [data.source_date, data.date, namedDate, data.created, data.updated, file?.stat?.ctime, file?.stat?.mtime]) {
    if (!value) continue;
    const text = String(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    const timestamp = new Date(value);
    if (Number.isFinite(timestamp.getTime())) return localTimestamp(timestamp);
  }
  return "";
}

function timelineStamp(raw, fallback = "") {
  const explicitDate = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0];
  const date = explicitDate || fallback.slice(0, 10);
  if (!date) return { when: "", timeLabel: "", writeWhen: "" };
  const explicitTime = /(?:^|[ T])([01]\d|2[0-3]):([0-5]\d)(?:$|:)/.exec(raw);
  const clock = explicitTime?.[0].trim().replace(/^T/, "").slice(0, 5)
    || (!explicitDate ? fallback.slice(11, 16) : "");
  const timeLabel = date + (clock ? " " + clock : "");
  return { when: date + "T" + (clock || "00:00"), timeLabel,
    writeWhen: date + "T" + (clock || (fallback.startsWith(date + "T") ? fallback.slice(11, 16) : "00:00")) };
}

function requireConflictFreeNote(markdown) {
  const start = /^(?:<{7,})(?:[ \t]+[^\r\n]*)?[ \t]*\r?$/m;
  const end = /^(?:>{7,})(?:[ \t]+[^\r\n]*)?[ \t]*\r?$/m;
  if (start.test(markdown) && end.test(markdown)) {
    throw new Error("原笔记有同步冲突，未写入。请在原笔记中解决冲突后再保存");
  }
}

function formatTimelineStamp(value) {
  return timelineStamp(value, localTimestamp()).writeWhen.replace("T", " ");
}

function projectTimeline(body, fallback = "") {
  const pattern = /^(?:([ 	]*)(\x60{3,}|~{3,})[^\r\n]*|##[ \t]+(?:记录时间轴|制作时间轴)[ \t]*|<!-- workbench-progress (\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}) -->|###[ \t]+(?:(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?|\d{2}:\d{2})|(时间未记|日期未记|未标日期|未记时间|未记录日期))|#{1,2}[ \t]+\S[^\r\n]*)[ \t]*\r?(?:\n|$)/gm;
  const entries = [];
  let active = false, current, anchor = fallback, knownAnchor = "", fence = "";
  const finish = end => {
    if (!current) return;
    const text = body.slice(current.start + current.headerLength, end).trim();
    if (text) entries.push({ ...current, end, body: text });
    current = undefined;
  };
  let undatedStart = -1;
  const finishUndated = end => {
    if (undatedStart < 0) return;
    const prefix = /^(?:[ \t]*\r?\n)*/.exec(body.slice(undatedStart, end))[0].length;
    const start = undatedStart + prefix;
    const text = body.slice(start, end).trim();
    if (text) entries.push({ ...timelineStamp("", anchor), start, end, body: text, headerLength: 0, needsTimestamp: true });
    undatedStart = -1;
  };
  for (const match of body.matchAll(pattern)) {
    const [line, , boundary, legacy, timestamp, undated] = match;
    if (boundary) {
      if (!fence) fence = boundary;
      else if (boundary[0] === fence[0] && boundary.length >= fence.length) fence = "";
      continue;
    }
    if (fence) continue;
    const start = match.index, next = start + line.length;
    const timeline = /^##[ \t]+(?:记录时间轴|制作时间轴)[ \t]*\r?\n?$/.test(line);
    if (!timeline && !(legacy || timestamp || undated) && current) continue;
    if (timeline || !(legacy || timestamp || undated)) {
      finish(start);
      finishUndated(start);
      active = timeline;
      if (active) undatedStart = next;
      continue;
    }
    if ((undated || (timestamp && timestamp.length === 5)) && !active && !current && !/^\d{4}-\d{2}-\d{2}/.test(anchor)) continue;
    if (current?.legacy && timestamp && current.start + current.headerLength === start && timestamp.slice(0, 10) === current.when.slice(0, 10)) {
      current.headerLength += line.length;
      continue;
    }
    finish(start);
    finishUndated(start);
    const raw = legacy || timestamp || "";
    const sourceDate = /(?:^|\n)[ \t]*(?:来源日期|记录日期|日期)[：:][ \t]*(\d{4}-\d{2}-\d{2})(?=\s|$)/.exec(body.slice(next, body.indexOf("\n", next) < 0 ? body.length : body.indexOf("\n", next)))?.[1];
    const stamp = timelineStamp(raw, sourceDate || anchor);
    const explicitDay = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0];
    if (explicitDay) anchor = knownAnchor = explicitDay;
    const recordedDay = explicitDay || sourceDate || (/^\d{2}:\d{2}$/.test(raw) ? knownAnchor : "");
    current = { ...stamp, start, headerLength: line.length, legacy: !!legacy, recordedDay,
      needsTimestamp: !!legacy || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(raw) };
  }
  finish(body.length);
  finishUndated(body.length);
  return entries.sort((a, b) => a.when.localeCompare(b.when));
}

function badgeLabel(value) {
  return String(value).replace(/^备忘资料[（(].*[）)]$/, "备忘资料").replace(/^#/, "");
}

const activeChoiceMenus = new WeakMap();

function useReaderClose(dialog, close) {
  const tools = close.parentNode;
  const modal = dialog.modalEl;
  const nativeClose = ".modal-close-button, .modal-close";
  let observer, scope;
  const clean = () => {
    if (close.parentNode !== tools) tools.append(close);
    for (const duplicate of modal.querySelectorAll(".pwn-reader-close, .pwn-mobile-close-bar")) {
      if (duplicate !== close) duplicate.remove();
    }
    const nativeButtons = new Set([dialog.closeButtonEl, ...scope.querySelectorAll(nativeClose)]);
    for (const button of nativeButtons) {
      if (button !== close && button?.parentNode) button.remove();
    }
  };
  const prepare = () => {
    scope = modal.closest(".modal-container") || dialog.containerEl || modal;
    scope.classList.add("pwn-reader-custom-close");
    clean();
  };
  prepare();
  const onOpen = dialog.onOpen;
  dialog.onOpen = function (...args) {
    const result = onOpen?.apply(this, args);
    prepare();
    observer?.disconnect();
    observer = new modal.ownerDocument.defaultView.MutationObserver(() => {
      if (!modal.isConnected) { observer.disconnect(); return; }
      clean();
    });
    observer.observe(scope, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["class"],
    });
    if (scope.parentElement) observer.observe(scope.parentElement, { childList: true });
    return result;
  };
  const closeDialog = dialog.close;
  dialog.close = function (...args) {
    observer?.disconnect();
    return closeDialog.apply(this, args);
  };
}

function choiceIcon({ value, text }) {
  const icons = {
    outline: "list-tree", original: "file-text", edit: "pencil-line", delete: "trash-2", move: "folder-input", merge: "git-merge", pin: "pin", archive: "circle-check",
    video: "video", making: "hammer", recent: "clock", oldest: "history", title: "workbench-title-sort",
    category: "folders", manual: "list-ordered", new: "folder-plus", all: "list",
    点子: "lightbulb", 制作中: "clapperboard", 已完成: "circle-check", 已发布: "send",
  };
  return text === "取消置顶" ? "pin-off" : Object.hasOwn(icons, value) ? icons[value] : "tag";
}

function renderChoiceIcon(container, option) {
  if (option.emoji) {
    container.textContent = option.emoji;
    return;
  }
  const name = option.icon || choiceIcon(option);
  if (name !== "workbench-title-sort") {
    setIcon(container, name);
    if (container.querySelector("svg")) return;
  }
  const namespace = "http://www.w3.org/2000/svg";
  const doc = container.ownerDocument;
  const svg = doc.createElementNS(namespace, "svg");
  const path = doc.createElementNS(namespace, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  path.setAttribute("d", name === "workbench-title-sort"
    ? "M3 17l4-10 4 10M4.5 13h5M17 5v14m-4-4 4 4 4-4"
    : "M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01");
  svg.append(path);
  container.replaceChildren(svg);
}

function menuPointerPosition(event) {
  const { clientX: x, clientY: y } = event;
  const hasPosition = Number.isFinite(x) && Number.isFinite(y);
  const keyboardContext = event.type === "contextmenu" && !x && !y && event.button !== 2 && !event.pointerType;
  return hasPosition && !keyboardContext ? { x, y } : null;
}

function choiceMenu(trigger, label, options, pick, align = "end", context) {
  const doc = trigger.ownerDocument, win = doc.defaultView;
  const keepTyping = context?.visibleViewport && doc.activeElement?.matches("textarea");
  const previous = activeChoiceMenus.get(doc);
  previous?.close();
  const point = context?.point;
  if (previous?.trigger === trigger && point === undefined) return;
  const menu = doc.body.createDiv({ cls: Platform.isMobile ? "pwn-sort-menu pwn-mobile-menu" : "pwn-sort-menu", attr: { role: "menu", ...(label ? { "aria-label": label } : {}) } });
  const controller = new AbortController(), { signal } = controller;
  if (context?.taskOverview) menu.addClass("pwn-task-overview-menu");
  if (context?.detailActions) menu.addClass("pwn-detail-actions-menu");
  if (context?.menuClass) menu.addClass(context.menuClass);
  const heldRow = context?.heldRow;
  if (heldRow) menu.addClass("pwn-long-press-menu");
  let pressedItem;
  const close = () => {
    controller.abort();
    menu.remove();
    trigger.setAttribute("aria-expanded", "false");
    activeChoiceMenus.delete(doc);
    context?.onClose?.();
  };
  activeChoiceMenus.set(doc, { trigger, close });
  trigger.setAttribute("aria-expanded", "true");
  let lastGroup;
  for (const option of options) {
    if (option.separatorBefore) menu.createDiv({ cls: "pwn-choice-divider", attr: { role: "separator" } });
    if (option.group && option.group !== lastGroup) menu.createDiv({ cls: "pwn-choice-group", text: option.group });
    lastGroup = option.group;
    const item = menu.createEl("button", {
      attr: { type: "button", role: option.selected === undefined ? "menuitem" : "menuitemradio", ...(option.selected === undefined ? {} : { "aria-checked": String(option.selected) }), title: option.title || option.text },
    });
    item.disabled = !!option.disabled;
    if (option.danger || option.value === "delete") item.addClass("pwn-choice-danger");
    if (!context?.textOnly) {
      const icon = item.createSpan({ cls: "pwn-choice-icon", attr: { "aria-hidden": "true" } });
      renderChoiceIcon(icon, option);
    }
    item.createSpan({ cls: "pwn-choice-label", text: option.text });
    if (option.hint) item.createSpan({ cls: "pwn-choice-hint", text: option.hint });
    if (option.selected !== undefined) item.createSpan({ cls: "pwn-choice-check", text: option.selected ? "✓" : "", attr: { "aria-hidden": "true" } });
    if (keepTyping) item.onpointerdown = event => event.preventDefault();
    if (heldRow) {
      item.addEventListener("pointerdown", event => {
        if (event.isPrimary && event.button === 0) pressedItem = item;
      });
      item.addEventListener("pointercancel", () => { pressedItem = undefined; });
    }
    if (option.opensOnHover) {
      let hoverTimer;
      const cancelHover = () => clearTimeout(hoverTimer);
      item.addEventListener("pointerenter", event => {
        if (Platform.isMobile || event.pointerType !== "mouse" || event.buttons) return;
        hoverTimer = setTimeout(() => { if (!signal.aborted) item.click(); }, 140);
      }, { signal });
      item.addEventListener("pointerleave", cancelHover, { signal });
      signal.addEventListener("abort", cancelHover, { once: true });
    }
    item.onclick = async event => {
      const fromPointer = event.detail > 0 || Boolean(event.pointerType) || event.sourceCapabilities?.firesTouchEvents;
      if (heldRow && fromPointer && pressedItem !== item) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      pressedItem = undefined;
      close();
      if (!keepTyping) trigger.focus({ preventScroll: true });
      try { await pick(option.value); } catch (error) { new Notice("更新失败：" + String(error.message ?? error)); }
    };
  }
  const rect = point ? { left: point.x, right: point.x, top: point.y, bottom: point.y }
    : (context?.anchorRow || heldRow || trigger).getBoundingClientRect();
  const viewport = win.visualViewport;
  const leftEdge = (viewport?.offsetLeft ?? 0) + 8;
  const rightEdge = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? win.innerWidth) - 8;
  const topEdge = (viewport?.offsetTop ?? 0) + 8;
  const bottomEdge = (viewport?.offsetTop ?? 0) + (viewport?.height ?? win.innerHeight) - 8;
  menu.style.maxWidth = Math.max(0, rightEdge - leftEdge) + "px";
  const gap = point && heldRow ? 10 : 7;
  const below = bottomEdge - rect.bottom - gap;
  const above = rect.top - topEdge - gap;
  const opensDown = below >= menu.offsetHeight || below >= above;
  const available = Math.max(0, opensDown ? below : above);
  menu.style.maxHeight = "min(" + available + "px, var(--pwn-menu-max-height, 100vh))";
  const left = point
    ? point.x + gap + menu.offsetWidth <= rightEdge ? point.x + gap : point.x - gap - menu.offsetWidth
    : !trigger.matches("button") && align === "start" ? rect.left : rect.right - menu.offsetWidth;
  const top = opensDown ? rect.bottom + gap : rect.top - menu.offsetHeight - gap;
  menu.style.left = Math.max(leftEdge, Math.min(left, rightEdge - menu.offsetWidth)) + "px";
  menu.style.top = Math.max(topEdge, Math.min(top, bottomEdge - menu.offsetHeight)) + "px";
  viewport?.addEventListener("resize", close, { signal });
  viewport?.addEventListener("scroll", close, { signal });
  doc.addEventListener("pointerdown", event => {
    if (!menu.contains(event.target) && (point !== undefined || !trigger.contains(event.target))) close();
  }, { signal, capture: true });
  doc.addEventListener("scroll", event => { if (!menu.contains(event.target)) close(); }, { signal, capture: true });
  win.addEventListener("resize", close, { signal });
  const items = Array.from(menu.querySelectorAll("button:not(:disabled)"));
  doc.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault(); event.stopImmediatePropagation(); close(); trigger.focus({ preventScroll: true }); return;
    }
    if (event.key === "Tab") { close(); trigger.focus({ preventScroll: true }); return; }
    if (!items.length || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = items.indexOf(doc.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus({ preventScroll: true });
  }, { signal, capture: true });
  if (!keepTyping && !heldRow) (items.find(item => item.getAttribute("aria-checked") === "true") || items[0])?.focus({ preventScroll: true });
  return close;
}

const videoStatusLabel = value => value === "点子" ? "选题" : value === "制作中" ? "攒素材" : value === "已完成" ? "待剪辑" : value;

const projectStatusLabel = value => value === "点子" ? "选题" : badgeLabel(value);

function detailChoices(button, label, choices, save, includeCurrent = true) {
  const display = value => label === "视频状态" ? videoStatusLabel(value) : label === "项目状态" ? projectStatusLabel(value) : badgeLabel(value);
  button.addClass("pwn-control", "pwn-control-pill");
  let selected = "";
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  const set = value => {
    selected = value;
    button.setText(display(value));
    if (label === "视频状态" || label === "项目状态") {
      button.addClass("pwn-status-control");
      button.dataset.statusLabel = display(value);
    }
    if (label === "视频状态") button.dataset.videoState = value;
    if (label === "项目状态") button.dataset.projectState = value;
    if (label === "项目状态" && value === "制作中") {
      const icon = button.createSpan({ cls: "pwn-hands-on-status-icon", attr: { "aria-hidden": "true" } });
      setIcon(icon, "hammer");
      button.prepend(icon);
    }
    button.setAttribute("title", label === "视频状态" || label === "项目状态" ? display(value) : value);
    button.setAttribute("aria-label", label + "，当前：" + (label === "视频状态" || label === "项目状态" ? display(value) : value));
  };
  button.onclick = () => {
    const options = [...new Set((includeCurrent ? [...choices, selected] : choices).filter(Boolean))]
      .map(value => ({ value, text: display(value), title: label === "视频状态" || label === "项目状态" ? display(value) : value, selected: value === selected, icon: label === "项目状态" && value === "制作中" ? "hammer" : undefined }));
    choiceMenu(button, label, options, async value => {
      if (value === selected) return;
      button.disabled = true;
      try { await save(value); set(value); } finally { button.disabled = false; }
    }, "start");
  };
  return { set, close: () => {
    const menu = activeChoiceMenus.get(button.ownerDocument);
    if (menu?.trigger === button) menu.close();
  } };
}

function replaceNativeSelect(select) {
  select.addClass("pwn-select-model");
  const label = select.getAttribute("aria-label") || "选择目标文件夹";
  const button = select.parentElement.createEl("button", {
    cls: "pwn-select-trigger pwn-control " + Array.from(select.classList).filter(name => name !== "pwn-select-model").join(" "),
    attr: { type: "button", "aria-haspopup": "menu", "aria-expanded": "false" },
  });
  select.after(button);
  const sync = () => {
    const text = select.selectedOptions[0]?.text || label;
    button.setText(text);
    button.setAttribute("aria-label", label + "，当前：" + text);
    button.hidden = select.hidden;
    button.disabled = select.disabled;
  };
  new MutationObserver(sync).observe(select, { attributes: true, subtree: true, childList: true, characterData: true });
  button.onclick = () => choiceMenu(button, label, Array.from(select.options, option => ({
    value: option.value, text: option.text, selected: option.selected, disabled: option.disabled,
    group: option.parentElement.tagName === "OPTGROUP" ? option.parentElement.label : "",
  })), async value => {
    if (value === select.value) return;
    select.value = value;
    sync();
    try { await select.onchange?.(new Event("change")); } finally { sync(); }
  }, "start");
  sync();
  return button;
}

function timelineSummary(existing, records) {
  const parts = new Set();
  for (const record of records) {
    const text = (record.text ?? record.body ?? "").replace(/!\[\[[^\]\r\n]*\]\]|!\[[^\]\r\n]*\]\([^\r\n]*?\)/g, "").trim();
    if (text && !existing.includes(text)) parts.add(text);
  }
  return [existing, ...parts].filter(Boolean).join("\n\n");
}

const timelineBoundary = /^(?:##[ \t]+(?:记录时间轴|制作时间轴)[ \t]*\r?$|<!-- workbench-progress |###[ \t]+(?:\d{4}-\d{2}-\d{2}|\d{2}:\d{2}|时间未记|日期未记|未标日期|未记时间|未记录日期)(?=[ \t\r\n]|$))/m;

function splitTimelineBody(markdown) {
  const index = markdown.search(timelineBoundary);
  return index < 0 ? { summary: markdown.trimEnd(), history: "" }
    : { summary: markdown.slice(0, index).trimEnd(), history: markdown.slice(index) };
}

function mergeWorkbenchDocuments(target, source, sourceFile, identity) {
  const targetParts = splitReference(target);
  const sourceParts = splitReference(source);
  const targetBody = splitTimelineBody(targetParts.body);
  const sourceBody = splitTimelineBody(sourceParts.body);
  const frontmatter = parseYaml(sourceParts.yaml) || {};
  const sourceTitles = new Set([sourceFile.basename, frontmatter.title].filter(Boolean).map(String));
  const summary = sourceBody.summary.replace(/^([ \t]*\r?\n)*#[ \t]+([^\r\n]+)(?:\r?\n|$)/, (line, _blank, title) =>
    sourceTitles.has(title.trim().replace(/[ \t]+#+$/, "")) ? "" : line).trim();
  let history = sourceBody.history;
  const fallback = timelineFallback(sourceFile, sourceParts.yaml);
  for (const record of projectTimeline(history, fallback).sort((a, b) => b.start - a.start)) {
    if (!record.needsTimestamp || !record.writeWhen) continue;
    const heading = "### " + formatTimelineStamp(record.writeWhen) + "\n\n";
    history = history.slice(0, record.start) + heading + history.slice(record.start + record.headerLength).replace(/^(?:[ \t]*\r?\n)*/, "");
  }
  if (!summary && !history.trim()) throw new Error("来源文档没有可合并的正文");
  const eol = target.includes("\r\n") ? "\r\n" : "\n";
  return targetParts.header + (targetParts.header ? eol : "") +
    [targetBody.summary, identity, summary, targetBody.history.trimEnd(), history.trimEnd()].filter(Boolean)
      .join("\n\n").replace(/\r?\n/g, eol) + eol;
}

function newestTimeline(entries, date = entry => entry.when || entry.date) {
  const time = entry => Date.parse(date(entry) || "") || 0;
  return [...entries].reverse().sort((a, b) => time(b) - time(a));
}

function summarySection(parent, title) {
  const section = parent.createEl("section", { cls: "pwn-detail-summary" });
  const head = section.createDiv({ cls: "pwn-technique-bar pwn-detail-summary-head" });
  const heading = head.createEl("h2", { text: title });
  const bindContent = content => {
    const toggle = collapsibleContent(head, content);
    toggle(false);
    return {
      expand: () => toggle(true),
      setContent: hasContent => {
        section.classList.toggle("pwn-summary-empty", !hasContent);
        heading.setText(hasContent ? title : title + "（暂无）");
      },
    };
  };
  return { section, head, bindContent };
}

function openWorkbenchNotePicker(app, excludedFile, onChoose, extraActions = []) {
  let category = "";
  const preferred = ["软件配置", "生活技能", "数字素材", "学习记录", "手工项目"];
  const folders = file => file.path.split("/").slice(0, -1);
  const titleForLink = file => file.basename.replace(/\.txt$/i, "");
  const rank = file => {
    const index = preferred.findIndex(name => folders(file).includes(name));
    return index < 0 ? preferred.length : index;
  };
  class TimelineLinkPicker extends SuggestModal {
    getSuggestions(query) {
      const search = query.trim().toLocaleLowerCase();
      const files = app.vault.getMarkdownFiles();
      return files.filter(file => file.path !== excludedFile?.path &&
        (!category || folders(file).includes(category)) &&
        ((titleForLink(file) + " " + folders(file).join(" ")).toLocaleLowerCase().includes(search) ||
          file.path.toLocaleLowerCase().includes(search)))
        .sort((a, b) => (search ? Number(!titleForLink(a).toLocaleLowerCase().includes(search)) -
          Number(!titleForLink(b).toLocaleLowerCase().includes(search)) : 0) ||
          rank(a) - rank(b) || b.stat.mtime - a.stat.mtime).slice(0, 50);
    }
    renderSuggestion(file, item) {
      item.createDiv({ cls: "pwn-note-link-title", text: titleForLink(file), attr: { title: titleForLink(file) } });
      item.createEl("small", { cls: "pwn-note-link-folder", text: file.parent?.name || "库根目录" });
    }
    onChooseSuggestion(file) { onChoose(file); }
  }
  const picker = new TimelineLinkPicker(app);
  picker.setPlaceholder("搜索笔记");
  picker.open();
  picker.containerEl.addClass("pwn-note-link-picker");
  const filters = picker.inputEl.parentElement.createDiv({ cls: "pwn-note-link-filters", attr: { role: "group", "aria-label": "按文件夹筛选" } });
  picker.inputEl.parentElement.after(filters);
  const available = new Set(app.vault.getMarkdownFiles().filter(file => file.path !== excludedFile?.path).flatMap(folders));
  for (const value of ["", ...preferred.filter(name => available.has(name))]) {
    const button = filters.createEl("button", { text: value || "全部", attr: { type: "button", "aria-pressed": String(!value) } });
    button.onclick = () => {
      category = value;
      for (const chip of filters.children) chip.setAttribute("aria-pressed", String(chip === button));
      picker.inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    };
  }
  if (extraActions.length) {
    const actions = picker.containerEl.createDiv({ cls: "pwn-note-link-filters", attr: { hidden: "" } });
    filters.after(actions);
    actions.style.display = "none";
    const add = filters.createEl("button", { attr: { type: "button", title: "添加资料", "aria-label": "添加资料", "aria-expanded": "false" } });
    setIcon(add, "plus");
    add.onclick = () => {
      actions.hidden = !actions.hidden;
      actions.style.display = actions.hidden ? "none" : "";
      add.setAttribute("aria-expanded", String(!actions.hidden));
    };
    for (const { label, run } of extraActions) {
      actions.createEl("button", { text: label, attr: { type: "button" } }).onclick = () => {
        picker.close();
        run();
      };
    }
  }
  picker.inputEl.focus({ preventScroll: true });
}

function timelineLinkButton(app, tools, field, excludedFile) {
  const label = "关联笔记";
  const trigger = tools.createEl("button", { attr: { type: "button", title: label, "aria-label": label } });
  setIcon(trigger, "link");
  trigger.onclick = () => {
    const start = field.selectionStart, end = field.selectionEnd;
    openWorkbenchNotePicker(app, excludedFile, file => {
      if (!field.isConnected || field.disabled) return;
      field.setRangeText("[[" + file.path.slice(0, -3) + "]]", start, end, "end");
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.focus();
    });
  };
}

function localDetailDraft(app, file, scope, fields, snapshot = () => fields.map(field => field.value)) {
  const key = () => "pwn-draft:" + JSON.stringify([app.appId || app.vault.getName(), file.path, scope]);
  const persist = () => {
    try { localStorage.setItem(key(), JSON.stringify(snapshot())); } catch {}
  };
  for (const field of fields) {
    field.addEventListener("input", persist);
    field.addEventListener("change", persist);
  }
  return {
    restore(transform = values => values) {
      try {
        const values = transform(JSON.parse(localStorage.getItem(key()) || "null"));
        if (Array.isArray(values)) fields.forEach((field, i) => {
          if (typeof values[i] !== "string") return;
          field.value = field.type === "datetime-local" && /^\d{4}-\d{2}-\d{2}$/.test(values[i])
            ? values[i] + "T" + localTimestamp().slice(11) : values[i];
        });
      } catch {}
    },
    clear() { try { localStorage.removeItem(key()); } catch {} },
    persist,
  };
}

const mediaFolder = "99-系统与附件/附件";
const editorBaselines = new WeakMap();

class WorkbenchModal extends Modal {
  open() {
    if (this.containerEl) this.containerEl.hidden = false;
    super.open();
    this.workbenchEvents?.abort();
    const controller = this.workbenchEvents = new AbortController();
    const { signal } = controller;
    const modal = this.modalEl, content = this.contentEl;
    if (Platform.isMobile) modal.classList.add("pwn-mobile-viewport");
    const fieldSelector = "textarea, input:not([type=search], [type=file], [type=hidden], [type=checkbox]), [contenteditable]";
    const fields = () => [...content.querySelectorAll(fieldSelector)].filter(field =>
      !field.closest("[hidden]") || (field.matches("[data-pwn-task-source]") && !field.parentElement.closest("[hidden]")));
    const raw = field => String(field.isContentEditable ? field.innerText : field.value || "");
    const text = field => raw(field).split(/\r?\n/).filter(line => !/^\s*(?:\d+\.)?\s*$/.test(line)).join("\n").trim();
    const initial = new Map(fields().map(field => [field, raw(field)]));
    const mediaSelector = ".pwn-video-attachments > button, .pwn-capture-pending > button";
    const container = this.containerEl;
    if (!container) return;
    let lastField, prompt, pendingSave, dismiss;
    const rememberField = event => {
      if (!event.target.matches?.(fieldSelector)) return;
      lastField = event.target;
      if (!initial.has(lastField)) initial.set(lastField, raw(lastField));
    };
    content.addEventListener("focusin", rememberField, { signal });
    container.addEventListener("pwn-input-saved", event => {
      if (event.target !== pendingSave) return;
      event.preventDefault();
      this.close();
    }, { signal });
    modal.ownerDocument.addEventListener("keydown", event => {
      if (!prompt || event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dismiss(true);
    }, { signal, capture: true });
    container.addEventListener("click", event => {
      if (event.isTrusted && pendingSave?.contains(event.target)) pendingSave = undefined;
      if (!event.target.closest(".modal-bg, .modal-close-button, .modal-close, .pwn-reader-close") && event.target !== container) return;
      if (prompt) { event.preventDefault(); event.stopImmediatePropagation(); return; }
      const visible = fields();
      const edited = visible.filter(field => {
        const baseline = editorBaselines.get(field) ?? initial.get(field) ?? "";
        return (text(field) || baseline.trim()) && raw(field).trim() !== baseline.trim() &&
          !/^(date|datetime-local|time)$/.test(field.type);
      });
      const hasMedia = [...content.querySelectorAll(mediaSelector)].some(button => !button.closest("[hidden]"));
      const restoredDraft = this.workbenchDraft && visible.find(field => field.matches("textarea") && text(field));
      if (!edited.length && !hasMedia && !restoredDraft) {
        if (this.workbenchDraft && visible.every(field => !text(field) || /^(date|datetime-local|time)$/.test(field.type))) this.discardWorkbenchDraft?.();
        return;
      }
      const focused = edited.includes(lastField) ? lastField : edited[0] || restoredDraft || visible[0];
      const region = focused?.closest(".pwn-timeline-append, .pwn-reader-inline-edit, .pwn-rich-body-editor, form");
      const actions = root => [...root.querySelectorAll("button.mod-cta")].filter(button =>
        !button.closest("[hidden]") && /保存|发送|追加|创建|记录|插入/.test(button.textContent + " " + (button.getAttribute("aria-label") || "")));
      const submit = (region && actions(region)[0]) || actions(content)[0];
      if (!submit) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      modal.ownerDocument.activeElement?.blur();
      const wasInert = modal.inert;
      modal.inert = true;
      prompt = container.createDiv({ cls: "pwn-dismiss-overlay" });
      const panel = prompt.createDiv({ cls: "pwn-dismiss-prompt", attr: { role: "alertdialog", "aria-modal": "true", "aria-label": "当前输入尚未保存" } });
      panel.createEl("p", { text: "当前输入尚未保存，是否保存后退出？" });
      const choices = panel.createDiv({ cls: "pwn-dismiss-actions" });
      dismiss = restore => {
        prompt.remove();
        prompt = undefined;
        modal.inert = wasInert;
        if (restore && focused?.isConnected) focused.focus({ preventScroll: true });
      };
      choices.createEl("button", { text: "保存并退出", cls: "mod-cta", attr: { type: "button" } }).onclick = () => {
        if (submit.disabled) return;
        dismiss(false);
        pendingSave = submit;
        submit.click();
      };
      choices.createEl("button", { text: "不保存", attr: { type: "button" } }).onclick = () => {
        dismiss(false);
        for (const field of visible) {
          const value = this.workbenchDraft && field.matches("textarea") ? "" : initial.get(field) || "";
          if (field.isContentEditable) field.innerText = value;
          else field.value = value;
        }
        content.querySelectorAll(mediaSelector).forEach(button => button.click());
        content.querySelectorAll(".pwn-timeline-append, .pwn-reader-inline-edit").forEach(form => form.pwnDiscardDraft?.());
        this.discardWorkbenchDraft?.();
        this.close();
      };
      signal.addEventListener("abort", () => { if (prompt) dismiss(false); }, { once: true });
      const keep = choices.createEl("button", { text: "继续编辑", attr: { type: "button" } });
      keep.onclick = () => dismiss(true);
      keep.focus({ preventScroll: true });
    }, { signal, capture: true });
  }
  close() {
    this.workbenchEvents?.abort();
    const container = this.containerEl;
    const focused = this.modalEl.ownerDocument.activeElement;
    if (Platform.isMobile && container) container.hidden = true;
    if (focused && this.modalEl.contains(focused)) focused.blur();
    return super.close();
  }
}

function finishInputSave(button) {
  return !!button && !button.dispatchEvent(new Event("pwn-input-saved", { bubbles: true, cancelable: true }));
}

function bindInputDialog(dialog) {
  const modal = dialog.modalEl;
  if (Platform.isMobile) modal.classList.add("pwn-mobile-quick-input");
  const header = modal.createDiv({ cls: "pwn-reader-actions pwn-input-heading" });
  modal.prepend(header);
  if (dialog.titleEl.textContent?.trim()) {
    dialog.titleEl.hidden = false; header.prepend(dialog.titleEl);
  } else {
    dialog.titleEl.hidden = true;
  }
  const close = dialog.closeButtonEl || modal.querySelector(".modal-close-button, .modal-close");
  if (close) {
    close.classList.remove("modal-close-button", "modal-close", "mod-raised");
    close.classList.add("pwn-reader-close");
    close.setAttribute("role", "button");
    close.setAttribute("aria-label", "关闭");
    close.tabIndex = 0;
    setIcon(close, "x");
    close.onkeydown = event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      close.click();
    };
    header.append(close);
    useReaderClose(dialog, close);
  }
}

function mobileComposer(app, parent, form, date, body, tools, headingText) {
  if (!Platform.isMobile) return () => {};
  const launch = parent.createEl("button", { cls: "pwn-composer-launch mod-cta", attr: {
    type: "button", "aria-label": "追加记录", "aria-expanded": "false",
  } });
  setIcon(launch, "plus");
  form.hidden = true;
  form.classList.add("pwn-composer-sheet");
  const previousDateLabel = date.parentElement;
  const dateLabel = tools.createDiv({ cls: "pwn-composer-date" });
  dateLabel.append(date);
  previousDateLabel.remove();
  const dateIcon = dateLabel.createSpan({ attr: { "aria-hidden": "true" } });
  setIcon(dateIcon, "calendar");
  tools.prepend(dateLabel);
  const tag = tools.createEl("button", { attr: { type: "button", title: "添加标签", "aria-label": "添加标签" } });
  setIcon(tag, "tag");
  tag.onpointerdown = event => event.preventDefault();
  tag.onclick = () => {
    const at = body.selectionStart;
    body.setRangeText((at && !/\s/.test(body.value[at - 1]) ? " " : "") + "#", at, body.selectionEnd, "end");
    body.dispatchEvent(new Event("input", { bubbles: true }));
    body.focus();
  };

  if (parent.closest(".modal")) {
    const inline = parent.createDiv({ cls: "pwn-inline-append" });
    inline.append(launch, form);
    const setExpanded = expanded => {
      form.hidden = !expanded;
      launch.setAttribute("aria-expanded", String(expanded));
      const label = expanded ? "收起补记" : "追加记录";
      launch.title = label;
      launch.setAttribute("aria-label", label);
      setIcon(launch, expanded ? "chevron-up" : "plus");
    };
    launch.onclick = () => {
      const open = form.hidden;
      setExpanded(open);
      if (open) body.focus();
      else if (form.contains(form.ownerDocument.activeElement)) form.ownerDocument.activeElement.blur();
    };
    form.pwnSetAppendAvailable = available => {
      inline.hidden = !available;
      if (!available) setExpanded(false);
    };
    return () => setExpanded(false);
  }
  let active;
  launch.onclick = event => {
    event.stopPropagation();
    if (active) { body.focus({ preventScroll: true }); return; }
    const dialog = active = new WorkbenchModal(app);
    dialog.discardWorkbenchDraft = () => form.pwnDiscardDraft?.();
    dialog.workbenchDraft = form.pwnPersistDraft;
    dialog.modalEl.addClass("pwn-modal", "pwn-mobile-composer");
    dialog.setTitle(headingText);
    dialog.titleEl.hidden = true;
    form.hidden = false;
    dialog.contentEl.append(form);
    launch.setAttribute("aria-expanded", "true");
    dialog.onClose = () => {
      active = undefined;
      form.hidden = true;
      if (parent.isConnected) parent.append(form);
      launch.setAttribute("aria-expanded", "false");
    };
    const send = tools.querySelector("button.mod-cta");
    if (send) {
      const label = send.getAttribute("aria-label") || send.textContent.trim() || "保存";
      send.setAttribute("aria-label", label);
      send.title = label;
      send.addClass("pwn-save-icon");
      send.empty();
      setIcon(send, "check");
    }
    bindInputDialog(dialog);
    dialog.open();
    body.focus({ preventScroll: true });
  };
  return () => active?.close();
}


function addListButtons(tools, field, keepTitle = false) {
  const marker = /^([ \t]*)(?:(\d+)\.|(-)(?:[ \t]+(\[[ xX]\]))?)(?=[ \t]|$)[ \t]*(.*)$/;
  const selection = () => field.ownerDocument.getSelection();
  let caret;
  const rememberCaret = () => {
    const current = selection();
    if (current?.rangeCount && field.contains(current.anchorNode) && field.contains(current.focusNode)) caret = current.getRangeAt(0).cloneRange();
  };
  field.addEventListener("blur", rememberCaret);
  const lineAtCaret = () => {
    if (field.tagName === "TEXTAREA") {
      const cursor = field.selectionEnd;
      const start = cursor === 0 ? 0 : field.value.lastIndexOf("\n", cursor - 1) + 1;
      const next = field.value.indexOf("\n", cursor);
      const end = next < 0 ? field.value.length : next;
      return { text: field.value.slice(start, end), start, end, atEnd: cursor === end && field.selectionStart === cursor, title: keepTitle && !start };
    }
    if (!field.isContentEditable) return null;
    const range = caret?.cloneRange();
    if (!range || !field.contains(range.endContainer)) return null;
    const node = range.endContainer;
    const block = (node.nodeType === 1 ? node : node.parentElement).closest("div, p");
    const line = block && field.contains(block) ? block : field;
    const tail = range.cloneRange();
    tail.setStart(node, range.endOffset);
    tail.setEnd(line, line.childNodes.length);
    const whole = field.ownerDocument.createRange();
    whole.selectNodeContents(line);
    const end = whole.cloneRange();
    end.collapse(false);
    return { text: whole.toString(), whole, end, atEnd: range.collapsed && !tail.toString(), title: keepTitle && (line === field || line === field.firstChild) };
  };
  const write = (value, line, replace = false) => {
    field.focus({ preventScroll: true });
    if (line.whole) {
      const current = selection();
      current.removeAllRanges();
      current.addRange(replace ? line.whole : line.end);
      field.ownerDocument.execCommand(value ? "insertText" : "delete", false, value);
    } else {
      field.setRangeText(value, replace ? line.start : line.end, line.end, "end");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };
  const applyList = ordered => {
    if (field.disabled) return;
    rememberCaret();
    const editable = field.isContentEditable;
    const doc = field.ownerDocument;
    let value = field.value, start = field.selectionStart, end = field.selectionEnd;
    if (editable) {
      const beginToken = "", endToken = "";
      const range = caret?.cloneRange() ?? doc.createRange();
      if (!caret || !field.contains(range.commonAncestorContainer)) {
        range.selectNodeContents(field);
        range.collapse(false);
      }
      const insertToken = (atStart, token) => {
        const boundary = range.cloneRange();
        boundary.collapse(atStart);
        const node = doc.createTextNode(token);
        boundary.insertNode(node);
        return node;
      };
      const finish = insertToken(false, endToken);
      const begin = insertToken(true, beginToken);
      const marked = field.innerText;
      start = marked.indexOf(beginToken);
      end = marked.lastIndexOf(endToken) - 1;
      value = marked.replace(beginToken, "").replace(endToken, "");
      begin.remove();
      finish.remove();
    }
    const first = start > 0 ? value.lastIndexOf("\n", start - 1) + 1 : 0;
    const last = value.indexOf("\n", end > start && value[end - 1] === "\n" ? end - 1 : end);
    const limit = last < 0 ? value.length : last;
    const lines = value.slice(first, limit).split("\n");
    const skipTitle = keepTitle && first === 0 ? 1 : 0;
    const matches = lines.slice(skipTitle).map(line => marker.exec(line));
    if (!matches.length) return;
    const remove = matches.every(match => ordered ? match?.[2] : match?.[3] && !match[4]);
    let number = 0;
    const replacement = lines.map((line, index) => {
      if (index < skipTitle) return line;
      const match = matches[index - skipTitle];
      if (match?.[4]) return line;
      const indent = match?.[1] ?? line.match(/^[ \t]*/)[0];
      const body = match?.[5] ?? line.slice(indent.length);
      return indent + (remove ? "" : ordered ? (++number) + ". " : "- ") + body;
    }).join("\n");
    if (replacement === value.slice(first, limit)) return;
    field.focus({ preventScroll: true });
    if (editable) {
      const whole = doc.createRange();
      whole.selectNodeContents(field);
      const current = selection();
      current.removeAllRanges();
      current.addRange(whole);
      const result = value.slice(0, first) + replacement + value.slice(limit);
      doc.execCommand(result ? "insertText" : "delete", false, result);
      if (start === end) {
        // Chromium represents line breaks as elements and may leave the caret in a following block.
        // Count text characters only and keep a boundary at the end of its preceding text node.
        const prefix = !remove && replacement.match(/^[ \t]*(?:\d+\.|-)[ \t]+/);
        const caretText = prefix ? prefix[0] : replacement;
        let remaining = (value.slice(0, first) + caretText).replace(/\n/g, "").length;
        const walker = doc.createTreeWalker(field, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          let offset = 0;
          while (offset < node.length && remaining > 0) {
            if (node.data[offset++] !== "\n") remaining--;
          }
          if (remaining === 0) {
            current.collapse(node, offset);
            break;
          }
        }
      }
      rememberCaret();
    } else {
      field.setRangeText(replacement, first, limit, start === end ? "end" : "select");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };
  for (const [label, icon, ordered] of [["有序列表", "list-ordered", true], ["无序列表", "list", false]]) {
    const button = tools.createEl("button", {
      cls: "pwn-control pwn-control-icon",
      attr: { type: "button", title: label, "aria-label": label },
    });
    setIcon(button, icon);
    button.onpointerdown = event => {
      rememberCaret();
      if (field.ownerDocument.activeElement === field) event.preventDefault();
    };
    button.onclick = () => applyList(ordered);
  }
  const continueList = event => {
    if (event.isComposing || event.defaultPrevented || !event.cancelable) return;
    rememberCaret();
    const line = lineAtCaret();
    if (!line?.atEnd || line.title) return;
    const match = marker.exec(line.text);
    if (!match) return;
    event.preventDefault();
    const prefix = match[2] ? (Number(match[2]) + 1) + ". " : match[4] ? "- [ ] " : "- ";
    if (match[5].trim()) write("\n" + match[1] + prefix, line);
    else write("", line, true);
  };
  field.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) continueList(event);
  });
  field.addEventListener("beforeinput", event => {
    if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") continueList(event);
  });
}
function addTaskListButton(app, tools, field, requiresTitle = false, insertRows) {
  const button = tools.createEl("button", { cls: "pwn-control pwn-control-icon pwn-task-composer-trigger", attr: { type: "button", title: "添加待办", "aria-label": "添加待办" } });
  setIcon(button, "check-square");
  button.onclick = () => {
    const read = () => field.isContentEditable ? field.innerText : field.value;
    if (requiresTitle && !read().split(/\r?\n/, 1)[0].trim()) {
      new Notice("请先填写笔记标题");
      field.focus();
      return;
    }
    const dialog = new WorkbenchModal(app);
    dialog.modalEl.addClass("pwn-modal", "pwn-purchase-input-modal");
    dialog.setTitle("添加待办");
    const input = dialog.contentEl.createEl("textarea", { attr: { rows: "5", placeholder: "每行一条", "aria-label": "待办内容，每行一条" } });
    const actions = dialog.contentEl.createDiv({ cls: "pwn-purchase-input-actions" });
    const insert = actions.createEl("button", { text: "插入待办", cls: "mod-cta", attr: { type: "button" } });
    insert.onclick = () => {
      if (!field.isConnected || field.disabled) return;
      const items = input.value.split(/\r?\n/).map(line => line.trim()
        .replace(/^[-*+][ \t]+\[[ xX]\][ \t]*/, "").trim()).filter(Boolean);
      if (!items.length) { input.focus(); return; }
      if (insertRows) {
        dialog.close();
        insertRows(items);
        return;
      }
      const list = items.map(item => "- [ ] " + item).join("\n");
      const value = [read().trimEnd(), list].filter(Boolean).join("\n\n");
      if (field.isContentEditable) field.innerText = value;
      else field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      dialog.close();
      field.focus();
      if (!field.isContentEditable) field.setSelectionRange(value.length, value.length);
      else field.ownerDocument.getSelection()?.collapse(field, field.childNodes.length);
    };
    bindInputDialog(dialog);
    dialog.open();
    input.focus();
  };
}

function timelineAppend(app, parent, file, excludedLinkFile) {
  const form = parent.createDiv({ cls: "pwn-timeline-append" });
  const date = form.createEl("label", { cls: "pwn-append-date" }).createEl("input", { attr: { "aria-label": "追加日期", type: "datetime-local" } });
  date.value = localTimestamp();
  const body = form.createEl("textarea", { attr: {
    rows: "3", placeholder: "补记文字，或添加图片", "aria-label": "追加记录",
  } });
  const tools = form.createDiv({ cls: "pwn-capture-toolbar pwn-timeline-append-actions pwn-input-tools" });
  timelineLinkButton(app, tools, body, excludedLinkFile);
  addTaskListButton(app, tools, body);
  addListButtons(tools, body);
  let manualDate = false;
  const markManualDate = () => { manualDate = true; };
  date.addEventListener("input", markManualDate);
  date.addEventListener("change", markManualDate);
  const refreshDate = (now = new Date()) => {
    if (!manualDate) date.value = localTimestamp(now);
  };
  const resetDate = () => {
    manualDate = false;
    refreshDate();
  };
  const restoreDate = value => {
    if (typeof value !== "string") return;
    manualDate = true;
    date.value = value;
  };
  const selectedDate = () => manualDate ? date.value : null;
  const draft = file ? localDetailDraft(app, file, "append", [date, body], () => [selectedDate(), body.value, manualDate]) : null;
  draft?.restore(values => {
    if (!Array.isArray(values)) return values;
    if (values[2] === true) restoreDate(values[0]);
    return [null, values[1]];
  });
  body.addEventListener("focus", () => refreshDate());
  form.pwnDiscardDraft = () => draft?.clear();
  form.pwnPersistDraft = draft?.persist;
  const capture = parent.classList.contains("pwn-capture-compose");
  const title = String((file?.basename ? app.metadataCache.getFileCache(file)?.frontmatter?.title : null) || file?.basename || file?.path?.split("/").pop()?.replace(/\.md$/i, "") || "当前笔记");
  const headingText = capture ? "新建 · 随时记录" : "追加记录 · " + title;
  if (Platform.isMobile && !capture) form.prepend(form.createDiv({ cls: "pwn-entry-title", text: headingText, attr: { title: headingText } }));
  const close = capture ? () => {} : mobileComposer(app, parent, form, date, body, tools, headingText);
  return { form, date, body, tools, refreshDate, resetDate, restoreDate, selectedDate, draft: { clear() { draft?.clear(); close(); } } };
}

function collapsibleContent(header, content) {
  const frame = content.ownerDocument.createElement("div");
  frame.className = "pwn-detail-scroll";
  content.before(frame);
  frame.append(content);
  if (!header) return;
  const button = header.createEl("button", { cls: "pwn-collapse-region pwn-mode-icon", attr: { type: "button" } });
  const setExpanded = expanded => {
    frame.hidden = !expanded;
    const label = expanded ? "收起" : "展开";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-expanded", String(expanded));
    setIcon(button, expanded ? "chevron-up" : "chevron-down");
  };
  setExpanded(true);
  frame.pwnRevealOutline = () => setExpanded(true);
  button.onclick = () => setExpanded(frame.hidden);
  return setExpanded;
}

function timelineDayKey(entry) {
  return entry.recordedDay || "";
}

function timelineDayLabel(date, includeYear) {
  if (!date) return "未标日期";
  const value = new Date(date + "T12:00:00");
  if (!Number.isFinite(value.getTime())) return date;
  return (includeYear ? value.getFullYear() + "年" : "") +
    (value.getMonth() + 1) + "月" + value.getDate() + "日 周" + "日一二三四五六"[value.getDay()];
}

function groupedTimelineDays(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const date = timelineDayKey(entry);
    counts.set(date, (counts.get(date) || 0) + 1);
  }
  const dates = [...counts.keys()].sort().reverse();
  const currentYear = dayKey().slice(0, 4);
  return dates.map(date => ({ date, label: timelineDayLabel(date, date.slice(0, 4) !== currentYear), count: counts.get(date) }));
}

function timelineGroups(parent, entries) {
  const yearOf = item => /^(?:\d{4})(?=-)/.exec(item.when || item.date || "")?.[0] || "";
  const years = [...new Set(entries.map(yearOf).filter(Boolean))].sort().reverse();
  if (years.length < 2 && (entries.length <= 8 || years.length === 0)) return () => parent;
  const sections = new Map();
  for (const year of years) {
    const group = parent.createEl("details", { cls: "pwn-timeline-year" });
    group.open = year === years[0];
    group.createEl("summary", { text: year === dayKey().slice(0, 4) ? "今年" : year + " 年" });
    sections.set(year, group.createDiv({ cls: "pwn-timeline-year-items" }));
  }
  if (entries.some(item => !yearOf(item))) {
    const group = parent.createEl("details", { cls: "pwn-timeline-year" });
    group.createEl("summary", { text: "未标日期" });
    sections.set("", group.createDiv({ cls: "pwn-timeline-year-items" }));
  }
  return entry => sections.get(yearOf(entry)) || parent;
}

const captureConditions = {
  weather: { label: "天气", icon: "cloud-sun", choices: [
    ["晴", "☀️"], ["多云", "⛅"], ["阴", "☁️"], ["小雨", "🌧️"], ["雷雨", "⛈️"], ["雪", "❄️"], ["风", "💨"],
  ] },
  mood: { label: "心情", icon: "smile", choices: [
    ["开心", "😊"], ["平静", "😌"], ["满足", "☺️"], ["疲惫", "😫"], ["郁闷", "😞"], ["焦虑", "😟"],
  ] },
};
const diaryMarks = [["light", "浅红"], ["medium", "中红"], ["dark", "深红"],
  ["blue-light", "浅蓝"], ["blue-medium", "中蓝"], ["blue-dark", "深蓝"]];
function drawDiaryMarks(parent, records) {
  drawMarkColors(parent, new Set(records.map(record => captureRecordContent(record.body).mark)));
}
function drawMarkColors(parent, marks) {
  for (const [value, label] of diaryMarks) {
    if (marks.has(value)) parent.createSpan({ cls: "pwn-diary-mark", attr: {
      "data-mark": value, role: "img", "aria-label": label + "标记", title: label + "标记",
    } });
  }
}
function addDiaryMark(iconButton, parent, app, file, snapshot, offset, record, redraw) {
  const { mark } = captureRecordContent(record.body);
  if (!mark) return;
  const button = iconButton(parent, "修改颜色标记", "circle", () => {
    choiceMenu(button, "日记标记", [
      ...diaryMarks.map(([value, text]) => ({ value, text, icon: "circle", selected: value === mark })),
      ...(mark ? [{ value: "", text: "移除标记", icon: "x" }] : []),
    ], async value => {
      if (value === (mark || "")) return;
      try {
        const next = await app.vault.process(file, current => {
          if (current !== snapshot) throw new Error("笔记已有更新，请重新打开后再试");
          const index = offset + record.start + record.headerLength;
          const tail = current.slice(index);
          const { marker } = captureRecordContent(tail);
          const newline = current.includes("\r\n") ? "\r\n" : "\n";
          const suffix = value ? " mark=" + value : "";
          if (marker) {
            const start = index + tail.indexOf(marker);
            const updated = marker.replace(/(?: mark=(?:light|medium|dark|blue-light|blue-medium|blue-dark))? -->$/, suffix + " -->");
            return current.slice(0, start) + updated + current.slice(start + marker.length);
          }
          return current.slice(0, index) + "<!-- pwn-capture weather= mood=" + suffix + " -->" + newline + tail;
        });
        await redraw(next);
      } catch (error) { new Notice("保存日记标记失败：" + String(error.message ?? error)); }
    });
  });
  button.addClass("pwn-diary-mark-control");
  if (mark) {
    button.empty();
    drawDiaryMarks(button, [record]);
  }
}
function captureRecordContent(text) {
  const match = /^(\s*<!-- pwn-capture weather=([^\s]*) mood=([^\s]*)(?: mark=(light|medium|dark|blue-light|blue-medium|blue-dark))? -->[ \t]*(?:\r?\n|$)(?:[ \t]*\r?\n)?)/.exec(text);
  return match ? { marker: match[1].trim(), weather: match[2], mood: match[3], mark: match[4], body: text.slice(match[1].length) } : { body: text };
}

function renderCaptureConditions(parent, content, keys = ["weather", "mood"]) {
  for (const key of keys) {
    const group = captureConditions[key];
    const choice = group.choices.find(([value]) => value === content?.[key]);
    if (choice) parent.createSpan({ cls: "pwn-capture-condition-icon", text: choice[1],
      attr: { role: "img", "aria-label": group.label + "：" + choice[0], title: choice[0] } });
  }
}

function isCapturePlaceholder(record) {
  const { body, mark } = captureRecordContent(record.body);
  const text = body.trim();
  return !mark && (!text || text === "今天还没有记录");
}

function bgmGenres(genre) {
  return [...new Set(genre.split(/[,，、;；／|·\n]+/).map(value => value.trim()).filter(Boolean))];
}

function bgmExternalUrl(source) {
  for (const match of source.matchAll(/https?:\/\/[^\s<>「」“”"'，。；、！？（）\[\]]+/gi)) {
    let candidate = match[0].replace(/[.,;!?]+$/, "");
    while (candidate.endsWith(")") && candidate.split(")").length > candidate.split("(").length) candidate = candidate.slice(0, -1);
    try {
      const url = new URL(candidate);
      if (url.hostname) return url.href;
    } catch {}
  }
  return "";
}

function latestTimelineNode(items) {
  let latest, stamp = "";
  for (const item of items) {
    const label = item.dataset.pwnTimelineTimestamp || item.querySelector(".pwn-timeline-item-date")?.textContent || "";
    const value = /\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?/.exec(label)?.[0].replace("T", " ");
    if (value && (!latest || value > stamp)) { latest = item; stamp = value; }
  }
  return latest;
}

function formatTimelineTimestamp(label, currentYear = dayKey().slice(0, 4)) {
  const text = String(label ?? "");
  return /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?$/.test(text) && text.startsWith(currentYear + "-")
    ? text.slice(5) : text;
}

function createTimelineItem(parent, label) {
  const step = parent.createEl("section", { cls: "pwn-interactive-row pwn-timeline-item" });
  const date = /^\d{4}-\d{2}-\d{2}/.exec(label)?.[0];
  const previousDate = step.previousElementSibling?.dataset.pwnTimelineDate;
  if (date) {
    step.dataset.pwnTimelineDate = date;
    step.dataset.pwnTimelineTimestamp = label;
  }
  if (date && previousDate && date !== previousDate) step.classList.add("pwn-timeline-date-break");
  const header = step.createDiv({ cls: "pwn-timeline-item-header" });
  header.createEl("h3", { text: formatTimelineTimestamp(label), cls: "pwn-timeline-item-date" });
  const content = step.createDiv({ cls: "pwn-timeline-item-body" });
  return { step, content };
}

function cleanReadingLabel(value) {
  return String(value ?? "").trim().replace(/^(?:【\s*\d+\s*】|〖\s*\d+\s*〗|\[\s*\d+\s*\])\s*/, "")
    .replace(/(?:\.(?:txt|epub|mobi|azw3|pdf))+$/i, "").trim();
}

function readingChapterLabel(label) {
  return cleanReadingLabel(label).replace(/^第\s*(\d+)\s*章(?:\s*[:：·]?\s*第\s*\1\s*章)*\s*[:：·]?\s*/, (_, number, offset, full) =>
    "第" + number + "章" + (full.slice(_.length).trim() ? " · " : ""));
}

function readingPreviewParts(markdown, title, basename, fallback = "") {
  const heading = /^\s*# [ \t]*([^\r\n]+)\r?(?:\n|$)/.exec(markdown);
  const titleKey = value => compactBookTitle(cleanReadingLabel(value)).replace(/[\p{P}\s]/gu, "").toLocaleLowerCase();
  const key = heading && titleKey(heading[1]);
  const duplicate = key && [title, basename].some(value => value && titleKey(value) === key);
  let body = duplicate ? markdown.slice(heading[0].length) : markdown;
  if (duplicate) body = body.replace(/^\s*(?:\*{1,2}|__)?作者(?:\*{1,2}|__)?\s*[:：]\s*[^\r\n]+(?:\r?\n|$)/, "");
  const sections = [...body.matchAll(/^##[ \t]+([^\r\n]+)\r?(?:\n|$)/gm)];
  if (!sections.length) return { summary: body.trim(), entries: [] };
  const entries = sections.map((match, index) => {
    const end = sections[index + 1]?.index ?? body.length;
    const contentStart = match.index + match[0].length;
    const text = body.slice(contentStart, end);
    const saved = /^记录时间：[ \t]*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2})[ \t]*\r?\n/.exec(text);
    const source = saved?.[1] || /\b\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?\b/.exec(match[1])?.[0] || "";
    return {
      ...timelineStamp(source, fallback), date: source.slice(0, 10), label: readingChapterLabel(match[1].trim()),
      start: markdown.length - body.length + match.index, end: markdown.length - body.length + end,
      headerLength: match[0].length + (saved?.[0].length || 0), needsTimestamp: !saved,
      body: text.slice(saved?.[0].length || 0).trim(),
    };
  });
  return { summary: body.slice(0, sections[0].index).trim(),
    entries: entries.some(item => item.date) ? newestTimeline(entries) : entries };
}

function stripReadingEndRule(markdown) {
  return markdown.trimEnd().replace(/(?:^|\r?\n[ \t]*\r?\n)(?:-{3,}|\*{3,})[ \t]*$/, "").trimEnd();
}

function readingExcerptParts(markdown) {
  const result = [];
  let afterQuote = false;
  const cleaned = stripReadingEndRule(markdown);
  for (const part of cleaned.split(/\r?\n[ \t]*\r?\n/)) {
    const body = part.trim();
    if (!body) continue;
    const quote = /^>[ \t]?/.test(body);
    const separator = /^(?:---+|\*\*\*+)$/.test(body);
    if (separator) continue;
    const kind = quote ? "quote" : afterQuote && !separator && !/^#{1,6}\s/.test(body) ? "comment" : "";
    const last = result.at(-1);
    if (last?.kind === kind) last.body += "\n\n" + body;
    else result.push({ kind, body });
    afterQuote = quote || (afterQuote && kind === "comment");
  }
  return result;
}

function previewLines(text) {
  return String(text ?? "").replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, "")
    .split(/\r?\n/).map(line => line.trim())
    .filter(line => !/^(?:#{1,6}\s+\d{4}-\d{2}-\d{2}\s*|[-|:\s]+|>+\s*\[![^\]]+\].*)$/.test(line))
    .map(line => line.replace(/^(?:>\s*)+/, "").replace(/^#{1,6}\s+|^(?:[-*+]|\d+[.)])\s+/g, "")
      .replace(/\[\[([^|\]]+)(?:\|([^\]]+))?\]\]/g, (_, path, label) => label || path)
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*~\x60]/g, "").replace(/\s*\|\s*/g, " ").trim())
    .filter(Boolean);
}

function rowPreview(text) {
  return previewLines(text)[0] || "";
}

function compactBookTitle(title) {
  title = cleanReadingLabel(title).replace(/\s+作者\s*[:：]\s*[^\r\n]+$/, "");
  const marked = /^《([^》]+)》/.exec(title.trim());
  if (marked) return marked[1];
  const core = title.split(/\s*[=＝]\s*|[（(][^）)]*(?:译者|译本|来源|Reeden|微信读书)[^）)]*[）)]|\s+[-—–|｜]\s+(?=[\p{Script=Latin}]|译者|来源|Reeden)/iu, 1)[0].trim();
  return core || title;
}

function readingTimeline(markdown) {
  const markers = [...markdown.matchAll(/^(?:<!-- workbench-progress (\d{4}-\d{2}-\d{2})T\d{2}:\d{2} -->|#{2,6}\s+(?:[\[【])?(\d{4}-\d{2}-\d{2})(?:[^\r\n]*))[ \t]*\r?(?:\n|$)/gm)]
    .filter((item, index, all) => !(item[2] && index && all[index - 1][1] && all[index - 1].index + all[index - 1][0].length === item.index));
  return markers.map((item, index) => ({
    date: item[1] || item[2],
    text: markdown.slice(item.index + item[0].length, markers[index + 1]?.index ?? markdown.length)
      .replace(/^### \d{4}-\d{2}-\d{2}[ \t]*\r?\n/, "").trim(),
  })).sort((a, b) => a.date.localeCompare(b.date));
}

function alignOpeningTitlePunctuation(title) {
  const node = title.firstChild;
  const opening = node?.nodeType === 3 && /^[（【《〈「『〔［｛]/.exec(node.data);
  if (!opening) return;
  const mark = title.ownerDocument.createElement("span");
  mark.className = "pwn-title-opening-punctuation";
  mark.textContent = opening[0];
  node.deleteData(0, opening[0].length);
  title.prepend(mark);
}

function videoEstablishedDate(data) {
  for (const candidate of [data?.established_date, data?.created]) {
    const value = candidate instanceof Date && Number.isFinite(candidate.getTime()) ? candidate.toISOString() : candidate;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(value)) continue;
    const date = value.slice(0, 10);
    const parsed = new Date(date + "T00:00:00Z");
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return date;
  }
  return "";
}

function compareVideoEstablishedDates(a, b, direction) {
  if (!a.established || !b.established) return Number(!a.established) - Number(!b.established);
  return direction * a.established.localeCompare(b.established);
}

function videoEstablishedDateField(parent, value = dayKey()) {
  const label = parent.createEl("label", { cls: "pwn-video-established-field", text: "创建日期" });
  return label.createEl("input", { type: "date", value, attr: { required: "", min: "0001-01-01", max: "9999-12-31" } });
}

function createSaveIcon(parent, type = "button", label = "保存") {
  const button = parent.createEl("button", { cls: "mod-cta pwn-save-icon",
    attr: { type, title: label, "aria-label": label } });
  setIcon(button, "check");
  return button;
}

function cleanNoteTitle(text) {
  const title = text.replace(/!\[\[[^\]\r\n]*\]\]|!\[[^\]\r\n]*\]\([^\r\n]*?\)/g, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f#^[\]]/g, "").trim().replace(/[. ]+$/, "");
  if (!title) return "";
  return /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(title)
    ? "_" + title : title;
}

function namedNotePath(vault, folder, title, currentPath) {
  const base = folder + "/" + Array.from(title).slice(0, 100).join("").replace(/[. ]+$/, "");
  let path = base + ".md";
  for (let suffix = 2; path !== currentPath && vault.getAbstractFileByPath(path); suffix++) {
    path = base + "-" + suffix + ".md";
  }
  return path;
}

function isImageExtension(extension) {
  return /^(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(extension);
}

function splitReference(markdown) {
  const header = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(markdown);
  if (!header || header.index !== 0) return { header: "", yaml: "", body: markdown };
  return { header: header[0], yaml: header[1], body: markdown.slice(header[0].length).replace(/^\r?\n/, "") };
}

function purchaseTasks(markdown) {
  const { body } = splitReference(markdown);
  const start = markdown.length - body.length;
  const tasks = [];
  let fence = "", inComment = false;
  for (const line of body.matchAll(/[^\r\n]+/g)) {
    const text = line[0];
    const marker = /^\s*(\x60{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
      continue;
    }
    if (!inComment && marker) { fence = marker[1]; continue; }
    const item = !inComment && /^([ \t]*-[ \t]+\[)([ xX])\][ \t]+(\S.*)$/.exec(text);
    if (item) {
      const marker = /[ \t]*<!-- pwn-task:(purchase|todo) -->[ \t]*$/.exec(item[3]);
      const label = (marker ? item[3].slice(0, marker.index) : item[3]).trim();
      if (label) tasks.push({ offset: start + line.index + item[1].length, text: label, completed: item[2] !== " " });
    }
    for (const [token] of text.matchAll(/<!--|-->/g)) inComment = token === "<!--";
  }
  return tasks;
}

function cleanRecordConflictMarkup(text) {
  return text.replace(/<mark\b([^>]*)>([\s\S]*?)<\/mark\s*>/gi, (whole, attrs, value) =>
    /\bclass\s*=\s*(?:"[^"]*\bconflict\b[^"]*"|'[^']*\bconflict\b[^']*'|conflict\b)/i.test(attrs) ? value : whole);
}

function mountRecordTaskEditor(field) {
  field.value = cleanRecordConflictMarkup(field.value);
  const tasks = new Map(purchaseTasks(field.value).map(task => [task.offset, task]));
  if (!tasks.size) return null;
  const editor = field.parentElement.createDiv({ cls: "pwn-record-task-editor" });
  field.after(editor);
  field.hidden = true;
  field.dataset.pwnTaskSource = "";
  let prose = [];
  let offset = 0;
  let firstText;
  const sync = () => {
    field.value = Array.from(editor.children, row => {
      if (row.matches("textarea")) return row.value;
      const text = row.querySelector('input[type="text"]').value.trim();
      return text ? row.dataset.prefix + (row.querySelector('input[type="checkbox"]').checked ? "x" : " ") + "] " + text : null;
    }).filter(value => value !== null).join("\n");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const flush = () => {
    if (!prose.length) return;
    const input = editor.createEl("textarea", { attr: { rows: String(Math.max(2, Math.min(4, prose.length))), "aria-label": "记录正文" } });
    input.value = prose.join("\n");
    firstText ||= input;
    prose = [];
  };
  const addTask = (prefix, text, completed, after) => {
    const row = editor.createDiv({ cls: "pwn-record-task-row" });
    if (after) after.after(row);
    row.dataset.prefix = prefix;
    row.createEl("input", { attr: { type: "checkbox", "aria-label": "完成待办" } }).checked = completed;
    const input = row.createEl("input", { attr: { type: "text", "aria-label": "待办内容" } });
    input.value = text;
    const remove = row.createEl("button", { attr: { type: "button", title: "删除待办", "aria-label": "删除待办" } });
    setIcon(remove, "x");
    remove.onclick = () => {
      const next = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      (next?.matches("textarea") ? next : next?.querySelector('input[type="text"]'))?.focus();
      sync();
    };
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      addTask(prefix, "", false, row).focus();
    });
    return input;
  };
  for (const match of field.value.matchAll(/([^\r\n]*)(\r?\n|$)/g)) {
    if (!match[0]) continue;
    const line = match[1];
    const prefix = /^[ \t]*-[ \t]+\[/.exec(line)?.[0];
    const task = prefix && tasks.get(offset + prefix.length);
    if (task) {
      if (!firstText && !prose.length) prose.push("");
      flush();
      addTask(prefix, task.text, task.completed);
    } else prose.push(line);
    offset += match[0].length;
  }
  flush();
  editor.addEventListener("input", sync);
  return {
    firstText, sync,
    insertRows(items) {
      let last;
      for (const item of items) last = addTask("- [", item, false);
      sync();
      last?.focus();
    },
  };
}
function toggleMarkdownTask(current, snapshot, task, completed) {
  if (current !== snapshot || !/[ xX]/.test(current[task.offset] ?? "")) throw new Error("原文已变化，请从更新后的清单重试");
  return current.slice(0, task.offset) + (completed ? "x" : " ") + current.slice(task.offset + 1);
}

function normalizedNoteTag(value) {
  const tag = String(value ?? "").trim().replace(/^#+/, "");
  return /^(?=.*[\p{L}\p{M}_/-])[\p{L}\p{M}\p{N}_/-]+$/u.test(tag) ? tag : "";
}

const noteTagKey = value => normalizedNoteTag(value).toLowerCase();

function uniqueNoteTags(values) {
  const tags = new Map();
  for (const raw of values) {
    const value = normalizedNoteTag(raw);
    if (value && !tags.has(noteTagKey(value))) tags.set(noteTagKey(value), "#" + value);
  }
  return [...tags.values()];
}

function updateNoteTags(markdown, cachedTags, remove, add) {
  const { header, yaml } = splitReference(markdown);
  const data = yaml ? parseYaml(yaml) : {};
  if (data && (typeof data !== "object" || Array.isArray(data))) throw new Error("无法识别笔记属性");
  const properties = data || {};
  const stored = properties.tags;
  if (stored != null && typeof stored !== "string" && !Array.isArray(stored)) throw new Error("无法识别 tags 属性");
  const tags = Array.isArray(stored) ? stored : stored ? stored.split(/[\s,]+/).filter(Boolean) : [];
  const removeKey = noteTagKey(remove), addKey = noteTagKey(add);
  const inline = cachedTags.map(({ tag, position }) => ({ tag, start: position.start.offset, end: position.end.offset }))
    .filter(({ start }) => start >= header.length).sort((a, b) => a.start - b.start);
  for (const { tag, start, end } of inline) {
    if (markdown.slice(start, end) !== tag) throw new Error("标签索引正在更新，请稍后重试");
  }
  const keptYaml = tags.filter(tag => !removeKey || noteTagKey(tag) !== removeKey);
  const keptInline = inline.filter(item => !removeKey || noteTagKey(item.tag) !== removeKey);
  if (addKey && ![...keptYaml, ...keptInline.map(item => item.tag)].some(tag => noteTagKey(tag) === addKey)) {
    keptYaml.push(normalizedNoteTag(add));
  }
  const yamlChanged = keptYaml.length !== tags.length || keptYaml.some((tag, index) => tag !== tags[index]);
  if (yamlChanged) {
    if (keptYaml.length) properties.tags = keptYaml;
    else delete properties.tags;
  }
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const frontmatter = yamlChanged
    ? (header.startsWith("\uFEFF") ? "\uFEFF" : "") + "---" + eol +
      (Object.keys(properties).length ? stringifyYaml(properties).trimEnd().replace(/\r?\n/g, eol) + eol : "") + "---" + eol + (header ? "" : eol)
    : header;
  let text = frontmatter, cursor = header.length;
  const positions = [];
  for (const item of inline) {
    if (item.start < cursor) continue;
    text += markdown.slice(cursor, item.start);
    if (!removeKey || noteTagKey(item.tag) !== removeKey) {
      const start = text.length;
      text += item.tag;
      positions.push({ tag: item.tag, position: { start: { offset: start }, end: { offset: text.length } } });
    }
    cursor = item.end;
  }
  text += markdown.slice(cursor);
  return { text, positions, selected: uniqueNoteTags([...keptYaml, ...keptInline.map(item => item.tag)]) };
}

const videoSuffixTags = ["#视频截图", "#评论区截图", "#直播截图", "#长期更新"];
function videoDisplayMetadata(title, fileTags) {
  const legacyCapture = title.match(/^\s*[（(](视频截图|评论区截图|直播截图)[）)]\s*(.+)$/u);
  const suffixTags = videoSuffixTags.filter(tag => fileTags.includes(tag) || legacyCapture?.[1] === tag.slice(1));
  const name = legacyCapture ? legacyCapture[2] : title;
  const displayTitle = fileTags.includes("#长期更新") ? name.replace(/\s*[（(]长期更新[）)]\s*$/, "").trim() || name : name;
  return { displayTitle, suffixTags };
}
const roots = { capture: "随时记录", projects: "手工项目", video: "视频记录", techniques: "手工项目/工艺经验", resources: "手工项目/工艺经验/资料备忘", config: "生活资料/软件配置", life: "生活资料/学习记录", reading: "生活资料/阅读笔记" };
const inside = (path, dir) => !!dir && (path === dir || path.startsWith(dir + "/"));
function directoryGroup(folder, root) {
  if (!folder || folder === "/" || folder === root || (!folder.includes("/") && /^\d{2}-/.test(folder))) return "未分类";
  return folder.split("/").at(-1);
}

const BOARD_PREVIEW_LIMIT = Platform.isMobile ? 3 : 6;
const folderItem = item => Array.isArray(item?.children);

const safeTrashPath = path => /^\.trash\/(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\]+\.md$/i.test(path) &&
  path.split("/").every(part => part && part !== ".." && part !== ".");

async function vaultTrashNotes(adapter) {
  if (!await adapter.exists(".trash")) return [];
  const pending = [".trash"], seen = new Set(), notes = [];
  while (pending.length) {
    const folder = pending.pop();
    if (seen.has(folder)) continue;
    seen.add(folder);
    const { files, folders } = await adapter.list(folder);
    notes.push(...files.filter(safeTrashPath));
    pending.push(...folders.filter(path => path.startsWith(folder + "/") && path.split("/").every(part => part && part !== ".." && part !== ".")));
  }
  return notes;
}

async function ensureFolder(vault, path) {
  if (folderItem(vault.getAbstractFileByPath(path))) return;
  if (path.includes("/")) await ensureFolder(vault, path.slice(0, path.lastIndexOf("/")));
  try { await vault.createFolder(path); }
  catch (error) { if (!folderItem(vault.getAbstractFileByPath(path))) throw error; }
}

class WorkbenchSettings extends PluginSettingTab {
  display() {
    this.containerEl.empty();
    this.containerEl.createEl("h2", { text: "个人工作台" });
    this.containerEl.createEl("p", { text: "这里设置四个板块对应的文件夹。一般不用改，自动识别即可；只有移动过文件夹、识别不对时才需要手动指定。" });
    new Setting(this.containerEl).setName("插件更新").setDesc("当前版本 " + this.plugin.manifest.version + "。新版本发布在 GitHub 上，点检查更新即可一键升级，更新前会自动备份旧版。")
      .addButton(button => button.setButtonText("检查更新").onClick(() => void this.plugin.checkForUpdate(true)));
    const plugin = this.plugin;
    const directories = plugin.app.vault.getAllLoadedFiles().filter(folderItem).map(item => item.path).filter(path => path && path !== "/").sort();
    const labels = { ...roots, reading: "阅读笔记", video: "视频记录", techniqueCapture: "新增技巧存放", referenceCapture: "新增参考存放" };
    for (const [key, label] of Object.entries(labels)) {
      new Setting(this.containerEl).setName(label).addDropdown(dropdown => {
        dropdown.addOption("", key === "reading" ? "自动识别 · " + plugin.directory("reading") : "自动识别");
        for (const path of directories) dropdown.addOption(path, path);
        dropdown.setValue(plugin.directories[key] || "").onChange(path => plugin.setDirectory(key, path));
      });
    }
  }
}

function prepareResponsiveTables(root) {
  for (const table of root.querySelectorAll("table")) {
    const headers = table.tHead?.rows[0]?.cells;
    const rows = Array.from(table.tBodies).flatMap(body => Array.from(body.rows));
    if (!headers || headers.length < 2 || table.tHead.rows.length !== 1 || !rows.length ||
      rows.some(row => row.cells.length !== headers.length) ||
      table.querySelector("table, [colspan], [rowspan]")) continue;
    table.classList.add("pwn-responsive-table");
    table.setAttribute("role", "table");
    for (const row of [table.tHead.rows[0], ...rows]) row.setAttribute("role", "row");
    for (const header of headers) header.setAttribute("role", "columnheader");
    for (const row of rows) {
      Array.from(row.cells).forEach((cell, index) => {
        cell.setAttribute("role", "cell");
        cell.dataset.pwnColumn = headers[index].textContent.trim();
        cell.classList.toggle("pwn-table-empty", !cell.textContent.trim() && !cell.querySelector("a, img, svg, audio, video, input, .internal-embed"));
      });
    }
  }
}

function findWorkbenchImageEmbeds(snapshot, text, cachedEmbeds, sourceRange) {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  const escaped = normalized.split("\n").map(line => line.replace(/[.*+?^$\u007b\u007d()|[\]\\]/g, "\\$&"));
  const sectionPattern = new RegExp(escaped.join("\\r?\\n"), "g");
  const startOffset = sourceRange?.start ?? 0;
  const searchable = sourceRange ? snapshot.slice(startOffset, sourceRange.end) : snapshot;
  if (sourceRange && searchable !== sourceRange.raw) return [];
  const match = sectionPattern.exec(searchable);
  if (match && sectionPattern.exec(searchable)) return [];
  const section = match ? { text: match[0], offset: startOffset + match.index }
    : sourceRange ? { text: searchable, offset: startOffset } : null;
  const offsets = new Map();
  for (const embed of cachedEmbeds) {
    const { start, end } = embed.position;
    if (snapshot.slice(start.offset, end.offset) !== embed.original) continue;
    if (!normalized.includes(embed.original.replace(/\r\n/g, "\n"))) continue;
    if (section && (start.offset < section.offset || end.offset > section.offset + section.text.length)) continue;
    offsets.set(start.offset, embed);
  }
  if (section) {
    // Obsidian can omit external Markdown images from the embed cache.
    const imagePattern = /!\[\[([^\r\n|\]]+)(?:\|[^\]\r\n]*)?\]\]|!\[(?:\\.|[^\]\\\r\n])*\]\(\s*(?:<([^>\r\n]+)>|((?:\\.|[^\s()\\])+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)/g;
    for (const match of section.text.matchAll(imagePattern)) {
      const offset = section.offset + match.index;
      if (!normalized.includes(match[0].replace(/\r\n/g, "\n"))) continue;
      offsets.set(offset, { link: (match[1] || match[2] || match[3]).replace(/\\([\\()])/g, "$1"),
        original: match[0], position: { start: { offset }, end: { offset: offset + match[0].length } } });
    }
  }
  return [...offsets.values()].sort((a, b) => a.position.start.offset - b.position.start.offset);
}

function bindWorkbenchImageResize(app, target, text, sourcePath, sourceRange) {
  const file = app.vault.getAbstractFileByPath(sourcePath);
  if (file?.extension !== "md") return;
  const rootImages = [...target.querySelectorAll("img")].filter(img =>
    !img.closest(".markdown-embed, .vml-item, .callout-icon"));
  if (!rootImages.length) return;
  const imageSource = url => {
    try {
      const src = new URL(url, target.ownerDocument.baseURI);
      return src.protocol === "app:" ? src.host + decodeURI(src.pathname) : src.href;
    } catch { return ""; }
  };
  const matchesImage = (embed, img) => {
    if (/^https?:\/\//i.test(embed.link)) return imageSource(embed.link) === imageSource(img.src);
    const path = embed.link.replace(/\|[^|]*$/, "").split("#")[0];
    let decoded = path;
    try { decoded = decodeURIComponent(path); } catch { /* Keep literal path. */ }
    const attachment = app.metadataCache.getFirstLinkpathDest(path, sourcePath)
      || app.metadataCache.getFirstLinkpathDest(decoded, sourcePath);
    if (!attachment) return false;
    if (imageSource(app.vault.getResourcePath(attachment)) === imageSource(img.src)) return true;
    const renderedLink = img.closest(".image-embed")?.getAttribute("src");
    return !!renderedLink && app.metadataCache.getFirstLinkpathDest(renderedLink.split("|")[0], sourcePath)?.path === attachment.path;
  };
  for (const img of rootImages) {
    const applyWidth = width => {
      img.style.width = width + "px";
      img.style.height = "auto";
      img.style.maxHeight = "none";
    };
    const savedWidth = Number(img.getAttribute("width"));
    if (savedWidth > 0) applyWidth(savedWidth);
    let opened = false, previousTap;
    const open = event => {
      event.preventDefault();
      event.stopPropagation();
      if (opened) return;
      opened = true;
      const dialog = new WorkbenchModal(app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle("调整图片大小");
      dialog.onClose = () => { opened = false; };
      const form = dialog.contentEl.createEl("form");
      const label = form.createEl("label", { text: "宽度（像素）" });
      const currentWidth = Number(img.getAttribute("width")) || Math.round(img.getBoundingClientRect().width) || 320;
      const input = label.createEl("input", { type: "number", value: String(currentWidth),
        attr: { min: "1", max: "10000", step: "1", required: "" } });
      const status = form.createEl("p", { attr: { role: "status" } });
      const save = form.createEl("button", { text: "保存", cls: "mod-cta", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled || !input.reportValidity()) return;
        const width = input.valueAsNumber;
        save.disabled = true;
        try {
          const snapshot = await app.vault.read(file);
          const embeds = findWorkbenchImageEmbeds(snapshot, text, app.metadataCache.getFileCache(file)?.embeds || [], sourceRange)
            .filter(embed => matchesImage(embed, img));
          const occurrences = rootImages.filter(image => imageSource(image.src) === imageSource(img.src));
          const embed = embeds.length === occurrences.length ? embeds[occurrences.indexOf(img)] : undefined;
          if (!embed) throw new Error("无法定位这张图片在原笔记中的位置");
          const { start, end } = embed.position;
          const original = embed.original;
          const wiki = /^(!\[\[)([^\r\n]+)(\]\])$/.exec(original);
          const markdown = /^(!\[)([^\]\r\n]*)(\]\([\s\S]+\))$/.exec(original);
          const match = wiki || markdown;
          if (!match) throw new Error("此图片引用格式暂不支持调整");
          let name = match[2].replace(/\|\d+(?:x\d+)?$/, "");
          if (markdown && /^\d+(?:x\d+)?$/.test(name)) name = "";
          const replacement = match[1] + (name ? name + "|" : "") + width + match[3];
          if (snapshot.slice(start.offset, end.offset) !== original) throw new Error("笔记已更新，请重新打开后再试");
          await app.vault.process(file, current => {
            if (current !== snapshot) throw new Error("笔记已更新，请重新打开后再试");
            return current.slice(0, start.offset) + replacement + current.slice(end.offset);
          });
          if (sourceRange) {
            const relativeStart = start.offset - sourceRange.start;
            const relativeEnd = end.offset - sourceRange.start;
            sourceRange.raw = sourceRange.raw.slice(0, relativeStart) + replacement + sourceRange.raw.slice(relativeEnd);
            sourceRange.end += replacement.length - original.length;
          }
          let textOffset = -1;
          for (const candidate of embeds) {
            if (candidate.original !== original) continue;
            textOffset = text.indexOf(original, textOffset + 1);
            if (textOffset < 0 || candidate === embed) break;
          }
          if (textOffset >= 0) text = text.slice(0, textOffset) + replacement + text.slice(textOffset + original.length);
          img.setAttribute("width", String(width));
          img.removeAttribute("height");
          applyWidth(width);
          dialog.close();
        } catch (error) {
          status.setText(String(error.message ?? error));
          save.disabled = false;
        }
      };
      dialog.open();
      input.focus();
      input.select();
    };
    img.addEventListener("dblclick", open);
    img.addEventListener("pointerup", event => {
      if (event.pointerType !== "touch") return;
      const now = Date.now();
      if (previousTap && now - previousTap.time < 350 &&
        Math.hypot(event.clientX - previousTap.x, event.clientY - previousTap.y) < 24) {
        previousTap = undefined;
        open(event);
      } else previousTap = { time: now, x: event.clientX, y: event.clientY };
    });
  }
}


function parameterColumn(text) {
  return text.replace(/[*_`]/g, "").trim().replace(/\s+/g, " ").toLowerCase();
}

function parameterCells(line) {
  const text = line.trim();
  if (!text.includes("|")) return [];
  const cells = [];
  let cell = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "\\" && i + 1 < text.length) cell += char + text[++i];
    else if (char === "|") { cells.push(cell.trim()); cell = ""; }
    else cell += char;
  }
  cells.push(cell.trim());
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|") && cells.at(-1) === "") cells.pop();
  return cells;
}

function parameterTables(markdown) {
  const lines = [...markdown.matchAll(/([^\r\n]*)(?:\r\n|\n|$)/g)];
  const tables = [];
  let section = "", fence = "", yaml = /^﻿?---[ \t]*(?:\r?\n)/.test(markdown);
  for (let i = 0; i < lines.length; i++) {
    const current = lines[i][1];
    if (yaml) {
      if (i && /^(?:---|\.\.\.)[ \t]*$/.test(current)) yaml = false;
      continue;
    }
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(current);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
      continue;
    }
    if (fence || /^ {4}|\t/.test(current)) continue;
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(current);
    if (heading) { section = heading[1]; continue; }
    const headers = parameterCells(current);
    const divider = parameterCells(lines[i + 1]?.[1] || "");
    if (!headers.some(Boolean) || divider.length !== headers.length || !divider.every(cell => /^:?-+:?$/.test(cell))) continue;
    const rows = [], records = [];
    let skippedHeaders = 0, malformed = false;
    let last = i + 1;
    for (let j = last + 1; j < lines.length; j++) {
      const line = lines[j][1];
      const cells = parameterCells(line);
      if (!cells.length || /^ {0,3}#{1,6}\s/.test(line)) break;
      if (cells.length !== headers.length) { malformed = true; break; }
      last = j;
      if (cells.every(value => /^:?-+:?$/.test(value))) continue;
      if (cells.every((value, k) => parameterColumn(value) === parameterColumn(headers[k]))) skippedHeaders++;
      else if (cells.some(Boolean)) {
        rows.push(cells);
        records.push({ start: lines[j].index, end: lines[j].index + line.length });
      }
    }
    const end = lines[last].index + lines[last][1].length;
    tables.push({ section, headers, rows, records, start: lines[i].index, end, skippedHeaders, malformed });
    i = last;
  }
  return tables;
}

function parameterPastedGroups(text) {
  const input = text.trim().replace(/^\x60{3,}(?:markdown|md)?[ \t]*\r?\n([\s\S]*)\r?\n\x60{3,}[ \t]*$/i, "$1");
  const tables = parameterTables(input);
  if (tables.some(table => table.malformed)) throw new Error("表格中有行的列数与表头不一致，请核对原文。");
  if (tables.length) return tables.filter(table => table.rows.length);
  const groups = [];
  let section = "", fields = new Map();
  const flush = () => {
    if (!fields.size) return;
    groups.push({ section, headers: [...fields.keys()], rows: [[...fields.values()]] });
    fields = new Map();
  };
  for (const line of input.split(/\r?\n/)) {
    const title = /^ {0,3}#{1,6}\s+(.+)$/.exec(line);
    if (title) { flush(); section = title[1].trim(); continue; }
    if (!line.trim()) { flush(); continue; }
    const field = /^\s*[-*+]\s+([^:：]+?)\s*[:：]\s*(.+)$/.exec(line);
    if (!field) throw new Error("请粘贴 Markdown 表格，或使用「- 字段：值」格式；用空行分开多条记录。");
    const key = field[1].trim();
    if ([...fields.keys()].some(name => parameterColumn(name) === parameterColumn(key))) flush();
    fields.set(key, field[2].trim());
  }
  flush();
  return groups;
}

function alignParameterRows(group, table) {
  const headers = table.headers.map(parameterColumn);
  const fields = group.headers.map(parameterColumn);
  if (new Set(fields.filter(Boolean)).size !== fields.filter(Boolean).length ||
    new Set(headers.filter(Boolean)).size !== headers.filter(Boolean).length) throw new Error("有重名字段，请先在原文区分列名。");
  const indexes = fields.map(field => field ? headers.indexOf(field) : -1);
  const unknown = group.headers.filter((_, i) => indexes[i] < 0 && (fields[i] || group.rows.some(row => row[i])));
  if (unknown.length) throw new Error("无法匹配字段：" + unknown.map(value => value || "无列名").join("、"));
  if (!indexes.some(i => i >= 0)) throw new Error("没有可匹配的字段。");
  return group.rows.map(row => {
    const mapped = headers.map(() => "");
    for (const [i, column] of indexes.entries()) if (column >= 0) mapped[column] = row[i] || "";
    return mapped;
  });
}

function parameterRow(values) {
  const cell = value => String(value ?? "").replace(/\r?\n/g, "<br>").replace(/\\.|[|]/g, token => token === "|" ? "\\|" : token);
  return "| " + values.map(cell).join(" | ") + " |";
}

function parameterMarkdown(headers, rows = []) {
  return [parameterRow(headers), parameterRow(headers.map(() => "---")), ...rows.map(parameterRow)].join("\n");
}

function editParameterTableStructure(markdown, table, title, headers, order = headers.map((_, index) => index < table.headers.length ? index : -1)) {
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const block = markdown.slice(table.start, table.end);
  const reordered = order.length !== table.headers.length || order.some((column, index) => column !== index);
  const changedHeaders = reordered || headers.some((name, index) => name !== table.headers[index]);
  const nextBlock = !changedHeaders ? block : block.split(/\r?\n/).map((line, index) => {
    const cells = parameterCells(line);
    if (index === 0 || cells.every((value, cell) => parameterColumn(value) === parameterColumn(table.headers[cell]))) {
      return parameterRow(headers);
    }
    if (index === 1 || cells.every(value => /^:?-+:?$/.test(value))) {
      return parameterRow(order.map(column => cells[column] ?? "---"));
    }
    return reordered ? parameterRow(order.map(column => cells[column] ?? "")) : line;
  }).join(eol);
  let before = markdown.slice(0, table.start);
  if (title && title !== table.section) {
    const heading = /(^|\r?\n)( {0,3}#{1,6}[ \t]+)([^\r\n]+)((?:\r?\n[ \t]*)+)$/u.exec(before);
    if (heading && heading[3].replace(/\s*#+\s*$/, "").trim() === table.section) {
      before = before.slice(0, heading.index) + heading[1] + heading[2] + title + heading[4];
    } else {
      const separator = before.endsWith(eol + eol) ? "" : before.endsWith(eol) ? eol : before ? eol + eol : "";
      before += separator + "## " + title + eol + eol;
    }
  }
  return before + nextBlock + markdown.slice(table.end);
}

function parameterListTables(markdown) {
  let fence = "";
  const masked = markdown.replace(/^[^\r\n]*/gm, line => {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (!fence && !marker) return line;
    if (!fence) fence = marker[1];
    else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
    return " ".repeat(line.length);
  });
  const groups = [];
  const blocks = [...masked.matchAll(/^ {0,3}#{2,6}[ \t]+([^\r\n]+)\r?\n((?:(?!^ {0,3}#{1,6}[ \t])[\s\S])*?)(?=^ {0,3}#{1,6}[ \t]|(?![\s\S]))/gm)];
  for (const match of blocks) {
    const [, section, content] = match;
    const clean = content.trim();
    if (!clean || !clean.split(/\r?\n/).every(line => !line.trim() || /^\s*[-*+]\s+[^:：]+[:：]\s*\S/.test(line))) continue;
    const rows = parameterPastedGroups(clean);
    const headers = rows[0]?.headers;
    if (!headers || headers.length < 2 || new Set(headers.map(parameterColumn)).size !== headers.length) continue;
    const aligned = [];
    try { for (const row of rows) aligned.push(...alignParameterRows(row, { headers })); }
    catch { continue; }
    const records = [];
    const offset = match.index + match[0].indexOf("\n") + 1;
    let record, seen = new Set();
    for (const line of content.matchAll(/([^\r\n]*)(?:\r\n|\n|$)/g)) {
      const field = /^\s*[-*+]\s+([^:：]+?)\s*[:：]\s*(.+)$/.exec(line[1]);
      if (!field) { record = undefined; seen = new Set(); continue; }
      const column = parameterColumn(field[1]);
      if (seen.has(column)) { record = undefined; seen = new Set(); }
      const start = offset + line.index;
      if (!record) { record = { start }; records.push(record); }
      record.end = start + line[1].length;
      seen.add(column);
    }
    groups.push({ section: section.trim(), headers, rows: aligned, records: records.length === aligned.length ? records : [],
      end: match.index + match[0].trimEnd().length, format: "list" });
  }
  return groups;
}

function parameterAppend(markdown, batches, tables = []) {
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  let result = markdown;
  for (const [offset, rows] of [...batches.entries()].sort((a, b) => b[0] - a[0])) {
    const table = tables.find(item => item.end === offset);
    const written = table?.format === "list"
      ? newline + rows.map(row => row.flatMap((value, i) => value ? ["- " + table.headers[i] + "：" + value.replace(/\r?\n/g, "<br>")] : []).join(newline)).join(newline + newline)
      : rows.map(parameterRow).join(newline);
    result = result.slice(0, offset) + newline + written + result.slice(offset);
  }
  return result;
}


function parameterProfile(file, markdown) {
  if (file.extension !== "md" && !/\.md$/i.test(file.path)) return "";
  const yaml = splitReference(markdown).yaml;
  let data;
  try { data = parseYaml(yaml) || {}; } catch { data = {}; }
  const label = [data.类型, data.type, file.basename].filter(Boolean).join(" ");
  const equipment = /设备档案|设备规格|雕刻机档案|材料档案|设备信息/.test(label + " " + file.parent?.path);
  const tables = parameterTables(markdown).filter(table => !table.malformed);
  const lists = parameterListTables(markdown);
  const structural = [...tables, ...lists].some(table => {
    const fields = table.headers.map(parameterColumn).join(" ");
    const signals = [/转速|rpm/, /进给|下刀/, /切深|深度/, /功率/, /遍数/, /速度/, /行程|工作区/, /规格|刀柄/];
    return signals.filter(pattern => pattern.test(fields)).length >= 2 &&
      /材料|木料|工艺|工序|规格|刀具|参数|速度/.test(fields);
  });
  const targeted = data.workbench_type === "parameter" || /参数|速查|设备档案|材料档案|设备规格|雕刻机档案|软件配置档案/.test(label) ||
    /(?:^|\/)(?:参数速查|设备信息)(?:\/|$)/.test(file.path);
  if (!(targeted || structural) || !(tables.length || lists.length)) return "";
  return equipment ? "equipment" : "parameters";
}

function comparableParameterText(value) {
  return String(value).replace(/\\([\\|])/g, "$1").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
}

function parameterFieldText(raw) {
  const wrapped = /^(\*\*\*|\*\*|___|__|~~|==|\*|_)(.+)\1$/.exec(raw);
  const value = wrapped ? wrapped[2] : raw;
  const complex = /[\x60<>]|!?\[\[|\[[^\]]+\]\(|\*\*|__|~~|==|(?:^|\s)[*_]\S/.test(value);
  return { text: value.replace(/\\\|/g, "|"), wrap: wrapped?.[1] || "", complex };
}

function locateParameterTable(sources, heading, labels, values) {
  const matching = sources.filter(table => !table.format && table.headers.length === labels.length &&
    table.headers.every((label, i) => parameterColumn(label) === parameterColumn(labels[i])) &&
    table.rows.length === values.length &&
    table.rows.every((row, index) => row.every((value, column) => comparableParameterText(value) === values[index][column])));
  const sameSection = matching.filter(table => parameterColumn(table.section) === parameterColumn(heading));
  if (sameSection.length === 1) return sameSection[0];
  if (matching.length === 1) return matching[0];
}

function renderParameterGroups(body, selections, sources, editRecord, equipment = false) {
  const groups = [];
  const dimensions = new Map();
  const rowCaption = (parent, tag, cls, content, source, index) => {
    const interactive = source?.records[index] && !content.querySelector("a, button, input, select");
    const name = parent.createEl(interactive ? "button" : tag, { cls: cls + (interactive ? " pwn-parameter-edit-name" : ""),
      attr: interactive ? { type: "button", title: "编辑此条参数", "aria-label": "编辑 " + content.textContent.trim() } : {} });
    name.append(...content.childNodes);
    if (interactive) name.onclick = () => editRecord(source, index);
  };
  const addValue = (key, value) => {
    if (!value) return;
    if (!dimensions.has(key)) dimensions.set(key, new Set());
    dimensions.get(key).add(value);
  };
  let heading = "", sectionHeading;
  const sectionGroups = new Map();
  const compactComparison = body.classList.contains("pwn-parameter-silver-comparison");
  const nodes = [...body.querySelectorAll("h2, h3, h4, table, ul, ol, p")];
  const equipmentGroup = () => {
    if (!equipment || !sectionHeading || !heading || heading === "记录时间轴" || /^\d{4}-\d{2}-\d{2}/.test(heading)) return;
    if (!sectionGroups.has(sectionHeading)) {
      const card = body.ownerDocument.createElement("section");
      card.className = "pwn-parameter-group";
      sectionHeading.before(card);
      card.append(sectionHeading);
      const group = { card, heading, rows: [] };
      groups.push(group);
      sectionGroups.set(sectionHeading, group);
    }
    return sectionGroups.get(sectionHeading);
  };
  const newGroup = (before, name) => {
    const card = body.ownerDocument.createElement("section");
    card.className = "pwn-parameter-group";
    before.replaceWith(card);
    const group = { card, heading: name, rows: [] };
    groups.push(group);
    return group;
  };
  for (const node of nodes) {
    if (node.closest(".internal-embed, blockquote, .callout, li") || node.parentElement?.closest("table, ul, ol")) continue;
    if (node.tagName === "H2") { sectionHeading = node; heading = node.textContent.trim(); continue; }
    if (node.tagName === "TABLE") {
      if (node.tHead?.rows.length !== 1 || node.querySelector("table, [rowspan], [colspan]")) continue;
      const labels = [...node.tHead.rows[0].cells].map(cell => cell.textContent.trim());
      const rows = [...node.tBodies].flatMap(part => [...part.rows]).filter(row => [...row.cells].some(cell => cell.textContent.trim()));
      if (labels.length < 2 || rows.some(row => row.cells.length !== labels.length)) continue;
      const values = rows.map(row => [...row.cells].map(cell => comparableParameterText(cell.textContent)));
      const source = locateParameterTable(sources, heading, labels, values);
      const wrapper = node.parentElement.matches(".pwn-table-scroll") ? node.parentElement : node;
      const target = equipmentGroup();
      const group = target || newGroup(wrapper, heading);
      if (target) wrapper.remove();
      const first = parameterColumn(labels[0]);
      const contrast = first === "参数" && labels.length > 2;
      const keyValue = labels.length === 2 && ["项目", "参数", "字段"].includes(first);
      const processHeading = /(?:线刻|雕刻|切割|镶嵌|开槽|打磨|浮雕)/.test(heading) ? heading : "";
      if (processHeading) addValue("工艺", processHeading);
      if (contrast) {
        for (const label of labels.slice(1)) addValue("规格", label);
        if (compactComparison && rows.length) {
          const legend = group.card.createDiv({ cls: "pwn-parameter-spec-legend", attr: { "aria-hidden": "true" } });
          legend.createSpan({ text: "参数" });
          const specs = legend.createDiv({ cls: "pwn-parameter-spec-legend-values" });
          group.legend = labels.slice(1).map(label => ({ label, element: specs.createSpan({ text: label }) }));
        }
      }
      for (const [index, row] of rows.entries()) {
        const item = group.card.createDiv({ cls: "pwn-parameter-row" + (keyValue ? " pwn-parameter-keyvalue" : "") +
          (compactComparison && contrast ? " pwn-parameter-comparison-row" : "") });
        const fields = new Map();
        if (processHeading) fields.set("工艺", processHeading);
        const specs = [];
        group.rows.push({ item, fields, specs, searchable: [group.heading, ...labels, ...values[index]].join(" ").toLocaleLowerCase() });
        if (keyValue) {
          rowCaption(item, "span", "pwn-parameter-key", row.cells[0], source, index);
          item.createEl("span", { cls: "pwn-parameter-value" }).append(...row.cells[1].childNodes);
        } else {
          const core = label => /^(?:主轴)?(?:转速|进给(?:速度)?|单层切深|切深|速度|功率|遍数)(?:\s|$|[（(])/.test(label);
          const compact = !contrast && labels.filter(core).length >= 2 && /^(材料|木料|工序|工艺)$/.test(labels[0]);
          let footer;
          if (compact || contrast) {
            const header = item.createDiv({ cls: "pwn-parameter-item-header" });
            rowCaption(header, "strong", "pwn-parameter-row-title", row.cells[0], source, index);
            if (compact && processHeading) header.createSpan({ cls: "pwn-laser-process", text: processHeading });
          }
          const metrics = item.createEl("dl", { cls: "pwn-parameter-metrics" });
          if (compact) item.addClass("pwn-parameter-compact-row");
          for (const [column, label] of labels.entries()) {
            const cell = row.cells[column], value = values[index][column];
            if (!value) continue;
            if (!contrast && /^(?:材料|木料|工艺|工序|规格)$/.test(label)) {
              const key = label === "材料" ? "木料" : label;
              const normalized = key === "木料" ? laserMaterialGroup(value) : value;
              fields.set(key, normalized);
              addValue(key, normalized);
            }
            if ((compact || contrast) && column === 0) continue;
            if (compact && !core(label)) footer ??= item.createEl("dl", { cls: "pwn-parameter-item-notes" });
            const area = compact && !core(label) ? footer : metrics;
            const metric = area.createDiv({ cls: "pwn-parameter-metric" });
            if (contrast) { metric.classList.add("pwn-parameter-spec"); specs.push({ metric, label, value }); }
            if (!compact && /工序|材料|木料|刀具|走刀|结果|效果|日期|备注/.test(label)) metric.classList.add("pwn-parameter-wide");
            metric.createEl("dt", { text: label || "补充" });
            const valueElement = metric.createEl("dd");
            if (!compact && !contrast && column === values[index].findIndex(Boolean)) rowCaption(valueElement, "span", "pwn-parameter-key", cell, source, index);
            else valueElement.append(...cell.childNodes);
          }
        }
      }
      if (!rows.length) group.card.createEl("p", { cls: "pwn-empty", text: "还没有参数，可用「新增 / 导入」填写。" });
      continue;
    }
    if (node.tagName === "UL") {
      const items = [...node.children];
      const fields = items.map(item => /^([^:：]+?)[:：]\s*(.+)$/.exec(item.textContent.trim()));
      if (fields.length >= 2 && fields.every(Boolean)) {
        const labels = fields.map(field => field[1].trim());
        const values = fields.map(field => comparableParameterText(field[2]));
        const candidates = sources.filter(src => src.format === "list" &&
          src.headers.length === labels.length &&
          src.headers.every((label, i) => parameterColumn(label) === parameterColumn(labels[i])));
        const matching = candidates.flatMap(src => src.rows.flatMap((row, index) =>
          row.every((value, i) => comparableParameterText(value) === values[i]) ? [{src,index}] : []));
        if (matching.length === 1) {
          const target = equipmentGroup();
          const group = target || newGroup(node, heading);
          if (target) node.remove();
          const item = group.card.createDiv({ cls: "pwn-parameter-row pwn-parameter-list-row" });
          const [match] = matching;
          if (match.src.records[match.index]) {
            const edit = item.createEl("button", { text: labels[0] + " · " + values[0],
              cls: "pwn-parameter-row-title pwn-parameter-edit-name", attr: { type: "button", title: "编辑此组参数" } });
            edit.onclick = () => editRecord(match.src, match.index);
          }
          item.append(node);
          group.rows.push({ item, fields: new Map(), specs: [], searchable: [heading, ...labels, ...values].join(" ").toLocaleLowerCase() });
          continue;
        }
      }
    }
    equipmentGroup()?.card.append(node);
  }
  if (!groups.length) return;
  for (const group of groups) addValue("分组", group.heading);
  const toolbar = body.createDiv({ cls: "pwn-parameter-filters" });
  body.prepend(toolbar);
  const toolRow = toolbar.createDiv({ cls: "pwn-parameter-tool-row" });
  const input = collapsibleSearch(toolRow, "查找参数、规格或备注", undefined, selections.get("关键词"), toolbar);
  const toggle = toolRow.createEl("button", { cls: "pwn-control pwn-filter-pill pwn-parameter-filter-toggle",
    attr: { type: "button", "aria-expanded": "false" } });
  const filterPanel = toolbar.createDiv({ cls: "pwn-parameter-filter-panel", attr: { hidden: "" } });
  toggle.onclick = () => {
    filterPanel.hidden = !filterPanel.hidden;
    toggle.setAttribute("aria-expanded", String(!filterPanel.hidden));
  };
  const status = toolbar.createEl("p", { cls: "pwn-empty", text: "没有符合条件的参数", attr: { role: "status", hidden: "" } });
  const controls = [];
  const update = () => {
    const tokens = input.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    let visible = 0;
    const specValue = selections.get("规格");
    for (const { key, value, button } of controls) button.setAttribute("aria-pressed", String((selections.get(key) || "") === value));
    for (const group of groups) {
      for (const { label, element } of group.legend || []) element.hidden = Boolean(specValue && specValue !== label);
      let matches = 0;
      for (const { item, fields, specs, searchable } of group.rows) {
        const allowed = [...selections].every(([key, value]) => !value || ["规格","关键词","分组"].includes(key) || fields.get(key) === value);
        const activeSpecs = specs.filter(spec => !specValue || spec.label === specValue);
        for (const spec of specs) spec.metric.hidden = !activeSpecs.includes(spec);
        item.hidden = !allowed || (specs.length > 0 && !activeSpecs.length) || !tokens.every(token => searchable.includes(token));
        if (!item.hidden) matches++;
      }
      const section = selections.get("分组");
      const hasRows = group.rows.length > 0;
      group.card.hidden = Boolean(section && group.heading !== section) ||
        (hasRows ? !matches : !tokens.every(token => group.card.textContent.toLocaleLowerCase().includes(token)));
      if (!group.card.hidden) visible++;
    }
    status.hidden = visible > 0;
    const active = [...selections].filter(([key, value]) => key !== "关键词" && value);
    toggle.setText(active.length ? "筛选 · " + active.length : "筛选");
    toggle.title = active.length ? active.map(([, value]) => value).join(" · ") : "展开参数筛选";
  };
  input.oninput = () => { selections.set("关键词", input.value); update(); };
  for (const key of selections.keys()) if (key !== "关键词" && !dimensions.get(key)?.has(selections.get(key))) selections.delete(key);
  for (const [key, values] of dimensions) {
    if (values.size < 2) continue;
    const row = filterPanel.createDiv({ cls: "pwn-laser-filter-row", attr: { role: "group", "aria-label": key } });
    for (const value of ["", ...values]) {
      const button = row.createEl("button", { cls: "pwn-filter-pill pwn-control", text: value || "全部" + key, attr: { type: "button" } });
      button.onclick = () => { selections.set(key, value); update(); };
      controls.push({ key, value, button });
    }
  }
  const sort = toolRow.createEl("select", { attr: { "aria-label": "参数排序" } });
  for (const [value, label] of [["", "原顺序"], ["asc", "名称升序"], ["desc", "名称降序"]]) sort.createEl("option", { value, text: label });
  const applySort = () => {
    for (const group of groups) {
      const containers = new Set(group.rows.map(row => row.item.parentElement));
      for (const parent of containers) {
        const original = group.rows.filter(row => row.item.parentElement === parent).map(row => row.item);
        const ordered = [...original];
        const name = item => item.querySelector(".pwn-parameter-row-title, .pwn-parameter-edit-name")?.textContent || item.textContent;
        if (sort.value) ordered.sort((a, b) => name(a).localeCompare(name(b), "zh-CN", { numeric: true }) * (sort.value === "desc" ? -1 : 1));
        const slots = [...parent.children].filter(item => original.includes(item)).map(item => {
          const slot = parent.ownerDocument.createComment("");
          item.before(slot);
          return slot;
        });
        slots.forEach((slot, index) => slot.replaceWith(ordered[index]));
      }
    }
  };
  sort.value = selections.parameterSort || "";
  sort.onchange = () => { selections.parameterSort = sort.value; applySort(); };
  replaceNativeSelect(sort);
  if (sort.value) applySort();
  toggle.hidden = !controls.length;
  update();
  return toolRow;
}

function collapsibleSearch(parent, label, placeholder = label, value = "", fieldParent) {
  const group = parent.createDiv({ cls: "pwn-compact-search" });
  const input = (fieldParent || group).createEl("input", {
    type: "search", value, attr: { placeholder, "aria-label": label },
  });
  const trigger = group.createEl("button", { cls: "pwn-compact-search-toggle", attr: { type: "button" } });
  trigger.onclick = () => {
    if (!input.hidden) return close();
    update(true);
    input.focus();
  };
  const update = expanded => {
    input.hidden = !expanded;
    trigger.setAttribute("aria-expanded", String(expanded));
    const action = expanded ? "清空并关闭搜索" : label;
    trigger.setAttribute("aria-label", action);
    trigger.title = action;
    setIcon(trigger, expanded ? "x" : "search");
  };
  const close = () => {
    const hadQuery = input.value !== "";
    input.value = "";
    update(false);
    if (hadQuery) input.dispatchEvent(new (input.ownerDocument.defaultView.Event)("input", { bubbles: true }));
    trigger.focus();
  };
  input.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  update(Boolean(value));
  return input;
}

function laserMaterialGroup(material) {
  return material.replace(/\s+\d+(?:[.,]\d+)?\s*mm\s*$/i, "").trim() || material;
}

async function renderWorkbenchMarkdown(app, text, target, sourcePath, component, sourceRange) {
  target.classList.add("pwn-markdown-content", "markdown-rendered");
  await MarkdownRenderer.render(app, text, target, sourcePath, component);
  bindWorkbenchImageResize(app, target, text, sourcePath, sourceRange);
  for (const anchor of target.querySelectorAll("a.internal-link")) {
    const link = anchor.getAttribute("data-href") || anchor.getAttribute("href") || "";
    const path = link.split("#")[0];
    if (!path.includes("/") || anchor.childElementCount) continue;
    let decoded = link;
    try { decoded = decodeURIComponent(link); } catch { /* Keep literal path. */ }
    if (![link, decoded, link.replace(/\.md(?=#|$)/, ""), decoded.replace(/\.md(?=#|$)/, "")].includes(anchor.textContent.trim())) continue;
    const note = app.metadataCache.getFirstLinkpathDest(path, sourcePath)
      || app.metadataCache.getFirstLinkpathDest(decoded.split("#")[0], sourcePath);
    if (note?.extension === "md") anchor.textContent = note.basename + decoded.slice(decoded.split("#")[0].length);
  }
  prepareResponsiveTables(target);
  if (target.closest(".pwn-detail-shell") && !target.closest(".pwn-timeline-item")) {
    let previousDate;
    for (const heading of target.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      const date = /^\d{4}-\d{2}-\d{2}\b/.exec(heading.textContent.trim())?.[0];
      if (!date) continue;
      if (previousDate && date !== previousDate) heading.classList.add("pwn-timeline-date-break");
      previousDate = date;
    }
  }
  if (target.closest(".pwn-document-reader") && !target.closest(".pwn-timeline-item")) {
    let leading = target.firstElementChild;
    while (leading?.matches("div, section")) leading = leading.firstElementChild;
    if (leading?.matches("h2") && leading.textContent.trim() === "记录时间轴") leading.remove();
  }
  if (target.classList.contains("pwn-timeline-item-body")) {
    const tagLines = [...target.children].filter(node => node.matches("p") && node.querySelector("a.tag") &&
      [...node.childNodes].every(child => child.nodeType === 3 ? !child.textContent.trim()
        : child.matches?.("a.tag, br")));
    if (tagLines.length) {
      const tags = target.createDiv({ cls: "pwn-timeline-tags" });
      tags.append(...tagLines);
    }
    for (const anchor of target.querySelectorAll("a.internal-link")) {
      anchor.addEventListener("click", event => {
        const link = anchor.getAttribute("data-href") || anchor.getAttribute("href");
        if (!link || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        void app.workspace.openLinkText(link, sourcePath, event.ctrlKey || event.metaKey)
          .catch(error => new Notice("打开关联笔记失败：" + String(error.message ?? error)));
      });
    }
  }
  for (const table of target.querySelectorAll("table")) {
    if (table.parentElement.classList.contains("pwn-table-scroll")) continue;
    const wrapper = target.ownerDocument.createElement("div");
    wrapper.className = "pwn-table-scroll";
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", "表格，可横向滚动");
    table.before(wrapper);
    wrapper.append(table);
  }
}

function setModeIcon(button, editing, label = "编辑") {
  button.classList.add("pwn-mode-icon");
  button.type = "button";
  button.title = editing ? "返回阅读" : label;
  button.setAttribute("aria-label", button.title);
  setIcon(button, editing ? "book-open" : "pencil-line");
  return button;
}

function bindMarkdownEditor({ edit, form, previews, fields, load, persist, render, onBegin, onMode, draft }) {
  form.classList.add("pwn-markdown-editor");
  edit.classList.add("pwn-markdown-edit");
  const editLabel = edit.textContent.trim() || "编辑";
  let suspended = false;
  const actions = form.createDiv({ cls: "pwn-actions pwn-markdown-actions" });
  const cancel = actions.createEl("button", { text: "取消" });
  const save = actions.createEl("button", { text: "保存", cls: "mod-cta" });
  const setMode = active => {
    form.hidden = !active;
    setModeIcon(edit, active, editLabel);
    edit.setAttribute("aria-pressed", String(active));
    for (const preview of previews) preview.hidden = active;
    onMode?.();
  };
  const begin = () => {
    if (!form.hidden) return;
    if (!suspended) {
      load?.();
      for (const field of fields) editorBaselines.set(field, field.value);
      draft?.restore();
    }
    suspended = false;
    onBegin?.();
    setMode(true);
    fields[0].focus();
  };
  edit.onclick = () => {
    if (form.hidden) begin();
    else if (!save.disabled) { suspended = true; setMode(false); edit.focus(); }
  };
  cancel.onclick = () => {
    draft?.clear();
    suspended = false;
    load?.();
    setMode(false);
    edit.focus();
  };
  save.onclick = async () => {
    if (save.disabled) return;
    const unchanged = fields.every(field => field.value === editorBaselines.get(field));
    if (unchanged && !form.querySelector(".pwn-video-attachments > button")) {
      draft?.clear();
      setMode(false);
      if (!finishInputSave(save)) edit.focus();
      return;
    }
    for (const control of [save, cancel, edit, ...fields]) control.disabled = true;
    try {
      await persist();
      draft?.clear();
      setMode(false);
      if (!finishInputSave(save)) {
        await render?.();
        edit.focus();
      }
      new Notice("已保存");
    } catch (error) {
      new Notice("保存失败：" + String(error.message ?? error));
    } finally {
      for (const control of [save, cancel, edit, ...fields]) control.disabled = false;
    }
  };
  form.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing || save.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    cancel.click();
  });
  setMode(false);
  return { begin, save };
}

class RecordStore {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
  }

  kind(path) {
    const folder = path.slice(0, path.lastIndexOf("/"));
    if (!path.endsWith(".md")) return;
    const dir = key => this.plugin.directory(key);
    if (inside(folder, dir("video"))) return;
    if (inside(folder, dir("projects"))) return "project";
    if (inside(folder, dir("resources")) && !this.plugin.isConfig(folder)) return "reference";

  }

  async list() {
    const { vault, metadataCache } = this.app;
    const files = vault.getMarkdownFiles().filter(file => this.kind(file.path))
      .sort((left, right) => right.stat.mtime - left.stat.mtime);
    const records = await Promise.all(files.map(async file => {
      const data = metadataCache.getFileCache(file)?.frontmatter ?? {};
      const folderKind = this.kind(file.path);
      const kind = folderKind;
      if (kind !== "reference" && data.workbench_type && data.workbench_type !== kind) return null;
      if (kind === "inbox" && data.workbench_inbox_processed) return null;
      let title = typeof data.title === "string" ? data.title.trim() : "";
      const hasProjectTitle = !!title && !/^\d{4}-\d{2}-\d{2}T|^未命名/.test(title);
      if (kind === "reference") title = title.replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, "").trim();
      const body = !title || kind === "project" || kind === "reference" ? await vault.cachedRead(file).catch(() => "") : "";
      if (!title) {
        title = body.replace(/^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
          .split(/\r?\n/).map(line => line.trim()).find(line => line && !/^!?\[\[|^!\[|^<!--/.test(line))?.replace(/^#+\s+/, "");
      }
      return { file, kind, title: title || file.basename, activity: projectTimeline(splitReference(body).body).at(-1)?.when,
        updated: data.updated, created: data.created, hasProjectTitle, status: typeof data.status === "string" ? data.status.trim() : "", category: typeof data.technique_category === "string" ? data.technique_category : "", completed: data.completed === true, pinned: data.workbench_pinned === true,
        reminder: typeof data.task_reminder === "string" ? data.task_reminder : "",
        note: typeof data.workbench_task_note === "string" ? data.workbench_task_note : "",
        source: data.workbench_project_source, finished: data.workbench_project_finished === true,
        latest: kind === "project" ? projectTimeline(splitReference(body).body).filter(entry => entry.body.split(/\r?\n/).some(line => line.trim() && !/^(?:测试[\d一二三]*|测试测试测试|test[\d ]*)$/i.test(line.trim()))).at(-1) : undefined,
        references: Array.isArray(data.workbench_references) ? data.workbench_references.filter(path => typeof path === "string") : [],
        plan: String(data.scheduled_date ?? ""), due: String(data.due_date ?? ""),
        time: data.all_day === true ? "" : String(data.scheduled_time ?? ""),
        end: data.all_day === true ? "" : String(data.scheduled_end ?? ""), repeat: data.scheduled_repeat };
    }));
    return records.filter(Boolean);
  }

  async create({ kind, body, plan, due, time, title, source, category, tags, attachments = [], named = false, destination }) {
    const { vault } = this.app;
    const created = new Date().toISOString();
    const data = { workbench_type: kind, created, title: title ?? (body.split(/\r?\n/, 1)[0] || attachments[0]?.name || "") };
    if (kind === "task") data.completed = false;
    if (kind === "technique" && category) data.technique_category = category;
    if (kind === "reference" && category) data.category = category;
    if (tags?.length) data.tags = tags;
    if (kind === "project") {
      Object.assign(data, { type: "project", status: "制作中", category: null, main_material: null,
        updated: created, time_spent: null, material_cost: null, tags: tags ?? [], cover: null });
      if (source) data.workbench_project_source = source;
      body = "## 记录时间轴\n\n### " + formatTimelineStamp(localTimestamp()) + "\n\n" + body.trim();
    }
    applySchedule(data, { kind, plan, due, time });
    const folder = destination || (kind === "reference" || kind === "technique" ? this.plugin.directory(kind + "Capture")
      : kind === "project" ? this.plugin.directory("projects") : null);
    if (!folder) throw new Error("此记录类型没有存放目录");
    await ensureFolder(vault, folder);
    const base = folder + "/" + created.replace(/[:.]/g, "-");
    let path = named ? namedNotePath(vault, folder, data.title) : base + ".md";
    for (let suffix = 2; vault.getAbstractFileByPath(path); suffix++) path = base + "-" + suffix + ".md";
    return this.withAttachments(path, attachments, links => {
      const content = links.length ? [body.trimEnd(), ...links].filter(Boolean).join("\n\n") : body;
      return vault.create(path, "---\n" + stringifyYaml(data).trimEnd() + "\n---\n\n" + content + "\n");
    });
  }

  async convertReference(file, title) {
    const existing = projectsByReference(await this.list()).get(file.path);
    if (existing && existing.file.path !== file.path) return existing;
    let projectTitle = title;
    await this.app.fileManager.processFrontMatter(file, data => {
      if (data.workbench_type === "project") {
        projectTitle = data.title || title;
        return;
      }
      if (data.workbench_type && data.workbench_type !== "reference") throw new Error("这篇笔记已更改类型");
      data.workbench_type = "project";
      data.title = title;
      data.workbench_project_started_at = new Date().toISOString();
    });
    return { file, title: projectTitle };
  }

  async addProgress(file, when, text, attachments) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(when)) throw new Error("请选择制作时间");
    const original = await this.app.vault.read(file);
    const previous = splitReference(original).body.trimEnd();
    const entry = "### " + when.replace("T", " ") + "\n\n" + text.trim();
    await this.updateReference(file, original, file.basename, [previous, entry].filter(Boolean).join("\n\n"), false, attachments);
  }

  async saveProjectSummary(file, summary, issues) {
    await this.app.fileManager.processFrontMatter(file, data => {
      if (summary) data.workbench_project_summary = summary;
      else delete data.workbench_project_summary;
      if (issues) data.workbench_project_issues = issues;
      else delete data.workbench_project_issues;
    });
  }

  async setProjectStatus(file, status) {
    const finished = status === "已完成";
    await this.app.fileManager.processFrontMatter(file, data => {
      data.status = status;
      if (finished) {
        data.workbench_project_finished = true;
        data.workbench_project_finished_at = new Date().toISOString();
      } else {
        delete data.workbench_project_finished;
        delete data.workbench_project_finished_at;
      }
    });
  }

  async updateReference(file, original, title, body, titleChanged, attachments = [], category, status) {
    const parts = splitReference(original);
    const newline = original.includes("\r\n") ? "\r\n" : "\n";
    const comparableBody = value => value.replace(/\r\n/g, "\n").trimEnd();
    if (!titleChanged && !attachments.length && category === undefined && status === undefined &&
      comparableBody(body) === comparableBody(parts.body)) return;
    let header = parts.header;
    if (titleChanged || !header || category !== undefined || status !== undefined) {
      const data = parts.yaml ? parseYaml(parts.yaml) ?? {} : {};
      if (typeof data !== "object" || Array.isArray(data)) throw new Error("无法读取笔记属性");
      data.title = title;
      if (category !== undefined) data.category = category;
      if (status !== undefined) data.status = status;
      header = ["---", stringifyYaml(data).trimEnd().replace(/\r?\n/g, newline), "---", ""].join(newline);
    }
    const { vault } = this.app;
    const requireUnchanged = current => {
      requireConflictFreeNote(current);
      if (current !== original) throw new Error("笔记已在别处修改，请打开原笔记核对后再试");
    };
    if (attachments.length) requireUnchanged(await vault.read(file));
    await this.withAttachments(file.path, attachments, links => {
      const content = links.length ? [body.trimEnd(), ...links].filter(Boolean).join("\n\n") : body;
      const text = content.replace(/\r?\n/g, newline);
      const prefix = header.endsWith("\n") ? header : header + newline;
      return vault.process(file, current => {
        requireUnchanged(current);
        return prefix + newline + text + (text && !text.endsWith("\n") ? newline : "");
      });
    });
  }

  async withAttachments(notePath, attachments, write) {
    const { vault, fileManager } = this.app;
    const created = [];
    try {
      const links = [];
      if (attachments.length) await ensureFolder(vault, mediaFolder);
      for (const attachment of attachments) {
        const name = attachment.name.replace(/[<>:"/\\|?*#^\[\]\r\n]/g, "_");
        const path = mediaFolder + "/" + globalThis.crypto.randomUUID() + "-" + name;
        const saved = await vault.createBinary(path, await attachment.arrayBuffer());
        created.push(saved);
        const link = fileManager.generateMarkdownLink(saved, notePath);
        links.push((isImageExtension(saved.extension) || attachment.type.startsWith("audio/") ? "!" : "") + link);
      }
      return await write(links);
    } catch (error) {
      const leftover = [];
      for (const attachment of created) {
        try {
          await fileManager.trashFile(attachment);
        } catch {
          leftover.push(attachment.path);
        }
      }
      if (leftover.length) throw new Error((error.message ?? String(error)) + "。未能回收附件：" + leftover.join("、"));
      throw error;
    }
  }

  async update(record, title, schedule, referenceChanges, note, reminder) {
    await this.app.fileManager.processFrontMatter(record.file, data => {
      if (schedule) {
        const next = { ...data };
        applySchedule(next, { ...schedule, kind: record.kind });
        for (const key of ["scheduled_date", "scheduled_time", "scheduled_end", "due_date", "all_day", "scheduled", "due"]) {
          if (Object.hasOwn(next, key)) data[key] = next[key];
          else delete data[key];
        }
      }
      data.title = title;
      if (record.kind === "task" && note !== undefined) {
        if (note) data.workbench_task_note = note;
        else delete data.workbench_task_note;
      }
      if (record.kind === "task" && reminder !== undefined) {
        if (reminder) data.task_reminder = reminder;
        else delete data.task_reminder;
      }
      if (referenceChanges?.size) {
        const paths = new Set(Array.isArray(data.workbench_references) ? data.workbench_references : []);
        for (const [path, checked] of referenceChanges) {
          if (checked) paths.add(path);
          else paths.delete(path);
        }
        if (paths.size) data.workbench_references = [...paths];
        else delete data.workbench_references;
      }
    });
  }

  async complete(file, completed) {
    await this.app.fileManager.processFrontMatter(file, data => { data.completed = completed; });
  }
}

function projectsByReference(records) {
  const projects = new Map();
  for (const project of records.filter(record => record.kind === "project")) {
    const path = project.source || project.file.path;
    const existing = projects.get(path);
    if (!existing || (existing.finished && !project.finished)) projects.set(path, project);
  }
  return projects;
}

class WorkbenchView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.store = new RecordStore(this.app, this.plugin);
  }

  getViewType() { return VIEW; }
  getDisplayText() { return this.boardTitle ?? "个人工作台"; }
  getIcon() { return "layout-dashboard"; }

  async onOpen() {
    this.contentEl.empty();
    const page = this.contentEl.createDiv({ cls: Platform.isMobile ? "pwn pwn-mobile-board" : "pwn" });
    const masthead = page.createDiv({ cls: "pwn-home-heading" });
    const homeTitle = masthead.createEl("h1", { text: "首页" });
    const columns = page.createDiv({ cls: "pwn-columns" });
    const createCard = (parent, extra = "") => parent.createEl("section", { cls: ["pwn-card", extra].filter(Boolean).join(" ") });
    const section = (title) => {
      const card = createCard(columns);
      card.createEl("h2", { text: title });
      return card;
    };
    let activeSection;
    const saveDocumentOrdering = () => void this.plugin.saveWorkbenchState(state => state)
      .catch(error => new Notice("排序保存失败：" + String(error.message ?? error)));
    const pinnedFirst = (items, key) => [...items].sort((a, b) =>
      Number(this.plugin.pinned.has(key(b))) - Number(this.plugin.pinned.has(key(a))));
    const togglePin = async (key, redraw) => {
      const pinned = !this.plugin.pinned.has(key);
      if (pinned) this.plugin.pinned.add(key);
      else this.plugin.pinned.delete(key);
      try {
        await this.plugin.saveWorkbenchState(state => state);
        redraw();
        new Notice(pinned ? "已置顶" : "已取消置顶");
      } catch (error) {
        if (pinned) this.plugin.pinned.delete(key);
        else this.plugin.pinned.add(key);
        new Notice("置顶保存失败：" + String(error.message ?? error));
      }
    };
    const recordPinKey = (file, item) => {
      const hash = Array.from(item.body || item.text || "").reduce((value, char) =>
        (Math.imul(value, 31) + char.codePointAt(0)) | 0, 0);
      return file.path + "#记录#" + [item.when || item.date || item.label, hash].join("#");
    };
    const sortTimeline = (file, items) => pinnedFirst(items, item => recordPinKey(file, item));
    const closeSortMenu = () => activeChoiceMenus.get(page.ownerDocument)?.close();
    this.register(closeSortMenu);
    let homeScroll = 0;
    const visibleEntries = (entries, card) => activeSection === card ? entries : entries.slice(0, 3);
    const referenceCard = section(sectionLabels.reference);
    const referenceAdd = referenceCard.createEl("button", { text: "＋ 记参考", cls: "mod-cta" });
    referenceAdd.onclick = () => quickNote("reference");
    const referenceResults = referenceCard.createDiv();
    const projects = createCard(page, "pwn-projects");
    const projectHeader = projects.createDiv({ cls: "pwn-project-header" });
    projectHeader.createEl("h2", { text: "制作项目" });
    const newProject = projectHeader.createEl("button", { text: "新建项目", cls: "mod-cta" });
    const projectRows = projects.createEl("ul");
    const projectFilter = projects.createEl("select", { cls: "pwn-project-filter", attr: { "aria-label": "项目状态" } });
    for (const [value, text] of [["active", "制作中"], ["finished", "已完工"], ["all", "全部"]]) {
      projectFilter.createEl("option", { value, text });
    }
    const agenda = createCard(page, "pwn-agenda");
    agenda.createEl("h2", { text: sectionLabels.event });
    const calendarLayout = agenda.createDiv({ cls: "pwn-calendar-layout" });
    const calendar = calendarLayout.createDiv({ cls: "pwn-calendar" });
    const toolbar = calendar.createDiv({ cls: "pwn-calendar-toolbar" });
    const iconButton = (parent, label, icon, action) => {
      const button = parent.createEl("button", { cls: "pwn-control pwn-control-icon", attr: { type: "button", title: label, "aria-label": label } });
      setIcon(button, icon);
      button.onclick = action;
      return button;
    };
    iconButton(toolbar, "上个月", "chevron-left", () => shiftMonth(-1));
    const monthLabel = toolbar.createEl("strong");
    iconButton(toolbar, "下个月", "chevron-right", () => shiftMonth(1));
    toolbar.createEl("button", { text: "今天" }).onclick = () => {
      selectedDay = dayKey();
      showAllSchedules = false;
      month = new Date();
      render();
    };
    const calendarGrid = calendar.createDiv({ cls: "pwn-calendar-grid" });
    const daily = calendarLayout.createDiv();
    const scheduleHeader = daily.createDiv({ cls: "pwn-schedule-header" });
    const dayLabel = scheduleHeader.createEl("h3");
    const allButton = scheduleHeader.createEl("button", { text: "全部日程", attr: { "aria-pressed": "false" } });
    let showAllSchedules = false;
    allButton.onclick = () => {
      showAllSchedules = !showAllSchedules;
      renderCalendar();
    };
    const eventRows = daily.createEl("ul");
    let selectedDay = dayKey();
    let month = new Date();
    const shiftMonth = step => {
      month = new Date(month.getFullYear(), month.getMonth() + step, 1);
      const firstDay = dayKey(month);
      const today = dayKey();
      selectedDay = firstDay.slice(0, 7) === today.slice(0, 7) ? today : firstDay;
      renderCalendar();
    };
    const inbox = page.createEl("details", { cls: "pwn-card pwn-agenda" });
    inbox.createEl("summary", { text: "最近暂存" });
    const inboxRows = inbox.createEl("ul");
    const learningFolder = () => {
      const lifeRoot = this.plugin.directory("life");
      return (this.app.vault.getAbstractFileByPath(lifeRoot)?.children || [])
        .find(folder => folderItem(folder) && /学习感悟/.test(folder.name))?.path || lifeRoot;
    };
    const learning = createCard(page, "pwn-projects");
    const learningHeader = learning.createDiv({ cls: "pwn-project-header" });
    learningHeader.createEl("h2", { text: "学习感悟" });
    const learningSearch = collapsibleSearch(learningHeader, "搜索学习感悟", "搜索主题、日期或标签");
    const learningRows = learning.createEl("ul", { cls: "pwn-document-list" });
    const renderLearning = () => {
      learningRows.empty();
      const entries = this.app.vault.getMarkdownFiles()
        .filter(file => file.parent?.path === learningFolder() && !file.basename.startsWith("00-"))
        .sort((a, b) => b.basename.localeCompare(a.basename));
      const query = learningSearch.value.trim().replace(/^#/, "").toLowerCase();
      const matches = entries.map(file => {
        const tags = noteTags(file);
        const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const title = taggedNoteTitle(file, metadata);
        const date = String(metadata?.date || file.basename.match(/\d{4}-\d{2}-\d{2}/)?.[0] || dayKey(new Date(file.stat.ctime))).slice(0, 10);
        return { file, title, tags, date };
      }).filter(item => activeSection !== learning || !query ||
        [item.date, item.title, ...item.tags].join(" ").toLowerCase().includes(query));
      if (!matches.length) learningRows.createEl("li", {
        text: entries.length ? "没有匹配的学习感悟" : "还没有每日记录",
      });
      for (const { file, title, date, tags } of visibleEntries(sortedCard(matches, learning), learning)) {
        const entry = learningRows.createEl("li");
        bindDeleteGesture(entry, "删除", target => removeNote(file, title, undefined, undefined, target), undefined, () => moveNote(file, title), undefined, undefined, file);
        const row = entry.createDiv();
        row.createEl("button", { cls: "pwn-link", text: title }).onclick = () => open(file);
        row.createEl("small", { text: date });
        renderNoteTags(row, tags.slice(0, 2));
      }
    };
    const techniques = createCard(page, "pwn-projects");
    const techniquesHeader = techniques.createDiv({ cls: "pwn-project-header" });
    techniquesHeader.createEl("h2", { text: "工艺与经验" });
    const newTechnique = techniquesHeader.createEl("button", { text: "记录技巧", cls: "mod-cta" });
    newTechnique.onclick = () => quickNote("technique");
    const techniqueRows = techniques.createDiv();
    agenda.remove();
    inbox.remove();

    const cnc = createCard(page, "pwn-projects");
    const cncHeader = cnc.createDiv({ cls: "pwn-project-header" });
    cncHeader.createEl("h2", { text: "CNC 资料" });
    const cncTools = cnc.createDiv({ cls: "pwn-capture-toolbar" });
    const cncSearch = collapsibleSearch(cncTools, "搜索 CNC 资料", "搜索 CNC 标题或正文");
    const cncAdd = cncTools.createEl("button", { text: "记一条" });
    const cncRows = cnc.createDiv();
    const cncInbox = this.plugin.directory("techniques") + "/CNC记录";
    const cncGroups = ["设备档案", "刀具", "加工参数", "实作记录", "待分组"];
    let cncRevision = 0;
    const renderCnc = async () => {
      const revision = ++cncRevision;
      if (activeSection !== cnc) return;
      const groups = new Map(cncGroups.map(group => [group, []]));
      const query = cncSearch.value.trim().toLowerCase();
      const entries = await Promise.all(this.app.vault.getMarkdownFiles().map(async file => {
        const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const title = typeof metadata?.title === "string" ? metadata.title : file.basename;
        const path = file.path;
        const canGroup = path.startsWith(cncInbox + "/");
        const savedGroup = metadata?.workbench_cnc_group;
        const group = canGroup ? (groups.has(savedGroup) ? savedGroup : "待分组")
          : this.plugin.isConfig(path) && /cnc/i.test(file.basename) ? "设备档案"
          : ["projects", "techniques", "resources"].some(key => inside(path, this.plugin.directory(key))) &&
            /CNC.*刀具|刀具.*CNC/i.test(file.basename) ? "刀具"
          : inside(path, this.plugin.directory("techniques")) && /参数/.test(file.parent?.name || "") && /cnc/i.test(path) ? "加工参数"
          : ["projects", "techniques"].some(key => inside(path, this.plugin.directory(key))) && /cnc/i.test(path) ? "实作记录"
          : undefined;
        if (!group) return;
        if (query && !title.toLowerCase().includes(query) &&
          !(await this.app.vault.cachedRead(file)).toLowerCase().includes(query)) return;
        return { file, group, title, canGroup };
      }));
      if (revision !== cncRevision || activeSection !== cnc) return;
      cncRows.empty();
      for (const entry of sortedCard(entries.filter(Boolean), cnc, item => item.group)) {
        groups.get(entry.group).push(entry);
      }
      const populated = [...groups].filter(([, items]) => items.length);
      const empty = query ? [] : [...groups].filter(([, items]) => !items.length);
      const ranked = sortedCard(populated.map(([group, items]) => ({ ...items[0], group })), cnc, item => item.group);
      for (const [group, items] of [...ranked.map(item => [item.group, groups.get(item.group)]), ...empty]) {
        const section = cncRows.createEl("section", { cls: "pwn-technique-group" });
        section.createEl("h3", { text: group });
        const list = section.createEl("ul", { cls: "pwn-document-list" });
        for (const { file, title, canGroup } of items) {
          const row = list.createEl("li", { cls: "pwn-cnc-row" });
          const button = row.createEl("button", { text: title, cls: "pwn-link" });
          alignOpeningTitlePunctuation(button);
          button.onclick = () => open(file);
          bindDeleteGesture(row, "删除", target => removeNote(file, title, undefined, undefined, target), () => button, () => moveNote(file, title), undefined, undefined, file);
          if (!canGroup) continue;
          const picker = row.createEl("select", { attr: { "aria-label": "为「" + title + "」分组" } });
          picker.createEl("option", { value: "", text: group === "待分组" ? "分组…" : "更改分组…" });
          for (const option of cncGroups) {
            if (option !== group) picker.createEl("option", { value: option, text: option });
          }
          replaceNativeSelect(picker);
          picker.onchange = async () => {
            const selected = picker.value;
            if (!selected || picker.disabled) return;
            picker.disabled = true;
            try {
              await this.app.fileManager.processFrontMatter(file, data => {
                if (selected === "待分组") delete data.workbench_cnc_group;
                else data.workbench_cnc_group = selected;
              });
              refreshCnc();
            } catch (error) {
              new Notice("保存 CNC 分组失败：" + String(error));
            } finally {
              picker.value = "";
              picker.disabled = false;
            }
          };
        }
        if (!items.length) list.createEl("li", { text: "暂无记录", cls: "pwn-empty" });
      }
      if (!cncRows.childElementCount) cncRows.createEl("p", { text: "没有匹配的 CNC 资料" });
    };
    const refreshCnc = () => void renderCnc().catch(error => new Notice("读取 CNC 资料失败：" + String(error)));
    cncSearch.oninput = refreshCnc;
    cncAdd.onclick = () => {
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle("记一条 CNC 记录");
      const note = dialog.contentEl.createEl("textarea", {
        cls: "pwn-cnc-note",
        attr: { rows: "8", placeholder: "第一行写标题，换行写正文", "aria-label": "CNC 记录" },
      });
      const actions = dialog.contentEl.createDiv({ cls: "pwn-actions" });
      const save = actions.createEl("button", { text: "保存", cls: "mod-cta" });
      save.onclick = async () => {
        const [first, ...lines] = note.value.trim().split(/\r?\n/);
        if (!first || save.disabled) { note.focus(); return; }
        save.disabled = true;
        note.disabled = true;
        try {
          const { vault } = this.app;
          await ensureFolder(vault, cncInbox);
          const created = new Date().toISOString();
          await vault.create(cncInbox + "/" + created.replace(/[:.]/g, "-") + ".md",
            "---\n" + stringifyYaml({ title: first.trim(), created, tags: ["CNC"] }).trimEnd() +
            "\n---\n\n" + lines.join("\n").trim() + "\n");
          cncSearch.value = "";
          dialog.close();
          refreshCnc();
        } catch (error) {
          new Notice("保存 CNC 记录失败：" + String(error));
        } finally {
          save.disabled = false;
          note.disabled = false;
        }
      };
      dialog.open();
      note.focus();
    };
    const back = page.createEl("button", { text: "返回工作台", cls: "pwn-section-back pwn-view-entry" });
    masthead.prepend(back);
    const videoFolder = () => this.plugin.directory("video");
    const handsOnRoot = "手工项目/动手项目";
    const isHandsOn = path => inside(path, handsOnRoot);
    const bgmFolder = () => videoFolder() + "/BGM 歌单";
    const videoStates = ["点子", "制作中", "已完成", "已发布"];
    const isArchivedVideo = state => state === "已完成" || state === "已发布";
    const videoState = value => {
      const state = typeof value === "string" ? value.trim() : "";
      if (state === "拍摄中" || state === "剪辑中") return "制作中";
      return videoStates.includes(state) ? state : videoStates[0];
    };
    const handsOnStates = ["点子", "完善中", "制作中", "已完成", "已发布"];
    const handsOnState = value => value?.trim?.() === "完善中" ? "完善中" : videoState(value);
    const handsOnPriority = ["制作中", "完善中", "点子", "已完成", "已发布"];
    const cardSortMode = path => this.plugin.makingCardSort[path] ?? (isHandsOn(path) ? this.plugin.handsOnSort : "recent");
    const cardSortOptions = path => [
      ["recent", "最新在前"], ["oldest", "最早在前"], ...(inside(path, "手工项目") ? [["status", "按状态排序"]] : []),
      ...(isHandsOn(path) ? [["idea", "选题优先"]] : []),
    ].map(([value, text]) => ({ value, text, selected: cardSortMode(path) === value }));
    const setCardSort = async (path, value) => {
      const previous = this.plugin.makingCardSort[path];
      this.plugin.makingCardSort[path] = value;
      try { await this.plugin.saveWorkbenchState(state => state); }
      catch (error) {
        if (this.plugin.makingCardSort[path] === value) {
          if (previous === undefined) delete this.plugin.makingCardSort[path];
          else this.plugin.makingCardSort[path] = previous;
        }
        throw error;
      }
      if (path === handsOnRoot) renderHomeProjects();
      render();
    };
    const showCardSort = (button, path, name, context) =>
      choiceMenu(button, name + "排序", cardSortOptions(path), value => setCardSort(path, value), "end", context);
    const projectStates = ["构思中", "制作中", "已完成"];
    const techniqueCategories = ["设备参数", "技巧", "问题解决", "未分类"];
    const searchableBoards = () => [
      [this.plugin.directory("capture"), "随时记录"], [videoFolder(), "视频记录"],
      ["手工项目", "手工项目"], ["生活资料", "资料库"],
    ];
    const searchVault = async (input, results, scope, isCurrent) => {
      const query = input.value.trim();
      const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
      results.empty();
      if (!words.length || !isCurrent()) return;
      const boards = searchableBoards();
      const files = this.app.vault.getMarkdownFiles().filter(file =>
        scope ? inside(file.path, scope) : boards.some(([root]) => inside(file.path, root)));
      const matches = await Promise.all(files.map(async file => {
        const meta = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const title = this.plugin.readingDisplay[file.path]?.title || taggedNoteTitle(file, meta);
        const tags = noteTags(file);
        const text = (await this.app.vault.cachedRead(file).catch(() => "")).toLocaleLowerCase();
        const haystack = [title, file.path, ...tags, text].join(" ").toLocaleLowerCase();
        if (!words.every(word => word.startsWith("#") ? tags.some(tag => {
          const normalized = tag.toLocaleLowerCase();
          return normalized === word || normalized.startsWith(word + "/");
        }) : haystack.includes(word))) return null;
        return { file, title, tags };
      }));
      if (!isCurrent() || !results.isConnected) return;
      results.empty();
      const ordered = matches.filter(Boolean).sort((a, b) => b.file.stat.mtime - a.file.stat.mtime);
      results.createEl("h3", { text: ordered.length ? "搜索结果 · " + ordered.length + " 条" : "没有匹配的笔记" });
      const groups = scope ? [["", ordered]] : boards.map(([root, name]) =>
        [name, ordered.filter(({ file }) => inside(file.path, root))]);
      for (const [name, entries] of groups) {
        if (!entries.length) continue;
        if (name) results.createEl("h4", { text: name });
        const list = results.createEl("ul");
        for (const { file, title, tags } of entries) {
          const row = list.createEl("li");
          row.createEl("button", { cls: "pwn-link", text: String(title) }).onclick = () => {
            const path = file.path;
            if (inside(path, bgmFolder())) return void openDetail(file, () => showBgm(file));
            if (inside(path, this.plugin.directory("video"))) return void openDetail(file, () => showVideo(file));
            if (inside(path, this.plugin.directory("reading"))) return void openDetail(file, () => showReading(file, title));
            if (isHandsOn(path)) return void openDetail(file, () => showVideo(file));
            if (inside(path, "手工项目") || inside(path, this.plugin.directory("capture"))) return void openDetail(file, () => showPlainCraft(file, title));
            if (inside(path, this.plugin.directory("projects"))) return void openDetail(file, () => openProject(file, title));
            if (inside(path, this.plugin.directory("resources"))) return void openDetail(file, () => previewReference(file, title));
            const kind = this.plugin.isConfig(path) ? "config" : inside(path, "生活资料") ? "life" : inside(path, "手工项目") ? "technique" : "";
            if (kind) return void openDetail(file, () => techniqueDetail(file, title, false, kind === "technique", kind));
            void open(file);
          };
          row.createEl("small", { cls: "pwn-row-preview", text: [file.parent?.path, ...tags.slice(0, 3)].filter(Boolean).join(" · ") });
        }
      }
    };
    const boardSearch = (toolbar, parent, label, placeholder, redraw, scope, direct = () => false, extraActions = []) => {
      const panel = parent.createDiv({ cls: "pwn-board-search" });
      const field = panel.createDiv({ cls: "pwn-board-search-field" });
      const input = field.createEl("input", { attr: { type: "search", placeholder, "aria-label": label } });
      const results = panel.createDiv({ cls: "pwn-vault-search-results", attr: { "aria-live": "polite" } });
      const scopeLabel = panel.createEl("label", { cls: "pwn-search-scope" });
      const cross = scopeLabel.createEl("input", { attr: { type: "checkbox" } });
      scopeLabel.createSpan({ text: "同时搜全部板块" });
      results.before(scopeLabel);
      let timer, revision = 0;
      this.register(() => { revision++; clearTimeout(timer); });
      const update = () => {
        clearTimeout(timer);
        results.empty();
        const request = ++revision;
        if (input.value.trim()) timer = setTimeout(() => {
          void searchVault(input, results, cross.checked ? "" : scope(), () => request === revision)
            .catch(error => new Notice("搜索失败：" + String(error.message ?? error)));
        }, 160);
      };
      const toggle = open => {
        if (!open) cross.checked = false;
        panel.hidden = !open;
        const directSearch = direct();
        const title = directSearch ? label : "更多操作";
        button.title = title;
        button.setAttribute("aria-label", title);
        button.setAttribute("aria-haspopup", directSearch ? "false" : "menu");
        button.setAttribute("aria-expanded", String(directSearch && open));
        setIcon(button, directSearch ? "search" : "ellipsis");
        if (open) input.focus();
      };
      const closeSearch = () => {
        input.value = "";
        cross.checked = false;
        toggle(false);
        input.blur();
        (button.hidden ? toolbar.querySelector("button[aria-label='分类操作']") : button)?.focus({ preventScroll: true });
        redraw();
        update();
      };
      const button = iconButton(toolbar, "更多操作", "ellipsis", () => {
        if (direct()) return panel.hidden ? toggle(true) : closeSearch();
        choiceMenu(button, "更多操作", [
          { value: "search", text: label, icon: "search" },
          { value: "health", text: "健康检查", icon: "clipboard-check" },
          { value: "trash", text: "废纸篓", icon: "trash-2" },
          ...extraActions,
        ], value => {
          if (value === "search") return toggle(true);
          if (value === "health") return this.plugin.openHealthCheck();
          if (value === "trash") return this.plugin.openTrash();
          return extraActions.find(action => action.value === value)?.run(button);
        }, "end", {
          menuClass: toolbar.closest(".pwn-making-board") ? "pwn-making-actions-menu" : undefined,
        });
      });
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      const close = iconButton(field, "清空并关闭搜索", "x", closeSearch);
      close.addClass("pwn-board-search-close");
      close.onpointerdown = event => event.preventDefault();
      input.addEventListener("keydown", event => {
        if (event.key === "Escape" && !event.isComposing) {
          event.stopPropagation();
          closeSearch();
        }
      });
      button.addClass("pwn-board-search-toggle");
      button.onpointerdown = event => { if (direct() && !panel.hidden && event.button === 0) event.preventDefault(); };
      input.onblur = event => { if (event.relatedTarget !== button && !input.value.trim() && !panel.contains(event.relatedTarget)) toggle(false); };
      input.oninput = () => { redraw(); update(); };
      cross.onchange = update;
      toggle(false);
      return input;
    };
    const createBoardPanel = extra => {
      const panel = page.createDiv({ cls: "pwn-board-panel pwn-folder-board " + extra });
      const toolbar = panel.createDiv({ cls: "pwn-project-header pwn-board-toolbar" });
      return { panel, toolbar };
    };
    const { panel: videoBoard, toolbar: videoHeader } = createBoardPanel("pwn-video-page");
    const videoGrid = videoBoard.createDiv({ cls: "pwn-columns pwn-folder-tree" });
    const videoCategoryNames = [
      "01_动手改造与制作", "02_家居水电与维修", "03_种植与养殖",
      "04_出行与岛上", "05_生活日常与萌宠", "06_剪辑辅助与截图",
    ];
    const videoCategoryMappings = () => {
      const directories = this.plugin.directories;
      const names = [...new Set([...videoCategoryNames, ...Object.keys(directories)
        .filter(key => key.startsWith("video-card:")).map(key => key.slice("video-card:".length))])];
      return names.flatMap(name => {
        const key = "video-card:" + name;
        const saved = directories[key];
        if (saved === null) return [];
        if (typeof saved === "string" && saved.startsWith(videoFolder() + "/") && !inside(saved, bgmFolder())) return [[key, saved]];
        return videoCategoryNames.includes(name) ? [[key, videoFolder() + "/" + name]] : [];
      });
    };
    const videoCategories = () => [...new Set(videoCategoryMappings().map(([, path]) => path))];
    const inVideoCategory = path => videoCategories().some(category => inside(path, category));
    const isVideoLibrary = path => inside(path, videoFolder()) && !inside(path, bgmFolder());
    const videoCardOrderScope = () => "video-major-cards:" + videoFolder();
    const orderedVideoCategories = () => {
      const paths = videoCategories();
      const saved = (this.plugin.craftOrder[videoCardOrderScope()] || []).filter(path => paths.includes(path));
      return [...new Set([...saved, ...paths])];
    };
    const video = createCard(videoGrid, "pwn-projects pwn-video-board pwn-board-content-card");
    const bgm = createCard(videoGrid, "pwn-board-content-card pwn-bgm-home-card");
    const videoCategoryGrid = videoBoard.createDiv({ cls: "pwn-columns pwn-folder-tree pwn-video-category-grid" });
    videoGrid.before(videoCategoryGrid);
    const isPublishedVideo = state => state === "已发布";
    const videoPlanning = file => this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    const matchesVideoFilter = (item, filter) => {
      if (!filter || filter === "all") return true;
      if (filter === "planning") return !isPublishedVideo(item.state) && (item.followUp || Boolean(item.nextStep));
      if (filter === "follow-up") return item.followUp;
      if (filter === "ongoing") return item.ongoing;
      return item.state === filter;
    };
    const saveVideoPlanning = async (file, update) => {
      await this.app.fileManager.processFrontMatter(file, update);
      if (categoryPath) refreshCategory();
      else refreshVideo();
    };
    const followUpAction = file => {
      const marked = videoPlanning(file).video_follow_up === true;
      return { value: "follow-up", text: marked ? "取消近期跟进" : "标为近期跟进", icon: "flag",
        run: () => saveVideoPlanning(file, data => {
          if (data.video_follow_up === true) delete data.video_follow_up;
          else data.video_follow_up = true;
        }) };
    };
    const nextStepCompletionActions = (file, expected, onSaved) => {
      if (typeof expected !== "string" || !expected.trim()) return [];
      const finish = async cancelFollowUp => {
        let previousStep, previousDue, previousFollowUp;
        await saveVideoPlanning(file, data => {
          if (typeof data.video_next_step !== "string" || data.video_next_step.trim() !== expected.trim()) {
            throw new Error("下一步已变化，请重新打开后再试");
          }
          previousStep = data.video_next_step;
          previousDue = data.video_next_due;
          previousFollowUp = data.video_follow_up;
          delete data.video_next_step;
          delete data.video_next_due;
          if (cancelFollowUp) delete data.video_follow_up;
        });
        onSaved?.("");
        const message = this.contentEl.ownerDocument.createDocumentFragment();
        message.append("下一步已完成 ");
        const undo = message.ownerDocument.createElement("button");
        undo.type = "button";
        undo.textContent = "撤销";
        message.append(undo);
        const notice = new Notice(message, 15000);
        undo.onclick = async () => {
          if (undo.disabled) return;
          undo.disabled = true;
          try {
            await saveVideoPlanning(availableFile(file), data => {
              if (Object.hasOwn(data, "video_next_step") || Object.hasOwn(data, "video_next_due") ||
                cancelFollowUp && Object.hasOwn(data, "video_follow_up")) {
                throw new Error("下一步或跟进状态已经更新");
              }
              data.video_next_step = previousStep;
              if (previousDue !== undefined) data.video_next_due = previousDue;
              if (cancelFollowUp && previousFollowUp !== undefined) data.video_follow_up = previousFollowUp;
            });
            onSaved?.(previousStep, previousDue);
            notice.hide();
            new Notice("已恢复下一步");
          } catch (error) {
            new Notice("无法撤销：" + String(error.message ?? error));
            undo.disabled = false;
          }
        };
      };
      return [
        { value: "complete-next", text: "完成这一步", icon: "check", run: () => finish(false) },
        { value: "complete-and-unfollow", text: "完成并取消跟进", icon: "circle-check", run: () => finish(true) },
      ];
    };
    const showNextStepActions = (event, button, file, expected, onSaved) => {
      event.preventDefault();
      event.stopPropagation();
      const actions = nextStepCompletionActions(file, expected, onSaved);
      choiceMenu(button, "下一步操作", actions, key => actions.find(action => action.value === key).run(),
        "start", { point: menuPointerPosition(event) });
    };
    const editVideoNextStep = (file, onSaved, current = videoPlanning(file).video_next_step,
      currentDue = videoPlanning(file).video_next_due) => {
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-compact-field-dialog");
      modal.setTitle("设置下一步");
      const form = modal.contentEl.createEl("form");
      const field = form.createEl("textarea", { attr: { rows: "3", "aria-label": "下一步或待触发条件", placeholder: "例如：等雨停后补拍菜园" } });
      field.value = typeof current === "string" ? current : "";
      const due = form.createEl("label", { text: "目标日期（可选） " }).createEl("input", {
        attr: { type: "date", "aria-label": "下一步目标日期" },
      });
      due.value = upkeepDate(currentDue);
      const actions = form.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => modal.close();
      const save = createSaveIcon(actions, "submit");
      const clear = field.value.trim() ? actions.createEl("button", {
        text: "清空下一步", attr: { type: "button" },
      }) : null;
      const submit = async value => {
        if (save.disabled) return;
        save.disabled = true;
        if (clear) clear.disabled = true;
        try {
          const targetDate = value ? upkeepDate(due.value) : "";
          await saveVideoPlanning(file, data => {
            if (value) data.video_next_step = value;
            else delete data.video_next_step;
            if (targetDate) data.video_next_due = targetDate;
            else delete data.video_next_due;
          });
          onSaved?.(value, targetDate);
          modal.close();
        } catch (error) { new Notice("保存失败：" + String(error.message ?? error)); }
        finally { save.disabled = false; if (clear) clear.disabled = false; }
      };
      form.onsubmit = event => {
        event.preventDefault();
        void submit(field.value.trim());
      };
      if (clear) clear.onclick = () => void submit("");
      modal.open();
      field.focus();
    };
    const videoStatuses = ["点子", "制作中", "已完成", "已发布"];
    const videoFocusOptions = [
      { value: "planning", text: "待推进", icon: "list-checks" },
      { value: "follow-up", text: "近期跟进", icon: "flag" },
      { value: "ongoing", text: "长期更新", icon: "repeat" },
    ];
    const videoViewModes = [
      { value: "recent", text: "默认顺序", states: [] },
      { value: "edit", text: "待剪辑优先", states: ["已完成", "制作中", "点子"] },
      { value: "material", text: "攒素材优先", states: ["制作中", "已完成", "点子"] },
      { value: "idea", text: "选题优先", states: ["点子", "制作中", "已完成"] },
      { value: "established-newest", text: "创建日期（最新优先）", states: [], establishedOrder: -1, separatorBefore: true },
      { value: "established-oldest", text: "创建日期（最早优先）", states: [], establishedOrder: 1 },
    ];
    const videoSortKey = "pwn-video-sort:" + (this.app.appId || this.app.vault.getName());
    let videoView = videoViewModes[0], videoStatusFilter = "", videoFocus = "";
    try {
      const savedMode = localStorage.getItem(videoSortKey);
      videoView = videoViewModes.find(mode => mode.value === savedMode) || videoView;
      if (videoStatuses.includes(savedMode)) videoStatusFilter = savedMode;
      if (videoFocusOptions.some(option => option.value === savedMode)) videoFocus = savedMode;
    } catch {}
    const matchesVideoStatus = item => videoStatusFilter
      ? item.state === videoStatusFilter : !isPublishedVideo(item.state);
    const videoStatusText = () => videoStatusFilter ? videoStatusLabel(videoStatusFilter) : "全部未发布";
    const videoViewButtons = [];
    const videoViewPath = "99-系统与附件/工作台视频视图.json";
    const videoViewVault = this.app.vault;
    let videoViewWrite = Promise.resolve(), videoViewRevision = 0;
    const readSyncedVideoView = async () => {
      const revision = videoViewRevision;
      await videoViewWrite.catch(() => {});
      const file = videoViewVault.getAbstractFileByPath(videoViewPath);
      if (!file || file.extension !== "json") return;
      try {
        const saved = JSON.parse(await videoViewVault.read(file));
        const mode = videoViewModes.find(item => item.value === saved?.mode);
        if (!mode || revision !== videoViewRevision || mode === videoView) return;
        videoView = mode;
        for (const update of videoViewButtons) update();
      } catch { /* Sync may temporarily replace the file. Keep the last valid mode. */ }
    };
    const saveSyncedVideoView = value => {
      videoViewRevision++;
      videoViewWrite = videoViewWrite.catch(() => {}).then(async () => {
        const content = JSON.stringify({ mode: value }) + "\n";
        await ensureFolder(videoViewVault, "99-系统与附件");
        const file = videoViewVault.getAbstractFileByPath(videoViewPath);
        if (file?.extension === "json") {
          if (await videoViewVault.read(file) !== content) await videoViewVault.modify(file, content);
        } else await videoViewVault.create(videoViewPath, content);
      });
      return videoViewWrite;
    };
    const addVideoView = (toolbar, redraw) => {
      const button = toolbar.createEl("button", {
        cls: "pwn-select-trigger pwn-control pwn-video-view-mode",
        attr: { type: "button", "aria-haspopup": "menu", "aria-expanded": "false" },
      });
      const sort = iconButton(toolbar, "视频排序", "list-filter", () => openSort());
      sort.classList.add("pwn-video-view-mode", "pwn-video-sort");
      sort.setAttribute("aria-haspopup", "menu");
      const sync = () => {
        const label = videoStatusText();
        const sortLabel = "视频排序，当前：" + videoView.text;
        sort.title = sortLabel;
        sort.setAttribute("aria-label", sortLabel);
        button.setText((videoStatusFilter ? label : "全部"));
        button.setAttribute("aria-label", "状态筛选，当前：" + label);
      };
      videoViewButtons.push(sync);
      sync();
      const open = (anchor = button) => choiceMenu(anchor, "状态筛选", ["", ...videoStatuses]
        .map(value => ({ value, text: value ? videoStatusLabel(value) : "全部未发布", selected: value === videoStatusFilter })),
        value => {
          videoStatusFilter = value;
          for (const update of videoViewButtons) update();
          redraw();
        }, "start");
      const openSort = (anchor = sort) => choiceMenu(anchor, "视频排序", videoViewModes
        .map(mode => ({ ...mode, selected: mode === videoView })), value => {
          videoView = videoViewModes.find(mode => mode.value === value);
          try { localStorage.setItem(videoSortKey, value); } catch {}
          for (const update of videoViewButtons) update();
          redraw();
          return saveSyncedVideoView(value);
        }, "start", { textOnly: true, menuClass: "pwn-video-sort-menu" });
      button.onclick = () => open();
      return { sync, sort, button, open, openSort };
    };
    let videoYear = "";
    const matchesVideoYear = entry => !videoYear || entry.established.slice(0, 4) === videoYear;
    const addVideoYear = toolbar => {
      const button = toolbar.createEl("button", { cls: "pwn-select-trigger pwn-control pwn-video-year",
        attr: { type: "button", "aria-haspopup": "menu", "aria-expanded": "false" } });
      const sync = () => {
        const label = videoYear ? videoYear + " 年" : "全部年份";
        button.setText(label);
        button.setAttribute("aria-label", "视频创建年份，当前：" + label);
      };
      sync();
      const open = (anchor = button) => {
        const years = new Set(videoYear ? [videoYear] : []);
        for (const file of this.app.vault.getMarkdownFiles()) {
          if (!isVideoLibrary(file.path)) continue;
          const date = videoEstablishedDate(this.app.metadataCache.getFileCache(file)?.frontmatter);
          if (date) years.add(date.slice(0, 4));
        }
        const options = ["", ...[...years].sort().reverse()].map(value => ({
          value, text: value ? value + " 年" : "全部年份", selected: value === videoYear,
        }));
        choiceMenu(anchor, "按创建年份查看", options, value => {
          videoYear = value;
          sync();
          refreshCategory();
        }, "start");
      };
      button.onclick = () => open();
      return { button, open, sync };
    };
    addVideoView(videoHeader, () => refreshVideo());
    const allVideos = videoHeader.createEl("button", {
      text: "全部记录 ›", cls: "pwn-control pwn-view-entry pwn-video-all-records", attr: { type: "button" },
    });
    allVideos.onclick = () => openVideoList();
    const categoryCardHeader = (card, name, open, create) => {
      const header = card.createDiv({ cls: "pwn-project-header pwn-folder-heading pwn-category-card-header" });
      const title = header.createEl("h2").createEl("button", { text: name, cls: "pwn-link pwn-category-title pwn-view-entry" });
      title.onclick = open;
      const count = header.createSpan({ cls: "pwn-category-count" });
      iconButton(header, "新建笔记", "plus", create).addClass("pwn-folder-create");
      return { header, count };
    };
    const { count: videoCount } = categoryCardHeader(video, "视频记录",
      () => switchBoard("video"), () => quickNote("video"));
    const videoRows = video.createDiv({ cls: "pwn-video-groups" });
    let videoRevision = 0;
    const matchesVideoSearch = (item, query) => {
      const tags = noteTags(item.file).map(tag => tag.toLocaleLowerCase());
      const text = [item.title, item.file.path, item.body, item.nextStep, item.resources, ...tags].join(" ").toLocaleLowerCase();
      return query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean).every(term =>
        term.startsWith("#") ? tags.some(tag => tag === term || tag.startsWith(term + "/")) : text.includes(term));
    };
    const getVideo = async file => {
      const original = await this.app.vault.cachedRead(file);
      const parts = splitReference(original);
      const data = parseYaml(parts.yaml) ?? {};
      return { file, title: String(data.title || file.basename), state: videoState(data.status),
        updated: data.updated, created: data.created, established: videoEstablishedDate(data),
        followUp: data.video_follow_up === true,
        ongoing: noteTags(file).includes("#长期更新"),
        nextStep: typeof data.video_next_step === "string" ? data.video_next_step.trim() : "",
        nextDue: upkeepDate(data.video_next_due),
        resources: typeof data.workbench_resources === "string" ? data.workbench_resources : "",
        entries: projectTimeline(parts.body, timelineFallback(file, parts.yaml)), body: parts.body };
    };
    const renderVideos = async () => {
      const current = ++videoRevision;
      if (board !== "video" && (board !== "capture" || captureView !== "home")) return;
      const renderingVideo = board === "video";
      if (renderingVideo) {
        for (const path of videoCategories()) await ensureFolder(this.app.vault, path);
      }
      const entries = await Promise.all(this.app.vault.getMarkdownFiles()
        .filter(file => isVideoLibrary(file.path)).map(getVideo));
      if (current !== videoRevision || board !== (renderingVideo ? "video" : "capture") || (!renderingVideo && captureView !== "home")) return;
      const search = renderingVideo ? videoSearch.value.trim().toLowerCase() : "";
      const filtered = entries.filter(item =>
        matchesVideoStatus(item) && matchesVideoFilter(item, videoFocus) &&
        (!search || matchesVideoSearch(item, search)));

      if (renderingVideo) {
        videoCategoryGrid.empty();
        const renderCategoryCard = (name, path, items, preview) => {
          const card = createCard(videoCategoryGrid, "pwn-board-content-card pwn-video-category-card");
          const { header, count } = categoryCardHeader(card, name,
            () => openVideoList(path), () => quickNote("video", path));
          bindFolderCardMenu(header, this.app.vault.getAbstractFileByPath(path));
          count.setText(items.length + " 篇");
          if (!preview.length && (search || videoStatusFilter || videoFocus || !items.length)) card.createEl("p", { cls: "pwn-empty", text: search || videoStatusFilter || videoFocus ? "没有匹配的记录" : "暂无记录" });
          const selected = orderVideoDocuments(preview).slice(0, 3);
          folderRows(card, selected.map(item => item.file), undefined,
            new Map(selected.map(item => [item.file.path, item])), true, true);
        };
        for (const path of orderedVideoCategories().filter(path => !this.plugin.hiddenCards.includes(path))) {
          renderCategoryCard(path.split("/").pop(), path, entries.filter(item => inside(item.file.path, path)),
            filtered.filter(item => inside(item.file.path, path)));
        }
        const unclassified = entries.filter(item => !inVideoCategory(item.file.path));
        legacyVideoButton.hidden = false;
        unclassifiedCount.setText(" · " + unclassified.length + " 篇");
        renderBgm();
        return;
      }
      videoRows.empty();
      const unpublished = entries.filter(item => !isPublishedVideo(item.state));
      videoDeadlines = unpublished.filter(item => item.nextStep && item.nextDue).map(item => ({
        file: item.file, title: item.title, date: item.nextDue, label: "下一步", description: item.nextStep,
        open: () => void openDetail(item.file, () => showVideo(item.file)),
      }));
      renderHomeDue();
      const candidates = unpublished.filter(item => matchesVideoFilter(item, "planning"))
        .sort((a, b) => Number(b.followUp) - Number(a.followUp) || compareDocumentDates(a, b));
      videoCount.setText(candidates.length ? "待推进 · " + candidates.length + " 篇" : entries.length + " 篇");
      const recent = candidates.length ? candidates.slice(0, 5) : orderVideoDocuments(unpublished, videoViewModes[0]).slice(0, 4);
      if (!recent.length) videoRows.createEl("p", { text: "暂无进行中的视频", cls: "pwn-empty" });
      const compactVideo = Platform.isMobile || video.ownerDocument.defaultView.matchMedia("(max-width: 768px)").matches;
      folderRows(videoRows, recent.map(item => item.file), undefined,
        new Map(recent.map(item => [item.file.path, item])), Platform.isMobile || !compactVideo, true);
    };
    const reportVideo = error => new Notice("视频记录：" + String(error.message ?? error));
    const refreshVideo = () => void renderVideos().catch(reportVideo);
    const videoSearch = boardSearch(videoHeader, videoBoard, "搜索视频记录", "搜索标题或记录", refreshVideo, videoFolder, undefined, [
      { value: "video-manage", text: "管理栏目", icon: "layout-grid", hint: "›", run: trigger => {
        const hidden = orderedVideoCategories().filter(path => this.plugin.hiddenCards.includes(path));
        const actions = [
          { value: "add", text: "添加栏目", icon: "folder-plus", run: () => createBoardCard(videoFolder()) },
          { value: "order", text: "调整栏目顺序", icon: "list-ordered", run: () => showVideoCardOrder() },
          { value: "rename", text: "栏目改名", icon: "pencil", run: () => showColumnRename(trigger, orderedVideoCategories()) },
          ...hidden.map(path => ({
            value: path, text: path.split("/").pop(), group: "恢复隐藏栏目", icon: "eye",
            run: () => setCardHidden(path, false),
          })),
        ];
        return choiceMenu(trigger, "管理栏目", actions, value => actions.find(action => action.value === value).run());
      } },
    ]);
    videoCategoryGrid.before(videoSearch.closest(".pwn-board-search"));
    const legacyVideoButton = videoHeader.createEl("button", { text: "未分类", cls: "pwn-video-unclassified pwn-control", attr: { type: "button" } });
    const unclassifiedCount = legacyVideoButton.createSpan({ cls: "pwn-toolbar-count" });
    legacyVideoButton.hidden = true;
    legacyVideoButton.onclick = () => openVideoList("unclassified");
    const showVideoCardOrder = (initial = orderedVideoCategories(), defaults = videoCategories(), commit = saveCategoryOrder, resetLabel = "恢复编号顺序") => {
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-column-order");
      modal.setTitle("调整栏目顺序");
      let order = [...initial];
      const list = modal.contentEl.createDiv({ cls: "pwn-column-order-list" });
      const footer = modal.contentEl.createDiv({ cls: "pwn-actions" });
      const reset = footer.createEl("button", { text: resetLabel, attr: { type: "button" } });
      const save = footer.createEl("button", { text: "保存", cls: "mod-cta", attr: { type: "button" } });
      const renderOrder = (focusPath, direction) => {
        list.empty();
        order.forEach((path, index) => {
          const name = path.split("/").pop();
          const row = list.createDiv({ cls: "pwn-project-header" });
          row.createEl("h3", { text: name });
          for (const [delta, label, icon] of [[-1, "上移", "arrow-up"], [1, "下移", "arrow-down"]]) {
            const button = iconButton(row, label + name, icon, () => {
              if (save.disabled) return;
              order.splice(index, 1);
              order.splice(index + delta, 0, path);
              renderOrder(path, delta);
            });
            button.disabled = index + delta < 0 || index + delta >= order.length;
            if (path === focusPath && delta === direction) (button.disabled ? row.firstElementChild : button).focus?.();
          }
        });
      };
      reset.onclick = () => { if (!save.disabled) { order = [...defaults]; renderOrder(); } };
      save.onclick = async () => {
        if (save.disabled) return;
        save.disabled = reset.disabled = list.inert = true;
        try { await commit(order); modal.close(); }
        catch (error) { new Notice("排序保存失败：" + String(error.message ?? error)); }
        finally { save.disabled = reset.disabled = list.inert = false; }
      };
      renderOrder();
      modal.open();
    };
    const saveCategoryOrder = async (order, scope = videoCardOrderScope(), redraw = refreshVideo) => {
      const previous = this.plugin.craftOrder[scope];
      this.plugin.craftOrder[scope] = order;
      try { await this.plugin.saveWorkbenchState(state => state); }
      catch (error) {
        if (this.plugin.craftOrder[scope] === order) {
          if (previous) this.plugin.craftOrder[scope] = previous;
          else delete this.plugin.craftOrder[scope];
        }
        throw error;
      }
      redraw();
    };

    const datedLog = (date, text) => "### " + formatTimelineStamp(date) + "\n\n" + text;
    const addTimelineMedia = (toolbar, queue) => {
      const files = toolbar.createEl("input", { attr: { type: "file", multiple: "" } });
      files.hidden = true;
      iconButton(toolbar, "添加附件", "paperclip", () => files.click());
      files.onchange = () => { queue(Array.from(files.files || [])); files.value = ""; };
      let active, starting = false;
      const voice = iconButton(toolbar, "录制语音", "mic", async () => {
        if (active?.state === "recording") { active.stop(); return; }
        if (active || starting) return;
        starting = true;
        let stream;
        try {
          if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("当前客户端不支持录音");
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          if (!voice.isConnected || voice.closest("[hidden]")) { stream.getTracks().forEach(track => track.stop()); return; }
          const recorder = active = new MediaRecorder(stream);
          const chunks = [];
          const finish = () => {
            watcher.disconnect();
            stream.getTracks().forEach(track => track.stop());
            active = undefined;
            setIcon(voice, "mic");
            voice.setAttribute("aria-label", "录制语音");
          };
          const watcher = new MutationObserver(() => {
            if ((!voice.isConnected || voice.closest("[hidden]")) && recorder.state === "recording") recorder.stop();
          });
          watcher.observe(voice.ownerDocument.body, { attributes: true, attributeFilter: ["hidden"], childList: true, subtree: true });
          recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
          recorder.onstop = () => {
            finish();
            if (!chunks.length || !voice.isConnected) return;
            const type = recorder.mimeType || chunks[0].type || "audio/webm";
            const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
            queue([new File(chunks, "语音-" + Date.now() + "." + ext, { type })]);
          };
          recorder.onerror = () => { finish(); new Notice("录制语音失败"); };
          recorder.start();
          setIcon(voice, "square");
          voice.setAttribute("aria-label", "停止录音");
        } catch (error) {
          stream?.getTracks().forEach(track => track.stop()); active = undefined;
          new Notice("无法录音：" + String(error.message ?? error));
        } finally { starting = false; }
      });
    };
    const noteImages = (body, toolbar, { pasteOnly = false } = {}) => {
      const images = [];
      let picker, button;
      if (!pasteOnly) {
        picker = toolbar.createEl("input", { attr: { type: "file", accept: "image/*", multiple: "" } });
        picker.hidden = true;
        button = iconButton(toolbar, "添加图片", "image", () => picker.click());
      }
      const pending = toolbar.parentElement.createDiv({ cls: "pwn-video-attachments" });
      const queue = files => {
        if (body.disabled) return;
        for (const file of files) {
          images.push(file);
          const remove = pending.createEl("button", { text: file.name + " ×", attr: { "aria-label": "移除 " + file.name } });
          remove.onclick = () => {
            if (body.disabled) return;
            images.splice(images.indexOf(file), 1);
            remove.remove();
          };
        }
      };
      if (picker) picker.onchange = () => { queue(Array.from(picker.files ?? [])); picker.value = ""; };
      body.addEventListener("paste", event => {
        const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
        if (files.length) { event.preventDefault(); queue(files); }
      });
      if (toolbar.closest(".pwn-composer-sheet") && !toolbar.closest(".pwn-capture-board")) {
        addTimelineMedia(toolbar, queue);
      }
      return { images, button, clear: () => { images.length = 0; pending.empty(); } };
    };
    const addManuscriptTools = (toolbar, field, preferAbove = false, insertTasks) => {
      const images = noteImages(field, toolbar);
      addTaskListButton(this.app, toolbar, field, preferAbove, insertTasks);
      addListButtons(toolbar, field, preferAbove);
      return images;
    };
    const editBodyTools = (form, field, file, insertTasks) => {
      form.addClass("pwn-rich-body-editor");
      const toolbar = form.createDiv({ cls: "pwn-capture-toolbar pwn-input-tools" });
      const images = addManuscriptTools(toolbar, field, false, insertTasks);
      timelineLinkButton(this.app, toolbar, field, file);
      if (!insertTasks) iconButton(toolbar, "插入表格", "table", () => openParameterCreator(file.parent?.path, "custom", { insert: content => {
        if (!field.isConnected) return;
        field.value = [field.value.trimEnd(), content].filter(Boolean).join("\n\n") + "\n";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
      } }));
      const tags = form.createDiv({ cls: "pwn-note-extras" });
      iconButton(toolbar, "添加标签", "tag", () => {
        if (tags.childElementCount) { tags.empty(); field.focus(); return; }
        const input = tags.createEl("input", { attr: { "aria-label": "标签", placeholder: "输入标签" } });
        const add = tags.createEl("button", { text: "插入", attr: { type: "button" } });
        add.onclick = () => {
          const value = input.value.trim().replace(/^#/, "");
          if (!/^(?=.*[\p{L}_/-])[\p{L}\p{M}\p{N}_/-]+$/u.test(value)) { input.focus(); return; }
          const start = field.selectionStart, end = field.selectionEnd;
          const before = start && !/\s/.test(field.value[start - 1]) ? " " : "";
          field.setRangeText(before + "#" + value + " ", start, end, "end");
          field.dispatchEvent(new Event("input", { bubbles: true }));
          tags.empty();
          field.focus();
        };
        input.onkeydown = event => {
          if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Enter") add.click();
          else { tags.empty(); field.focus(); }
        };
        input.focus();
      });
      return {
        toolbar,
        images: images.images,
        clear() { images.clear(); tags.empty(); },
        save: (text, write) => this.store.withAttachments(file.path, images.images,
          links => write([text, ...links].filter(Boolean).join("\n\n"))),
      };
    };
    const quickNote = (kind, folder, existing) => {
      const label = { video: "视频点子", reference: "灵感参考", technique: "技巧", config: "配置", life: "想法", plain: "笔记" }[kind];
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.classList.add("pwn-modal", "pwn-note-modal", "pwn-manuscript-create");
      const labelText = { video: "记点子", reference: "记参考", technique: "记录技巧", config: "记配置", life: "记想法", plain: existing ? "编辑笔记" : "新建笔记" }[kind];
      const source = folder?.split("/").filter(Boolean).pop() || { video: "视频记录", reference: "手工参考", technique: "工艺经验", config: "软件配置", life: "生活资料", plain: "笔记" }[kind];
      dialog.setTitle(existing ? labelText : "新建 · " + source);
      dialog.titleEl.hidden = Boolean(existing);
      const nativeInput = Platform.isMobile && !existing;
      if (nativeInput) dialog.modalEl.addClass("pwn-mobile-video-create");
      const videoDate = !existing && kind === "video" && (!folder || isVideoLibrary(folder))
        ? videoEstablishedDateField(dialog.contentEl) : null;
      const attrs = { "aria-label": labelText + "，第一行标题，其余为正文" };
      const body = nativeInput
        ? dialog.contentEl.createEl("textarea", { cls: "pwn-mobile-video-input", attr: { ...attrs, rows: "5", placeholder: "第一行写标题，换行写正文" } })
        : dialog.contentEl.createDiv({ cls: "pwn-memo-paper", attr: {
          ...attrs, contenteditable: "plaintext-only", role: "textbox", "aria-multiline": "true",
        } });
      const readInput = () => nativeInput ? body.value : body.innerText;
      const supportsDraftTables = !existing && folder && (inside(folder, this.plugin.directory("projects")) ||
        inside(folder, "生活资料") || /(?:^|\/)参数速查(?:\/|$)/.test(folder));
      const original = existing ? splitReference(existing.markdown) : null;
      if (existing) {
        const lines = [existing.title, ...original.body.replace(/\r\n/g, "\n").split("\n")];
        for (const line of lines) {
          const row = body.createDiv();
          if (line) row.setText(line);
          else row.createEl("br");
        }
      } else if (!nativeInput) body.createDiv().createEl("br");
      let baselineBody;
      const syncPlaceholder = () => {
        if (nativeInput) return;
        const lines = body.innerText.split("\n");
        body.toggleClass("pwn-memo-empty", !body.innerText.trim());
        body.toggleClass("pwn-memo-body-empty", lines.length > 1 && !lines.slice(1).join("").trim());
      };
      body.addEventListener("input", syncPlaceholder);
      syncPlaceholder();
      let destination;
      const videoDestinationKey = videoSortKey + ":create-folder";
      if (kind === "video" && !folder && !existing) {
        const root = videoFolder();
        const paths = videoCategories();
        const label = dialog.contentEl.createEl("label", { text: "存入栏目 " });
        destination = label.createEl("select", { attr: { "aria-label": "存入栏目" } });
        destination.createEl("option", { value: root, text: "未分类" });
        for (const path of paths) destination.createEl("option", { value: path, text: path.split("/").pop() });
        try {
          const previous = localStorage.getItem(videoDestinationKey);
          if (paths.includes(previous)) destination.value = previous;
        } catch {}
        replaceNativeSelect(destination);
      } else if (!folder && ["config", "life", "reference"].includes(kind)) {
        const root = this.plugin.directory(kind === "life" ? "life" : kind === "config" ? "config" : "resources");
        const reading = this.plugin.directory("reading");
        const choices = this.app.vault.getAllLoadedFiles().filter(folderItem).map(folder => folder.path)
          .filter(path => inside(path, root) && (kind === "life" ? !inside(path, reading)
            : this.plugin.isConfig(path) === (kind === "config"))).sort();
        if (kind !== "config" && !choices.includes(root)) choices.unshift(root);
        destination = dialog.contentEl.createEl("label", { text: "存入 " }).createEl("select", { attr: { "aria-label": "存入文件夹" } });
        if (!choices.length) destination.createEl("option", { value: "", text: "请先在设置中指定配置文件夹" });
        for (const path of choices) destination.createEl("option", { text: path === root ? path : path.slice(root.length + 1), value: path });
        if (kind === "reference" && choices.includes(this.plugin.directory("referenceCapture"))) destination.value = this.plugin.directory("referenceCapture");
        replaceNativeSelect(destination);
      }
      const tools = dialog.contentEl.createDiv({ cls: "pwn-capture-toolbar pwn-input-tools" });
      const attachment = addManuscriptTools(tools, body, true);
      let caret;
      const rememberCaret = () => {
        const selection = body.ownerDocument.getSelection();
        if (selection?.rangeCount && body.contains(selection.anchorNode)) caret = selection.getRangeAt(0).cloneRange();
      };
      body.addEventListener("blur", rememberCaret);
      const insert = value => {
        body.focus();
        if (nativeInput) { body.setRangeText(value, body.selectionStart, body.selectionEnd, "end"); return; }
        const selection = body.ownerDocument.getSelection();
        if (caret && body.contains(caret.commonAncestorContainer)) {
          selection.removeAllRanges();
          selection.addRange(caret);
        }
        body.ownerDocument.execCommand("insertText", false, value);
        syncPlaceholder();
      };
      if (supportsDraftTables) {
        const insertTable = content => {
          if (!body.isConnected) return;
          const current = readInput();
          const separator = !current.trim() || current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
          if (nativeInput) {
            body.setSelectionRange(current.length, current.length);
          } else {
            caret = body.ownerDocument.createRange();
            caret.selectNodeContents(body);
            caret.collapse(false);
          }
          insert(separator + content + "\n");
        };
        iconButton(tools, "插入表格", "table", () => openParameterCreator(folder, "custom", { insert: insertTable }));
        body.addEventListener("paste", event => {
          const text = event.clipboardData?.getData("text/plain")?.trim() || "";
          const unwrapped = /^\x60{3,}(?:markdown|md)?[ \t]*\r?\n([\s\S]*)\r?\n\x60{3,}[ \t]*$/i.exec(text)?.[1];
          if (unwrapped && parameterTables(unwrapped).some(table => !table.malformed)) {
            event.preventDefault();
            insertTable(unwrapped);
          }
        });
      }
      const extras = dialog.contentEl.createDiv({ cls: "pwn-note-extras" });
      const tags = new Set();
      let linkRow;
      const closeLink = (returnFocus = true) => {
        linkRow?.remove();
        linkRow = undefined;
        linkButton.setAttribute("aria-expanded", "false");
        if (returnFocus) linkButton.focus({ preventScroll: true });
      };
      const linkButton = iconButton(tools, "插入链接", "link", () => {
        if (linkRow?.isConnected) { closeLink(); return; }
        closeTag();
        linkRow = extras.createDiv({ cls: "pwn-url-row" });
        linkButton.setAttribute("aria-expanded", "true");
        const url = linkRow.createEl("input", { attr: { type: "url", placeholder: "粘贴网址", "aria-label": "网址" } });
        const add = linkRow.createEl("button", { text: "插入", attr: { type: "button" } });
        add.onclick = () => {
          if (!url.value.trim() || !url.checkValidity()) { url.reportValidity(); return; }
          insert(url.value.trim());
          closeLink(false);
        };
        iconButton(linkRow, "关闭网址输入", "x", () => closeLink());
        linkRow.addEventListener("keydown", event => {
          if (event.key !== "Escape" || event.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          closeLink();
        });
        url.focus();
      });
      linkButton.setAttribute("aria-expanded", "false");
      const closeTag = () => {
        extras.empty();
        tagButton.setAttribute("aria-expanded", "false");
      };
      const tagButton = iconButton(tools, "添加标签", "tag", () => {
        if (tagButton.getAttribute("aria-expanded") === "true") { closeTag(); return; }
        closeLink(false);
        tagButton.setAttribute("aria-expanded", "true");
        const input = extras.createEl("input", { attr: { placeholder: "输入或选择标签", "aria-label": "标签", list: "pwn-quick-tag-list" } });
        const choices = extras.createEl("datalist", { attr: { id: "pwn-quick-tag-list" } });
        const available = new Set(this.app.vault.getMarkdownFiles().flatMap(noteTags));
        for (const tag of [...available].sort()) choices.createEl("option", { value: tag });
        const add = extras.createEl("button", { text: "添加" });
        add.onclick = () => {
          const tag = input.value.trim().replace(/^#/, "");
          if (!/^(?=.*[\p{L}_/-])[\p{L}\p{M}\p{N}_/-]+$/u.test(tag)) { input.focus(); return; }
          if (!tags.has(tag)) {
            tags.add(tag);
            const chip = tagChips.createEl("button", { text: "#" + tag + " ×", attr: { "aria-label": "移除标签 " + tag } });
            chip.onclick = () => { if (!save.disabled) { tags.delete(tag); chip.remove(); } };
          }
          closeTag();
          body.focus();
        };
        input.focus();
      });
      tagButton.setAttribute("aria-expanded", "false");
      const tagChips = dialog.contentEl.createDiv({ cls: "pwn-note-tags" });
      const actions = dialog.contentEl.createDiv({ cls: "pwn-actions pwn-note-footer" });
      const cancel = existing ? actions.createEl("button", { text: "返回阅读" }) : null;
      if (cancel) {
        setModeIcon(cancel, true);
        cancel.onclick = () => {
          dialog.close();
          void (existing.reopen || (next => showPlainCraft(existing.file, next)))(existing.title).catch(error => new Notice(String(error)));
        };
      }
      const save = createSaveIcon(actions);
      let committed = false;
      save.onclick = async () => {
        if (save.disabled || committed || (videoDate && !videoDate.reportValidity())) return;
        const draft = readInput().replace(/\r/g, "");
        const lines = draft.split("\n");
        const first = lines.findIndex(line => cleanNoteTitle(line));
        const firstTable = supportsDraftTables ? parameterTables(draft).find(table => !table.malformed) : undefined;
        const beforeTable = firstTable ? draft.slice(0, firstTable.start).trim() : "";
        const tableStartsDraft = firstTable && (!beforeTable || /^#{2,6}[^\S\n]+[^\n]+$/.test(beforeTable));
        const index = existing ? 0 : tableStartsDraft ? -1 : first;
        const date = localTimestamp();
        const title = existing ? lines[0].trim() || existing.title : index < 0 ? date.slice(0, 10) + " " + label : cleanNoteTitle(lines[index]);
        if (save.disabled || (index < 0 && !readInput().trim() && !attachment.images.length)) return;
        const rawBody = lines.filter((_, position) => position !== index).join("\n");
        const text = existing ? rawBody : rawBody.trim();
        const timeline = "## 记录时间轴\n\n" + datedLog(date, text);
        if (destination && !destination.value) { new Notice("请选择存入文件夹"); return; }
        save.disabled = body.disabled = attachment.button.disabled = true;
        if (cancel) cancel.disabled = true;
        body.contentEditable = "false";
        tools.inert = extras.inert = true;
        try {
          if (existing) {
            const { file, markdown } = existing;
            if (title === existing.title && text === baselineBody && !tags.size && !attachment.images.length) {
              committed = true;
              dialog.close();
              await (existing.reopen || (next => showPlainCraft(file, next)))(existing.title);
              return;
            }
            const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
            await this.store.withAttachments(file.path, attachment.images, links => this.app.vault.process(file, current => {
              if (current !== markdown) throw new Error("笔记已更新，请重新打开后再编辑");
              let header = original.header;
              if (title !== existing.title || tags.size) {
                const data = parseYaml(original.yaml) || {};
                if (title !== existing.title) data.title = title;
                if (tags.size) {
                  const prior = Array.isArray(data.tags) ? data.tags : data.tags ? [data.tags] : [];
                  data.tags = [...new Set([...prior, ...tags])];
                }
                header = "---" + eol + stringifyYaml(data).trimEnd().replace(/\r?\n/g, eol) + eol + "---" + eol;
              }
              const changed = text !== baselineBody;
              if (!changed && !links.length && header === original.header) return current;
              const gap = original.header ? markdown.slice(original.header.length, markdown.length - original.body.length) : eol;
              const content = changed ? text.replace(/\r?\n/g, eol) : original.body;
              return header + (header ? gap : "") + content + (links.length ? eol + eol + links.join(eol) + eol : "");
            }));
          } else if (kind === "video") {
            const { vault } = this.app;
            const targetFolder = folder || destination?.value || videoFolder();
            await ensureFolder(vault, targetFolder);
            const created = new Date().toISOString();
            const path = namedNotePath(vault, targetFolder, title);
            await this.store.withAttachments(path, attachment.images, links => vault.create(path,
              "---\n" + stringifyYaml({ workbench_type: isHandsOn(targetFolder) ? "handson" : "video", title, status: videoStates[0], created, ...(videoDate ? { established_date: videoDate.value } : {}), tags: [...tags] }).trimEnd() +
              "\n---\n\n" + ["## 记录时间轴", datedLog(date, text), ...links].join("\n\n") + "\n"));
            if (destination) { try { localStorage.setItem(videoDestinationKey, targetFolder); } catch {} }
          } else {
            await this.store.create({ kind, title, body: kind === "plain" ? text : timeline, named: true, destination: folder || destination?.value, category: kind === "reference" ? label : undefined,
              tags: [...tags], attachments: attachment.images });
          }
          committed = true;
          dialog.close();
          void refresh();
          if (kind === "life" || kind === "config") refreshLife();
          if (existing) void (existing.reopen || (next => showPlainCraft(existing.file, next)))(title).catch(error => new Notice(String(error)));
        } catch (error) { new Notice("保存失败：" + String(error)); }
        finally {
          if (!committed) {
            save.disabled = body.disabled = attachment.button.disabled = false;
          if (cancel) cancel.disabled = false;
            body.contentEditable = "plaintext-only";
            tools.inert = extras.inert = false;
          }
        }
      };
      if (nativeInput) {
        const quickDraft = localDetailDraft(this.app, { path: folder || kind }, "quick-create", [body]);
        dialog.workbenchDraft = quickDraft.persist;
        dialog.discardWorkbenchDraft = quickDraft.clear;
        save.addEventListener("click", () => {
          const clearOnClose = dialog.onClose;
          dialog.onClose = function (...args) {
            if (committed) quickDraft.clear();
            return clearOnClose?.apply(this, args);
          };
        }, { once: true });
        dialog.onOpen = () => quickDraft.restore();
      }
      bindInputDialog(dialog);
      dialog.open();
      baselineBody = readInput().replace(/\r/g, "").split("\n").slice(1).join("\n");
      body.focus({ preventScroll: true });
    };
    const showVideo = file => noteDetail(file, undefined, true);
    const cards = [projects, referenceCard, techniques, learning, cnc];
    columns.addClass("pwn-making-grid");
    columns.append(projects, techniques, referenceCard);
    const boardTabs = masthead.createDiv({ cls: "pwn-board-tabs", attr: { role: "group", "aria-label": "切换工作台" } });
    const captureTab = boardTabs.createEl("button", { text: "首页" });
    const videoTab = boardTabs.createEl("button", { text: "视频记录" });
    const makingTab = boardTabs.createEl("button", { text: "手工项目" });
    const lifeTab = boardTabs.createEl("button", { text: "资料库" });
    if (Platform.isMobile) {
      const win = this.contentEl.ownerDocument.defaultView;
      const narrow = win.matchMedia("(max-width: 768px)");
      const dock = this.containerEl.createDiv({ cls: "pwn-mobile-tab-dock" });
      this.contentEl.after(dock);
      const toolbarSelector = ".mobile-navbar, .mobile-toolbar, .mobile-bottom-bar, .mobile-tab-bar";
      const resize = new win.ResizeObserver(() => fitDock());
      const fitDock = () => {
        if (dock.hidden) return;
        const frame = this.containerEl.getBoundingClientRect();
        let overlap = 0;
        for (const toolbar of this.contentEl.ownerDocument.querySelectorAll(toolbarSelector)) {
          const bounds = toolbar.getBoundingClientRect();
          if (bounds.height && bounds.width && bounds.top < frame.bottom && bounds.bottom >= frame.bottom - 96 && bounds.top > frame.top + frame.height / 2) {
            overlap = Math.max(overlap, frame.bottom - bounds.top);
          }
        }
        dock.style.setProperty("--pwn-tab-toolbar-overlap", (overlap > 0 ? overlap + 8 + "px" : "calc(60px + env(safe-area-inset-bottom, 0px))"));
      };
      const doc = this.contentEl.ownerDocument;
      const viewport = win.visualViewport;
      const visibleHeight = () => Math.min(viewport?.height ?? win.innerHeight, win.innerHeight);
      let idleHeight = visibleHeight(), width = win.innerWidth;
      let input, keyboardShown = false, keyboardDismissed = false;
      const syncInputDock = () => {
        const active = doc.activeElement;
        const editable = active?.isContentEditable ||
          active?.matches('textarea:not([readonly]):not(:disabled), input:is([type="search"], [type="text"], [type="url"], [type="tel"], [type="email"], [type="number"], [type="password"], :not([type])):not([readonly]):not(:disabled)');
        const next = editable && !active.closest("[hidden]") &&
          (this.contentEl.contains(active) || active.closest(".pwn-modal")) ? active : null;
        const height = visibleHeight();
        if (win.innerWidth !== width) {
          width = win.innerWidth;
          idleHeight = height;
          keyboardShown = keyboardDismissed = false;
        }
        if (!next) {
          if (!input || height >= idleHeight - 45) idleHeight = height;
          input = null;
          keyboardShown = keyboardDismissed = false;
        } else {
          if (next !== input) keyboardDismissed = false;
          input = next;
          if (idleHeight - height >= 100) {
            keyboardShown = true;
            keyboardDismissed = false;
          } else if (keyboardShown && idleHeight - height <= 45) {
            keyboardShown = false;
            keyboardDismissed = true;
          }
        }
        dock.classList.toggle("pwn-dock-input-active", Boolean(input && !keyboardDismissed));
      };
      const focusChanged = () => queueMicrotask(() => { if (dock.isConnected) syncInputDock(); });
      doc.addEventListener("focusin", syncInputDock);
      doc.addEventListener("focusout", focusChanged);
      viewport?.addEventListener("resize", syncInputDock);
      win.addEventListener("resize", syncInputDock);
      syncInputDock();
      const placeTabs = () => {
        dock.hidden = !narrow.matches;
        (narrow.matches ? dock : masthead).append(boardTabs);
        fitDock();
      };
      resize.observe(this.containerEl);
      for (const toolbar of this.contentEl.ownerDocument.querySelectorAll(toolbarSelector)) resize.observe(toolbar);
      narrow.addEventListener("change", placeTabs);
      win.addEventListener("resize", fitDock);
      placeTabs();
      this.register(() => {
        doc.removeEventListener("focusin", syncInputDock);
        doc.removeEventListener("focusout", focusChanged);
        viewport?.removeEventListener("resize", syncInputDock);
        win.removeEventListener("resize", syncInputDock);
        narrow.removeEventListener("change", placeTabs);
        win.removeEventListener("resize", fitDock);
        resize.disconnect();
        dock.remove();
      });
    }
    const { panel: lifeBoard, toolbar: lifeToolbar } = createBoardPanel("pwn-life-board");
    const subscriptionPage = createCard(page, "pwn-board-panel pwn-board-content-card pwn-category-panel pwn-subscription-page");
    subscriptionPage.hidden = true;
    let subscriptionPageOpen = false, subscriptionPageScroll = 0;
    const showColumnRename = (anchor, paths) => {
      const folders = paths.filter(path => path !== costRoot).map(path => this.app.vault.getAbstractFileByPath(path)).filter(folderItem);
      if (!folders.length) return new Notice("暂无可改名的栏目");
      return choiceMenu(anchor, "选择要改名的栏目", folders.map(folder => ({
        value: folder.path, text: libraryLabel(folder.name), icon: "folder",
      })), path => {
        const folder = this.app.vault.getAbstractFileByPath(path);
        if (folderItem(folder)) promptRename(folder, folder.name);
      });
    };
    const boardOrderDefaults = new Map();
    const manageCardsAction = root => ({
      value: "manage-cards", text: "管理栏目", icon: "layout-grid", hint: "›",
      run: button => {
        const folder = this.app.vault.getAbstractFileByPath(root);
        const hidden = folder?.children?.filter(child => folderItem(child) && this.plugin.hiddenCards.includes(child.path)) || [];
        const options = [{ value: "", text: "添加栏目", icon: "folder-plus" },
          ...hidden.map(child => ({ value: child.path, text: child.name, group: "恢复隐藏栏目", icon: "eye" }))];
        const defaults = boardOrderDefaults.get(root) ?? [];
        const scope = "cards:" + root;
        const renamePaths = [...new Set([...defaults.filter(path => path !== root), ...hidden.map(child => child.path)])];
        if (renamePaths.length) options.splice(1, 0, { value: "rename", text: "栏目改名", icon: "pencil" });
        if (defaults.length > 1) options.splice(1, 0, { value: "order", text: "调整栏目顺序", icon: "list-ordered" });
        if (root === "手工项目" && makingSortFolders.length) {
          options.splice(1, 0, { value: "sort-notes", text: "栏目内笔记排序", icon: "list-ordered" });
        }
        choiceMenu(button, "管理栏目", options, path => {
          if (path === "rename") return showColumnRename(button, renamePaths);
          if (path === "order") {
            return showVideoCardOrder(craftOrder(scope, defaults, path => path), defaults,
              order => saveCategoryOrder(order, scope, root === "生活资料" ? refreshLife : render), "恢复默认顺序");
          }
          if (path === "sort-notes") {
            return choiceMenu(button, "选择栏目", makingSortFolders.map(folder => ({
              value: folder.path, text: libraryLabel(folder.name), icon: "folder",
            })), selected => {
              const folder = makingSortFolders.find(item => item.path === selected);
              if (folder) return showCardSort(button, folder.path, folder.name);
            });
          }
          return path ? setCardHidden(path, false) : createBoardCard(root);
        });
      },
    });
    const lifeSearch = boardSearch(lifeToolbar, lifeBoard, "搜索资料库", "搜索标题、标签或正文", () => refreshLife(), () => "生活资料",
      undefined, [manageCardsAction("生活资料")]);
    const { panel: makingBoard, toolbar: makingToolbar } = createBoardPanel("pwn-making-board");
    const taskSource = path => searchableBoards().find(([root]) => inside(path, root))?.[1];
    const taskDocument = path => taskSource(path) && !inside(path, this.plugin.directory("reading")) && !inside(path, bgmFolder());
    const videoTools = videoHeader.createDiv({ cls: "pwn-video-toolbar-actions", attr: { role: "group", "aria-label": "视频操作" } });
    const videoNavigation = videoHeader.createDiv({ cls: "pwn-video-navigation" });
    videoNavigation.append(allVideos, legacyVideoButton);
    videoHeader.prepend(videoNavigation);
    for (const toolbar of [videoHeader, makingToolbar, lifeToolbar]) toolbar.addClass("pwn-library-toolbar");
    videoTools.append(...videoHeader.querySelectorAll(":scope > .pwn-video-view-mode"), videoHeader.querySelector(".pwn-board-search-toggle"));
    const costRoot = "手工项目/成本核算";
    const openCostCalculator = () => {
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal");
      modal.setTitle("成本计算器");
      modal.modalEl.addClass("pwn-cost-modal");
      const tabs = modal.contentEl.createDiv({ cls: "pwn-cost-tabs" });
      const form = modal.contentEl.createEl("form");
      const library = modal.contentEl.createDiv();
      const records = modal.contentEl.createDiv();
      const sections = [[form, "成本计算"], [library, "基础价格库"], [records, "历史成本记录"]];
      const show = active => sections.forEach(([panel, , button]) => {
        panel.hidden = panel !== active;
        button.setAttribute("aria-pressed", String(panel === active));
      });
      for (const section of sections) {
        section.push(tabs.createEl("button", { text: section[1], attr: { type: "button" } }));
        section[2].onclick = () => show(section[0]);
      }
      show(form);
      const key = "pwn-cost-presets:" + (this.app.appId || this.app.vault.getName());
      const libraryKey = key + ":purchases";
      const readPrices = storageKey => {
        try {
          const raw = localStorage.getItem(storageKey);
          const data = raw === null ? null : JSON.parse(raw);
          return Array.isArray(data) ? data : null;
        } catch { return null; }
      };
      const backupKey = libraryKey + ":backup";
      let purchases = readPrices(libraryKey) ?? readPrices(backupKey) ?? [];
      const units = [
        [["米", 1], ["厘米", .01], ["毫米", .001]],
        [["平方米", 1], ["平方厘米", .0001], ["平方毫米", .000001]],
        [["立方米", 1], ["立方厘米", .000001], ["立方毫米", .000000001]],
        [["千克", 1], ["克", .001]],
        [["个", 1]], [["件", 1]], [["张", 1]], [["片", 1]],
        [["升", 1], ["毫升", .001]], [["小时", 1], ["分钟", 1 / 60]], [["尺寸（毫米）", 1]],
      ];
      const identity = entry => JSON.stringify([entry.kind, entry.name, entry.spec, entry.group]);
      const rateFor = (entry, unit) => entry.base * unit[1];
      const pricesFor = id => purchases.filter(entry => identity(entry) === id)
        .sort((a, b) => b.date.localeCompare(a.date) || b.saved - a.saved);
      const newest = id => pricesFor(id).find(entry => entry.date <= new Date().toLocaleDateString("sv-SE"));
      const materialName = entry => entry.name + (entry.spec ? " · " + entry.spec : "");
      let presets = {};
      try { presets = JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch {}
      const field = (parent, label, value = "", step = "any", min = "0") => {
        const wrapper = parent.createEl("label", { text: label });
        wrapper.style.display = "grid";
        const input = wrapper.createEl("input", { type: "number", value: String(value), attr: { min, step } });
        input.style.width = "100%";
        return input;
      };
      const grid = parent => {
        const layout = parent.createDiv();
        Object.assign(layout.style, { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 120px), 1fr))", gap: "8px" });
        return layout;
      };
      const batch = grid(form);
      const productLabel = batch.createEl("label", { text: "产品名称" });
      const product = productLabel.createEl("input", { type: "text", attr: { required: "", placeholder: "例如木质吊坠" } });
      const historyFiles = filesIn(costRoot);
      const historyList = records.createDiv({ cls: "pwn-cost-history" });
      const pieces = field(batch, "合格件数", 1, "1", "1");
      const loss = batch.createEl("details");
      loss.createEl("summary", { text: "损耗（选填）" });
      const lossMode = loss.createEl("select", { attr: { "aria-label": "损耗计算方式" } });
      lossMode.createEl("option", { text: "报废数", value: "scrap" });
      lossMode.createEl("option", { text: "损耗率（%）", value: "rate" });
      const scrap = field(loss, "报废数", "", "1");
      const lossRate = field(loss, "损耗率（%）");
      const feed = loss.createEl("small");
      const feedCount = count => lossMode.value === "rate"
        ? Math.ceil(count * 100 / (100 - value(lossRate)) - 1e-9)
        : count + value(scrap);
      const updateLoss = () => {
        const percent = lossMode.value === "rate";
        scrap.disabled = percent;
        scrap.parentElement.hidden = percent;
        lossRate.disabled = !percent;
        lossRate.parentElement.hidden = !percent;
        lossRate.setCustomValidity(percent && value(lossRate) >= 100 ? "损耗率须小于 100%" : "");
        const count = feedCount(value(pieces));
        feed.setText(Number.isSafeInteger(count) && count > 0 ? "投料 " + count + " 件" : "请检查损耗与件数");
      };

      const quick = form.createDiv({ cls: "pwn-cost-paste" });
      quick.hidden = true;
      const paste = quick.createEl("textarea", { attr: { rows: "4", "aria-label": "批量录入费用",
        placeholder: "银丝 25厘米\n砂纸 1.5张 单价2元\n人工 1小时15分钟 人工费50元" } });
      paste.style.width = "100%";
      const recognize = quick.createEl("button", { text: "识别并加入", attr: { type: "button" } });
      const feedback = quick.createEl("div", { attr: { role: "status" } });
      const advanced = form.createEl("details");
      const binding = advanced.createEl("summary", { text: "工艺模板与项目关联" });
      const template = advanced.createEl("select", { attr: { "aria-label": "工序模板" } });
      template.createEl("option", { text: "空白批次／选用模板", value: "blank" });
      template.createEl("option", { text: "通用手工", value: "basic" });
      template.createEl("option", { text: "木质吊坠／CNC", value: "cnc" });
      template.createEl("option", { text: "激光加工", value: "laser" });
      const lines = form.createDiv();
      lines.addClass("pwn-cost-lines");
      form.append(advanced);
      const addRow = (name, unit, timed = false, perPiece = false) => {
        const row = lines.createEl("fieldset");
        row.style.border = "0";
        const heading = row.createEl("legend", { text: name + " " });
        const remove = iconButton(heading, "移除" + name, "x", () => {
          rows = rows.filter(item => item.element !== row);
          row.remove();
          update();
        });
        remove.type = "button";
        const layout = grid(row);
        const rate = field(layout, "元／" + unit, presets[name] ?? "");
        const quantity = field(layout, timed ? "小时" : perPiece ? "包装件数（默认同合格件数）" : "用量（" + unit + "）");
        const minutes = timed ? field(layout, "分钟", "", "1") : null;
        if (name === "CNC" || name === "激光设备") {
          const estimate = row.createEl("details");
          estimate.createEl("summary", { text: "按购置价估算设备损耗" });
          const inputs = grid(estimate);
          const purchase = field(inputs, "购置价（元）");
          const lifetime = field(inputs, "预计累计开机小时");
          const apply = estimate.createEl("button", { text: "填入小时费率", attr: { type: "button" } });
          apply.onclick = () => {
            if (!purchase.value || !purchase.validity.valid || !lifetime.validity.valid || value(lifetime) <= 0) {
              return new Notice("请填写购置价和大于零的预计开机小时");
            }
            rate.value = String(Number((value(purchase) / value(lifetime)).toFixed(6)));
            update();
          };
        }
        const category = name === "人工" ? "人工" : /^(?:CNC|激光设备)$/.test(name) ? "设备" : "费用";
        const badge = heading.createSpan({ cls: "pwn-cost-badge", text: category });
        let allocation;
        if (!timed && !perPiece) {
          allocation = layout.createEl("select", { attr: { "aria-label": name + "的用量分摊方式" } });
          allocation.createEl("option", { text: "整批用量", value: "batch" });
          allocation.createEl("option", { text: "每件投料用量", value: "piece" });
        }
        const subtotal = row.createEl("small", { cls: "pwn-cost-subtotal" });
        return { name, unit, rate, quantity, minutes, perPiece, allocation, element: row, subtotal, badge };
      };
      const value = input => input?.valueAsNumber || 0;
      let rows;
      const resetRows = () => {
        lines.empty();
        rows = [];
        if (template.value === "blank") { update(); return; }
        rows.push(addRow("人工", "小时", true));
        if (template.value !== "basic") rows.push(addRow(template.value === "cnc" ? "CNC" : "激光设备", "小时", true));
        rows.push(addRow("材料", "份"), addRow("砂纸", "张"), addRow("包装", "套", false, true));
        update();
      };
      const feeHeading = form.createDiv({ cls: "pwn-cost-heading" });
      feeHeading.createEl("h3", { text: "费用明细" });
      const pasteButton = feeHeading.createEl("button", { text: "粘贴录入", attr: { type: "button", "aria-expanded": "false" } });
      pasteButton.onclick = () => {
        quick.hidden = !quick.hidden;
        pasteButton.setAttribute("aria-expanded", String(!quick.hidden));
        if (!quick.hidden) paste.focus();
      };
      const emptyFees = form.createEl("p", { cls: "pwn-cost-hint", text: "先选材，或添加人工、设备费用。" });
      const feeActions = form.createDiv({ cls: "pwn-cost-actions" });
      lines.before(feeHeading, quick, feeActions, emptyFees);
      const extra = feeActions.createEl("button", { text: "其他费用", attr: { type: "button" } });
      const remember = library.createEl("button", { text: "设置常用单价", attr: { type: "button" } });
      const output = form.createEl("p", { attr: { role: "status" } });
      const pricing = form.createEl("details");
      pricing.createEl("summary", { text: "售价与利润" });
      const price = field(grid(pricing), "单件售价（选填）");
      const target = advanced.createEl("select", { attr: { "aria-label": "保存到动手项目" } });
      target.createEl("option", { text: "关联动手项目（选填）", value: "" });
      for (const file of filesIn(handsOnRoot)) target.createEl("option", { text: titleFor(file), value: file.path });
      const save = form.createEl("button", { text: "保存批次", cls: "mod-cta", attr: { type: "submit" } });
      const footer = form.createDiv({ cls: "pwn-cost-footer" });
      const summary = footer.createDiv();
      const reason = summary.createDiv({ cls: "pwn-cost-hint", attr: { role: "status" } });
      summary.prepend(output);
      footer.append(save);
      const money = amount => amount.toFixed(2);
      const calculate = () => {
        const count = value(pieces);
        const details = rows.map(({ name, unit, rate, quantity, minutes, perPiece, allocation }) => {
          const used = perPiece && !quantity.value ? count :
            value(quantity) * (allocation?.value === "piece" ? feedCount(count) : 1) + value(minutes) / 60;
          return { name, unit, used, rate: value(rate), cost: used * value(rate) };
        });
        const total = details.reduce((sum, item) => sum + item.cost, 0);
        return { count, details, total, unitCost: count > 0 ? total / count : 0 };
      };
      const update = () => {
        updateLoss();
        const { count, total, unitCost, details } = calculate();
        showPriceChanges();
        emptyFees.hidden = rows.length > 0;
        rows.forEach((row, index) => row.subtotal.setText("小计 ¥" + money(details[index].cost)));
        binding.setText("模板与项目 · " + [
          template.value === "blank" ? "" : template.selectedOptions[0]?.text,
          target.value ? target.selectedOptions[0]?.text : "",
        ].filter(Boolean).join(" ／ ") .replace(/^$/, "未绑定"));
        const unresolved = rows.filter(row => row.pending && (!row.name || !row.rate.value || !row.quantity.value && !row.minutes?.value));
        for (const row of rows) row.pendingLabel?.setText(unresolved.includes(row) ? "待确认用量或单价" : "");
        const valid = count > 0 && Number.isSafeInteger(feedCount(count)) && [...form.querySelectorAll("input[type=number]")].every(input => input.validity.valid) && Number.isFinite(total);
        const message = saving ? "正在保存…" : !product.value.trim() ? "请填写产品名称" :
          !valid ? "请检查件数与费用" : unresolved.length ? "请确认未匹配的费用" : total <= 0 ? "批次合计须大于 0" : "";
        reason.setText(message);
        save.disabled = Boolean(message);
        if (!valid) { output.setText("请输入有效的非负费用和正整数件数"); return; }
        const sale = value(price);
        output.setText((unresolved.length ? "暂计（" + unresolved.length + " 项待确认） · " : "") + "批次合计 ¥" + money(total) + " · 单件成本 ¥" + money(unitCost) +
          (sale ? " · 单件毛利 ¥" + money(sale - unitCost) + " · 毛利率 " + money((sale - unitCost) / sale * 100) + "%" : ""));
      };
      let saving = false;
      template.onchange = () => {
        resetRows();
        if (template.value === "blank") return;
        for (const id of new Set(purchases.map(identity))) {
          const entry = newest(id);
          if (entry?.templates?.includes(template.value)) {
            rows.push(usePrice(entry, units[entry.group].find(([label]) => label === entry.unit) ?? units[entry.group][0]));
          }
        }
        update();
      };
      const catalog = [
        ["人工", "小时", true], ["CNC", "小时", true], ["激光设备", "小时", true],
        ["材料", "份"], ["砂纸", "张"], ["包装", "套", false, true],
      ];
      for (const [label, ...entries] of [["人工", catalog[0]], ["设备", catalog[1], catalog[2]]]) {
        const button = feeActions.createEl("button", { text: "+ " + label, attr: { type: "button" } });
        feeActions.insertBefore(button, extra);
        if (entries.length === 1) {
          button.onclick = () => {
            const row = addRow(...entries[0]);
            rows.push(row);
            update();
            (row.rate.value ? row.quantity : row.rate).focus();
          };
        } else {
          button.onclick = () => openFeePicker(entries);
        }
      }
      const openFeePicker = (choices = catalog.slice(3)) => {
        const picker = new WorkbenchModal(this.app);
        picker.setTitle("添加本批费用");
        const select = picker.contentEl.createEl("select", { attr: { "aria-label": "费用项目" } });
        for (const [index, [name, unit]] of choices.entries()) {
          select.createEl("option", { value: String(index), text: name + (presets[name] !== undefined && presets[name] !== "" ? " · ¥" + presets[name] + "／" + unit : "") });
        }
        select.createEl("option", { value: "custom", text: "临时费用" });
        const custom = picker.contentEl.createEl("input", { type: "text", attr: { placeholder: "例如刀具、电费", "aria-label": "临时费用名称" } });
        custom.hidden = true;
        select.onchange = () => { custom.hidden = select.value !== "custom"; };
        const add = picker.contentEl.createEl("button", { text: "加入本批", cls: "mod-cta" });
        add.onclick = () => {
          const entry = select.value === "custom" ? [custom.value.trim() || "其他费用", "项"] : choices[Number(select.value)];
          const row = addRow(...entry);
          rows.push(row);
          picker.close();
          update();
          (row.rate.value ? row.quantity : row.rate).focus();
        };
        picker.open();
      };
      extra.onclick = () => openFeePicker();
      remember.onclick = () => {
        const settings = new WorkbenchModal(this.app);
        settings.setTitle("常用价格");
        const rates = grid(settings.contentEl);
        const entries = catalog.map(([name, unit]) => [name, field(rates, name + "（元／" + unit + "）", presets[name] ?? "")]);
        const button = settings.contentEl.createEl("button", { text: "保存常用价格", cls: "mod-cta" });
        button.onclick = () => {
          if (entries.some(([, input]) => !input.reportValidity())) return;
          const next = Object.fromEntries(entries.map(([name, input]) => [name, input.value]));
          try { localStorage.setItem(key, JSON.stringify(next)); }
          catch { new Notice("常用价格保存失败"); return; }
          presets = next;
          for (const row of rows) if (!row.rate.value && Object.hasOwn(next, row.name)) row.rate.value = next[row.name];
          settings.close();
          update();
        };
        settings.open();
      };
      const purchaseQuick = library.createEl("details");
      purchaseQuick.createEl("summary", { text: "粘贴采购信息" });
      const purchasePaste = purchaseQuick.createEl("textarea", { attr: { rows: "3", "aria-label": "粘贴采购信息",
        placeholder: "银丝 0.4mm，1米，160元\n或 CNC，750瓦，电价0.8元" } });
      purchasePaste.style.width = "100%";
      const recognizePurchase = purchaseQuick.createEl("button", { text: "识别采购信息", attr: { type: "button" } });
      const purchaseEditor = library.createEl("details");
      purchaseEditor.createEl("summary", { text: "核对或手动填写价格" });
      const purchase = purchaseEditor.createEl("form");
      const fields = grid(purchase);
      const labeled = (parent, label, type) => {
        const wrapper = parent.createEl("label", { text: label });
        wrapper.style.display = "grid";
        return wrapper.createEl("input", { type });
      };
      const nameInput = labeled(fields, "名称", "text");
      const spec = labeled(fields, "规格（选填）", "text");
      const date = labeled(fields, "采购／生效日期", "date");
      date.value = new Date().toLocaleDateString("sv-SE");
      const supplier = labeled(fields, "供应商（选填）", "text");
      const mode = fields.createEl("select", { attr: { "aria-label": "价格类型" } });
      mode.createEl("option", { text: "材料采购", value: "material" });
      mode.createEl("option", { text: "设备电费", value: "power" });
      const common = grid(purchase);
      const quantity = field(common, "采购数量", 1);
      const amount = field(common, "采购金额（元）");
      const unit = common.createEl("select", { attr: { "aria-label": "采购单位" } });
      for (const group of units) for (const [label] of group) unit.createEl("option", { text: label, value: label });
      const sizing = grid(purchase);
      const dimensions = ["长", "宽", "厚"].map(label => field(sizing, label + "（毫米）"));
      const electric = grid(purchase);
      const watts = field(electric, "功率（瓦）");
      const tariff = field(electric, "电价（元／千瓦时）");
      const templateOptions = purchase.createEl("details");
      templateOptions.createEl("summary", { text: "工艺模板（选填）" });
      const templateFlags = grid(templateOptions);
      const assignments = [["basic", "通用手工"], ["cnc", "木质吊坠／CNC"], ["laser", "激光加工"]].map(([id, label]) => {
        const item = templateFlags.createEl("label");
        const check = item.createEl("input", { type: "checkbox" });
        item.append(" " + label);
        return [id, check];
      });
      const preview = purchase.createEl("p", { attr: { role: "status" } });
      purchase.createEl("button", { text: "新增价格记录", cls: "mod-cta", attr: { type: "submit" } });
      const rateHistory = library.createEl("details");
      rateHistory.createEl("summary", { text: "已保存的价格与历史" });
      const priceList = rateHistory.createDiv();
      library.prepend(remember);
      const priceSearch = library.createEl("input", { type: "search", attr: {
        placeholder: "搜索名称、规格或供应商", "aria-label": "搜索基础价格",
      } });
      rateHistory.open = true;
      rateHistory.before(priceSearch);
      library.prepend(priceSearch, rateHistory);
      const priceGroup = () => mode.value === "power" ? 9 :
        unit.value === "尺寸（毫米）" ? 2 : units.findIndex(group => group.some(([label]) => label === unit.value));
      const basePrice = () => {
        if (mode.value === "power") return watts.value && tariff.value ? value(watts) / 1000 * value(tariff) : NaN;
        if (!amount.value || value(quantity) <= 0) return NaN;
        const conversion = unit.value === "尺寸（毫米）"
          ? dimensions.reduce((volume, input) => volume * value(input) / 1000, 1)
          : units[priceGroup()].find(([label]) => label === unit.value)[1];
        return value(amount) / (value(quantity) * conversion);
      };
      const ratesText = entry => units[entry.group].map(pair =>
        "¥" + Number(rateFor(entry, pair).toPrecision(8)) + "／" + pair[0]).join(" · ");
      const updatePurchase = () => {
        common.hidden = mode.value === "power";
        electric.hidden = !common.hidden;
        sizing.hidden = common.hidden || unit.value !== "尺寸（毫米）";
        for (const section of [common, electric, sizing]) section.style.display = section.hidden ? "none" : "grid";
        const base = basePrice();
        preview.setText(Number.isFinite(base) ? ratesText({ group: priceGroup(), base }) : "");
      };
      recognizePurchase.onclick = () => {
        const text = purchasePaste.value.normalize("NFKC").trim();
        if (!text) return;
        const number = "(\\d+(?:\\.\\d+)?)";
        const parts = text.split(/[，,|\t\r\n]+/).map(part => part.trim()).filter(Boolean);
        const labels = units.flat().map(([label]) => label).filter(label => label !== "尺寸（毫米）").sort((a, b) => b.length - a.length);
        const usagePattern = new RegExp("^" + number + "\\s*(" + labels.join("|") + ")$");
        const usage = parts.map(part => usagePattern.exec(part.replace(/^采购数量\s*[:=]?\s*/, ""))).find(Boolean);
        const payment = /(?:采购金额|金额|共计|总价)?\s*[:=]?\s*[¥￥]?\s*(\d+(?:\.\d+)?)\s*元/.exec(parts.slice(1).join(" "));
        const wattsMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:瓦|W)/i);
        const tariffMatch = text.match(/电价\s*[:=]?\s*(\d+(?:\.\d+)?)/);
        const size = text.match(/(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(?:mm|毫米)/i);
        const heading = parts[0].replace(/^(?:材料|设备)?名称\s*[:=]\s*/, "");
        const specMatch = heading.match(/\s+(\d+(?:\.\d+)?\s*(?:mm|毫米))$/i);
        nameInput.value = specMatch ? heading.slice(0, specMatch.index).trim() : heading;
        spec.value = specMatch?.[1] || text.match(/规格\s*[:=]?\s*([^，,|\t\r\n]+)/)?.[1]?.trim() || "";
        supplier.value = text.match(/供应商\s*[:=]?\s*([^，,|\t\r\n]+)/)?.[1]?.trim() || "";
        const dated = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
        date.value = dated?.[1] || new Date().toLocaleDateString("sv-SE");
        mode.value = wattsMatch && tariffMatch ? "power" : "material";
        watts.value = wattsMatch?.[1] || "";
        tariff.value = tariffMatch?.[1] || "";
        quantity.value = usage?.[1] || (size ? "1" : "");
        amount.value = payment?.[1] || "";
        if (size) {
          unit.value = "尺寸（毫米）";
          dimensions.forEach((input, index) => { input.value = size[index + 1]; });
        } else if (usage) unit.value = usage[2];
        purchaseEditor.open = true;
        updatePurchase();
      };
      purchase.oninput = updatePurchase;
      priceSearch.oninput = () => renderPrices();
      const renderPrices = () => {
        priceList.empty();
        for (const id of new Set(purchases.map(identity))) {
          const entries = pricesFor(id);
          const current = newest(id);
          if (!entries.some(entry => [materialName(entry), entry.supplier].join(" ").toLowerCase()
            .includes(priceSearch.value.trim().toLowerCase()))) continue;
          const previous = current && entries[entries.indexOf(current) + 1];
          const detail = priceList.createEl("details");
          detail.createEl("summary", { text: materialName(entries[0]) + " · " + (current ?? entries[0]).date + " · " + (current ? ratesText(current) : "尚无生效价格") });
          if (previous) detail.createEl("p", { text: "上一次 " + ratesText(previous) +
            (previous.base ? " · 变化 " + ((current.base / previous.base - 1) * 100).toFixed(1) + "%" : "") });
          for (const entry of entries) detail.createEl("div", { text: [entry.date, ratesText(entry), entry.supplier].filter(Boolean).join(" · ") });
        }
      };
      purchase.onsubmit = event => {
        event.preventDefault();
        const base = basePrice();
        if (!nameInput.value.trim() || !date.value || !Number.isFinite(base) || base < 0 ||
          (mode.value === "power" && value(watts) <= 0)) return new Notice("请填写名称、日期及有效的价格数据");
        const entry = { kind: mode.value, name: nameInput.value.trim(), spec: spec.value.trim(), date: date.value,
          supplier: supplier.value.trim(), templates: assignments.filter(([, check]) => check.checked).map(([id]) => id), saved: Date.now(), group: priceGroup(), base, unit: mode.value === "power" ? "小时" : unit.value,
          quantity: value(quantity), amount: value(amount), dimensions: dimensions.map(value), watts: value(watts), tariff: value(tariff) };
        try {
          const live = readPrices(libraryKey);
          const previous = live ?? readPrices(backupKey) ?? purchases;
          localStorage.setItem(backupKey, JSON.stringify(previous));
          const next = [...previous, entry];
          localStorage.setItem(libraryKey, JSON.stringify(next));
          purchases = next;
        } catch { return new Notice("基础价格保存失败"); }
        renderPrices();
      };
      updatePurchase();
      renderPrices();
      const libraryPicker = advanced.createEl("details");
      libraryPicker.createEl("summary", { text: "从基础价格库选用" });
      const materialButton = feeActions.createEl("button", { text: "+ 价格库选材", attr: { type: "button", "aria-expanded": "false" } });
      feeActions.insertBefore(materialButton, extra);
      feeActions.after(libraryPicker);
      libraryPicker.querySelector("summary").hidden = true;
      materialButton.onclick = () => {
        libraryPicker.open = !libraryPicker.open;
        materialButton.setAttribute("aria-expanded", String(libraryPicker.open));
        if (libraryPicker.open) materialSearch.focus();
      };
      const materialSearch = libraryPicker.createEl("input", { type: "search", attr: {
        placeholder: "搜索材料或设备", "aria-label": "搜索本批选材",
      } });
      const material = libraryPicker.createEl("select", { attr: { "aria-label": "材料或设备" } });
      const version = libraryPicker.createEl("select", { attr: { "aria-label": "价格日期" } });
      const billing = libraryPicker.createEl("select", { attr: { "aria-label": "计价单位" } });
      const insert = libraryPicker.createEl("button", { text: "加入本批", attr: { type: "button" } });
      const changePrice = () => {
        billing.empty();
        const entry = version.value && pricesFor(material.value)[Number(version.value)];
        if (entry) for (const pair of units[entry.group]) billing.createEl("option", { value: pair[0],
          text: pair[0] + " · ¥" + Number(rateFor(entry, pair).toPrecision(8)) });
        insert.disabled = !entry;
      };
      material.onchange = () => {
        version.empty();
        const entries = pricesFor(material.value);
        const current = newest(material.value);
        for (const [index, entry] of entries.entries()) version.createEl("option", { value: String(index), text: entry.date + " · " + ratesText(entry) });
        if (!current) version.prepend(new Option("请选择历史价格", ""));
        version.value = current ? String(entries.indexOf(current)) : "";
        changePrice();
      };
      version.onchange = changePrice;
      materialSearch.oninput = libraryPicker.ontoggle = () => {
        if (!libraryPicker.open) return;
        material.empty();
        for (const id of new Set(purchases.map(identity))) {
          const name = materialName(pricesFor(id)[0]);
          if (name.toLowerCase().includes(materialSearch.value.trim().toLowerCase())) {
            material.createEl("option", { value: id, text: name });
          }
        }
        material.onchange();
      };
      const usePrice = (entry, pair) => {
        const row = addRow(materialName(entry), pair[0], pair[0] === "小时");
        row.priceId = identity(entry);
        row.badge.setText(entry.kind === "power" ? "设备" : "材料");
        row.rate.value = String(rateFor(entry, pair));
        if (entry.group === 2) {
          const size = row.element.createEl("details");
          size.createEl("summary", { text: "按实际尺寸填入体积" });
          row.dimensions = ["长", "宽", "厚"].map(label => field(grid(size), label + "（毫米）"));
          size.oninput = () => {
            const volume = row.dimensions.reduce((result, input) => result * value(input) / 1000, 1);
            row.quantity.value = String(volume / pair[1]);
            update();
          };
        }
        return row;
      };
      insert.onclick = () => {
        const entry = version.value && pricesFor(material.value)[Number(version.value)];
        const pair = entry && units[entry.group].find(([label]) => label === billing.value);
        if (pair) rows.push(usePrice(entry, pair));
        update();
      };

      const parseCostLines = source => {
        const number = "(\\d+(?:\\.\\d+)?)";
        const names = [...units.flat().map(([label]) => label), "套", "份", "项"].sort((a, b) => b.length - a.length);
        const measure = new RegExp(number + "\\s*(" + names.join("|") + ")");
        return source.normalize("NFKC").split(/\r?\n/).flatMap(raw => {
          const line = raw.replace(/^\s*(?:[-*•]\s+)?/, "").trim();
          if (!line || /^[|:\s-]+$/.test(line) || /^(?:材料名称|项目名称|费用名称|材料\s*[|,\t]|名称\s*[|,\t])/.test(line.replace(/^\|\s*/, ""))) return [];
          const cells = line.replace(/^\||\|$/g, "").split(/[|\t,，]/).map(cell => cell.trim());
          const compact = cells.length >= 3 && /^\d+(?:\.\d+)?$/.test(cells[1]) && names.includes(cells[2]);
          const body = compact ? cells[0] + " " + cells[1] + cells[2] : cells.join(" ");
          const usage = measure.exec(body);
          const name = (compact ? cells[0] : usage ? body.slice(0, usage.index) : body.split(/单价|总价|小计|人工费|加工时长|用量|[¥￥]/)[0])
            .replace(/(?:加工时长|时长|用量)\s*[:=]?\s*$/, "").replace(/[:=\s]+$/, "").trim() || "未命名费用";
          const read = pattern => {
            const found = new RegExp("(?:" + pattern + ")" + "\\s*[:=]?\\s*[¥￥]?\\s*" + number).exec(body);
            return found ? Number(found[1]) : null;
          };
          const rates = (compact || cells.length >= 3 && measure.test(cells[1])) ? cells.slice(compact ? 3 : 2, compact ? 5 : 4).map(cell => /^\s*[¥￥]?\s*\d+(?:\.\d+)?\s*元?\s*$/.test(cell) ? Number(cell.replace(/[^\d.]/g, "")) : null) : [];
          const rate = rates[0] ?? read("单价|每单位");
          const total = rates[1] ?? read("总价|小计|合计|人工费(?:用)?");
          let used = usage ? Number(usage[1]) : null;
          let unit = usage?.[2] ?? "项";
          if (unit === "小时") {
            const minutes = /(?:小时)\s*(\d+(?:\.\d+)?)\s*分钟/.exec(body);
            if (minutes) used += Number(minutes[1]) / 60;
          }
          return [{ name, used, unit, rate, total }];
        });
      };
      recognize.onclick = () => {
        const parsed = parseCostLines(paste.value);
        for (const item of parsed) {
          const matches = [...new Set(purchases.map(identity))].map(newest).filter(entry => {
            if (!entry || !units[entry.group].some(([label]) => label === item.unit)) return false;
            const normalize = text => text.normalize("NFKC").toLowerCase().replace(/[\s·]/g, "");
            return [entry.name, materialName(entry)].some(name => normalize(name) === normalize(item.name));
          });
          const entry = matches.length === 1 ? matches[0] : null;
          const billingUnit = entry && units[entry.group].find(([label]) => label === item.unit);
          const row = billingUnit ? usePrice(entry, billingUnit) : addRow(item.name, item.unit);
          const quantity = item.used ?? (item.total !== null ? 1 : null);
          const explicit = item.rate ?? (item.total !== null && quantity > 0 ? item.total / quantity : null);
          row.quantity.value = quantity ?? "";
          if (explicit !== null) row.rate.value = explicit;
          if (item.rate === null && item.total === null && !entry) row.rate.value = "";
          const description = row.element.createEl("input", { type: "text", value: row.name, attr: { "aria-label": "费用名称", required: "" } });
          description.addEventListener("input", () => { row.name = description.value.trim(); });
          row.pending = true;
          row.pendingLabel = row.element.createEl("small");
          rows.push(row);
        }
        if (parsed.length) paste.value = "";
        feedback.setText(parsed.length ? "已加入 " + parsed.length + " 项" : "没有识别到费用");
        update();
      };
      const readBatch = source => JSON.parse(source.match(/<!-- pwn-cost (.+?) -->/)?.[1] || "null");
      const priceAlert = form.createDiv({ cls: "pwn-cost-actions" });
      lines.after(priceAlert);
      const priceMessage = priceAlert.createEl("small", { attr: { role: "status" } });
      const syncPrices = priceAlert.createEl("button", { text: "同步最新价", attr: { type: "button" } });
      let copiedBatch = false;
      const changedPrices = () => !copiedBatch ? [] : rows.flatMap(row => {
        const latest = row.priceId && newest(row.priceId);
        const unit = latest && units[latest.group]?.find(([label]) => label === row.unit);
        if (!unit) return [];
        const rate = rateFor(latest, unit);
        const original = row.snapshotRate;
        if (original === undefined || Math.abs(Number(original) - rate) < 1e-10) return [];
        return [{ row, rate }];
      });
      const showPriceChanges = () => {
        const count = changedPrices().length;
        priceAlert.hidden = !count;
        priceMessage.setText(count ? count + " 项库内单价已变化，当前保留历史单价。" : "");
      };
      syncPrices.onclick = () => {
        for (const { row, rate } of changedPrices()) {
          row.rate.value = String(rate);
          row.snapshotRate = row.rate.value;
        }
        update();
      };
      const copyBatch = data => {
        try {
          show(form);
          product.value = data.product;
          pieces.value = data.count;
          lossMode.value = data.loss?.mode === "rate" ? "rate" : "scrap";
          scrap.value = data.loss?.scrap ?? "";
          lossRate.value = data.loss?.rate ?? "";
          loss.open = Boolean(data.loss?.scrap || data.loss?.rate);
          copiedBatch = true;
          price.value = data.price || "";
          template.value = data.template || "blank";
          target.value = data.project || "";
          if (!target.value) target.value = "";
          resetRows();
          if (data.rows.every(item => item.name)) { lines.empty(); rows = []; }
          for (const [index, item] of data.rows.entries()) {
            const savedSource = item.priceId && pricesFor(item.priceId)[0];
            const savedUnit = savedSource && units[savedSource.group].find(([label]) => label === item.unit);
            const row = rows[index] ?? (savedUnit ? usePrice(savedSource, savedUnit)
              : addRow(item.name || "其他费用", item.unit || "项", item.timed, item.perPiece));
            if (row.dimensions && item.dimensions) row.dimensions.forEach((input, i) => { input.value = item.dimensions[i] ?? ""; });
            if (!rows[index]) rows.push(row);
            row.priceId = item.priceId;
            row.rate.value = item.rate ?? "";
            row.snapshotRate = row.rate.value;
            if (row.allocation) row.allocation.value = item.allocation === "piece" ? "piece" : "batch";
            row.quantity.value = item.quantity;
            if (row.minutes) row.minutes.value = item.minutes;
          }
          update();
        } catch (error) { new Notice("读取批次失败：" + String(error.message ?? error)); }
      };
      if (!historyFiles.length) historyList.createEl("p", { text: "保存批次后，可在这里查看和复制。" });
      else void Promise.all(historyFiles.map(async file => {
        try {
          const source = await this.app.vault.cachedRead(file);
          return { file, data: readBatch(source), source };
        } catch { return { file, data: null, source: "" }; }
      })).then(items => {
        for (const { file, data, source } of items.sort((a, b) => b.file.stat.ctime - a.file.stat.ctime)) {
          const card = historyList.createEl("article");
          card.createEl("strong", { text: data?.product || file.basename });
          const date = data?.date || source.match(/^### 成本核算 (\d{4}-\d{2}-\d{2})/m)?.[1] ||
            new Date(file.stat.ctime).toLocaleDateString("sv-SE");
          const info = [date];
          if (Array.isArray(data?.rows) && data.count > 0) {
            const cost = data.unitCost ?? data.rows.reduce((sum, row) => sum + Number(row.rate || 0) *
              (row.perPiece && !row.quantity ? data.count : Number(row.quantity || 0) + Number(row.minutes || 0) / 60), 0) / data.count;
            info.push(data.count + " 件", "单件 ¥" + money(cost));
            if (data.price) info.push("单件毛利 ¥" + money(data.price - cost));
            const project = data.project || source.match(/^关联项目 · (.+)$/m)?.[1];
            if (project) info.push(project.replace(/\[\[|\]\]/g, "").split("|").pop().split("/").pop());
          }
          card.createEl("p", { cls: "pwn-cost-hint", text: info.join(" · ") });
          const actions = card.createDiv({ cls: "pwn-cost-actions" });
          const view = actions.createEl("button", { text: "载入查看" });
          view.onclick = async () => {
            modal.close();
            await this.app.workspace.getLeaf(false).openFile(file);
          };
          if (Array.isArray(data?.rows)) {
            actions.createEl("button", { text: "复制为新批次" }).onclick = () => copyBatch(data);
          }
        }
      });
      form.oninput = target.onchange = update;
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled || !form.reportValidity()) return;
        const file = this.app.vault.getAbstractFileByPath(target.value);
        if (target.value && (file?.extension !== "md" || !isHandsOn(file.path))) return new Notice("项目已移动或删除");
        const name = product.value.trim();
        const date = new Date().toLocaleDateString("sv-SE");
        const title = (cleanNoteTitle(name) || "成本批次").slice(0, 80) + " " + date;
        const { count, details, total, unitCost } = calculate();
        const table = [
          "### 成本核算 " + date,
          "",
          "| 项目 | 用量 | 单价（元） | 小计（元） |",
          "| --- | ---: | ---: | ---: |",
          ...details.filter(item => item.used && item.rate).map(item =>
            "| " + item.name.replace(/\|/g, "\\|") + " | " + Number(item.used.toFixed(6)) + " " + item.unit + " | " + item.rate + " | " + money(item.cost) + " |"),
          "",
          "合格 " + count + " 件 · 投料 " + feedCount(count) + " 件 · 批次 ¥" + money(total) + " · 单件 ¥" + money(unitCost),
        ].join("\n");
        saving = true;
        update();
        try {
          const vault = this.app.vault;
          await ensureFolder(vault, costRoot);
          let path = costRoot + "/" + title + ".md";
          for (let index = 2; await vault.adapter.exists(path); index++) path = costRoot + "/" + title + " " + index + ".md";
          const snapshot = JSON.stringify({ product: name, count, date, project: file?.path, unitCost,
            loss: { mode: lossMode.value, scrap: scrap.disabled ? 0 : value(scrap), rate: lossRate.disabled ? 0 : value(lossRate) },
            feedCount: feedCount(count), price: value(price), template: template.value,
            rows: rows.map(row => ({ name: row.name, unit: row.unit, priceId: row.priceId, dimensions: row.dimensions?.map(input => input.value), timed: Boolean(row.minutes), perPiece: row.perPiece, allocation: row.allocation?.value, rate: row.rate.value, quantity: row.quantity.value, minutes: row.minutes?.value ?? "" })),
          }).replace(/-/g, "\u002d");
          const projectLink = file ? this.app.fileManager.generateMarkdownLink(file, path) : "";
          const record = await vault.create(path, table + (projectLink ? "\n\n关联项目 · " + projectLink : "") + "\n\n<!-- pwn-cost " + snapshot + " -->\n");
          if (file) {
            const link = this.app.fileManager.generateMarkdownLink(record, file.path);
            try { await vault.process(file, current => current.trimEnd() + "\n\n成本核算 · " + link + "\n"); }
            catch { new Notice("批次已保存，项目内的回链未能写入"); }
          }
          render();
          modal.close();
          const confirmation = new WorkbenchModal(this.app);
          confirmation.setTitle("已保存成本批次");
          const actions = confirmation.contentEl.createDiv({ cls: "pwn-cost-actions" });
          actions.createEl("button", { text: "打开批次" }).onclick = async () => {
            await this.app.workspace.getLeaf(false).openFile(record);
            confirmation.close();
          };
          actions.createEl("button", { text: "复制 Markdown 摘要" }).onclick = async () => {
            try {
              await navigator.clipboard.writeText(table);
              new Notice("已复制成本摘要");
            } catch { new Notice("无法写入剪贴板，请打开批次复制"); }
          };
          if (file) {
            const write = actions.createEl("button", { text: "写入关联项目" });
            write.onclick = async () => {
              write.disabled = true;
              const marker = "<!-- workbench-cost-summary " + encodeURIComponent(record.path) + " -->";
              try {
                await vault.process(file, current => current.includes(marker) ? current :
                  current.trimEnd() + "\n\n" + marker + "\n" + table + "\n");
                new Notice("成本摘要已写入关联项目");
              } catch {
                write.disabled = false;
                new Notice("写入项目失败，可重试或复制摘要");
              }
            };
          }
          confirmation.open();
        } catch (error) { new Notice("保存成本明细失败：" + String(error.message ?? error)); }
        finally { saving = false; update(); }
      };
      resetRows();
      modal.open();
    };
    const makingSearch = boardSearch(makingToolbar, makingBoard, "搜索手工项目", "搜索标题、分类或标签", () => render(), () => "手工项目", undefined, [
      manageCardsAction("手工项目"),
      { value: "cost-calculator", text: "成本计算器", icon: "calculator", run: openCostCalculator },
    ]);
    let purchaseGroups = [], purchaseRevision = 0, purchaseTimer;
    let taskPage = 0, showCompletedTasks = false, writingTask = false;
    let taskOverview, repaintTaskOverview;
    const purchaseCache = new Map();
    const refreshPurchases = async () => {
      const revision = ++purchaseRevision;
      const files = this.app.vault.getMarkdownFiles().filter(file => taskDocument(file.path));
      const groups = await Promise.all(files.map(async file => {
        const cached = purchaseCache.get(file.path);
        if (cached) return cached;
        const snapshot = await this.app.vault.cachedRead(file).catch(() => "");
        const source = taskSource(file.path);
        const tasks = purchaseTasks(snapshot);
        const data = this.app.metadataCache.getFileCache(file)?.frontmatter;
        if (data?.workbench_type === "task") tasks.unshift({ text: titleFor(file), completed: data.completed === true, frontmatter: true });
        return { file, snapshot, source, title: titleFor(file), tasks };
      }));
      if (revision !== purchaseRevision) return;
      purchaseCache.clear();
      for (const group of groups) purchaseCache.set(group.file.path, group);
      purchaseGroups = groups.filter(group => group.tasks.length)
        .sort((a, b) => a.title.localeCompare(b.title, "zh-CN") || a.file.path.localeCompare(b.file.path));
      renderHomeTasks();
      renderHomeProjects();
      this.renderTodayBar?.();
      repaintTaskOverview?.();
    };
    const queuePurchaseRefresh = () => {
      purchaseRevision++;
      clearTimeout(purchaseTimer);
      purchaseTimer = setTimeout(() => { void refreshPurchases(); }, 100);
    };
    const renderHomeTasks = () => {
      taskCard.empty();
      const all = purchaseGroups.flatMap(group => group.tasks.map(task => ({ group, task })));
      const remaining = all.filter(({ task }) => !task.completed).length;
      const head = taskCard.createDiv({ cls: "pwn-project-header pwn-folder-heading pwn-category-card-header pwn-home-task-header" });
      const heading = head.createDiv({ cls: "pwn-home-task-heading" });
      heading.createEl("h2", { text: "待办事项" });
      heading.createEl("small", { cls: "pwn-toolbar-count", text: remaining + " 项未完成" });
      const state = head.createEl("button", { cls: "pwn-link pwn-home-task-switch", text: showCompletedTasks ? "查看未完成" : "查看已完成",
        attr: { type: "button", "aria-pressed": String(showCompletedTasks) } });
      head.createEl("button", { cls: "pwn-link pwn-home-task-switch", text: "查看全部待办", attr: { type: "button" } }).onclick = openTaskOverview;
      state.onclick = () => { showCompletedTasks = !showCompletedTasks; taskPage = 0; renderHomeTasks(); };
      const rows = all.filter(({ task }) => task.completed === showCompletedTasks);
      const size = 5;
      const pages = Math.max(1, Math.ceil(rows.length / size));
      taskPage = Math.min(taskPage, pages - 1);
      if (!rows.length) {
        const empty = taskCard.createDiv({ cls: "pwn-home-task-empty" });
        setIcon(empty.createSpan({ attr: { "aria-hidden": "true" } }), "list-checks");
        empty.createSpan({ text: showCompletedTasks ? "暂无已完成待办" : "暂无未完成待办" });
        return;
      }
      const list = taskCard.createDiv({ cls: "pwn-home-task-list" });
      list.inert = writingTask;
      renderTaskRows(list, rows.slice(taskPage * size, (taskPage + 1) * size));
      if (pages > 1) {
        const nav = taskCard.createDiv({ cls: "pwn-home-task-pagination" });
        const prev = iconButton(nav, "上一页待办", "chevron-left", () => { taskPage--; renderHomeTasks(); });
        prev.disabled = taskPage === 0;
        nav.createSpan({ text: (taskPage + 1) + " / " + pages });
        const next = iconButton(nav, "下一页待办", "chevron-right", () => { taskPage++; renderHomeTasks(); });
        next.disabled = taskPage + 1 >= pages;
      }
    };
    const renderTaskRows = (list, rows) => {
      for (const { group, task } of rows) {
        const { file, snapshot, title, source } = group;
        const row = list.createDiv({ cls: "pwn-home-task-row" });
        const checkbox = row.createEl("input", { attr: { type: "checkbox", "aria-label": (task.completed ? "恢复未完成：" : "标记完成：") + task.text } });
        checkbox.checked = task.completed;
        const main = row.createDiv();
        const link = main.createEl("button", { cls: "pwn-link", text: task.text, attr: { type: "button", title: "打开原记录" } });
        link.onclick = async () => {
          try {
            const target = availableFile(file);
            const current = await this.app.vault.read(target);
            const leaf = this.app.workspace.getLeaf("tab");
            if (current !== snapshot || task.frontmatter) { await leaf.openFile(target); return; }
            const line = current.slice(0, task.offset).split("\n").length - 1;
            await leaf.openFile(target, { eState: { line } });
            const editor = leaf.view?.editor;
            editor?.setCursor({ line, ch: 0 });
            editor?.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
          } catch (error) { new Notice("打开原记录失败：" + String(error.message ?? error)); }
        };
        const root = searchableBoards().find(([, label]) => label === source)?.[0];
        const folder = root && file.parent?.path !== root ? file.parent?.path.slice(root.length + 1) : "";
        main.createEl("small", { text: [source, folder, title].filter(Boolean).join(" · ") });
        checkbox.onchange = async () => {
          if (writingTask) return;
          writingTask = true;
          list.inert = true;
          try {
            if (task.frontmatter) {
              await this.app.fileManager.processFrontMatter(availableFile(file), data => {
                if (data.workbench_type !== "task" || (data.completed === true) !== task.completed) throw new Error("待办状态已变化");
                data.completed = checkbox.checked;
              });
            } else await this.app.vault.process(file, current => toggleMarkdownTask(current, snapshot, task, checkbox.checked));
          }
          catch (error) { new Notice("更新待办失败：" + String(error.message ?? error)); }
          finally {
            purchaseCache.delete(file.path);
            writingTask = false;
            list.inert = false;
            await refreshPurchases();
          }
        };
      }
    };
    const openTaskOverview = () => {
      if (taskOverview) return;
      const dialog = taskOverview = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal", "pwn-purchase-dialog", "pwn-task-overview");
      dialog.setTitle("全部待办");
      const tools = dialog.contentEl.createDiv({ cls: "pwn-purchase-tools" });
      const search = tools.createEl("input", { attr: { type: "search", placeholder: "搜索事项或原笔记", "aria-label": "搜索待办" } });
      const select = (label, options) => {
        const input = tools.createEl("select", { attr: { "aria-label": label } });
        for (const [value, text] of options) input.createEl("option", { value, text });
        replaceNativeSelect(input);
        return input;
      };
      const state = select("完成状态", [["all", "全部状态"], ["open", "未完成"], ["done", "已完成"]]);
      const source = select("来源模块", [["", "全部模块"], ...searchableBoards().map(([, label]) => [label, label])]);
      const list = dialog.contentEl.createDiv({ cls: "pwn-purchase-list pwn-home-task-list" });
      const draw = repaintTaskOverview = () => {
        const query = search.value.trim().toLocaleLowerCase();
        const rows = purchaseGroups.filter(group => !source.value || group.source === source.value)
          .flatMap(group => group.tasks.filter(task =>
            (state.value === "all" || task.completed === (state.value === "done")) &&
            [task.text, group.title, group.source, group.file.path].join(" ").toLocaleLowerCase().includes(query)
          ).map(task => ({ group, task })));
        list.empty();
        list.inert = writingTask;
        if (rows.length) renderTaskRows(list, rows);
        else list.createEl("p", { cls: "pwn-empty", text: "没有匹配的待办" });
      };
      search.oninput = source.onchange = state.onchange = draw;
      dialog.onClose = () => { taskOverview = undefined; repaintTaskOverview = undefined; };
      dialog.open();
      draw();
      void refreshPurchases();
    };
    const refreshPurchasePath = (file, oldPath) => {
      const paths = [file.path, oldPath].filter(path => path && taskSource(path));
      if (!paths.length) return;
      for (const key of purchaseCache.keys()) {
        if (paths.some(path => inside(key, path))) purchaseCache.delete(key);
      }
      queuePurchaseRefresh();
    };
    this.register(() => { clearTimeout(purchaseTimer); purchaseRevision++; });
    const makingTree = makingBoard.createDiv({ cls: "pwn-columns pwn-folder-tree pwn-making-tree" });
    const matchesMaking = record => {
      const query = makingSearch.value.trim().toLocaleLowerCase().replace(/^#/, "");
      return !query || [record.title, record.category, record.label, record.file.path, ...noteTags(record.file)]
        .join(" ").toLocaleLowerCase().includes(query);
    };
    const makingEntries = (items, card) => makingSearch.value.trim() ? items : visibleEntries(items, card);
    const lifeGrid = lifeBoard.createDiv({ cls: "pwn-columns" });
    lifeGrid.hidden = true;
    const learningTree = lifeBoard.createDiv({ cls: "pwn-columns pwn-folder-tree" });
    const LIFE_PREVIEW_LIMIT = 2;
    const lifeCategories = { life: ["日常记录", "学习感悟", "数字素材", "未分类"], config: ["软件配置", "设备资料", "未分类"] };
    const lifeCategory = (file, kind) => this.app.metadataCache.getFileCache(file)?.frontmatter?.category ||
      directoryGroup(file.parent?.path, this.plugin.directory(kind === "life" ? "life" : "config"));
    const lifeCards = [["config", "软硬件与设备配置", "＋ 记配置"], ["reading", "阅读笔记"],
      ["life", "学习记录", "＋ 记想法"]].map(([kind, label, action]) => {
      const card = createCard(kind === "config" ? columns : lifeGrid);
      const head = card.createDiv({ cls: "pwn-project-header" });
      head.createEl("h2", { text: label });
      if (action) head.createEl("button", { text: action, cls: "mod-cta" }).onclick = () => quickNote(kind);
      card.addClass("pwn-life-compact-card");
      const more = head.createEl("button", { text: "查看全部", cls: "pwn-view-entry", attr: { "aria-pressed": "false" } });
      const panel = { kind, card, results: card.createDiv(), more, expanded: new Set(), showAll: false };
      more.onclick = () => {
        panel.showAll = !panel.showAll;
        panel.expanded.clear();
        refreshLife();
      };
      return panel;
    });
    let board = "capture", lifeRevision = 0;
    const renderLife = async () => {
      const request = ++lifeRevision;
      const currentBoard = board;
      if (currentBoard === "video") return;
      const { vault, metadataCache } = this.app;
      const reading = this.plugin.directory("reading"), living = this.plugin.directory("life");
      const search = currentBoard === "making" ? makingSearch : lifeSearch;
      const query = search.value.trim().toLocaleLowerCase().split(/\s+/).map(word => word.replace(/^#/, ""));
      const records = await Promise.all(vault.getMarkdownFiles().sort((a, b) => b.stat.mtime - a.stat.mtime).map(async file => {
        const kind = inside(file.path, reading) ? "reading" : inside(file.path, living) ? "life"
          : inside(file.path, "生活资料") ? "life" : this.plugin.isConfig(file.path) ? "config" : "";
        if (!kind || (currentBoard === "making") !== (kind === "config")) return null;
        const title = String(metadataCache.getFileCache(file)?.frontmatter?.title || file.basename);
        const tags = noteTags(file);
        let indexed = lifeIndex.get(file.path);
        const stamp = file.stat.mtime + ":" + file.stat.size;
        if (!indexed || indexed.stamp !== stamp) {
          const body = splitReference(await vault.cachedRead(file).catch(() => "")).body;
          indexed = { stamp, activity: kind === "reading" ? readingTimeline(body).at(-1)?.date : projectTimeline(body).at(-1)?.when, excerpt: body.replace(/!\[\[[^\]]*\]\]|<!--[\s\S]*?-->/g, "").replace(/[\s#]+/g, " ").trim() };
          lifeIndex.set(file.path, indexed);
        }
        const display = kind === "reading" ? this.plugin.readingDisplay[file.path] : undefined;
        const haystack = [title, display?.title, display?.author, file.path, ...tags, indexed.excerpt].join(" ").toLocaleLowerCase();
        return query.every(word => haystack.includes(word)) ? { file, kind, title, activity: indexed.activity, updated: metadataCache.getFileCache(file)?.frontmatter?.updated } : null;
      }));
      if (board !== currentBoard || request !== lifeRevision) return;
      if (currentBoard === "life") {
        renderFolderTree("生活资料", learningTree, new Set(records.filter(Boolean).map(item => item.file.path)));
        return;
      }
      const searching = !!search.value.trim();
      for (const { kind, card, results, more, expanded, showAll } of lifeCards) {
        if ((currentBoard === "making") !== (kind === "config")) continue;
        results.empty();
        const groups = new Map();
        for (const item of sortedCard(records.filter(item => item?.kind === kind), card, item => item.file.parent.path)) {
          const folder = item.file.parent.path;
          if (!groups.has(folder)) groups.set(folder, []);
          groups.get(folder).push(item);
        }
        if (!groups.size) results.createEl("p", { cls: "pwn-empty", text: search.value.trim() ? "没有匹配的笔记" : "还没有笔记" });
        if (more) {
          more.hidden = searching || ![...groups.values()].some(items => items.length > LIFE_PREVIEW_LIMIT);
          more.setText(showAll ? "" : "查看全部");
          more.classList.toggle("pwn-mode-icon", showAll);
          more.title = showAll ? "收起" : "查看全部";
          more.setAttribute("aria-label", more.title);
          if (showAll) setIcon(more, "chevron-up");
          more.setAttribute("aria-pressed", String(showAll));
        }
        for (const [folder, items] of groups) {
          const group = results.createEl("section", { cls: "pwn-technique-group" });
          const flat = kind === "reading" && folder === reading;
          if (flat) group.addClass("pwn-reading-flat");
          const heading = flat ? null : group.createEl("h3", { attr: { title: folder } });
          const root = kind === "reading" ? reading : kind === "life" ? living : this.plugin.directory("config");
          const folderName = directoryGroup(folder, root);
          const canExpand = items.length > LIFE_PREVIEW_LIMIT && !searching && !showAll;
          let toggle;
          if (canExpand && heading) toggle = heading.createEl("button", { cls: "pwn-life-group-toggle pwn-view-entry" });
          else heading?.setText(folderName);
          const list = group.createEl("ul");
          const extraRows = [];
          for (const [index, item] of items.entries()) {
            const entry = list.createEl("li");
            if (canExpand && index >= LIFE_PREVIEW_LIMIT) extraRows.push(entry);
            const row = entry.createDiv();
            const displayTitle = kind === "reading" ? this.plugin.readingDisplay[item.file.path]?.title || compactBookTitle(item.title) : item.title;
            const button = row.createEl("button", { cls: "pwn-link", text: displayTitle, attr: { title: item.title } });
            button.onclick = () => void openDetail(item.file, () => kind === "reading"
              ? showReading(item.file, item.title) : techniqueDetail(item.file, item.title, false, false, kind));
            if (lifeCategories[kind]) {
              const category = lifeCategory(item.file, kind);
              if (category !== folderName) addPilotBadge(entry, item.file, "分类", category, lifeCategories[kind], "category", refreshLife);
            }
            bindDeleteGesture(entry, "删除", target => removeNote(item.file, item.title, undefined, undefined, target), () => button, () => moveNote(item.file, item.title), undefined, undefined, item.file);
          }
          if (toggle) {
            const syncGroup = () => {
              const isExpanded = expanded.has(folder);
              toggle.setText(folderName + " · " + items.length + " 条 " + (isExpanded ? "▾" : "▸"));
              toggle.setAttribute("aria-expanded", String(isExpanded));
              toggle.setAttribute("aria-label", (isExpanded ? "收起 " : "展开 ") + folderName + "，共 " + items.length + " 条");
              for (const row of extraRows) row.hidden = !isExpanded;
            };
            toggle.onclick = () => {
              if (expanded.has(folder)) expanded.delete(folder);
              else expanded.add(folder);
              syncGroup();
            };
            syncGroup();
          } else if (flat) {
            for (const row of extraRows) row.hidden = true;
          }
        }
      }
    };
    const lifeIndex = new Map();
    const refreshLife = () => void renderLife().catch(error => new Notice("读取生活与资料失败：" + String(error)));
    const switchBoard = value => {
      closeSortMenu?.();
      categoryPath = "";
      categoryPanel.hidden = true;
      subscriptionPageOpen = false;
      board = value;
      activeSection = undefined;
      syncSections();
      this.contentEl.scrollTop = 0;
      if (board === "life") {
        refreshLife();
        void ensureFolder(this.app.vault, this.plugin.directory("reading")).catch(error => new Notice(String(error)));
      } else if (board === "video") refreshVideo();
      else if (board === "capture") { updateCaptureClock(); refreshCapture(); refreshVideo(); }
      else if (value === "making") {
        void refresh();
        if (!this.app.vault.getAbstractFileByPath(costRoot)) {
          void ensureFolder(this.app.vault, costRoot).then(render).catch(error => new Notice("成本栏目创建失败：" + String(error)));
        }
      } else void refresh();
    };
    makingTab.onclick = () => switchBoard("making");
    lifeTab.onclick = () => switchBoard("life");
    videoTab.onclick = () => switchBoard("video");
    captureTab.onclick = () => switchBoard("capture");
    const syncSections = () => {
      for (const card of cards) card.hidden = !!activeSection && card !== activeSection;
      page.toggleClass("pwn-section-view", !!activeSection);
      back.hidden = !!categoryPath || !activeSection;
      homeTitle.hidden = !!activeSection;
      lifeCards.find(panel => panel.kind === "config").card.hidden = !!activeSection;
      learning.hidden = activeSection !== learning;
      cnc.hidden = activeSection !== cnc;
      capturePanel.hidden = !!categoryPath || board !== "capture";
      videoBoard.hidden = !!categoryPath || board !== "video";
      lifeBoard.hidden = !!categoryPath || board !== "life" || subscriptionPageOpen;
      subscriptionPage.hidden = !!categoryPath || board !== "life" || !subscriptionPageOpen;
      columns.hidden = true;
      makingBoard.hidden = !!categoryPath || board !== "making";
      for (const [key, tab] of [["capture", captureTab], ["making", makingTab], ["life", lifeTab], ["video", videoTab]]) {
        tab.setAttribute("aria-pressed", String(board === key));
        if (board === key) {
          homeTitle.setText(board === "capture" && isHandsOn(categoryPath) ? "动手项目" : tab.textContent);
          if (this.boardTitle !== tab.textContent) {
            this.boardTitle = tab.textContent;
            this.leaf.updateHeader?.();
            this.containerEl.querySelector(".view-header-title")?.setText(this.boardTitle);
          }
        }
      }
      for (const [card, control] of [[projects, projectFilter],
        [learning, learningSearch], [cnc, cncTools], [cnc, cncRows]]) {
        control.hidden = activeSection !== card;
      }
    };
    const goTo = card => {
      closeSortMenu?.();
      if (!activeSection) homeScroll = this.contentEl.scrollTop;
      activeSection = card;
      syncSections();
      refreshCnc();
      render();
      this.contentEl.scrollTop = card ? 0 : homeScroll;
    };
    back.onclick = () => goTo(undefined);
    for (const card of cards) {
      const heading = card.querySelector("h2");
      const header = heading.parentElement === card ? card.createDiv({ cls: "pwn-project-header" }) : heading.parentElement;
      if (heading.parentElement === card) {
        card.prepend(header);
        header.append(heading);
      }
      if (card === referenceCard) header.append(referenceAdd);
      const more = header.createEl("button", { text: "查看全部", cls: "pwn-section-more pwn-view-entry" });
      more.onclick = () => goTo(card);
      const group = card === projects ? "按状态" : card === learning ? "" : "按分类";
    }
    projectHeader.insertBefore(projectFilter, projectHeader.querySelector(".pwn-section-more"));
    replaceNativeSelect(projectFilter);
    const status = page.createEl("p", { attr: { role: "status" } });
    let records = [];
    let referencesByPath = new Map();
    let projectByReference = new Map();
    const converting = new Set();
    let ordering = false;

    let deletePrompt;
    const confirmRemoval = (title, description, action, row) => {
      if (deletePrompt) return;
      const dialog = deletePrompt = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle(title);
      const message = dialog.contentEl.createEl("p", { text: description, cls: "pwn-delete-message", attr: { tabindex: "-1" } });
      const actions = dialog.contentEl.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => dialog.close();
      const remove = actions.createEl("button", { text: "确认删除", cls: "mod-warning" });
      row?.classList.add("pwn-row-selected");
      dialog.onClose = () => { row?.classList.remove("pwn-row-selected"); deletePrompt = undefined; };
      remove.onclick = async () => {
        if (remove.disabled) return;
        remove.disabled = true;
        try { await action(); dialog.close(); }
        catch (error) { new Notice("删除失败：" + String(error.message ?? error)); }
        finally { remove.disabled = false; }
      };
      dialog.open();
      message.focus();
    };

    const removeNote = (file, title, onRemoved, ready, row) => {
      const path = file.path;
      confirmRemoval("删除笔记", "「" + title + "」将移到 Obsidian 库的废纸篓。\n" + path, async () => {
        await ready?.();
        const { vault } = this.app;
        if (file.path !== path || vault.getAbstractFileByPath(path) !== file) throw new Error("笔记已移动或删除，请刷新后再试");
        await this.plugin.trashNote(file);
        onRemoved?.();
        new Notice("已移到工作台的「废纸篓」");
        void refresh();
        refreshLife();
        if (board === "capture") refreshCapture();
        if (activeSection === cnc) refreshCnc();
        this.renderTodayBar?.();
      }, row);
    };

    const mergeInProgress = new Set();
    const canMerge = file => file?.extension === "md" &&
      [videoFolder(), "手工项目", "生活资料"].some(root => inside(file.path, root)) &&
      !inside(file.path, bgmFolder()) && !inside(file.path, this.plugin.directory("reading"));
    const mergeNote = (source, title, sourceDialog) => {
      const { vault, fileManager } = this.app;
      const sourcePath = source.path;
      const candidates = vault.getMarkdownFiles().filter(file => file !== source && file.parent === source.parent && canMerge(file))
        .sort((a, b) => titleFor(a).localeCompare(titleFor(b), "zh-CN"));
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal", "pwn-sync-target");
      dialog.setTitle("合并到…");
      dialog.contentEl.createEl("p", { text: "从同一文件夹选择目标。合并后，来源原件移入系统归档。" });
      const search = collapsibleSearch(dialog.contentEl, "搜索目标文档");
      const list = dialog.contentEl.createDiv({ cls: "pwn-sync-document-list" });
      const actions = dialog.contentEl.createDiv({ cls: "pwn-actions" });
      const confirm = actions.createEl("button", { text: "确认合并", cls: "mod-cta", attr: { type: "button" } });
      const selection = actions.createSpan();
      actions.prepend(selection);
      let target, busy = false;
      const renderMatches = () => {
        list.empty();
        const query = search.value.trim().toLocaleLowerCase();
        for (const file of candidates) {
          if (!(titleFor(file) + " " + file.path).toLocaleLowerCase().includes(query)) continue;
          const row = list.createEl("button", { cls: "pwn-sync-document", attr: { type: "button", "aria-pressed": String(target === file) } });
          row.createSpan({ text: titleFor(file) });
          row.createEl("small", { text: file.path });
          row.onclick = () => {
            if (busy) return;
            target = file;
            selection.setText("「" + title + "」→「" + titleFor(target) + "」");
            renderMatches();
            confirm.focus({ preventScroll: true });
          };
        }
        if (!list.childElementCount) list.createEl("p", { text: "没有匹配的同目录文档", cls: "pwn-empty" });
        confirm.disabled = !target || busy;
      };
      search.oninput = renderMatches;
      confirm.onclick = async () => {
        if (busy || !target) return;
        const destination = target;
        if (mergeInProgress.has(source) || mergeInProgress.has(destination)) return;
        busy = confirm.disabled = true;
        mergeInProgress.add(source);
        mergeInProgress.add(destination);
        let previous, merged;
        try {
          if (vault.getAbstractFileByPath(sourcePath) !== source || vault.getAbstractFileByPath(destination.path) !== destination ||
              source.parent !== destination.parent) throw new Error("文档位置已变化，请重新选择");
          const raw = await vault.read(source);
          const identity = "<!-- pwn-merged:" + encodeURIComponent(sourcePath).replace(/-/g, "%2D") + ":" + source.stat.ctime + " -->";
          const archive = "99-系统与附件/归档/已合并文档";
          await ensureFolder(vault, archive);
          const archivePath = namedNotePath(vault, archive, source.basename);
          await vault.process(destination, current => {
            if (current.includes(identity)) return current;
            previous = current;
            merged = mergeWorkbenchDocuments(current, raw, source, identity);
            return merged;
          });
          try {
            if (source.path !== sourcePath || await vault.read(source) !== raw) throw new Error("来源文档在合并时已被修改");
            await fileManager.renameFile(source, archivePath);
          } catch (error) {
            if (source.path === sourcePath && merged !== undefined) {
              try {
                await vault.process(destination, current => {
                  if (current !== merged) throw new Error("目标已被其他操作更新");
                  return previous;
                });
              } catch {
                throw new Error("内容已并入目标，但归档未完成。请保留来源原件并检查目标内容。");
              }
            }
            throw error;
          }
          dialog.close();
          sourceDialog?.close();
          schedule();
          new Notice("已合并到「" + titleFor(destination) + "」，来源原件已归档");
        } catch (error) {
          new Notice("合并失败：" + String(error.message ?? error));
        } finally {
          mergeInProgress.delete(source);
          mergeInProgress.delete(destination);
          busy = false;
          confirm.disabled = !target;
        }
      };
      renderMatches();
      dialog.open();
    };

    let closeDeleteMenu;
    this.register(() => { closeDeleteMenu?.(); deletePrompt?.close(); });
    const showQuickPreview = async file => {
      const raw = await this.app.vault.cachedRead(file);
      const { body } = splitReference(raw);
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal", "pwn-quick-preview");
      dialog.setTitle(titleFor(file));
      const component = this.addChild(new Component());
      dialog.onClose = () => this.removeChild(component);
      const content = dialog.contentEl.createDiv();
      const tools = dialog.contentEl.createDiv({ cls: "pwn-quick-preview-tools" });
      iconButton(tools, "复制正文", "copy", () => void navigator.clipboard.writeText(body)
        .then(() => new Notice("已复制正文"), () => new Notice("无法复制，可直接选中文字")));
      dialog.open();
      try { await renderWorkbenchMarkdown(this.app, body, content, file.path, component); }
      catch (error) { content.setText(body); }
    };
    const editVideoSuffixTags = async (file, availableTags = videoSuffixTags) => {
      const { vault, metadataCache } = this.app;
      const before = await vault.read(file);
      const initial = updateNoteTags(before, metadataCache.getFileCache(file)?.tags || []);
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-compact-field-dialog");
      modal.setTitle("设置标记");
      const form = modal.contentEl.createEl("form");
      const checks = availableTags.map(tag => {
        const row = form.createDiv();
        const label = row.createEl("label");
        const input = label.createEl("input", { attr: { type: "checkbox" } });
        input.checked = initial.selected.includes(tag);
        label.append(" " + tag.slice(1));
        return { tag, input };
      });
      const actions = form.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => modal.close();
      const save = createSaveIcon(actions, "submit");
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        save.disabled = true;
        try {
          let next = initial;
          for (const { tag, input } of checks) {
            if (input.checked === initial.selected.includes(tag)) continue;
            next = updateNoteTags(next.text, next.positions, input.checked ? undefined : tag, input.checked ? tag : undefined);
          }
          if (next.text !== before) {
            await vault.process(file, current => {
              if (current !== before) throw new Error("文档已更新，请重新打开后再试");
              return next.text;
            });
            schedule();
          }
          modal.close();
        } catch (error) {
          new Notice("标记保存失败：" + String(error.message ?? error));
        } finally { save.disabled = false; }
      };
      modal.open();
    };
    const showDeleteMenu = (event, row, label, remove, move, pinKey, redraw) => {
      closeDeleteMenu?.();
      const trigger = row.matches("button") ? row : row.querySelector("button") || row;
      const file = pinKey && this.app.vault.getAbstractFileByPath(pinKey);
      const video = file?.extension === "md" && isVideoLibrary(file.path) && !inside(file.path, bgmFolder());
      const handsOn = file?.extension === "md" && isHandsOn(file.path);
      const options = [
        ...((video || handsOn) ? [followUpAction(file),
          { value: "video-markers", text: video ? "设置标记" : "长期更新标记", icon: "tag", run: () => editVideoSuffixTags(file, video ? videoSuffixTags : ["#长期更新"]) },
          { value: "next-step", text: "设置下一步", icon: "arrow-right", run: () => editVideoNextStep(file) }, ...nextStepCompletionActions(file, videoPlanning(file).video_next_step)] : []),
        ...(pinKey ? [{ value: "pin", text: this.plugin.pinned.has(pinKey) ? "取消置顶" : "置顶", run: () => togglePin(pinKey, redraw) }] : []),
        ...(move ? [{ value: "move", text: "移动到", run: move }] : []),
      ];
      options.push({ value: "delete", text: label, separatorBefore: options.length > 0, run: () => remove(row) });
      row.classList.add("pwn-row-selected");
      closeDeleteMenu = choiceMenu(trigger, "", options, value => options.find(option => option.value === value).run(), "start", {
        point: menuPointerPosition(event),
        anchorRow: row,
        ...(["touch", "pen"].includes(event.pointerType) ? { heldRow: row, visibleViewport: true } : {}),
        onClose: () => {
          row.classList.remove("pwn-row-selected");
          closeDeleteMenu = undefined;
        },
      });
      if (!closeDeleteMenu) row.classList.remove("pwn-row-selected");
    };

    let cancelRowTouch;
    this.register(() => cancelRowTouch?.());
    const bindDeleteGesture = (element, label, remove, getOpenButton, move, pinKey, redraw, note) => {
      const pinned = this.plugin.pinned.has(pinKey ?? note?.path);
      if (pinned) element.addClass("pwn-pinned");
      element.classList.add("pwn-interactive-row");
      const file = pinKey && this.app.vault.getAbstractFileByPath(pinKey);
      const preview = file && !pinned && (noteTags(file).some(tag =>
        /(?:^#|\/)(?:速查|参数)(?:\/|$)/.test(tag)))
        ? () => void showQuickPreview(file).catch(error => new Notice("预览失败：" + String(error.message ?? error))) : null;
      if (preview && !Platform.isMobile) iconButton(element, "快速预览", "eye", preview).addClass("pwn-row-quick-preview");
      let suppressNativeClick = false, touchContextUntil = 0;
      const otherControl = target => target?.closest?.(
        "input, textarea, select, a, .pwn-note-tags, .pwn-timeline-record-actions, .pwn-timeline-inline-editor");
      const openTarget = target => {
        const button = getOpenButton?.();
        return button && !otherControl(target) && (!target?.closest?.("button") || target.closest("button") === button) ? button : null;
      };
      element.addEventListener("pointerdown", event => {
        suppressNativeClick = false;
        if (!["touch", "pen"].includes(event.pointerType) || !event.isPrimary || otherControl(event.target)) return;
        if (event.target.closest?.("button") && getOpenButton && !openTarget(event.target)) return;
        closeDeleteMenu?.();
        cancelRowTouch?.();
        suppressNativeClick = true;
        touchContextUntil = Date.now() + 900;
        const controller = new AbortController();
        const { signal } = controller;
        const doc = element.ownerDocument;
        const button = openTarget(event.target);
        const near = next => Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) <= 9;
        element.classList.add("pwn-press-pending");
        const stop = () => {
          controller.abort();
          element.classList.remove("pwn-press-pending");
          if (cancelRowTouch === stop) cancelRowTouch = undefined;
        };
        cancelRowTouch = stop;
        const timer = setTimeout(() => {
          stop();
          if (!element.isConnected) return;
          if (move || pinKey) showDeleteMenu(event, element, label, remove, move, pinKey, redraw);
          else remove(element);
        }, 500);
        signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
        doc.addEventListener("pointermove", next => {
          if (next.pointerId === event.pointerId && !near(next)) stop();
        }, { signal });
        doc.addEventListener("pointerup", next => {
          if (next.pointerId !== event.pointerId) return;
          const hit = doc.elementFromPoint(next.clientX, next.clientY);
          stop();
          if (button?.isConnected && near(next) && element.contains(hit || next.target)) button.click();
          else if (!getOpenButton && near(next)) suppressNativeClick = false;
        }, { signal });
        doc.addEventListener("pointercancel", next => { if (next.pointerId === event.pointerId) stop(); }, { signal });
        doc.addEventListener("pointerdown", next => { if (next !== event) stop(); }, { signal, capture: true });
        doc.addEventListener("scroll", stop, { signal, capture: true });
        doc.defaultView?.addEventListener("blur", stop, { signal });
      });
      element.addEventListener("click", event => {
        if (event.detail > 0 && suppressNativeClick) {
          suppressNativeClick = false;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }, true);
      element.addEventListener("click", event => {
        if (event.defaultPrevented || event.target.closest?.("button")) return;
        openTarget(event.target)?.click();
      });
      element.addEventListener("contextmenu", event => {
        if (otherControl(event.target)) return;
        event.preventDefault();
        if (Date.now() < touchContextUntil) return;
        showDeleteMenu(event, element, label, remove, move, pinKey, redraw);
      });
    };

    const showVideoBatchMove = () => {
      const { vault } = this.app;
      const files = vault.getMarkdownFiles().filter(file => isVideoLibrary(file.path) && !inVideoCategory(file.path));
      const destinations = orderedVideoCategories().filter(path => !this.plugin.hiddenCards.includes(path));
      if (!files.length || !destinations.length) return new Notice(files.length ? "请先添加或恢复一个视频栏目" : "没有待归类的视频笔记");
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal");
      modal.setTitle("批量归类未分类视频");
      const form = modal.contentEl.createEl("form");
      const destination = form.createEl("label", { text: "移动到 " }).createEl("select");
      destination.createEl("option", { value: "", text: "请选择栏目" });
      for (const path of destinations) destination.createEl("option", { value: path, text: path.split("/").pop() });
      const checks = files.map(file => {
        const label = form.createDiv().createEl("label");
        const input = label.createEl("input", { type: "checkbox" });
        label.append(" " + titleFor(file));
        return { file, path: file.path, input };
      });
      const status = form.createEl("p", { attr: { role: "status" } });
      const actions = form.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => modal.close();
      const save = actions.createEl("button", { text: "确认移动", cls: "mod-cta", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const target = destination.value;
        const selected = checks.filter(item => item.input.checked && !item.input.disabled);
        if (!videoCategories().includes(target) || !selected.length) {
          status.setText("请选择目标栏目和要移动的笔记");
          return;
        }
        if (vault.getConfig?.("alwaysUpdateLinks") === false) {
          status.setText("请先开启 Obsidian「始终更新内部链接」");
          return;
        }
        save.disabled = form.inert = true;
        const failures = [];
        let moved = 0;
        try {
          for (const item of selected) {
            try {
              if (!videoCategories().includes(target) || !isVideoLibrary(item.file.path) || inVideoCategory(item.file.path)) {
                throw new Error("来源或目标已变化");
              }
              const warning = await moveFileTo(item.file, item.path, target);
              item.input.checked = false;
              item.input.disabled = true;
              moved++;
              if (warning) failures.push(titleFor(item.file) + "：部分关联未更新");
            } catch (error) {
              failures.push(titleFor(item.file) + "：" + String(error.message ?? error));
            }
          }
        } finally { save.disabled = form.inert = false; }
        schedule();
        if (categoryPath) refreshCategory();
        if (failures.length) status.setText("已移动 " + moved + " 篇。请检查：" + failures.join("；"));
        else { modal.close(); new Notice("已移动 " + moved + " 篇视频笔记"); }
      };
      modal.open();
    };
    const moveFileTo = async (file, original, destination, kind, title) => {
      const { vault, fileManager, metadataCache } = this.app;
      const next = destination + "/" + file.name;
      if (file.path !== original || vault.getAbstractFileByPath(original) !== file) throw new Error("笔记位置已变化，请重新打开后再试");
      if (await vault.adapter.exists(next)) throw new Error("目标文件夹已有同名文件，请先修改名称");
      const oldType = metadataCache.getFileCache(file)?.frontmatter?.workbench_type;
      const needsType = kind && oldType !== kind;
      const linked = vault.getMarkdownFiles().filter(note => {
        const data = metadataCache.getFileCache(note)?.frontmatter;
        return data?.workbench_project_source === original ||
          (Array.isArray(data?.workbench_references) && data.workbench_references.includes(original));
      });
      await ensureFolder(vault, destination);
      if (await vault.adapter.exists(next)) throw new Error("目标文件夹已有同名文件，请先修改名称");
      await fileManager.renameFile(file, next);
      let metadataWarning = false;
      if (needsType) {
        try {
          await fileManager.processFrontMatter(file, data => {
            data.workbench_type = kind;
            if (kind === "project" && (!data.title || /^\d{4}-\d{2}-\d{2}T/.test(String(data.title)))) data.title = title;
          });
        } catch { metadataWarning = true; }
      }
      for (const note of linked) {
        try {
          await fileManager.processFrontMatter(note, data => {
            if (data.workbench_project_source === original) data.workbench_project_source = next;
            if (Array.isArray(data.workbench_references)) {
              data.workbench_references = data.workbench_references.map(path => path === original ? next : path);
            }
          });
        } catch { metadataWarning = true; }
      }
      return metadataWarning;
    };
    const referenceFolders = ["灵感参考", "备忘资料"];
    const referenceGroup = file => directoryGroup(file.parent?.path, this.plugin.directory("resources"));
    const changeReferenceGroup = async (file, group) => {
      if (!referenceFolders.includes(group)) throw new Error("请选择实际存在的参考分组");
      const target = this.plugin.directory("resources") + "/" + group;
      if (!folderItem(this.app.vault.getAbstractFileByPath(target))) throw new Error("目标分组文件夹已不存在");
      if (file.parent?.path === target) return;
      if (await moveFileTo(file, file.path, target)) new Notice("笔记已移动，部分关联未能更新");
    };

    const moveNote = (file, title, sourceDialog, ready) => {
      const { vault } = this.app;
      const directory = key => this.plugin.directory(key);
      const current = file.parent?.path;
      const original = file.path;
      const reading = directory("reading");
      const video = directory("video"), projects = directory("projects"), resources = directory("resources");
      const modules = [
        ["手工项目/CNC", path => !inside(path, "手工项目/CNC/设备信息"), "technique"],
        ["手工项目/CNC/设备信息", () => true, "config"],
        ["手工项目/激光雕刻机", path => !inside(path, "手工项目/激光雕刻机/设备信息"), "technique"],
        ["手工项目/激光雕刻机/设备信息", () => true, "config"],
        [projects, path => !inside(path, video), "project"],
        [video, path => !inside(path, bgmFolder()), "video"],
        [bgmFolder(), () => true, "bgm"],
        [directory("techniques"), () => true],
        [resources, path => !this.plugin.isConfig(path), "reference"],
        [directory("config"), () => true, "config"],
        [reading, () => true],
        ["生活资料", path => !inside(path, reading)],
      ];
      const folders = vault.getAllLoadedFiles().filter(folderItem).map(item => item.path).sort((a, b) => a.localeCompare(b, "zh-CN"));
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal", "pwn-note-modal");
      dialog.modalEl.addClass("pwn-move-modal");
      dialog.setTitle("移动笔记");
      const header = dialog.contentEl.createDiv({ cls: "pwn-move-note-info" });
      header.createEl("strong", { text: title });
      header.createEl("small", { text: "当前位置 · " + (current || "库根目录") });
      const videoSource = isVideoLibrary(original);
      const majorCategories = videoSource ? orderedVideoCategories() : [];
      let insideVideo = videoSource;
      const destinations = new Map();
      const children = new Map();
      for (const [root, include, kind] of modules) {
        if (!root) continue;
        for (const path of [root, ...folders.filter(path => inside(path, root)), ...(root === video ? majorCategories : [])]) {
          if (!include(path) || destinations.has(path)) continue;
          destinations.set(path, { kind });
          let parent = "";
          for (const name of path.split("/")) {
            const next = parent ? parent + "/" + name : name;
            if (!children.has(parent)) children.set(parent, new Map());
            children.get(parent).set(next, name);
            parent = next;
          }
        }
      }
      const field = dialog.contentEl.createDiv({ cls: "pwn-move-field" });
      field.createEl("strong", { text: "目标位置" });
      const scopes = videoSource ? field.createDiv({ cls: "pwn-move-scopes", attr: { role: "group", "aria-label": "目标范围" } }) : null;
      const levels = field.createDiv({ cls: "pwn-move-levels" });
      const preview = field.createDiv({ cls: "pwn-move-preview", attr: { "aria-live": "polite" } });
      const feedback = dialog.contentEl.createEl("p", { cls: "pwn-move-feedback", attr: { role: "status" } });
      const actions = dialog.contentEl.createDiv({ cls: "pwn-actions" });
      const submit = actions.createEl("button", { text: "移动", cls: "mod-cta", attr: { type: "button" } });
      let selection = [];
      let moving = false;
      const update = () => {
        const path = selection.at(-1);
        const selectable = destinations.has(path) && path !== current;
        submit.disabled = moving || !selectable;
        preview.setText(!path ? "请先选择大类" : "目标路径 · " + path +
          (path === current ? "（当前位置）" : selectable ? "" : "（请选择下级分类）"));
      };
      const renderLevel = (parent, depth) => {
        const choices = insideVideo && depth === 0
          ? new Map(majorCategories.map(path => [path, path.split("/").pop()]))
          : children.get(parent);
        if (!choices?.size) return;
        const row = levels.createDiv({ cls: "pwn-move-level", attr: {
          role: "group", "aria-label": depth ? parent.split("/").pop() + "的子分类" : "大类",
        } });
        const orderedChoices = new Map();
        if (depth === 0 && !insideVideo) {
          for (const [, directory] of craftOrder("tabs:/", tabs, item => item[1])) {
            const root = directory.split("/")[0];
            if (choices.has(root)) orderedChoices.set(root, choices.get(root));
          }
        }
        for (const [path, name] of choices) orderedChoices.set(path, name);
        for (const [path, name] of orderedChoices) {
          const button = row.createEl("button", { text: name, attr: { type: "button", "aria-pressed": "false" } });
          button.onclick = () => {
            if (moving) return;
            selection = [...selection.slice(0, depth), path];
            while (row.nextElementSibling) row.nextElementSibling.remove();
            for (const option of row.children) option.setAttribute("aria-pressed", String(option === button));
            renderLevel(path, depth + 1);
            feedback.setText("");
            update();
          };
        }
      };
      if (scopes) {
        for (const [label, videoOnly] of [["视频分类", true], ["全部位置", false]]) {
          const button = scopes.createEl("button", { text: label, attr: { type: "button", "aria-pressed": String(insideVideo === videoOnly) } });
          button.onclick = () => {
            if (moving || insideVideo === videoOnly) return;
            insideVideo = videoOnly;
            selection = [];
            for (const option of scopes.children) option.setAttribute("aria-pressed", String(option === button));
            levels.empty();
            renderLevel("", 0);
            feedback.setText("");
            update();
          };
        }
      }
      renderLevel("", 0);
      update();
      submit.onclick = async () => {
        const destination = selection.at(-1);
        if (submit.disabled || !destinations.has(destination)) return;
        const { kind } = destinations.get(destination);
        moving = levels.inert = true;
        update();
        try {
          await ready?.();
          const metadataWarning = await moveFileTo(file, original, destination, kind, title);
          dialog.close();
          sourceDialog?.close();
          new Notice(metadataWarning ? "笔记已移动，部分工作台属性或关联未能更新" : "已移动到 " + destination);
          schedule();
        } catch (error) {
          feedback.setText("移动失败：" + String(error.message ?? error));
          moving = levels.inert = false;
          update();
        }
      };
      dialog.open();
      levels.querySelector("button")?.focus();
    };

    const addNoteDelete = (parent, file, title, dialog, ready) => {
      const move = parent.createEl("button", { text: "移动", cls: "pwn-note-move", attr: { "aria-label": "移动笔记：" + title } });
      move.onclick = () => moveNote(file, title, dialog, ready);
      const button = parent.createEl("button", { text: "删除", cls: "pwn-note-delete",
        attr: { "aria-label": "删除笔记：" + title } });
      button.onclick = () => removeNote(file, title, () => dialog.close(), ready);
      return button;
    };

    const readMaintenanceHistory = markdown => {
      const entries = [];
      const { body } = splitReference(markdown);
      const offset = markdown.length - body.length;
      let timeline;

      for (const match of markdown.matchAll(/^<!-- pwn-maintenance ([^\s]+) -->\r?$/gm)) {
        try {
          const entry = JSON.parse(decodeURIComponent(match[1]));
          if (entry && typeof entry.part === "string" && typeof entry.date === "string") {
            timeline ??= projectTimeline(body);
            const record = timeline.find(item => match.index >= offset + item.start && match.index < offset + item.end);
            const next = /^下次日期[：:]\s*(\d{4}-\d{2}-\d{2})[ \t]*$/m.exec(record?.body || "")?.[1];
            entries.push({ ...entry, date: record?.recordedDay || entry.date, next: next || entry.next });
          }
        } catch {}
      }
      return entries;
    };
    const openMaintenance = async (file, ready, onSaved) => {
      const vault = this.app.vault;
      const target = availableFile(file);
      const source = await vault.cachedRead(target);
      const history = readMaintenanceHistory(source);
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-maintenance");
      modal.setTitle("设备维护 · " + titleFor(target));
      const content = modal.contentEl;
      const today = dayKey();
      if (history.length) {
        const all = content.createEl("details", { cls: "pwn-maintenance-overview" });
        all.createEl("summary", { text: "完整维护历史 · " + history.length + " 条" });
        const list = all.createEl("ul");
        for (const entry of [...history].sort((a, b) => b.date.localeCompare(a.date))) {
          list.createEl("li", { text: [entry.date, { service: "清洁／保养", replace: "更换耗材", repair: "故障／维修" }[entry.mode], entry.part].filter(Boolean).join(" · ") });
        }
        all.createEl("button", { text: "打开设备档案，查看或编辑原记录", attr: { type: "button" } }).onclick = () => {
          modal.close();
          void openDetail(target, () => showPlainCraft(target, titleFor(target)));
        };
      }
      const lastByPart = new Map();
      for (const entry of history) {
        if (entry.mode !== "replace" && entry.mode !== "service") continue;
        const key = entry.mode + ":" + entry.part;
        if (!lastByPart.has(key) || lastByPart.get(key).date <= entry.date) lastByPart.set(key, entry);
      }
      if (lastByPart.size) {
        const overview = content.createDiv({ cls: "pwn-maintenance-overview" });
        for (const entry of lastByPart.values()) {
          const days = entry.next ? Math.round((Date.parse(entry.next) - Date.parse(today)) / 86400000) : null;
          const remaining = days === null ? "" : " · " + (days < 0 ? "已逾期 " + -days + " 天" : days === 0 ? "今天到期" : "剩 " + days + " 天");
          overview.createDiv({ text: entry.part + " · 上次 " + entry.date +
            (entry.next ? " · 下次 " + entry.next + remaining : " · 待补周期") });
        }
      }
      const form = content.createEl("form");
      const fields = form.createDiv({ cls: "pwn-maintenance-fields" });
      const field = (parent, label, tag = "input", attr = {}) => {
        const row = parent.createEl("label");
        row.createSpan({ text: label });
        return row.createEl(tag, { attr });
      };
      const mode = field(fields, "记录类型", "select");
      const templates = { service: "清洁／保养", replace: "更换耗材", repair: "故障／维修" };
      for (const [value, text] of Object.entries(templates)) mode.createEl("option", { value, text });
      const date = field(fields, "处理日期", "input", { type: "date", required: "" });
      date.value = today;
      const part = field(fields, "部件或保养项目", "input", { required: "", placeholder: "例如 PP 棉或主轴皮带" });
      const model = field(fields, "型号或规格");
      const interval = field(fields, "建议周期（天）", "input", { type: "number", min: "1", max: "36500", step: "1" });
      const next = field(fields, "指定下次日期", "input", { type: "date" });
      const due = form.createDiv({ cls: "pwn-maintenance-due", attr: { "aria-live": "polite" } });
      const nextDate = () => {
        if (mode.value === "repair") return "";
        if (next.value) return next.value;
        const baseline = new Date(date.value + "T12:00:00");
        if (!Number.isFinite(baseline.getTime()) || !interval.value || !interval.validity.valid) return "";
        baseline.setDate(baseline.getDate() + Number(interval.value));
        return dayKey(baseline);
      };
      const details = field(form, "处理经过／故障现象", "textarea", { rows: "3" });
      const steps = form.createDiv({ cls: "pwn-maintenance-steps" });
      steps.createEl("strong", { text: "维修步骤" });
      const stepRows = steps.createDiv();
      const add = steps.createEl("button", { text: "添加步骤", attr: { type: "button" } });
      const appendStep = (value = "") => {
        const row = stepRows.createDiv({ cls: "pwn-maintenance-step" });
        const input = row.createEl("input", { value, attr: { placeholder: "输入维修操作", "aria-label": "维修操作" } });
        input.value = value;
        iconButton(row, "上移步骤", "arrow-up", () => row.previousElementSibling?.before(row));
        iconButton(row, "下移步骤", "arrow-down", () => row.nextElementSibling?.after(row));
        iconButton(row, "移除此步骤", "x", () => row.remove());
        return input;
      };
      add.onclick = () => appendStep().focus();
      const previousRepair = history.findLast(entry => entry.mode === "repair" && Array.isArray(entry.steps) && entry.steps.length);
      if (previousRepair) {
        const reuse = steps.createEl("button", { text: "追加上次维修步骤", attr: { type: "button" } });
        reuse.onclick = () => { for (const step of previousRepair.steps) appendStep(step); };
      }
      const result = field(form, "验证结果", "textarea", { rows: "2" });
      const photo = field(form, "现场照片", "input", { type: "file", accept: "image/*", multiple: "" });
      const original = field(form, "保留原图", "input", { type: "checkbox" });
      const sync = () => {
        const repair = mode.value === "repair";
        steps.hidden = result.parentElement.hidden = !repair;
        interval.parentElement.hidden = next.parentElement.hidden = repair;
        interval.disabled = next.disabled = repair;
        const value = nextDate();
        due.setText(value ? "预计下次 " + value : "");
      };
      form.addEventListener("input", sync);
      const compress = async file => {
        if (original.checked || !/^image\/(?:jpeg|png|webp)$/.test(file.type)) return file;
        let bitmap;
        try {
          bitmap = await createImageBitmap(file);
          const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
          const canvas = content.ownerDocument.createElement("canvas");
          canvas.width = Math.max(1, Math.round(bitmap.width * scale));
          canvas.height = Math.max(1, Math.round(bitmap.height * scale));
          canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          const image = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", .86));
          return image?.type === "image/webp" && image.size < file.size
            ? new File([image], file.name.replace(/\.[^.]+$/, "") + ".webp", { type: image.type }) : file;
        } catch { return file; }
        finally { bitmap?.close(); }
      };
      const actions = form.createDiv({ cls: "pwn-actions" });
      const save = actions.createEl("button", { text: "保存维护记录", cls: "mod-cta", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled || !part.value.trim()) { if (!save.disabled) part.focus(); return; }
        save.disabled = true;
        const repair = mode.value === "repair";
        const data = { mode: mode.value, date: date.value, part: part.value.trim(), next: nextDate(),
          steps: repair ? [...stepRows.querySelectorAll("input")].map(input => input.value.trim()).filter(Boolean) : [] };
        const body = [
          "**" + templates[data.mode] + "** · " + data.part,
          model.value.trim() && "型号或规格：" + model.value.trim(),
          details.value.trim(),
          data.steps.map((step, index) => (index + 1) + ". " + step).join("\n"),
          repair && result.value.trim() && "验证结果：" + result.value.trim(),
          data.next && "下次日期：" + data.next,
          "<!-- pwn-maintenance " + encodeURIComponent(JSON.stringify(data)) + " -->",
        ].filter(Boolean).join("\n\n");
        try {
          await ready?.();
          const live = availableFile(file);
          const images = await Promise.all([...photo.files].map(compress));
          const time = localTimestamp().slice(11, 16);
          await this.store.withAttachments(live.path, images, links => vault.process(live, current => {
            const timeline = /^## 记录时间轴\s*$/m.test(current) ? "" : "## 记录时间轴\n\n";
            return current.trimEnd() + "\n\n" + timeline + "### " + data.date + " " + time + "\n\n" +
              [body, ...links].join("\n\n") + "\n";
          }));
          modal.close();
          onSaved?.();
          void refreshUpkeep();
          new Notice("已记录设备维护");
        } catch (error) { new Notice("维护记录保存失败：" + String(error.message ?? error)); }
        finally { save.disabled = false; }
      };
      sync();
      modal.open();
    };


    const detailFooter = (dialog, file, title, ready, openOriginal, editor = {}) => {
      dialog.modalEl.addClass("pwn-detail-shell", "pwn-common-reader");
      const knowledgeReader = inside(file.path, "生活资料");
      const documentReader = knowledgeReader || inside(file.path, "手工项目");
      if (knowledgeReader) dialog.modalEl.addClass("pwn-knowledge-reader");
      if (documentReader) dialog.modalEl.addClass("pwn-document-reader");
      const heading = dialog.contentEl.querySelector(".pwn-detail-inline-heading, .pwn-reading-head") || dialog.titleEl;
      heading.addClass("pwn-reader-toolbar");
      const video = inside(file.path, this.plugin.directory("video")) && !inside(file.path, bgmFolder());
      if (!video && !isHandsOn(file.path)) heading.querySelectorAll(".pwn-detail-badge").forEach(badge => { badge.hidden = true; });
      const tools = heading.createDiv({ cls: "pwn-reader-actions" });
      const expandReader = iconButton(tools, "展开阅读", "maximize-2", () => {
        const modal = dialog.modalEl;
        const container = dialog.containerEl;
        const view = this.contentEl;
        const win = modal.ownerDocument.defaultView;
        const signal = dialog.workbenchEvents?.signal;
        if (!container || !win || !signal || signal.aborted || modal.classList.contains("pwn-expanded-reader")) return;
        const listTop = view.scrollTop;
        const listLeft = view.scrollLeft;
        const scrollPositions = [dialog.contentEl, ...dialog.contentEl.querySelectorAll(
          ".pwn-reader-record-scroll, .pwn-detail-scroll, .pwn-project-timeline"
        )].map(node => ({ node, top: node.scrollTop, left: node.scrollLeft }));
        const viewport = win.visualViewport;
        const fitReader = () => {
          const rect = view.getBoundingClientRect();
          const left = Math.max(rect.left, viewport?.offsetLeft ?? 0);
          const top = Math.max(rect.top, viewport?.offsetTop ?? 0);
          const right = Math.min(rect.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? win.innerWidth));
          const bottom = Math.min(rect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? win.innerHeight));
          modal.style.setProperty("--pwn-reader-left", left + "px");
          modal.style.setProperty("--pwn-reader-top", top + "px");
          modal.style.setProperty("--pwn-reader-width", Math.max(0, right - left) + "px");
          modal.style.setProperty("--pwn-reader-height", Math.max(0, bottom - top) + "px");
        };
        const back = modal.createEl("button", { cls: "pwn-expanded-reader-back", attr: { type: "button", title: "返回列表", "aria-label": "返回列表" } });
        setIcon(back, "arrow-left");
        back.onclick = () => {
          const close = dialog.closeButtonEl?.isConnected ? dialog.closeButtonEl : modal.querySelector(":scope > .modal-close-button, :scope > .modal-close, .pwn-reader-actions > .pwn-reader-close");
          if (close) close.click();
          else dialog.close();
        };
        modal.prepend(back);
        fitReader();
        modal.addClass("pwn-expanded-reader");
        container.addClass("pwn-expanded-reader-container");
        expandReader.hidden = true;
        const observer = new win.ResizeObserver(fitReader);
        observer.observe(view);
        win.addEventListener("resize", fitReader, { signal });
        viewport?.addEventListener("resize", fitReader, { signal });
        viewport?.addEventListener("scroll", fitReader, { signal });
        signal.addEventListener("abort", () => {
          observer.disconnect();
          container.removeClass("pwn-expanded-reader-container");
          modal.removeClass("pwn-expanded-reader");
          back.remove();
          expandReader.hidden = false;
          if (view.isConnected) view.scrollTo(listLeft, listTop);
        }, { once: true });
        for (const { node, top, left } of scrollPositions) node.scrollTo(left, top);
        back.focus({ preventScroll: true });
      });
      expandReader.addClass("pwn-reader-expand");
      const more = iconButton(tools, "更多操作", "ellipsis", () => openActions());
      more.setAttribute("aria-haspopup", "menu");
      const outline = documentOutline(dialog, tools, more);
      if (Platform.isMobile) {
        dialog.modalEl.addClass("pwn-detail-native-mobile");
      }
      const readOnly = inside(file.path, this.plugin.directory("reading"));
      const content = dialog.contentEl;
      const body = editor.body || content.querySelector(".pwn-plain-craft-body, .pwn-bgm-fields, .pwn-reading-author, .pwn-project-dialog, .pwn-technique-summary, .pwn-digest-preview, .pwn-detail-preview") || content;
      const original = heading.ownerDocument.createElement("button");
      let editBody = editor.edit;
      if (!editBody && !readOnly) {
        const editToggle = heading.ownerDocument.createElement("button");
        const form = content.createDiv({ cls: "pwn-reader-inline-edit" });
        if (body !== content) body.before(form);
        const field = form.createEl("textarea", { attr: { rows: "8", "aria-label": "正文" } });
        const editorTools = editBodyTools(form, field, file);
        let snapshot, parts;
        const component = this.addChild(new Component());
        const previousClose = dialog.onClose;
        dialog.onClose = () => { this.removeChild(component); previousClose?.call(dialog); };
        const markdownEditor = bindMarkdownEditor({
          edit: editToggle, form, fields: [field], previews: body === content ? [] : [body],
          draft: localDetailDraft(this.app, file, "reader-body", [field]),
          load: () => { editorTools.clear(); if (parts) field.value = parts.body; },
          persist: async () => {
            const eol = snapshot.includes("\r\n") ? "\r\n" : "\n";
            await editorTools.save(field.value, value => this.app.vault.process(file, current => {
              if (current !== snapshot) throw new Error("文档已更新，请重新打开后再编辑");
              const prefix = current.slice(0, current.length - parts.body.length);
              const text = value.replace(/\r?\n/g, eol);
              return prefix + (prefix && text && !prefix.endsWith("\n") ? eol : "") + text;
            }));
            editorTools.clear();
            schedule();
          },
          render: async () => {
            if (editor.render) {
              await editor.render(await this.app.vault.read(file));
            } else {
              dialog.close();
              await openDetail(file, () => video ? showVideo(file) : showPlainCraft(file, title));
            }
          },
        });
        editBody = async () => {
          if (!form.hidden) { field.focus(); return; }
          await ready?.();
          snapshot = await this.app.vault.read(file);
          parts = splitReference(snapshot);
          markdownEditor.begin();
        };
      }
      const beginEdit = async () => {
        try { await editBody?.(); }
        catch (error) { new Notice("无法打开编辑：" + String(error.message ?? error)); }
      };
      const editExpandedNote = async () => {
        try {
          await ready?.();
          const target = availableFile(file);
          const leaf = this.app.workspace.getLeaf("tab");
          await leaf.setViewState({ type: "markdown", active: true, state: { file: target.path, mode: "source" } });
          dialog.close();
        } catch (error) { new Notice("无法打开全文编辑：" + String(error.message ?? error)); }
      };
      content.addEventListener("dblclick", event => {
        if (readOnly || editor.parameters || !dialog.modalEl.classList.contains("pwn-expanded-reader")) return;
        if (event.target.closest("a, button, input, textarea, select, label, [contenteditable], form, .pwn-reader-toolbar, .pwn-compact-timeline-head, .pwn-timeline-item-date, .pwn-timeline-append, .pwn-markdown-editor, .pwn-note-tags")) return;
        if (!event.target.closest(".pwn-timeline-item") && (body === content || !body.contains(event.target))) return;
        event.preventDefault();
        event.stopPropagation();
        void editExpandedNote();
      }, { capture: true });
      body.classList.add("pwn-reader-body");
      body.addEventListener("dblclick", event => {
        if (event.target.closest("a, button, input, textarea, select, .pwn-reader-toolbar, .pwn-compact-timeline-head, .pwn-timeline-item, .pwn-markdown-editor, .pwn-note-tags")) return;
        if (editBody) { event.preventDefault(); void beginEdit(); }
      });
      const header = heading.closest(".pwn-compact-timeline-head") || heading;
      const identity = heading.createDiv({ cls: "pwn-reader-identity" });
      heading.prepend(identity);
      const status = heading.querySelector(":scope > .pwn-detail-badge");
      for (const child of Array.from(heading.children)) {
        if (child !== identity && child !== tools && child !== status) identity.append(child);
      }
      const tagBar = identity.createDiv({ cls: "pwn-note-tags pwn-detail-tags", attr: { "aria-label": "文档标签" } });
      if (status) identity.append(status);
      if (video) dialog.modalEl.addClass("pwn-video-detail-metadata");
      const compactTags = video || inside(file.path, this.plugin.directory("projects"));
      const videoTitle = video && identity.querySelector("h2");
      const composer = dialog.contentEl.querySelector(".pwn-inline-append, .pwn-timeline-append");
      if (composer) {
        dialog.modalEl.addClass("pwn-reader-with-composer");
        composer.addClass("pwn-reader-composer");
        const scroll = dialog.contentEl.createDiv({ cls: "pwn-reader-record-scroll" });
        for (const child of Array.from(dialog.contentEl.children)) {
          if (child !== header && child !== scroll && child !== composer) scroll.append(child);
        }
        dialog.contentEl.append(composer);
      }
      let editNextStep = () => editVideoNextStep(file);
      if (video || isHandsOn(file.path)) {
        const next = header.ownerDocument.createElement("div");
        next.className = "pwn-reader-resources";
        header.after(next);
        let value = videoPlanning(file).video_next_step;
        let due = upkeepDate(videoPlanning(file).video_next_due);
        const renderNext = (saved, targetDate) => {
          due = upkeepDate(targetDate);
          value = typeof saved === "string" ? saved.trim() : "";
          next.empty();
          next.hidden = !value;
          if (!value) return;
          const step = next.createEl("button", { cls: "pwn-link pwn-reader-next-text", text: "下一步 · " + value,
            attr: { type: "button", title: "点击编辑下一步" } });
          step.onclick = () => editNextStep();
          if (due) next.createEl("time", { text: upkeepText(due, ""), attr: { datetime: due, title: "下一步目标日期" } });
          step.oncontextmenu = event => showNextStepActions(event, step, file, value, renderNext);
          const complete = next.createEl("button", { cls: "pwn-reader-field-edit", text: "完成",
            attr: { type: "button", "aria-haspopup": "menu", "aria-label": "完成下一步" } });
          complete.onclick = () => {
            const options = nextStepCompletionActions(file, value, renderNext);
            choiceMenu(complete, "完成下一步", options, key => options.find(option => option.value === key).run());
          };
        };
        editNextStep = () => editVideoNextStep(file, renderNext, value, due);
        renderNext(value, due);
      }
      if (!editor.reading && (video || documentReader) && !inside(file.path, bgmFolder())) {
        const resources = header.ownerDocument.createElement(video ? "details" : "div");
        resources.className = video ? "pwn-reader-resources pwn-video-detail-resources" : "pwn-reader-resources";
        header.after(resources);
        const readResources = () => this.app.metadataCache.getFileCache(file)?.frontmatter?.workbench_resources;
        let resourceComponent;
        const renderResources = value => {
          if (resourceComponent) this.removeChild(resourceComponent);
          resources.empty();
          resources.hidden = !value;
          if (!value) return;
          resourceComponent = this.addChild(new Component());
          const render = (text, output) => MarkdownRenderer.render(this.app, text, output, file.path, resourceComponent)
            .catch(() => output.setText(text));
          if (!video) {
            resources.createEl("button", { cls: "pwn-reader-field-edit", text: "关联资料",
              attr: { type: "button", "aria-label": "编辑关联资料" } }).onclick = () => editor.editResources();
            void render(value, resources.createDiv({ cls: "markdown-rendered" }));
            return;
          }
          resources.createEl("summary", { text: "关联资料" });
          const lines = value.split(/\r?\n/);
          lines.forEach((line, index) => {
            if (!line.trim()) return;
            const row = resources.createDiv();
            const output = row.createDiv({ cls: "markdown-rendered" });
            void render(line, output).then(() => {
              if (!output.isConnected || output.querySelector("a, button, input, audio, video, img, iframe")) return;
              output.empty();
              output.createEl("button", { cls: "pwn-reader-field-edit", text: line.trim(), attr: { type: "button" } })
                .onclick = () => editor.editResources();
            });
            const showActions = (anchor, point) => {
              const actions = [
                { value: "edit", text: "编辑资料", icon: "pencil" },
                { value: "delete", text: "移除这条关联", icon: "trash-2", danger: true },
              ];
              choiceMenu(anchor, "关联资料操作", actions, action => {
                if (action === "edit") return editor.editResources();
                confirmRemoval("移除这条关联资料？", line.trim(), async () => {
                  await ready?.();
                  const next = lines.filter((_, lineIndex) => lineIndex !== index).join("\n").trim();
                  await this.app.fileManager.processFrontMatter(availableFile(file), properties => {
                    const current = properties.workbench_resources;
                    if (typeof current !== "string" || current.trim() !== value) {
                      throw new Error("关联资料已变化，请重新打开详情后再试");
                    }
                    if (next) properties.workbench_resources = next;
                    else delete properties.workbench_resources;
                  });
                  renderResources(next);
                });
              }, "end", { point });
            };
            row.oncontextmenu = event => {
              event.preventDefault();
              event.stopPropagation();
              showActions(row, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
            };
            if (Platform.isMobile) {
              const more = iconButton(row, "关联资料操作", "ellipsis", () => showActions(more));
            }
          });
        };
        const closeReader = dialog.onClose?.bind(dialog);
        dialog.onClose = () => {
          if (resourceComponent) this.removeChild(resourceComponent);
          closeReader?.();
        };
        const initialResources = readResources();
        renderResources(typeof initialResources === "string" ? initialResources.trim() : "");
        const { vault, fileManager } = this.app;
        const addResource = async text => {
          await ready?.();
          let result;
          await fileManager.processFrontMatter(availableFile(file), properties => {
            const current = properties.workbench_resources;
            if (current != null && typeof current !== "string") throw new Error("无法识别现有关联资料");
            const existing = current?.trimEnd() || "";
            result = existing.split(/\r?\n/).some(line => line.trim() === text)
              ? existing : [existing, text].filter(Boolean).join("\n");
            properties.workbench_resources = result;
          });
          renderResources(result);
          schedule();
          new Notice("已添加关联资料");
        };
        const openNewResourceNote = () => {
          const draft = new WorkbenchModal(this.app);
          draft.modalEl.addClass("pwn-modal", "pwn-compact-field-dialog");
          draft.setTitle("新建并关联笔记");
          const form = draft.contentEl.createEl("form");
          const name = form.createEl("label", { text: "笔记标题" }).createEl("input", {
            attr: { type: "text", required: "", maxlength: "100" },
          });
          const folder = form.createEl("label", { text: "保存位置" }).createEl("select");
          const paths = vault.getAllLoadedFiles().filter(folderItem).map(item => item.path)
            .filter(path => path && path !== "/").sort((a, b) => a.localeCompare(b, "zh-CN"));
          folder.createEl("option", { value: "/", text: "库根目录" });
          for (const path of paths) folder.createEl("option", { value: path, text: path });
          if (paths.includes(file.parent?.path)) folder.value = file.parent.path;
          form.createEl("p", { cls: "pwn-empty", text: "创建后会自动保存到当前笔记的关联资料。" });
          const actions = form.createDiv({ cls: "pwn-actions" });
          actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => draft.close();
          const submit = actions.createEl("button", { cls: "mod-cta", text: "创建笔记", attr: { type: "submit" } });
          form.onsubmit = async event => {
            event.preventDefault();
            if (submit.disabled) return;
            const title = cleanNoteTitle(name.value);
            if (!title || title !== name.value.trim() || title.startsWith(".")) {
              new Notice("请输入有效的笔记标题");
              return;
            }
            submit.disabled = true;
            try {
              const parent = folder.value;
              if (parent !== "/" && !folderItem(vault.getAbstractFileByPath(parent))) throw new Error("保存目录已变化");
              const path = (parent === "/" ? "" : parent + "/") + title + ".md";
              if (await vault.adapter.exists(path)) throw new Error("已有同名文件，请改用「选择已有笔记」");
              const target = await vault.create(path, "");
              draft.close();
              await addResource(fileManager.generateMarkdownLink(target, file.path));
            } catch (error) { new Notice("创建笔记失败：" + String(error.message ?? error)); }
            finally { submit.disabled = false; }
          };
          draft.open();
          name.focus();
        };
        const openResourceRemark = () => {
          const modal = new WorkbenchModal(this.app);
          modal.modalEl.addClass("pwn-modal", "pwn-compact-field-dialog");
          modal.setTitle("添加备注");
          const form = modal.contentEl.createEl("form");
          const field = form.createEl("textarea", { attr: { rows: "3", required: "",
            placeholder: "网盘路径、素材编号或备注", "aria-label": "关联资料备注" } });
          const save = createSaveIcon(form.createDiv({ cls: "pwn-actions" }), "submit");
          form.onsubmit = async event => {
            event.preventDefault();
            const text = field.value.trim();
            if (!text || save.disabled) return;
            save.disabled = true;
            try { await addResource(text); modal.close(); }
            catch (error) { new Notice("保存备注失败：" + String(error.message ?? error)); }
            finally { save.disabled = false; }
          };
          modal.open();
          field.focus();
        };
        editor.addResources = () => openWorkbenchNotePicker(this.app, file, target => {
          void addResource(fileManager.generateMarkdownLink(target, file.path))
            .catch(error => new Notice("关联资料保存失败：" + String(error.message ?? error)));
        }, [
          { label: "添加备注", run: openResourceRemark },
          { label: "新建并关联", run: openNewResourceNote },
          { label: "编辑已有资料", run: () => editor.editResources() },
        ]);
        editor.editResources = () => {
          const modal = new WorkbenchModal(this.app);
          modal.modalEl.addClass("pwn-modal", "pwn-compact-field-dialog");
          modal.setTitle("关联资料");
          const input = modal.contentEl.createEl("textarea", { attr: { rows: "4", "aria-label": "关联资料",
            placeholder: "网盘文件夹、图纸路径或 [[关联笔记]]，每行一项" } });
          const saved = readResources();
          input.value = typeof saved === "string" ? saved : "";
          const actions = modal.contentEl.createDiv({ cls: "pwn-actions" });
          actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => modal.close();
          const save = createSaveIcon(actions);
          save.onclick = async () => {
            if (save.disabled) return;
            save.disabled = true;
            try {
              await ready?.();
              const value = input.value.trim();
              await this.app.fileManager.processFrontMatter(availableFile(file), properties => {
                if (value) properties.workbench_resources = value;
                else delete properties.workbench_resources;
              });
              renderResources(value);
              modal.close();
            } catch (error) { new Notice("关联资料保存失败：" + String(error.message ?? error)); }
            finally { save.disabled = false; }
          };
          modal.open();
          input.focus();
        };
      }
      const timestamps = header.ownerDocument.createElement("div");
      timestamps.className = "pwn-detail-timestamps";
      header.after(timestamps);
      const renderTimestamps = (savedVideoDate) => {
        const data = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const created = data?.created;
        const parsed = typeof created === "string" ? Date.parse(created) : NaN;
        const values = [
          ...(!video ? [["创建", Number.isFinite(parsed) ? parsed : file.stat.ctime]] : []),
          ["最后编辑", file.stat.mtime],
        ];
        timestamps.empty();
        if (video) {
          const established = savedVideoDate ?? videoEstablishedDate(data);
          if (established) {
            const date = timestamps.createEl("time", {
              text: "创建日期 " + established,
              attr: { datetime: established, tabindex: "0", role: "button",
                "aria-label": "修改创建日期，当前为 " + established, title: "双击修改创建日期" },
            });
            date.style.cursor = "pointer";
            date.ondblclick = event => { event.preventDefault(); editVideoDate(); };
            date.onkeydown = event => {
              if (event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
              event.preventDefault();
              editVideoDate();
            };
          }
        }
        for (const [label, value] of values) {
          if (!Number.isFinite(value) || value <= 0) continue;
          const time = localTimestamp(new Date(value));
          if (timestamps.childElementCount) timestamps.createSpan({ text: " · ", attr: { "aria-hidden": "true" } });
          timestamps.createEl("time", { text: label + " " + (video ? time.slice(0, 10) : time.replace("T", " ")), attr: { datetime: time, ...(video ? { title: time.replace("T", " ") } : {}) } });
        }
        timestamps.hidden = !timestamps.childElementCount;
      };
      const editVideoDate = () => {
        const established = videoEstablishedDate(this.app.metadataCache.getFileCache(file)?.frontmatter);
        const prompt = new WorkbenchModal(this.app);
        prompt.modalEl.addClass("pwn-modal");
        prompt.setTitle("修改创建日期");
        const form = prompt.contentEl.createEl("form");
        const date = videoEstablishedDateField(form, established || dayKey());
        const save = form.createEl("button", { text: "保存", cls: "mod-cta", attr: { type: "submit" } });
        form.onsubmit = async event => {
          event.preventDefault();
          if (save.disabled || !date.reportValidity()) return;
          save.disabled = date.disabled = true;
          try {
            await ready?.();
            await editor.beforeVideoDate?.();
            await this.app.fileManager.processFrontMatter(availableFile(file), properties => { properties.established_date = date.value; });
            renderTimestamps(date.value);
            prompt.close();
            schedule();
            await editor.afterVideoDate?.(await this.app.vault.read(file));
          } catch (error) {
            new Notice("创建日期操作失败：" + String(error.message ?? error));
          } finally { save.disabled = date.disabled = false; }
        };
        prompt.open();
        date.focus();
      };
      renderTimestamps();
      const timestampUpdate = this.app.vault.on("modify", changed => { if (changed === file) renderTimestamps(); });
      const closeWithTimestamps = dialog.onClose;
      dialog.onClose = () => {
        this.app.vault.offref(timestampUpdate);
        closeWithTimestamps?.call(dialog);
      };
      let selected = uniqueNoteTags(noteTags(file)), snapshot, positions, tagBusy = false, tagPicker;
      const writeTags = async (remove, add) => {
        if (tagBusy) return false;
        tagBusy = true;
        tagBar.inert = true;
        try {
          await ready?.();
          const before = await this.app.vault.read(file);
          const inline = before === snapshot ? positions : this.app.metadataCache.getFileCache(file)?.tags || [];
          const next = updateNoteTags(before, inline, remove, add);
          if (remove && next.text === before && selected.some(tag => noteTagKey(tag) === noteTagKey(remove))) {
            throw new Error("标签索引正在更新，请稍后重试");
          }
          if (before !== next.text) {
            await this.app.vault.process(file, current => {
              if (current !== before) throw new Error("文档已更新，请重新打开后重试");
              return next.text;
            });
          }
          snapshot = next.text;
          positions = next.positions;
          selected = next.selected;
          renderTags();
          if (before !== next.text) {
            schedule();
            try { await editor.afterTags?.(next.text, tagPicker); }
            catch (error) { new Notice("标签已保存，详情刷新失败：" + String(error.message ?? error)); }
          }
          return true;
        } catch (error) {
          new Notice("更新标签失败：" + String(error.message ?? error));
          return false;
        } finally {
          tagBusy = false;
          tagBar.inert = false;
        }
      };
      const addTagRemoval = (chip, tag, remove) => {
        const button = iconButton(chip, "移除标签 " + tag, "x", async () => {
          if (button.disabled || tagBusy) return;
          button.disabled = true;
          try { await remove(tag); }
          finally { if (button.isConnected) button.disabled = false; }
        });
        button.addClass("pwn-tag-remove");
      };
      const renderTags = () => {
        tagBar.empty();
        const { displayTitle, suffixTags } = videoDisplayMetadata(title, selected);
        if (videoTitle && !videoTitle.childElementCount) videoTitle.setText(displayTitle);
        const tags = video ? uniqueNoteTags([...suffixTags, ...selected]) : selected;
        tagBar.hidden = !tags.length;
        if (compactTags) {
          if (!tags.length) return;
          const label = "查看 " + tags.length + " 个标签";
          const trigger = iconButton(tagBar, label, "tag", () => {
            const items = tags.map(tag => ({
              value: tag, text: tag.slice(1), icon: "tag",
              disabled: !selected.includes(tag),
            }));
            choiceMenu(trigger, "文档标签", items, tag => showTaggedNotes(tag));
          });
          trigger.addClass("pwn-video-detail-tag-toggle");
          trigger.setAttribute("aria-haspopup", "menu");
          trigger.createSpan({ text: String(tags.length), attr: { "aria-hidden": "true" } });
          return;
        }
        for (const tag of tags) {
          tagBar.createEl("button", { cls: "pwn-tag-pill", text: tag,
            attr: { type: "button", "aria-label": "查看标签 " + tag + " 的笔记" } })
            .onclick = () => showTaggedNotes(tag);
        }
      };
      const showTags = replacement => {
        if (tagPicker || tagBusy) return;
        const picker = tagPicker = new WorkbenchModal(this.app);
        picker.modalEl.addClass("pwn-modal", "pwn-tag-picker");
        picker.setTitle(replacement ? "替换 " + replacement : "管理标签");
        const chosen = picker.contentEl.createDiv({ cls: "pwn-tag-picker-list", attr: { "aria-label": "已选标签" } });
        const form = picker.contentEl.createEl("form", { cls: "pwn-tag-picker-input" });
        const input = form.createEl("input", { attr: { type: "text", placeholder: "筛选已有标签，或输入新标签", "aria-label": "筛选或新建标签" } });
        const submit = form.createEl("button", { text: replacement ? "替换" : "添加", attr: { type: "submit" } });
        const choices = picker.contentEl.createDiv({ cls: "pwn-tag-picker-list pwn-tag-picker-options", attr: { "aria-label": "库内标签" } });
        const vaultTags = uniqueNoteTags([...(video ? videoSuffixTags : []), ...this.app.vault.getMarkdownFiles().flatMap(noteTags)]);
        const removedFromVault = new Set();
        let deletingVaultTags = false;
        if (!replacement) {
          const mode = picker.contentEl.createEl("button", { text: "删除标签", attr: { type: "button", "aria-pressed": "false" } });
          choices.before(mode);
          mode.onclick = () => {
            if (tagBusy) return;
            deletingVaultTags = !deletingVaultTags;
            mode.setText(deletingVaultTags ? "完成删除" : "删除标签");
            mode.setAttribute("aria-pressed", String(deletingVaultTags));
            chosen.hidden = submit.hidden = deletingVaultTags;
            input.placeholder = deletingVaultTags ? "筛选要删除的库内标签" : "筛选已有标签，或输入新标签";
            renderOptions();
          };
        }
        const removeVaultTag = tag => {
          if (tagBusy) return;
          const key = noteTagKey(tag);
          const { vault, metadataCache } = this.app;
          const files = vault.getMarkdownFiles().filter(note =>
            noteTags(note).some(value => noteTagKey(value) === key) ||
            (note === file && selected.some(value => noteTagKey(value) === key)));
          if (!files.length) return;
          confirmRemoval("从全库删除 " + tag, "将从 " + files.length + " 篇笔记移除 " + tag + "。笔记文件会保留。", async () => {
            if (tagBusy) throw new Error("有标签正在更新，请稍后再试");
            tagBusy = true;
            picker.contentEl.inert = tagBar.inert = true;
            let changed = 0, currentText;
            const failures = [];
            try {
              await ready?.();
              for (const note of files) {
                try {
                  const before = await vault.read(note);
                  const cached = note === file && before === snapshot ? positions : metadataCache.getFileCache(note)?.tags || [];
                  const next = updateNoteTags(before, cached, tag);
                  if (next.text === before) {
                    if (noteTags(note).some(value => noteTagKey(value) === key)) throw new Error("标签索引尚未更新");
                    continue;
                  }
                  await vault.process(note, current => {
                    if (current !== before) throw new Error("笔记已更新");
                    return next.text;
                  });
                  changed++;
                  if (note === file) {
                    snapshot = currentText = next.text;
                    positions = next.positions;
                    selected = next.selected;
                  }
                } catch {
                  failures.push(note.path);
                }
              }
              if (!failures.length) removedFromVault.add(key);
              renderTags();
              renderOptions();
              if (changed) schedule();
              if (currentText !== undefined) {
                try { await editor.afterTags?.(currentText, tagPicker); }
                catch { new Notice("标签已写入，详情需重新打开查看"); }
              }
              if (failures.length) new Notice("已更新 " + changed + " 篇，以下笔记未处理，请刷新后重试：\n" + failures.join("\n"), 9000);
              else new Notice("已从 " + changed + " 篇笔记删除 " + tag);
            } finally {
              tagBusy = false;
              picker.contentEl.inert = tagBar.inert = false;
            }
          });
        };
        const apply = async (remove, add, finish = false) => {
          if (tagBusy) return;
          picker.contentEl.inert = true;
          try {
            if (!await writeTags(remove, add)) return;
            if (add) removedFromVault.delete(noteTagKey(add));
            if (finish) { picker.close(); return; }
            input.value = "";
            renderOptions();
          } finally {
            picker.contentEl.inert = false;
            if (!Platform.isMobile && picker.contentEl.isConnected) input.focus();
          }
        };
        const renderOptions = () => {
          chosen.empty();
          for (const tag of selected) {
            const chip = chosen.createSpan({ cls: "pwn-tag-pill" });
            chip.createSpan({ text: tag });
            addTagRemoval(chip, tag, value => apply(value));
          }
          if (!selected.length) chosen.createSpan({ text: "暂无标签", cls: "pwn-tag-picker-empty" });
          choices.empty();
          const selectedKeys = new Set(selected.map(noteTagKey));
          const query = input.value.trim().replace(/^#+/, "").toLowerCase();
          const tags = uniqueNoteTags([...selected, ...vaultTags])
            .filter(tag => !removedFromVault.has(noteTagKey(tag)) && noteTagKey(tag).includes(query))
            .sort((a, b) => a.localeCompare(b, "zh-CN"));
          if (video && !deletingVaultTags) {
            const rank = tag => {
              const index = videoSuffixTags.indexOf(tag);
              return index === -1 ? videoSuffixTags.length : index;
            };
            tags.sort((a, b) => rank(a) - rank(b));
          }
          for (const tag of tags) {
            const active = selectedKeys.has(noteTagKey(tag));
            const choice = choices.createSpan({ cls: "pwn-vault-tag-choice" });
            if (deletingVaultTags) {
              choice.createSpan({ text: tag });
              iconButton(choice, "从全库删除 " + tag, "x", () => removeVaultTag(tag)).addClass("pwn-tag-remove");
              continue;
            }
            const option = choice.createEl("button", { text: tag, cls: "pwn-tag-option", attr: { type: "button", "aria-pressed": String(active) } });
            option.onclick = () => {
              if (replacement) {
                if (noteTagKey(replacement) === noteTagKey(tag)) picker.close();
                else void apply(replacement, tag, true);
              } else if (active) void apply(tag);
              else void apply(undefined, tag);
            };
          }
          if (!tags.length) choices.createSpan({ text: "没有匹配的已有标签", cls: "pwn-tag-picker-empty" });
          submit.disabled = !normalizedNoteTag(input.value);
        };
        input.oninput = renderOptions;
        form.onsubmit = event => {
          event.preventDefault();
          if (deletingVaultTags) return;
          const tag = normalizedNoteTag(input.value);
          if (!tag) { new Notice("请输入有效标签"); return; }
          if (replacement && noteTagKey(replacement) === noteTagKey(tag)) picker.close();
          else void apply(replacement, tag, !!replacement);
        };
        picker.onClose = () => { tagPicker = undefined; more.focus({ preventScroll: true }); };
        renderOptions();
        picker.open();
        if (!Platform.isMobile) input.focus();
      };
      renderTags();
      const showBacklinks = () => {
        const { metadataCache, vault } = this.app;
        const notes = Object.entries(metadataCache.resolvedLinks)
          .filter(([source, links]) => source !== file.path && links[file.path] > 0)
          .map(([source]) => vault.getAbstractFileByPath(source))
          .filter(note => note?.extension === "md")
          .map(note => ({ note, title: titleFor(note) }))
          .sort((a, b) => a.title.localeCompare(b.title, "zh-CN") || a.note.path.localeCompare(b.note.path));
        const options = notes.map(({ note, title }) => ({
          value: note.path, text: title, icon: "file-text",
          hint: note.parent?.path === "/" ? "库根目录" : note.parent?.path,
          title: note.path,
        }));
        if (!options.length) options.push({ value: "", text: "还没有笔记引用它", disabled: true });
        choiceMenu(more, "被哪些笔记引用", options, async path => {
          const match = notes.find(({ note }) => note.path === path);
          if (!match) throw new Error("引用笔记的位置已变化，请重新打开列表");
          await ready?.();
          availableFile(match.note);
          dialog.close();
          await open(match.note);
        }, "end", { detailActions: true });
      };
      const openActions = async () => {
        let parameterMarkdown;
        if (!video && !editor.parameters && !editor.reading && !inside(file.path, this.plugin.directory("capture"))) {
          try {
            const markdown = await this.app.vault.cachedRead(availableFile(file));
            if (parameterTables(markdown).length || parameterListTables(markdown).length) parameterMarkdown = markdown;
          } catch { /* The note may have moved while opening the menu. */ }
        }
        if (!more.isConnected) return;
        const latest = inside(file.path, "生活资料") && latestTimelineNode(content.querySelectorAll(".pwn-timeline-item"));
        const options = [
          ...(editor.actions?.() || []),
          ...(latest ? [{ value: "latest", text: "跳到最新记录", icon: "history", run: () => {
            for (let parent = latest.parentElement; parent && parent !== content; parent = parent.parentElement) {
              if (parent.matches("details")) parent.open = true;
              parent.pwnRevealOutline?.();
            }
            latest.scrollIntoView({ block: "nearest", behavior: "smooth" });
          } }] : []),
          ...(editBody && !editor.parameters ? [{ value: "edit", text: readOnly ? "编辑书名和作者" : video ? "编辑全文" : "编辑", run: !readOnly && dialog.modalEl.classList.contains("pwn-expanded-reader") ? editExpandedNote : beginEdit }] : []),
          ...(!outline.hidden ? [{ value: "outline", text: "文档目录", run: () => outline.click() }] : []),
          ...(video ? [{ value: "video-date", text: "修改创建日期", icon: "calendar", run: editVideoDate },
            followUpAction(file)] : []),
          ...(video || isHandsOn(file.path) ? [{ value: "next-step", text: "设置下一步", icon: "arrow-right", run: editNextStep }] : []),
          ...(parameterMarkdown !== undefined ? [{
            value: "parameter-view", text: "用参数视图查看", icon: "table",
            run: async () => {
              await ready?.();
              const current = await this.app.vault.read(availableFile(file));
              dialog.close();
              await showPlainCraft(file, title, current, "parameters");
            },
          }] : []),
          { value: "backlinks", text: "被哪些笔记引用", icon: "link", run: showBacklinks },
          ...(documentReader && !editor.reading ? [{ value: "maintenance", text: "记录设备维护", icon: "wrench", run: () => openMaintenance(file, ready, editor.render) }] : []),
          ...(editor.addResources ? [{ value: "resources", text: "关联资料", icon: "link", run: editor.addResources }] : []),
          { value: "tags", text: "管理标签", icon: "tag", run: () => showTags() },
          { value: "original", text: editor.parameters ? "打开 Markdown 源码" : "打开原笔记", disabled: original.disabled,
            run: editor.parameters ? async () => {
              const leaf = this.app.workspace.getLeaf("tab");
              await leaf.setViewState({ type: "markdown", active: true, state: { file: availableFile(file).path, mode: "source", source: true } });
              dialog.close();
            } : openOriginal || (() => { dialog.close(); void open(file); }) },
          { value: "rename", text: "重命名", icon: "pencil", run: () => promptRename(file, title, ready, () => dialog.close()) },
          { value: "move", text: "移动", run: () => moveNote(file, title, dialog, ready) },
          ...(canMerge(file) ? [{ value: "merge", text: "合并到", run: async () => { await ready?.(); mergeNote(file, title, dialog); } }] : []),
          { value: "delete", text: "删除", run: () => removeNote(file, title, () => dialog.close(), ready, more) },
        ];
        if (editor.reading) {
          return choiceMenu(more, "更多操作", options, value => options.find(option => option.value === value).run(), "end", { detailActions: true });
        }
        const primary = new Set(["follow-up", "next-step", "delete"]);
        if (!video) primary.add("edit");
        if (editor.parameters) primary.add("original");
        const managementGroups = [
          ["资料与引用", ["tags", "backlinks", "resources"]],
          ["文档整理", ["edit", "video-date", "rename", "move", "merge"]],
          ["查看与其他", ["original", "maintenance"]],
        ];
        const groupedKeys = new Set(managementGroups.flatMap(([, keys]) => keys));
        const management = managementGroups.flatMap(([group, keys]) => {
          const items = keys.flatMap(key => options.filter(option => option.value === key && !primary.has(key)));
          if (group === "查看与其他") {
            items.push(...options.filter(option => !primary.has(option.value) && !groupedKeys.has(option.value)));
          }
          return items.map(option => ({ ...option, group }));
        });
        const actions = options.filter(option => primary.has(option.value));
        actions.splice(actions.findIndex(option => option.value === "delete"), 0,
          { value: "manage", text: "管理", icon: "settings", hint: "›" });
        const remove = actions.find(option => option.value === "delete");
        remove.separatorBefore = true;
        remove.danger = true;
        const menuContext = { detailActions: true, menuClass: "pwn-document-actions-menu" };
        const subMenuContext = { ...menuContext, menuClass: "pwn-document-management-menu" };
        const showManagement = () => {
          const back = { value: "management-back", text: "返回更多操作", icon: "arrow-left" };
          return choiceMenu(more, "管理", [back, ...management], value => {
            if (value === back.value) return showActions();
            return management.find(option => option.value === value).run();
          }, "end", subMenuContext);
        };
        const showActions = () => choiceMenu(more, "更多操作", actions, value => {
          if (value === "manage") return showManagement();
          return actions.find(option => option.value === value).run();
        }, "end", menuContext);
        return showActions();
      };
      return { footer: tools, original };
    };

    const bindTimelineActions = (step, file, snapshot, offset, entry, onRemoved, ready, imported = false, extraActions = []) => {
      if (!Number.isInteger(entry.start) || !Number.isInteger(entry.end)) return;
      const start = offset + entry.start, end = offset + entry.end;
      const portion = snapshot.slice(start, end);
      if (!imported && !Number.isInteger(entry.headerLength)) return;
      // Protect neighboring document sections if an older note places them after a record.
      const sharedSection = imported || entry.needsTimestamp === false ? null : /^#{1,2}[ \t]+\S/m.exec(portion.slice(entry.headerLength));
      const stop = sharedSection ? start + entry.headerLength + sharedSection.index : end;
      const date = entry.timeLabel || entry.date || entry.when?.slice(0, 10) || entry.label;
      const description = (entry.text || entry.body || "").replace(/\s+/g, " ").trim().slice(0, 100);
      const remove = () => confirmRemoval("删除这条记录？", date + (description ? " · " + description : "") +
        "\n将修改笔记正文，图片和附件文件会保留。", async () => {
          await ready?.();
          const next = await this.app.vault.process(file, current => {
            if (current !== snapshot) throw new Error("笔记已更新，请重新打开该记录后再试");
            return current.slice(0, start) + current.slice(stop);
          });
          const noticeContent = step.ownerDocument.createDocumentFragment();
          noticeContent.append("记录已删除 ");
          const undo = step.ownerDocument.createElement("button");
          undo.type = "button";
          undo.textContent = "撤销";
          noticeContent.append(undo);
          let notice;
          undo.onclick = async event => {
            event.stopPropagation();
            if (undo.disabled) return;
            undo.disabled = true;
            try {
              await this.app.vault.process(file, current => {
                if (current !== next) throw new Error("笔记已有新修改，请通过文件恢复找回原记录");
                return snapshot;
              });
              notice.hide();
              new Notice("已恢复记录");
              await onRemoved(snapshot);
            } catch (error) { new Notice(String(error.message ?? error)); }
          };
          notice = new Notice(noticeContent, 10000);
          await onRemoved(next);
          void refresh();
          refreshLife();
        }, step);
      step.addClass("pwn-timeline-removable");
      const pinKey = recordPinKey(file, entry);
      if (this.plugin.pinned.has(pinKey)) step.addClass("pwn-pinned");
      step.tabIndex = 0;
      step.setAttribute("aria-haspopup", "menu");
      step.setAttribute("aria-expanded", "false");
      const closeActions = () => {
        const menu = activeChoiceMenus.get(step.ownerDocument);
        if (menu && step.contains(menu.trigger)) menu.close();
      };
      const content = step.querySelector(".pwn-timeline-item-body");
      let editing = false;
      const editRecordEntry = () => {
        if (editing || !content) return;
        const form = step.ownerDocument.createElement("div");
        form.className = "pwn-timeline-append pwn-timeline-inline-editor";
        const stamp = entry.writeWhen || entry.when;
        const input = stamp ? form.createEl("label", { text: "记录日期" }).createEl("input", {
          attr: { type: "datetime-local", "aria-label": "记录日期" },
        }) : null;
        if (input) input.value = timelineStamp(stamp).writeWhen;
        const field = form.createEl("textarea", { attr: { rows: "4", "aria-label": "时间轴记录正文" } });
        const raw = snapshot.slice(start, stop);
        const lineEnd = entry.headerLength ?? (raw.includes("\n") ? raw.indexOf("\n") + 1 : raw.length);
        const heading = raw.slice(0, lineEnd);
        const eol = snapshot.includes("\r\n") ? "\r\n" : "\n";
        const { body: originalText, marker } = captureRecordContent(raw.slice(lineEnd));
        field.value = (imported ? stripReadingEndRule(originalText) : originalText).trim();
        const initialBody = cleanRecordConflictMarkup(field.value);
        editorBaselines.set(field, initialBody);
        const draftId = Array.from(raw).reduce((hash, char) => (Math.imul(hash, 31) + char.codePointAt(0)) | 0, 0);
        const recordDraft = localDetailDraft(this.app, file, "entry:" + start + ":" + draftId, input ? [input, field] : [field]);
        recordDraft.restore();
        form.pwnDiscardDraft = recordDraft.clear;
        const taskEditor = mountRecordTaskEditor(field);
        const editorTools = editBodyTools(form, taskEditor?.firstText || field, file, taskEditor?.insertRows);
        const tools = editorTools.toolbar;
        tools.addClass("pwn-timeline-append-actions");
        const cancel = tools.createEl("button", { text: "取消" });
        const save = tools.createEl("button", { text: "保存", cls: "mod-cta" });
        setModeIcon(cancel, true);
        const closeEditor = () => { editing = false; form.remove(); content.hidden = false; step.focus(); };
        cancel.onclick = () => { recordDraft.clear(); closeEditor(); };
        form.addEventListener("keydown", event => {
          if (event.key !== "Escape" || event.isComposing || save.disabled) return;
          event.preventDefault(); event.stopPropagation(); cancel.click();
        });
        save.onclick = async () => {
          if (save.disabled) return;
          if (input && (!input.value || !input.checkValidity())) { input.focus(); return; }
          taskEditor?.sync();
          const body = (imported ? stripReadingEndRule(field.value) : field.value).trim();
          if (/^(?:<!-- workbench-progress |### \d{4}-\d{2}-\d{2}(?:[ \t]|$))/m.test(body) ||
            (imported && /^## [^\r\n]+/m.test(body))) {
            new Notice("请在当前记录中编辑正文，新的日期或章节请单独记录");
            return;
          }
          const changedDate = input && input.value !== timelineStamp(stamp).writeWhen;
          if (!changedDate && !editorTools.images.length && body === initialBody) {
            recordDraft.clear();
            if (!finishInputSave(save)) closeEditor();
            return;
          }
          const chapterLine = heading.split(/\r?\n/)[0];
          const header = imported ? chapterLine + eol + (stamp ? "记录时间：" + formatTimelineStamp(input.value) + eol : "")
            : "### " + formatTimelineStamp(input?.value || stamp) + eol;
          const tail = /(?:\r?\n[ \t]*)+$/.exec(originalText)?.[0] || (stop < snapshot.length ? eol + eol : eol);
          save.disabled = cancel.disabled = field.disabled = true;
          try {
            await ready?.();
            const result = await editorTools.save(body, value => this.app.vault.process(file, current => {
              if (current !== snapshot) throw new Error("笔记已更新，请重新打开该记录后再试");
              const replacement = header + eol + (marker ? marker + eol + eol : "") + value.replace(/\r?\n/g, eol) + tail;
              return current.slice(0, start) + replacement + current.slice(stop);
            }));
            editorTools.clear();
            recordDraft.clear();
            if (!finishInputSave(save)) await onRemoved(result);
            new Notice("记录已保存");
            void refresh();
            refreshLife();
          } catch (error) { new Notice("保存失败：" + String(error.message ?? error)); }
          finally { save.disabled = cancel.disabled = field.disabled = false; }
        };
        closeActions();
        step.append(form);
        editing = true;
        content.hidden = true;
        (taskEditor?.firstText || field).focus();
      };
      const inDetail = Boolean(step.closest(".pwn-modal"));
      const splitRecord = () => {
        const { vault } = this.app;
        const text = snapshot.slice(start + entry.headerLength, stop).trim();
        const stamp = date || localTimestamp().replace("T", " ");
        const prompt = new WorkbenchModal(this.app);
        prompt.modalEl.addClass("pwn-modal");
        prompt.setTitle("拆出为独立记录");
        const form = prompt.contentEl.createEl("form");
        const name = form.createEl("input", { attr: { type: "text", "aria-label": "新笔记标题", required: "" } });
        name.value = cleanNoteTitle(description.slice(0, 32)) || file.basename + "的记录";
        const videoDate = isVideoLibrary(file.path) ? videoEstablishedDateField(form) : null;
        const save = form.createEl("button", { text: "拆分", cls: "mod-cta", attr: { type: "submit" } });
        form.onsubmit = async event => {
          event.preventDefault();
          const title = cleanNoteTitle(name.value);
          if (!title || save.disabled || (videoDate && !videoDate.reportValidity())) return;
          save.disabled = true;
          let created, transferred = false;
          const video = inside(file.path, this.plugin.directory("video"));
          const metadata = { title, workbench_type: video ? "video" : "plain", created: new Date().toISOString() };
          if (video) metadata.status = videoStates[0];
          if (videoDate) metadata.established_date = videoDate.value;
          const markdown = "---\n" + stringifyYaml(metadata).trimEnd() + "\n---\n\n## 记录时间轴\n\n### " + stamp + "\n\n" + text + "\n";
          try {
            await ready?.();
            availableFile(file);
            if (await vault.read(file) !== snapshot) throw new Error("笔记已更新，请重新打开后再试");
            created = await vault.create(namedNotePath(vault, file.parent.path, title), markdown);
            const next = await vault.process(file, current => {
              if (current !== snapshot) throw new Error("笔记已更新，请重新打开后再试");
              return current.slice(0, start) + current.slice(stop);
            });
            transferred = true;
            prompt.close();
            await onRemoved(next);
            new Notice("已拆分到「" + title + "」");
            void refresh();
            refreshLife();
          } catch (error) {
            let kept = false;
            if (created && !transferred) {
              try {
                kept = await vault.read(created) !== markdown;
                if (!kept) await vault.trash(created, false);
              } catch { kept = true; }
            }
            new Notice((transferred ? "已拆分，刷新失败：" : "拆分失败：") + String(error.message ?? error) + (kept ? "。已保留新笔记，请核对。" : ""));
          } finally { save.disabled = false; }
        };
        prompt.open();
        name.focus();
        name.select();
      };
      const showActions = (fromHold = false, trigger = step, point) => {
        if (editing || !step.isConnected) return;
        const options = [
          { value: "pin", text: this.plugin.pinned.has(pinKey) ? "取消置顶" : "置顶" },
          { value: "edit", text: "编辑" },
          ...(inDetail && !imported ? [{ value: "split", text: "拆出为独立记录", icon: "file-plus" }] : []),
          ...extraActions, { value: "delete", text: "删除" },
        ];
        const close = choiceMenu(trigger, "记录操作", options, value => value === "edit" ? editRecordEntry() : value === "delete" ? remove()
          : value === "split" ? splitRecord()
          : value === "pin" ? togglePin(pinKey, () => void Promise.resolve(onRemoved(snapshot)).catch(error => new Notice(String(error))))
          : extraActions.find(action => action.value === value)?.run(), "start", {
            point,
            ...(fromHold ? { heldRow: step, visibleViewport: true, onClose: () => step.classList.remove("pwn-row-selected") } : {}),
          });
        if (fromHold === true && close) step.classList.add("pwn-row-selected");
      };
      if (inDetail && !Platform.isMobile) {
        const button = iconButton(step, "记录操作", "ellipsis", () => showActions(false, button));
        button.addClass("pwn-record-hover-action");
        button.setAttribute("aria-haspopup", "menu");
      }
      let hold, tap, origin, suppressClickUntil = 0, touchContextUntil = 0;
      const cancelHold = () => { clearTimeout(hold); origin = undefined; step.classList.remove("pwn-press-pending"); };
      const interactive = target => target.closest("a, button, input, textarea, select, .pwn-timeline-inline-editor");
      step.addEventListener("pointerdown", event => {
        if (editing || !event.isPrimary || event.button !== 0 || interactive(event.target)) return;
        cancelHold();
        const fromTouch = ["touch", "pen"].includes(event.pointerType);
        if (fromTouch) {
          touchContextUntil = Date.now() + 900;
          step.classList.add("pwn-press-pending");
        }
        origin = { x: event.clientX, y: event.clientY };
        hold = setTimeout(() => {
          cancelHold();
          if (!step.isConnected) return;
          suppressClickUntil = Date.now() + 700;
          showActions(fromTouch, step, menuPointerPosition(event));
        }, 400);
      });
      step.addEventListener("pointermove", event => {
        if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 8) cancelHold();
      });
      for (const type of ["pointerup", "pointercancel", "pointerleave"]) step.addEventListener(type, cancelHold);
      step.addEventListener("dblclick", event => {
        if (editing || Date.now() < suppressClickUntil || !content?.contains(event.target) || interactive(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        cancelHold();
        clearTimeout(tap);
        editRecordEntry();
      });
      step.addEventListener("contextmenu", event => {
        if (editing || interactive(event.target)) return;
        event.preventDefault();
        if (["touch", "pen"].includes(event.pointerType) || Date.now() < touchContextUntil) return;
        cancelHold();
        showActions(false, step, menuPointerPosition(event));
      });
      step.addEventListener("click", event => {
        if (Date.now() < suppressClickUntil) { event.preventDefault(); event.stopPropagation(); return; }
        if (inDetail && Platform.isMobile && !editing && !interactive(event.target)) {
          clearTimeout(tap);
          tap = setTimeout(showActions, 300);
        }
      }, true);
      step.addEventListener("keydown", event => {
        if (event.target !== step || !["Enter", " ", "ContextMenu"].includes(event.key) && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        showActions();
      });
    };

    let revision = 0;
    const availableFile = file => {
      const current = this.app.vault.getAbstractFileByPath(file.path);
      if (current !== file) throw new Error("文件已移动或删除，请刷新列表后重试");
      return current;
    };
    const open = async file => {
      try { await this.app.workspace.getLeaf("tab").openFile(availableFile(file)); }
      catch (error) { new Notice("打开原文件失败：" + String(error.message ?? error)); }
    };
    const openDetail = async (file, show) => {
      try {
        availableFile(file);
        if (!inside(file.path, this.plugin.directory("capture"))) {
          const markdown = await this.app.vault.cachedRead(file);
          const profile = parameterProfile(file, markdown);
          if (profile) { await showPlainCraft(file, undefined, markdown, profile); return; }
        }
        await show();
      }
      catch (error) {
        new Notice("打开详情失败：" + String(error.message ?? error));
        if (this.app.vault.getAbstractFileByPath(file.path) === file) await open(file);
        else schedule();
      }
    };

    const noteTags = file => {
      const cache = this.app.metadataCache.getFileCache(file);
      return cache ? [...new Set(getAllTags(cache) ?? [])] : [];
    };
    const learningTitle = (file, tags) => {
      const headings = this.app.metadataCache.getFileCache(file)?.headings ?? [];
      const topics = headings.filter(item => item.level === 3).map(item => item.heading);
      const labels = topics.length ? topics : tags.map(tag => tag.slice(1));
      return [...new Set(labels)].join(" · ") || "学习感悟";
    };
    const taggedNoteTitle = (file, metadata) => {
      if (typeof metadata?.title === "string" && metadata.title.trim()) return metadata.title;
      if (file.parent?.path === learningFolder() && /^学习感悟 \d{4}-\d{2}-\d{2}$/.test(file.basename)) return learningTitle(file, noteTags(file));
      return file.basename;
    };
    const showTaggedNotes = tag => {
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle(tag);
      dialog.contentEl.addClass("pwn-tag-dialog");
      const key = tag.toLowerCase();
      const matches = this.app.vault.getMarkdownFiles()
        .filter(file => noteTags(file).some(value => value.toLowerCase() === key))
        .map(file => {
          const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter;
          const filenameDate = file.basename.match(/\d{4}-\d{2}-\d{2}/)?.[0];
          const recorded = Date.parse(metadata?.date ?? metadata?.created ?? filenameDate ?? "");
          return {
            file,
            title: taggedNoteTitle(file, metadata),
            timestamp: Number.isFinite(recorded) ? recorded : file.stat.ctime,
            date: !metadata?.date && !metadata?.created && filenameDate && Number.isFinite(recorded)
              ? filenameDate : dayKey(new Date(Number.isFinite(recorded) ? recorded : file.stat.ctime)),
          };
        })
        .sort((a, b) => b.timestamp - a.timestamp || a.file.path.localeCompare(b.file.path));
      if (!matches.length) dialog.contentEl.createEl("p", { text: "没有带这个标签的笔记" });
      const list = dialog.contentEl.createEl("ul");
      for (const { file, title, date } of matches) {
        const row = list.createEl("li");
        bindDeleteGesture(row, "删除", target => removeNote(file, title, undefined, undefined, target), undefined, () => moveNote(file, title), undefined, undefined, file);
        row.createEl("button", { text: title, cls: "pwn-link", attr: { title: file.path } }).onclick = () => {
          dialog.close();
          open(file);
        };
        row.createEl("small", { text: date });
      }
      dialog.open();
    };
    const renderNoteTags = (target, tags) => {
      if (!tags.length) return;
      const group = target.createDiv({ cls: "pwn-note-tags" });
      for (const tag of tags) {
        group.createEl("button", { text: tag, attr: { "aria-label": "查看标签 " + tag + " 的笔记" } })
          .onclick = () => showTaggedNotes(tag);
      }
    };

    const openProject = async (file, title, draft) => {
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle(title);
      dialog.titleEl.empty();
      inlineDocumentTitle(dialog.titleEl.createSpan({ text: title }), next => renameDocumentTitle(file, next));
      dialog.modalEl.addClass("pwn-pilot-detail");
      dialog.contentEl.addClass("pwn-project-dialog", "pwn-story-detail");
      const toolbar = dialog.contentEl.createDiv({ cls: "pwn-capture-toolbar" });
      const { form: fields, date: time, body, tools: attachmentRow, refreshDate, resetDate, restoreDate, selectedDate, draft: appendDraft } = timelineAppend(this.app, dialog.contentEl, file);
      const chooser = attachmentRow.createEl("input", { attr: { type: "file", multiple: "" } });
      chooser.hidden = true;
      const attachments = [];
      const attach = iconButton(attachmentRow, "添加过程照或附件", "paperclip", () => chooser.click());
      const filenames = attachmentRow.createSpan();
      chooser.onchange = () => {
        const selected = Array.from(chooser.files ?? []);
        attachments.push(...selected);
        chooser.value = "";
        filenames.setText(attachments.map(item => item.name).join("、"));
      };
      const projectImages = Platform.isMobile ? noteImages(body, attachmentRow) : null;
      if (projectImages) attach.hidden = true;
      const clearAttachments = () => { attachments.length = 0; filenames.setText(""); projectImages?.clear(); };
      if (draft) {
        body.value = draft.body;
        if (draft.time !== null) restoreDate(draft.time);
        else resetDate();
        attachments.push(...draft.attachments);
        filenames.setText(attachments.map(item => item.name).join("、"));
      }
      const cancel = attachmentRow.createEl("button", { text: "取消", cls: "pwn-composer-inline-cancel" });
      cancel.onclick = () => { body.value = ""; clearAttachments(); resetDate(); };
      const save = createSaveIcon(attachmentRow, "button", "保存记录");
      const { section: digest, head: digestHead, bindContent: bindDigest } = summarySection(dialog.contentEl, "制作总结");
      digest.addClass("pwn-project-digest");
      const digestPreview = digest.createDiv({ cls: "pwn-digest-preview" });
      const summaryBlock = digestPreview.createEl("section");
      const summaryText = summaryBlock.createDiv({ cls: "pwn-project-text" });
      const issuesBlock = digestPreview.createEl("section");
      issuesBlock.createEl("h2", { text: "问题与解决办法" });
      const issuesText = issuesBlock.createDiv({ cls: "pwn-project-text" });
      const draftDigest = digestHead.createEl("button", { text: "整理总结", cls: "pwn-technique-quiet" });
      const editDigest = digestHead.createEl("button", { text: "编辑" });
      const digestRegion = bindDigest(digestPreview);
      const digestForm = digest.createDiv({ cls: "pwn-editor-note" });
      digestForm.hidden = true;
      const summary = digestForm.createEl("label", { text: "最终做法与下次改进" })
        .createEl("textarea", { attr: { rows: "4" } });
      const issues = digestForm.createEl("label", { text: "遇到的问题、解决办法或待验证事项" })
        .createEl("textarea", { attr: { rows: "4" } });

      const sourceDetails = dialog.contentEl.createEl("details", { cls: "pwn-project-source" });
      sourceDetails.hidden = true;
      sourceDetails.createEl("summary", { text: "原参考" });
      const sourceBody = sourceDetails.createDiv({ cls: "pwn-reference-preview" });
      const timelineHead = dialog.contentEl.createDiv({ cls: "pwn-technique-bar" });
      timelineHead.createEl("h2", { text: "制作时间轴", cls: "pwn-timeline-heading" });
      const timeline = dialog.contentEl.createDiv({ cls: "pwn-project-timeline" });
      collapsibleContent(timelineHead, timeline);
      timeline.parentElement.after(fields);
      const finish = dialog.titleEl.createEl("button", { cls: "pwn-detail-badge" });
      let finished = false;
      const source = toolbar.createEl("button", { text: "查看参考" });
      const { original } = detailFooter(dialog, file, title, () => {
        if (save.disabled || saveDigest.disabled) throw new Error("请等保存完成");
      }, undefined, { edit: () => digestEditor.begin(), body: digestPreview, afterTags: () => show() });
      editDigest.hidden = true;
      let savedSummary = "";
      let savedIssues = "", digestEntries = [];
      const displayDigest = async () => {
        summaryText.empty();
        issuesText.empty();
        digestRegion.setContent(!!(savedSummary.trim() || savedIssues.trim()));
        summaryBlock.hidden = false;
        draftDigest.disabled = !digestEntries.some(entry => entry.body.trim());
        issuesBlock.hidden = !savedIssues.trim();
        await Promise.all([[summaryText, savedSummary || "暂无总结，可点击「整理总结」生成草稿"], [issuesText, savedIssues]]
          .filter(([, text]) => text.trim()).map(async ([target, text]) => {
            try { await renderWorkbenchMarkdown(this.app, text, target, file.path, component); }
            catch { target.setText(text); }
          }));
      };
      const digestTools = editBodyTools(digestForm, summary, file);
      const digestEditor = bindMarkdownEditor({
        edit: editDigest, form: digestForm, previews: [digestPreview], fields: [summary, issues], onBegin: digestRegion.expand, draft: localDetailDraft(this.app, file, "project-summary", [summary, issues]),
        load: () => { digestTools.clear(); summary.value = savedSummary; issues.value = savedIssues; },
        persist: async () => {
          const nextIssues = issues.value.trim();
          await digestTools.save(summary.value.trim(), async nextSummary => {
            await this.store.saveProjectSummary(file, nextSummary, nextIssues);
            savedSummary = nextSummary;
          });
          digestTools.clear();
          savedIssues = nextIssues;
          void refresh();
        },
        render: displayDigest,
      });
      const saveDigest = digestEditor.save;
      draftDigest.onclick = () => { digestRegion.expand(); digestEditor.begin(); summary.value = timelineSummary(summary.value.trim(), digestEntries); };
      let component;
      let closed = false;
      const closeProjectDetail = dialog.onClose;
      dialog.onClose = () => {
        closed = true;
        projectChoices.close();
        if (component) this.removeChild(component);
        closeProjectDetail?.call(dialog);
      };
      const setBusy = busy => {
        for (const control of [time, body, attach, finish, save, cancel, source, original]) control.disabled = busy;
      };
      const show = async () => {
        const markdown = await this.app.vault.read(file);
        if (closed) return;
        const parts = splitReference(markdown);
        const data = parts.yaml ? parseYaml(parts.yaml) ?? {} : {};
        savedSummary = typeof data.workbench_project_summary === "string" ? data.workbench_project_summary : "";
        savedIssues = typeof data.workbench_project_issues === "string" ? data.workbench_project_issues : "";
        const reference = typeof data.workbench_project_source === "string" ?
          this.app.vault.getAbstractFileByPath(data.workbench_project_source) : undefined;
        source.hidden = reference?.extension !== "md";
        const inlineReference = !data.workbench_project_source;
        sourceDetails.hidden = !inlineReference;
        source.onclick = () => {
          const progressDraft = fields.hidden ? undefined : { body: body.value, time: selectedDate(), attachments: attachments.slice() };
          dialog.close();
          void previewReference(reference, referencesByPath.get(reference.path)?.title ?? reference.basename,
            () => void openProject(file, title, progressDraft));
        };
        finished = data.workbench_project_finished === true || /^(已完成|已完工|完工|completed|done|finished)$/i.test(String(data.status || ""));
        projectChoices.set(finished ? "已完成" : String(data.status || "构思中"));
        if (fields.pwnSetAppendAvailable) fields.pwnSetAppendAvailable(!finished);
        else fields.hidden = finished;
        if (component) this.removeChild(component);
        component = this.addChild(new Component());
        digestEntries = projectTimeline(parts.body, timelineFallback(file, parts.yaml));
        await displayDigest();
        if (closed) return;
        sourceBody.empty();
        if (inlineReference) {
          const firstEntry = parts.body.search(/^(?:<!-- workbench-progress |### \d{4}-\d{2}-\d{2}(?:\s|$))/m);
          const text = (firstEntry < 0 ? parts.body : parts.body.slice(0, firstEntry)).replace(/^## 记录时间轴[ \t]*\r?$/m, "").trim();
          sourceDetails.hidden = !text;
          try {
            if (text) await renderWorkbenchMarkdown(this.app, text, sourceBody, file.path, component);
            else sourceBody.setText("暂无参考正文");
          } catch {
            sourceBody.setText(text);
          }
          if (closed) return;
        }
        timeline.empty();
        const entries = digestEntries.map(entry => ({
          ...entry,
          body: entry.body.replace(
            /^## (?:项目概述与灵感参考|材料、配件与设备参数|制作日志与踩坑记录|成品复盘与可复用经验)[ \t]*(?:\r?\n|$)(?=\s*(?:^#{1,6} |$(?![\s\S])))/gm,
            "",
          ).trim(),
        })).filter(entry => entry.body);
        if (!entries.length) timeline.createEl("p", { text: "还没有制作记录" });
        const groupFor = timelineGroups(timeline, entries);
        for (const entry of sortTimeline(file, newestTimeline(entries))) {
          const { step, content } = createTimelineItem(groupFor(entry), entry.timeLabel);
          bindTimelineActions(step, file, markdown, markdown.length - parts.body.length, entry, show,
            () => { if (save.disabled || saveDigest.disabled) throw new Error("请等保存完成"); });
          try {
            const start = markdown.length - parts.body.length + entry.start + entry.headerLength;
            const end = markdown.length - parts.body.length + entry.end;
            await renderWorkbenchMarkdown(this.app, entry.body, content, file.path, component,
              { start, end, raw: markdown.slice(start, end) });
          } catch {
            content.setText(entry.body);
          }
          if (closed) return;
        }
      };
      const report = error => new Notice(error.message ?? String(error));
      save.onclick = async () => {
        if (!body.value.trim() && !attachments.length && !projectImages?.images.length) { body.focus(); return; }
        refreshDate();
        if (!time.value || !time.checkValidity()) { time.focus(); return; }
        setBusy(true);
        try {
          await this.store.addProgress(file, time.value, body.value, [...attachments, ...(projectImages?.images || [])]);
          appendDraft.clear();
          body.value = "";
          resetDate();
          clearAttachments();
          if (!finishInputSave(save)) await show();
          void refresh();
        } catch (error) { report(error); }
        finally { setBusy(false); }
      };
      const projectChoices = detailChoices(finish, "项目状态", projectStates, async state => {
        if (body.value.trim() || attachments.length || projectImages?.images.length) throw new Error("请先追加或清空当前记录");
        if (saveDigest.disabled) throw new Error("请等总结保存完成");
        setBusy(true);
        try {
          await this.store.setProjectStatus(file, state);
          await show();
          void refresh();
        } finally { setBusy(false); }
      });
      setBusy(true);
      dialog.open();
      try { await show(); }
      catch (error) { if (!closed) timeline.setText("无法加载制作记录：" + String(error)); }
      finally { setBusy(false); }
    };

    const startProject = (reference, displayTitle = "", referenceDialog, destination) => {
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle(reference ? "开始制作" : "新建 · " + ((destination || this.plugin.directory("projects")).split("/").filter(Boolean).pop() || "制作项目"));
      const title = dialog.contentEl.createEl("label", { text: "项目名称", cls: "pwn-editor-title" })
        .createEl("input", { attr: { type: "text", placeholder: "例如：紫光檀手机挂绳" } });
      title.value = displayTitle;
      const initial = reference ? null : dialog.contentEl.createEl("textarea", { attr: {
        rows: "4", placeholder: "写下今天的第一条制作记录", "aria-label": "首条制作记录",
      } });
      const projectTags = initial ? dialog.contentEl.createEl("input", { attr: { placeholder: "主题标签（可选）", "aria-label": "主题标签" } }) : null;
      const initialImages = initial ? noteImages(initial, dialog.contentEl.createDiv({ cls: "pwn-capture-toolbar" })) : null;
      const actions = dialog.contentEl.createDiv({ cls: "pwn-actions" });
      const create = actions.createEl("button", { text: reference ? "开始制作" : "创建项目", cls: "mod-cta" });
      create.onclick = async () => {
        const name = title.value.trim();
        if (!name) { title.focus(); return; }
        if (create.disabled || (reference && converting.has(reference.path))) return;
        if (reference) converting.add(reference.path);
        create.disabled = true;
        try {
          const tags = (projectTags?.value ?? "").split(/[\s,，]+/).filter(Boolean).map(tag => tag.replace(/^#/, ""));
          if (tags.some(tag => !/^(?=.*[\p{L}_/-])[\p{L}\p{M}\p{N}_/-]+$/u.test(tag))) throw new Error("请用空格分隔有效的主题标签");
          const project = reference ? await this.store.convertReference(reference, name) :
            { file: await this.store.create({ kind: "project", title: name, body: initial.value, destination, tags: [...new Set(tags)], attachments: initialImages.images }), title: name };
          dialog.close();
          referenceDialog?.close();
          void refresh();
          void openProject(project.file, project.title);
        } catch (error) { new Notice("创建制作项目失败：" + String(error)); }
        finally { if (reference) converting.delete(reference.path); create.disabled = false; }
      };
      if (!reference) bindInputDialog(dialog);
      dialog.open();
      title.focus();
    };

    newProject.onclick = () => startProject();

    const openLinkedReference = (file, title) => {
      const project = projectByReference.get(file.path);
      return project ? openProject(project.file, project.title) : previewReference(file, title);
    };

    const showReading = async (file, title) => {
      const snapshot = await this.app.vault.read(file);
      const { body: markdown, yaml } = splitReference(snapshot);
      const author = cleanReadingLabel((yaml ? parseYaml(yaml) : null)?.author);
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.classList.add("pwn-modal", "pwn-note-modal", "pwn-technique-detail");
      dialog.contentEl.addClass("pwn-story-detail");
      dialog.modalEl.addClass("pwn-pilot-detail");
      dialog.modalEl.addClass("pwn-reading-detail");
      const bookHead = dialog.contentEl.createDiv({ cls: "pwn-reading-head" });
      const identity = bookHead.createDiv();
      const bookTitle = identity.createEl("h1");
      const bookAuthor = identity.createEl("small", { cls: "pwn-reading-author" });
      const editDisplay = bookHead.createEl("button", { text: "编辑书名和作者", cls: "pwn-technique-quiet" });
      const displayForm = dialog.contentEl.createDiv();
      const titleInput = displayForm.createEl("label", { text: "显示书名" }).createEl("input", { attr: { type: "text" } });
      const authorInput = displayForm.createEl("label", { text: "显示作者" }).createEl("input", { attr: { type: "text" } });
      const defaults = () => ({ title: this.plugin.readingDisplay[file.path]?.title || compactBookTitle(title),
        author: this.plugin.readingDisplay[file.path]?.author ?? author });
      const updateIdentity = () => {
        const display = defaults();
        dialog.setTitle(display.title);
        dialog.titleEl.hidden = true;
        bookTitle.setText(display.title);
        bookAuthor.setText(display.author);
        bookAuthor.hidden = !display.author;
        titleInput.value = display.title;
        authorInput.value = display.author;
      };
      updateIdentity();
      inlineDocumentTitle(bookTitle, async next => {
        await this.plugin.saveReadingDisplay(file.path, { title: next, author: defaults().author });
        updateIdentity();
        refreshLife();
      });
      const displayEditor = bindMarkdownEditor({
        edit: editDisplay, form: displayForm, previews: [identity], fields: [titleInput, authorInput], draft: localDetailDraft(this.app, file, "reading-display", [titleInput, authorInput]),
        load: updateIdentity,
        persist: async () => {
          const name = titleInput.value.trim();
          if (!name) throw new Error("请输入显示书名");
          await this.plugin.saveReadingDisplay(file.path, { title: name, author: authorInput.value.trim() });
          updateIdentity();
          refreshLife();
        },
      });
      const { summary, entries } = readingPreviewParts(markdown, title, file.basename, timelineFallback(file, yaml));
      const { vault, metadataCache } = this.app;
      const folder = "99-系统与附件/阅读总结";
      const source = file.path.slice(0, -3);
      const candidates = await Promise.all(vault.getMarkdownFiles().filter(note => inside(note.path, folder)).map(async note => {
        const raw = await vault.cachedRead(note);
        const link = /^\[\[([^\]]+)\]\]$/.exec(String(parseYaml(splitReference(raw).yaml)?.reading_source || ""))?.[1];
        return link === source || link && metadataCache.getFirstLinkpathDest(link, note.path) === file ? { note, raw } : null;
      }));
      const matches = candidates.filter(Boolean);
      if (matches.length > 1) throw new Error("找到了多份关联总结，请先在阅读总结目录核对。");
      let saved = matches[0]?.note, savedRaw = matches[0]?.raw;
      const markdownOf = () => savedRaw === undefined ? summary : splitReference(savedRaw).body;
      const renderSummary = async () => {
        summaryPreview.empty();
        const text = markdownOf();
        summaryPreview.hidden = !text.trim();
        if (!text.trim()) return;
        summaryPreview.createEl("h2", { text: "阅读总结" });
        await renderWorkbenchMarkdown(this.app, text, summaryPreview.createDiv(), saved?.path || file.path, component);
      };
      const openSummary = async () => {
        const panel = new WorkbenchModal(this.app);
        panel.modalEl.addClass("pwn-modal", "pwn-reading-summary-modal");
        panel.setTitle("阅读总结");
        const renderer = this.addChild(new Component());
        panel.onClose = () => this.removeChild(renderer);
        const content = panel.contentEl.createDiv({ cls: "pwn-technique-markdown" });
        const edit = panel.contentEl.createEl("button", { text: "整理总结", cls: "pwn-control", attr: { type: "button" } });
        const form = panel.contentEl.createEl("form", { cls: "pwn-reading-summary-form", attr: { hidden: "" } });
        const field = form.createEl("textarea", { attr: { rows: "9", "aria-label": "阅读总结 Markdown",
          placeholder: "写读后感，或粘贴带标题和列表的 Markdown" } });
        const feedback = form.createEl("p", { attr: { role: "status" } });
        const actions = form.createDiv({ cls: "pwn-actions" });
        const cancel = actions.createEl("button", { text: "取消", attr: { type: "button" } });
        const save = actions.createEl("button", { text: "保存总结", cls: "mod-cta", attr: { type: "submit" } });
        const show = async () => {
          const text = markdownOf();
          content.empty();
          content.hidden = form.hidden === false;
          edit.hidden = !form.hidden;
          if (!text.trim()) { content.setText("还没有总结。"); return; }
          try { await renderWorkbenchMarkdown(this.app, text, content, saved?.path || file.path, renderer); }
          catch { content.setText(text); }
        };
        edit.onclick = () => {
          field.value = markdownOf();
          feedback.setText("");
          form.hidden = false;
          content.hidden = edit.hidden = true;
          field.focus();
        };
        cancel.onclick = () => { form.hidden = true; content.hidden = edit.hidden = false; };
        form.onsubmit = async event => {
          event.preventDefault();
          if (save.disabled) return;
          const text = field.value.trimEnd();
          if (!text.trim() && !saved) { feedback.setText("请先填写总结内容"); return; }
          save.disabled = cancel.disabled = field.disabled = true;
          try {
            if (saved) {
              savedRaw = await vault.process(saved, current => {
                if (current !== savedRaw) throw new Error("总结已在别处修改，请重新打开后再保存。");
                const { body } = splitReference(current);
                return current.slice(0, current.length - body.length) + text + "\n";
              });
            } else {
              await ensureFolder(vault, folder);
              let key = 2166136261;
              for (const char of source) key = Math.imul(key ^ char.codePointAt(0), 16777619);
              const path = folder + "/" + (key >>> 0).toString(16) + ".md";
              savedRaw = "---\n" + stringifyYaml({ title: defaults().title + " · 阅读总结", reading_source: "[[" + source + "]]" }).trimEnd() +
                "\n---\n\n" + text + "\n";
              try { saved = await vault.create(path, savedRaw); }
              catch (error) { savedRaw = undefined; throw error; }
            }
            form.hidden = true;
            await show();
            await renderSummary();
          } catch (error) { feedback.setText(String(error.message ?? error)); }
          finally { save.disabled = cancel.disabled = field.disabled = false; }
        };
        panel.open();
        await show();
      };
      let toggleSearch;
      const component = this.addChild(new Component());
      dialog.onClose = () => this.removeChild(component);
      editDisplay.hidden = true;
      let pendingTagRefresh;
      detailFooter(dialog, file, title, undefined, undefined, { edit: displayEditor.begin, body: bookAuthor, reading: true,
        actions: () => [
          { value: "reading-summary", text: "阅读总结", icon: "file-text", run: openSummary },
          ...(toggleSearch ? [{ value: "reading-search", text: "查找划线与批注", icon: "search", run: toggleSearch }] : []),
        ], afterTags: (_, picker) => {
        const refresh = () => { dialog.close(); return showReading(file, title); };
        if (!picker) return refresh();
        if (pendingTagRefresh === picker) return;
        pendingTagRefresh = picker;
        const closePicker = picker.onClose;
        picker.onClose = () => { closePicker?.call(picker); void refresh().catch(error => new Notice(String(error.message ?? error))); };
      } });
      const summaryPreview = dialog.contentEl.createDiv({ cls: "pwn-reading-summary-preview" });
      const annotationFolder = "99-系统与附件/阅读批注";
      const keys = new Map();
      for (const entry of entries) {
        const quote = readingExcerptParts(entry.body).filter(part => part.kind === "quote").map(part => part.body).join("\n\n");
        const key = quote && JSON.stringify([entry.label, quote.replace(/\r\n/g, "\n")]);
        if (key) keys.set(key, (keys.get(key) || 0) + 1);
        entry.annotationKey = key;
      }
      try {
        await renderSummary();
        if (entries.length) {
          const searchRow = dialog.contentEl.createDiv({ cls: "pwn-reading-search", attr: { hidden: "" } });
          const timeline = dialog.contentEl.createDiv({ cls: "pwn-project-timeline pwn-detail-scroll" });
          const tools = bookHead.querySelector(".pwn-reader-actions");
          const searchButton = iconButton(tools, "查找划线与批注", "search", () => {
            if (searchRow.hidden) toggleSearch();
            else {
              searchRow.hidden = true;
              searchButton.setAttribute("aria-expanded", "false");
            }
          });
          tools.prepend(searchButton);
          searchButton.setAttribute("aria-expanded", "false");
          const search = searchRow.createEl("input", { type: "search", attr: { placeholder: "搜索章节、划线或批注", "aria-label": "搜索划线与批注" } });
          const noResults = searchRow.createEl("span", { cls: "pwn-empty", text: "没有找到匹配的记录", attr: { role: "status", hidden: "" } });
          const comments = searchRow.createEl("button", { text: "仅看有批注", cls: "pwn-control pwn-filter-pill",
            attr: { type: "button", "aria-pressed": "false" } });
          const chapters = [...new Set(entries.map(entry => entry.label).filter(Boolean))];
          const jump = chapters.length > 1 ? searchRow.createEl("select", { attr: { "aria-label": "跳到章节" } }) : null;
          if (jump) {
            jump.createEl("option", { text: "跳到章节", value: "" });
            for (const chapter of chapters) jump.createEl("option", { text: chapter, value: chapter });
            jump.onchange = () => {
              const entry = searchable.find(record => record.chapter === jump.value);
              if (!entry) return;
              search.value = "";
              comments.setAttribute("aria-pressed", "false");
              updateSearch();
              const year = entry.item.closest("details");
              if (year) year.open = true;
              entry.item.scrollIntoView({ block: "start" });
              jump.value = "";
            };
          }
          comments.onclick = () => {
            comments.setAttribute("aria-pressed", String(comments.getAttribute("aria-pressed") !== "true"));
            updateSearch();
          };
          const groupFor = timelineGroups(timeline, entries);
          const years = new Map([...timeline.querySelectorAll("details.pwn-timeline-year")].map(group => [group, group.open]));
          const searchable = [];
          let searching = false;
          const updateSearch = () => {
            const words = search.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
            const onlyComments = comments.getAttribute("aria-pressed") === "true";
            const active = onlyComments || words.length > 0;
            if (active && !searching) for (const group of years.keys()) years.set(group, group.open);
            let found = 0;
            for (const { item, text, hasComment } of searchable) {
              const match = (!onlyComments || hasComment) && words.every(word => text.includes(word));
              item.hidden = !match;
              if (match) found++;
            }
            for (const [group, wasOpen] of years) {
              group.hidden = active && !group.querySelector(".pwn-timeline-item:not([hidden])");
              if (active) group.open = !group.hidden;
              else if (searching) group.open = wasOpen;
            }
            searching = active;
            noResults.hidden = !active || found > 0;
          };
          search.oninput = updateSearch;
          search.onkeydown = event => {
            if (event.key !== "Escape" || event.isComposing) return;
            event.stopPropagation();
            search.value = "";
            updateSearch();
          };
          toggleSearch = () => {
            searchRow.hidden = false;
            searchButton.setAttribute("aria-expanded", "true");
            search.focus();
          };
          for (const entry of sortTimeline(file, entries)) {
            const { step, content: record } = createTimelineItem(groupFor(entry), entry.timeLabel || entry.label);
            const parts = readingExcerptParts(entry.body);
            const index = { item: step, chapter: entry.label };
            searchable.push(index);
            const chapter = entry.timeLabel ? record.createEl("h3", { text: entry.label }) : step.querySelector(".pwn-timeline-item-date");
            if (chapter) chapter.dataset.pwnOutlineHeading = "";

            for (const part of parts) {
              const display = record.createDiv({ cls: part.kind ? "pwn-reading-" + part.kind : "" });
              if (part.kind === "comment") display.createEl("small", { text: "批注" });
              await renderWorkbenchMarkdown(this.app, part.body, display.createDiv(), file.path, component);
            }
            const added = record.createDiv({ cls: "pwn-reading-comment", attr: { hidden: "" } });
            let note, original, personal = "";
            const key = entry.annotationKey;
            const refresh = async () => {
              index.hasComment = Boolean(personal.trim()) || parts.some(part => part.kind === "comment");
              index.text = [entry.label, entry.timeLabel, entry.body, personal].join(" ").toLocaleLowerCase();
              added.empty();
              added.hidden = !personal.trim();
              if (!added.hidden) {
                added.createEl("small", { text: "个人批注" });
                await renderWorkbenchMarkdown(this.app, personal, added.createDiv(), note.path, component);
              }
            };
            if (key && keys.get(key) === 1) {
              let hash = 2166136261;
              for (const char of JSON.stringify([source, key])) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
              const notePath = annotationFolder + "/" + (hash >>> 0).toString(16) + ".md";
              const link = "[[" + source + "]]";
              const existing = vault.getAbstractFileByPath(notePath);
              note = existing?.extension === "md" ? existing : null;
              let valid = true;
              if (note) {
                original = await vault.read(note);
                const info = splitReference(original);
                const data = parseYaml(info.yaml);
                valid = data?.reading_source === link && data?.reading_excerpt === key;
                if (valid) personal = info.body;
              }
              if (valid) {
                const edit = record.createEl("button", { cls: "pwn-reading-edit-comment", text: personal.trim() ? "编辑批注" : "添加批注",
                  attr: { type: "button" } });
                edit.onclick = () => {
                  const prompt = new WorkbenchModal(this.app);
                  prompt.modalEl.addClass("pwn-modal", "pwn-reading-summary-modal");
                  prompt.setTitle(edit.textContent);
                  const form = prompt.contentEl.createEl("form", { cls: "pwn-reading-summary-form" });
                  const field = form.createEl("textarea", { attr: { rows: "5", "aria-label": "个人批注" } });
                  field.value = personal.trimEnd();
                  const save = form.createEl("button", { text: "保存批注", cls: "mod-cta", attr: { type: "submit" } });
                  form.onsubmit = async event => {
                    event.preventDefault();
                    if (save.disabled) return;
                    const value = field.value.trimEnd();
                    if (!note && !value.trim()) { prompt.close(); return; }
                    save.disabled = field.disabled = true;
                    try {
                      if (note) {
                        original = await vault.process(note, current => {
                          if (current !== original) throw new Error("批注已在别处修改，请重新打开阅读笔记。");
                          return current.slice(0, current.length - splitReference(current).body.length) + value + "\n";
                        });
                      } else {
                        await ensureFolder(vault, annotationFolder);
                        original = "---\n" + stringifyYaml({ reading_source: link, reading_excerpt: key }).trimEnd() + "\n---\n\n" + value + "\n";
                        note = await vault.create(notePath, original);
                      }
                      personal = value;
                      prompt.close();
                      edit.setText(personal.trim() ? "编辑批注" : "添加批注");
                      await refresh();
                      updateSearch();
                    } catch (error) { new Notice(String(error.message ?? error)); }
                    finally { save.disabled = field.disabled = false; }
                  };
                  prompt.open();
                  field.focus();
                };
              }
            }
            await refresh();
          }
        }
      } catch (error) { this.removeChild(component); throw error; }
      dialog.open();
    };

    const techniqueDetail = async (file, displayTitle, reading = false, pilot = false, lifeKind) => {
      const { vault, fileManager } = this.app;
      const archive = lifeKind === "config";
      const allowHistory = !archive || inside(file.path, this.plugin.directory("config"));
      const lifeLog = lifeKind === "life";
      let original = await vault.read(file);
      const split = () => {
        const { body } = splitReference(original);
        if (!allowHistory) return { summary: body, history: "" };
        const boundary = timelineBoundary.exec(body);
        const dated = reading ? /^#{2,6}[ \t]+(?:[\[【])?\d{4}-\d{2}-\d{2}/m.exec(body) : null;
        const start = Math.min(boundary?.index ?? Infinity, dated?.index ?? Infinity);
        return Number.isFinite(start) ? { summary: body.slice(0, start).trimEnd(), history: body.slice(start) }
          : { summary: body.trimEnd(), history: "" };
      };
      let savedTitle = String(parseYaml(splitReference(original).yaml)?.title || displayTitle || file.basename);
      let savedSummary = split().summary;
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.classList.add("pwn-modal", "pwn-note-modal", "pwn-technique-detail");
      dialog.contentEl.addClass("pwn-story-detail");
      dialog.modalEl.addClass("pwn-pilot-detail");
      dialog.setTitle(savedTitle);
      dialog.titleEl.hidden = true;
      const compactHead = dialog.contentEl.createDiv({ cls: "pwn-compact-timeline-head" });
      const heading = compactHead.createDiv({ cls: "pwn-video-heading pwn-detail-inline-heading" });
      const title = heading.createEl("h2", { cls: "pwn-technique-title" });
      const fullTitle = title.createSpan({ cls: "pwn-detail-full-title" });
      const shortTitle = title.createSpan({ cls: "pwn-detail-short-title" });
      const displayTitleText = value => {
        fullTitle.setText(value);
        shortTitle.setText(compactBookTitle(value));
        title.setAttribute("title", value);

      };
      displayTitleText(savedTitle);
      let techniqueChoices;
      if (pilot || lifeCategories[lifeKind]) {
        const badge = heading.createEl("button", { cls: "pwn-detail-badge pwn-pilot-badge" });
        const category = lifeKind ? lifeCategory(file, lifeKind) : parseYaml(splitReference(original).yaml)?.technique_category || ({ 加工参数: "设备参数", 技巧: "技巧", 问题与解决: "问题解决" })[file.parent?.name] || directoryGroup(file.parent?.path, this.plugin.directory("techniques"));
        techniqueChoices = detailChoices(badge, lifeKind ? "分类" : "工艺分类", lifeCategories[lifeKind] || techniqueCategories, async next => {
          await pending;
          dialog.contentEl.inert = true;
          try {
            if (await vault.read(file) !== original) throw new Error("笔记已在别处修改，请重新打开后再试");
            await fileManager.processFrontMatter(file, data => { data[lifeKind ? "category" : "technique_category"] = next; });
            original = await vault.read(file);
            void refresh();
            if (lifeKind) refreshLife();
          } finally { dialog.contentEl.inert = false; }
        });
        techniqueChoices.set(category);
        if (category === "未分类") badge.hidden = true;
      }
      const name = heading.createEl("input", { attr: { "aria-label": "笔记标题" } });
      name.hidden = true;
      name.value = savedTitle;
      title.classList.add("pwn-inline-title");
      title.tabIndex = 0;
      title.setAttribute("role", "button");
      title.setAttribute("aria-description", "双击修改标题");
      title.ondblclick = () => {
        title.hidden = true;
        name.hidden = false;
        name.focus();
        name.select();
      };
      const commitTitle = () => {
        name.value = cleanNoteTitle(name.value) || savedTitle;
        displayTitleText(name.value);
        title.hidden = false;
        name.hidden = true;
      };
      name.onblur = () => { commitTitle(); saveEdits(); };
      name.onkeydown = event => {
        if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") name.value = fullTitle.textContent;
        name.blur();
        title.focus();
      };

      const { section: summaryCard, head: summaryHead, bindContent } = summarySection(dialog.contentEl, archive ? "档案正文" : lifeLog ? "正文" : "手记总结");
      if (archive) { summaryHead.querySelector("h2")?.remove(); summaryHead.hidden = true; }
      const draft = summaryHead.createEl("button", { text: "整理总结", cls: "pwn-technique-quiet" });
      const editSummary = (archive ? heading : summaryHead).createEl("button", { text: "编辑" });
      const summaryPreview = summaryCard.createDiv({ cls: "pwn-technique-markdown pwn-technique-summary" });
      draft.hidden = archive || lifeLog;
      const summaryRegion = archive || lifeLog ? { expand() {}, setContent() {} } : bindContent(summaryPreview);
      const summaryForm = summaryCard.createDiv();
      const summary = summaryForm.createEl("textarea", { attr: { rows: "6", "aria-label": "手记总结" } });
      summary.value = savedSummary;
      const historySection = dialog.contentEl.createEl("section", { cls: "pwn-technique-block pwn-detail-history" });
      if (!allowHistory) historySection.remove();
      const historyHead = historySection.createDiv({ cls: "pwn-technique-bar" });
      if (reading) historyHead.createEl("h2", { text: "划线与批注时间轴" });
      const count = historyHead.createSpan({ cls: "pwn-technique-count" });
      const history = historySection.createDiv({ cls: "pwn-project-timeline" });
      if (allowHistory) collapsibleContent(null, history);
      const { date, body: extra, tools, refreshDate, resetDate, draft: appendDraft } = timelineAppend(this.app, historySection, file);
      const attachment = noteImages(extra, tools);
      const add = createSaveIcon(tools, "button", "保存记录");
      const feedback = dialog.contentEl.createEl("div", { cls: "pwn-technique-count", attr: { role: "status" } });
        let component, closed = false, appending = false, pending = Promise.resolve();
      dialog.onClose = () => { closed = true; techniqueChoices?.close(); if (component) this.removeChild(component); };

      const entries = () => reading ? readingTimeline(split().history) : projectTimeline(split().history, timelineFallback(file, splitReference(original).yaml)).map(item => ({
        ...item, date: item.when.slice(0, 10),
        text: item.body.replace(new RegExp("^### " + item.when.slice(0, 10) + "[ \\t]*(?:\\r?\\n|$)"), "").trim(),
      }));
      const render = async () => {
        if (closed) return;
        if (component) this.removeChild(component);
        const rendering = component = this.addChild(new Component());
        const draw = async (target, text) => {
          try { await renderWorkbenchMarkdown(this.app, text, target, file.path, rendering); }
          catch { target.setText(text); }
        };
        summaryPreview.empty();
        if (archive) {
          await draw(summaryPreview, savedSummary || "暂无档案正文");
          if (!allowHistory) return;
        }
        summaryRegion.setContent(!!savedSummary.trim());
        if (lifeLog) summaryCard.hidden = !savedSummary.trim();
        history.empty();
        const records = entries();
        count.setText(records.length + " 条");
        draft.disabled = !records.length;
        historySection.classList.toggle("pwn-detail-history-empty", !records.length);
        if (!records.length) history.createEl("p", { cls: "pwn-empty", text: "还没有日期记录" });
        if (!archive && !summaryCard.hidden) await draw(summaryPreview, savedSummary || (file.parent?.path === learningFolder()
          ? "暂无总结，可点击「整理总结」生成草稿" : "还没有手记总结"));
        if (closed || component !== rendering) return;
        const top = summaryPreview.querySelector("h1, h2, h3, p");
        if (top?.matches("h1, h2, h3")) {
          const normalize = text => compactBookTitle(text.trim()).replace(/[\p{P}\s]/gu, "").toLocaleLowerCase();
          const heading = normalize(top.textContent);
          if (heading && [name.value, file.basename].some(value => normalize(value) === heading)) {
            top.classList.add("pwn-detail-duplicate-title");
          } else top.classList.add("pwn-detail-first-heading");
        }
        const groupFor = timelineGroups(history, records);
        for (const record of sortTimeline(file, newestTimeline(records))) {
          if (closed || component !== rendering) return;
          const { step, content } = createTimelineItem(groupFor(record),
            record.timeLabel || timelineStamp(record.date || "", timelineFallback(file, splitReference(original).yaml)).timeLabel);
          bindTimelineActions(step, file, original, original.length - split().history.length, record,
            async next => { original = next; await render(); }, () => pending);
          await draw(content, record.text);
        }
      };
      const summaryTools = editBodyTools(summaryForm, summary, file);
      const summaryEditor = bindMarkdownEditor({
        edit: editSummary, form: summaryForm, previews: [summaryPreview], fields: [summary], onBegin: summaryRegion.expand, draft: localDetailDraft(this.app, file, "summary", [summary]),
        load: () => { summaryTools.clear(); summary.value = savedSummary; },
        persist: async () => {
          await summaryTools.save(archive ? summary.value : summary.value.trim(), value => saveEdits(value, true));
          summaryTools.clear();
        },
        render,
      });
      draft.onclick = () => {
        summaryRegion.expand();
        summaryEditor.begin();
        const existing = summary.value.trim();
        summary.value = timelineSummary(existing, entries());
        feedback.setText(summary.value !== existing ? "已汇入时间轴文字，可以整理后保存" : "没有新的记录文字可汇入");
      };
      const run = (action, report = false) => {
        const result = pending.then(action);
        pending = result.catch(error => {
          const message = "操作未完成：" + String(error.message ?? error);
          if (closed) new Notice(message);
          else feedback.setText(message);
        });
        return report ? result : pending;
      };
      detailFooter(dialog, file, savedTitle, () => pending, async () => {
        await pending;
        if (!closed) { dialog.close(); void open(file); }
      }, { edit: summaryEditor.begin, body: summaryPreview, afterTags: next => { original = next; return render(); } });
      editSummary.hidden = true;
      const join = (intro, timeline) => [intro, timeline].filter(Boolean).join("\n\n");
      add.onclick = () => {
        const text = extra.value.trim();
        if (!text && !attachment.images.length) { extra.focus(); return; }
        refreshDate();
        if (!date.value || !date.checkValidity()) { date.focus(); return; }
        if (appending) return;
        appending = add.disabled = extra.disabled = date.disabled = attachment.button.disabled = true;
        void run(async () => {
          const { body } = splitReference(original);
          const { history: oldHistory } = split();
          const prefix = !body || body.endsWith("\n\n") || body.endsWith("\r\n\r\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n";
          await this.store.updateReference(file, original, savedTitle,
            body + prefix + join(oldHistory ? "" : "## 记录时间轴", datedLog(date.value, text)),
            false, attachment.images);
          appendDraft.clear();
          original = await vault.read(file);
          extra.value = "";
          resetDate();
          attachment.clear();
          feedback.setText("已追加");
          if (finishInputSave(add)) { void refresh(); return; }
          await render();
          void refresh();
        }).finally(() => { appending = add.disabled = extra.disabled = date.disabled = attachment.button.disabled = false; });
      };
      const saveEdits = (nextSummary = savedSummary, report = false) => {
        const nextTitle = cleanNoteTitle(name.value) || savedTitle;
        return run(async () => {
          if (allowHistory && nextSummary !== savedSummary && /^## 记录时间轴\s*$|^<!-- workbench-progress /m.test(nextSummary)) {
            throw new Error("请把日期记录添加到下方时间轴");
          }
          const renamed = nextTitle !== savedTitle;
          if (!renamed && nextSummary === savedSummary) return;
          {
            await this.store.updateReference(file, original, nextTitle, join(nextSummary, split().history), renamed);
            original = await vault.read(file);
            savedSummary = nextSummary;
            if (renamed) {
              const target = namedNotePath(vault, file.parent.path, nextTitle, file.path);
              if (target !== file.path) await fileManager.renameFile(file, target);
              savedTitle = nextTitle;
              original = await vault.read(file);
            }
          }
          if (!closed) feedback.setText("已保存");
          void refresh();
        }, report);
      };
      dialog.open();
      await render();
    };

    const noteDetail = async (file, displayTitle, isVideo, returnToProject) => {
      let original = await this.app.vault.read(file);
      const parts = splitReference(original);
      const data = parts.yaml ? parseYaml(parts.yaml) ?? {} : {};
      const initialTitle = String(data.title || displayTitle || file.basename);
      const groupDays = isVideo && [initialTitle, file.basename].some(value => /^菜园日记(?:\s*[（(]长期更新[）)])?$/u.test(value.trim()));
      const initialCategory = isVideo ? "" : referenceGroup(file);
      const handsOn = isHandsOn(file.path);
      const initialState = handsOn ? handsOnState(data.status) : videoState(data.status);
      const states = handsOn ? handsOnStates : isVideo ? videoStates : referenceFolders;
      const initialValue = isVideo ? initialState : initialCategory;
      const value = initialValue;
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.classList.add("pwn-modal", "pwn-note-modal");
      dialog.contentEl.addClass("pwn-story-detail");
      dialog.modalEl.addClass("pwn-pilot-detail");
      dialog.setTitle(handsOn ? "动手项目" : isVideo ? "视频记录" : "手工参考");
      const component = this.addChild(new Component());
      let closed = false;
      dialog.onClose = () => {
        closed = true;
        badgeChoices.close();
        this.removeChild(component);
        if (returnToProject) queueMicrotask(returnToProject);
      };
      dialog.titleEl.hidden = true;
      if (isVideo) dialog.modalEl.addClass("pwn-video-detail-compact");
      const compactHead = dialog.contentEl.createDiv({ cls: "pwn-compact-timeline-head" });
      const heading = compactHead.createDiv({ cls: "pwn-video-heading pwn-detail-inline-heading" });
      const title = heading.createEl("h2", { text: initialTitle, cls: "pwn-video-title" });
      const name = heading.createEl("input", { attr: { "aria-label": "标题" } });
      name.value = initialTitle;
      name.hidden = true;
      title.classList.add("pwn-inline-title");
      title.tabIndex = 0;
      title.setAttribute("role", "button");
      title.setAttribute("aria-description", "双击修改标题");
      title.ondblclick = () => {
        title.hidden = true;
        name.hidden = false;
        name.focus();
        name.select();
      };
      const commitTitle = () => {
        name.value = name.value.trim() || initialTitle;
        title.setText(name.value);
        name.hidden = true;
        title.hidden = false;
      };
      name.onblur = commitTitle;
      name.onkeydown = event => {
        if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") name.value = title.textContent;
        name.blur();
        title.focus();
      };
      const badge = heading.createEl("button", { cls: "pwn-detail-badge" });
      if (isVideo) badge.addClass("pwn-video-compact-status");
      const badgeChoices = detailChoices(badge, handsOn ? "项目状态" : isVideo ? "视频状态" : "参考分类", states, async next => {
        if (savingTitleOrRecord || bodyEditor?.save.disabled) throw new Error("请等保存完成");
        const { vault, fileManager } = this.app;
        if (await vault.read(file) !== original) throw new Error("笔记已在别处修改，请重新打开后再试");
        dialog.contentEl.inert = true;
        try {
          if (isVideo) await fileManager.processFrontMatter(file, properties => { properties.status = next; });
          else await changeReferenceGroup(file, next);
          original = await vault.read(file);
          void refresh();
        } finally { dialog.contentEl.inert = false; }
      }, isVideo);
      badgeChoices.set(value);

      const tabs = dialog.contentEl.createDiv({ cls: "pwn-capture-toolbar" });
      if (!isVideo && !returnToProject && !projectByReference.has(file.path)) {
        tabs.createEl("button", { text: "开始制作" }).onclick = () => startProject(file, name.value.trim() || initialTitle, dialog);
      }
      const { draftSummary, edit, summaryPane, summaryRegion, bodyForm, body } = isVideo ? {} : (() => {
        const { section, head, bindContent } = summarySection(dialog.contentEl, "手记总结");
        const draftSummary = head.createEl("button", { text: "整理总结", cls: "pwn-technique-quiet" });
        const edit = head.createEl("button", { text: "编辑" });
        const summaryPane = section.createDiv();
        const summaryRegion = bindContent(summaryPane);
        const bodyForm = section.createDiv();
        const body = bodyForm.createEl("textarea", { attr: { rows: "7", "aria-label": "手记总结" } });
        return { draftSummary, edit, summaryPane, summaryRegion, bodyForm, body };
      })();
      const preview = dialog.contentEl.createDiv({ cls: "pwn-detail-preview pwn-split-preview" });
      let calendarJump;
      let jumpDates = [];
      let revision = 0;
      const renderDetail = async () => {
        const current = ++revision;
        preview.empty();
        const markdown = splitReference(original).body;
        const { summary: intro } = splitTimelineBody(markdown);
        const blocks = [{ when: "", body: intro }, ...sortTimeline(file, newestTimeline(projectTimeline(markdown, timelineFallback(file, splitReference(original).yaml)))).map(block => ({
          ...block, body: block.body.startsWith("### " + block.when.slice(0, 10))
            ? block.body.replace(/^### [^\r\n]+\r?\n?/, "").trimStart() : block.body,
        }))];
        if (summaryPane) {
          summaryPane.empty();
          summaryRegion.setContent(!!intro.trim());
          draftSummary.disabled = blocks.length <= 1;
          if (!intro.trim()) summaryPane.setText("暂无总结，可点击「整理总结」生成草稿");
        }
        const introPane = summaryPane || (intro.trim() && preview.createDiv({ cls: "pwn-reader-intro" }));
        const history = preview.createDiv({ cls: "pwn-project-timeline" });
        collapsibleContent(null, history);
        const dayCards = new Map();
        if (groupDays) {
          jumpDates = [];
          for (const { date, label, count } of groupedTimelineDays(blocks.slice(1))) {
            const section = history.createEl("section", { cls: "pwn-dated-timeline-day" });
            const day = section.createDiv({ cls: "pwn-dated-timeline-heading" });
            const heading = day.createEl("h3", { attr: { tabindex: "-1" } });
            heading.createEl(date ? "time" : "span", { text: label, ...(date ? { attr: { datetime: date } } : {}) });
            day.createEl("small", { text: count + " 条" });
            dayCards.set(date, section.createDiv({ cls: "pwn-dated-timeline-card" }));
            if (date) jumpDates.push({ date, title: label + " · " + count + " 条", heading });
          }
          calendarJump.hidden = !jumpDates.length;
        }
        const groupFor = groupDays ? block => dayCards.get(timelineDayKey(block)) || history
          : timelineGroups(history, blocks.slice(1));
        if (blocks.length === 1) history.createEl("p", { cls: "pwn-empty", text: "还没有日期记录" });
        for (const block of blocks) {
          if (closed || current !== revision) return;
          if (!block.when && !introPane) continue;
          const clock = groupDays ? /\d{2}:\d{2}$/.exec(block.timeLabel || "")?.[0] || "" : block.timeLabel;
          const item = block.when ? createTimelineItem(groupFor(block), clock) : null;
          if (groupDays && item && !clock) item.step.querySelector(".pwn-timeline-item-date").hidden = true;
          if (item) {
            const { step } = item;
            if (markdown === splitReference(original).body) bindTimelineActions(step, file, original, original.length - markdown.length, block,
              async next => { original = next; if (body) body.value = splitTimelineBody(splitReference(next).body).summary; await renderDetail(); },
              () => { if (savingTitleOrRecord || bodyEditor?.save.disabled || (bodyForm && !bodyForm.hidden)) throw new Error("请先保存或取消总结编辑"); });
          }
          if (!block.body.trim()) continue;
          const content = item?.content || introPane;
          try { await renderWorkbenchMarkdown(this.app, block.body, content, file.path, component); }
          catch { content.setText(block.body); }
        }
      };
      const bodyTools = isVideo ? null : editBodyTools(bodyForm, body, file);
      const bodyEditor = isVideo ? null : bindMarkdownEditor({
        edit, form: bodyForm, previews: [summaryPane], fields: [body], onBegin: summaryRegion.expand, draft: localDetailDraft(this.app, file, "summary", [body]),
        load: () => { bodyTools.clear(); body.value = splitTimelineBody(splitReference(original).body).summary; },
        persist: async () => {
          if (savingTitleOrRecord) throw new Error("请等保存完成");
          if (splitTimelineBody(body.value).history) throw new Error("请用下方入口追加时间轴记录");
          const { history } = splitTimelineBody(splitReference(original).body);
          await bodyTools.save(body.value.trim(), value =>
            this.store.updateReference(file, original, initialTitle, [value, history].filter(Boolean).join("\n\n"), false));
          bodyTools.clear();
          original = await this.app.vault.read(file);
          body.value = splitTimelineBody(splitReference(original).body).summary;
          void refresh();
        },
        render: renderDetail,
      });
      if (draftSummary) draftSummary.onclick = () => {
        summaryRegion.expand();
        bodyEditor.begin();
        body.value = timelineSummary(body.value.trim(), projectTimeline(splitReference(original).body));
      };

      const { date, body: extra, tools, refreshDate, resetDate, draft: appendDraft } = timelineAppend(this.app, dialog.contentEl, file, isVideo && !handsOn ? file : undefined);
      const attachment = noteImages(extra, tools);
      const { footer } = detailFooter(dialog, file, initialTitle, () => {
        if (savingTitleOrRecord || bodyEditor?.save.disabled) throw new Error("请等保存完成");
      }, () => { returnToProject = undefined; dialog.close(); void open(file); }, { edit: bodyEditor?.begin, body: isVideo ? preview : summaryPane, afterTags: next => { original = next; return renderDetail(); },
        beforeVideoDate: async () => {
          if (await this.app.vault.read(file) !== original) throw new Error("笔记已更新，请重新打开后再试");
        },
        afterVideoDate: next => { original = next; return renderDetail(); },
      });
      if (groupDays) {
        dialog.modalEl.addClass("pwn-dated-timeline-reader");
        calendarJump = iconButton(footer, "跳转到记录日期", "calendar-days", () => {
          choiceMenu(calendarJump, "跳转到记录日期", jumpDates.map(item => ({
            value: item.date, text: item.title, icon: "calendar",
          })), date => {
            const target = jumpDates.find(item => item.date === date)?.heading;
            target?.focus({ preventScroll: true });
            target?.scrollIntoView({ block: "start", behavior: "instant" });
          });
        });
        calendarJump.setAttribute("aria-haspopup", "menu");
        calendarJump.hidden = true;
        footer.prepend(calendarJump);
      }
      if (isVideo) {
        const field = extra;
      iconButton(tools, "插入表格", "table", () => openParameterCreator(file.parent?.path, "custom", { insert: content => {
        if (!field.isConnected) return;
        field.value = [field.value.trimEnd(), content].filter(Boolean).join("\n\n") + "\n";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
      } }));
      }
      if (edit) edit.hidden = true;
      const addRecord = createSaveIcon(tools, "button", "保存记录");
      if (isVideo) addRecord.addClass("pwn-video-record-send");
      let savingTitleOrRecord = false;
      addRecord.onclick = () => {
        if (!extra.value.trim() && !attachment.images.length) { extra.focus(); return; }
        void persistDetail(true);
      };
      if (isVideo) tools.append(addRecord);
      if (handsOn) dialog.modalEl.addClass("pwn-hands-on-detail");
      let savedTitle = initialTitle;
      const persistDetail = async append => {
        if (savingTitleOrRecord || bodyEditor?.save.disabled) return;
        if ((bodyForm && !bodyForm.hidden)) { new Notice("请先保存或取消正文编辑"); return; }
        const text = extra.value.trim();
        const hasAppend = append && (text || attachment.images.length);
        if (hasAppend) refreshDate();
        if (hasAppend && (!date.value || !date.checkValidity())) { date.focus(); return; }
        const finalTitle = name.value.trim() || initialTitle;
        const entries = splitReference(original).body;
        const heading = /^## 记录时间轴[ \t]*\r?$/m.test(entries) || timelineBoundary.test(entries) ? "" : "## 记录时间轴";
        const separator = entries.endsWith("\n\n") || !entries ? "" : entries.endsWith("\n") ? "\n" : "\n\n";
        const updatedBody = hasAppend ? entries + separator + [heading, datedLog(date.value, text)].filter(Boolean).join("\n\n") : entries;
        savingTitleOrRecord = true;
        dialog.contentEl.inert = footer.inert = true;
        try {
          await this.store.updateReference(file, original, finalTitle, updatedBody, finalTitle !== savedTitle,
            hasAppend ? attachment.images : []);
          if (finalTitle !== savedTitle) {
            const target = namedNotePath(this.app.vault, file.parent.path, finalTitle, file.path);
            if (target !== file.path) await this.app.fileManager.renameFile(file, target);
          }
          savedTitle = finalTitle;
          if (hasAppend) appendDraft.clear();
          original = await this.app.vault.read(file);
          if (hasAppend) { extra.value = ""; resetDate(); attachment.clear(); }
          if (hasAppend && finishInputSave(tools.querySelector("button.mod-cta"))) { void refresh(); return; }
          await renderDetail();
          void refresh();
          new Notice(hasAppend ? "已追加" : "已保存");
        } catch (error) { new Notice("保存失败：" + String(error)); }
        finally { savingTitleOrRecord = false; dialog.contentEl.inert = footer.inert = false; }
      };
      name.addEventListener("blur", () => {
        if ((name.value.trim() || initialTitle) !== savedTitle) void persistDetail(false);
      });
      dialog.open();
      await renderDetail();
    };
    const previewReference = (file, title, returnToProject) => noteDetail(file, title, false, returnToProject);

    const editRecord = record => {
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle(record.kind === "task" ? "编辑待办" : "编辑日程");
      const title = dialog.contentEl.createEl("label", { text: "标题", cls: "pwn-editor-title" })
        .createEl("input", { attr: { type: "text" } });
      title.value = record.title;
      const note = record.kind === "task" ? dialog.contentEl.createEl("label", { text: "备注", cls: "pwn-editor-note" })
        .createEl("textarea", { attr: { rows: "2", placeholder: "补充材料、尺寸或下次要做的事" } }) : undefined;
      if (note) note.value = record.note;
      const tools = dialog.contentEl.createDiv({ cls: "pwn-editor-toolbar" });
      const dateSwitch = createSwitch(tools, "显示日期设置");
      const timeSwitch = createSwitch(tools, "显示时间设置");
      const datePanel = dialog.contentEl.createDiv({ cls: "pwn-editor-panel pwn-editor-dates" });
      const timePanel = dialog.contentEl.createDiv({ cls: "pwn-editor-panel pwn-editor-time" });
      const schedule = scheduleFields(datePanel, record);
      schedule.show(record.kind);
      const [planField, , timeField] = schedule.controls;
      timePanel.appendChild(timeField.parentElement);
      const clearTime = timePanel.createEl("button", { text: "清除时间" });
      const timeHint = timePanel.createEl("small", { text: "未选计划日期时，按今天安排。" });
      let reminder;
      let reminderEnabled = Boolean(record.reminder);
      if (record.kind === "task") {
        const control = createSwitch(tools, "提醒");
        const panel = dialog.contentEl.createDiv({ cls: "pwn-editor-panel pwn-reminder-panel" });
        reminder = panel.createEl("label", { text: "提醒时间" }).createEl("input", { attr: { type: "datetime-local" } });
        reminder.value = record.reminder;
        const syncReminder = () => {
          panel.hidden = !reminderEnabled;
          control.set(reminderEnabled);
          control.text.setText(reminderEnabled && reminder.value ? "提醒 " + reminder.value.replace("T", " ") : "提醒");
        };
        control.button.onclick = () => {
          reminderEnabled = !reminderEnabled;
          syncReminder();
          if (reminderEnabled) reminder.focus();
        };
        reminder.onchange = syncReminder;
        syncReminder();
      }
      const initialSchedule = schedule.read(record.kind);
      const updateScheduleLabels = () => {
        const { plan, due, time } = schedule.read(record.kind);
        dateSwitch.text.setText([plan, due && "截止 " + due].filter(Boolean).join(" · ") || "日期");
        timeSwitch.text.setText(time || "时间");
        clearTime.disabled = !time;
        timeHint.hidden = record.kind !== "task" || Boolean(planField.value);
      };
      for (const [control, panel] of [[dateSwitch, datePanel], [timeSwitch, timePanel]]) {
        panel.hidden = true;
        control.button.onclick = () => {
          panel.hidden = !panel.hidden;
          control.set(!panel.hidden);
        };
      }
      for (const field of schedule.controls) field.onchange = updateScheduleLabels;
      clearTime.onclick = () => {
        timeField.value = "";
        updateScheduleLabels();
        timeField.focus();
      };
      updateScheduleLabels();
      const referenceChanges = new Map();
      const references = records.filter(item => item.kind === "reference" &&
        (!projectByReference.has(item.file.path) || record.references.includes(item.file.path)) ||
        item.kind === "project" && record.references.includes(item.file.path));
      const knownPaths = new Set(references.map(reference => reference.file.path));
      for (const path of new Set(record.references)) {
        if (knownPaths.has(path)) continue;
        const file = this.app.vault.getAbstractFileByPath(path);
        references.push({ file: { path }, title: file?.basename ?? path.split("/").at(-1) });
      }
      if (record.kind === "task" && references.length) {
        const referenceSwitch = createSwitch(tools, "关联手工参考");
        const selectedNames = dialog.contentEl.createDiv({ cls: "pwn-editor-references" });
        const picker = dialog.contentEl.createDiv({ cls: "pwn-reference-picker" });
        picker.hidden = true;
        referenceSwitch.button.onclick = () => {
          picker.hidden = !picker.hidden;
          referenceSwitch.set(!picker.hidden);
        };
        const checkboxes = new Map();
        const updateReferenceNames = () => {
          selectedNames.empty();
          for (const reference of references) {
            const path = reference.file.path;
            if (referenceChanges.get(path) ?? record.references.includes(path)) {
              const chip = selectedNames.createSpan({ text: reference.title });
              const remove = iconButton(chip, "解除关联：" + reference.title, "x", () => {
                const checkbox = checkboxes.get(path);
                checkbox.checked = false;
                checkbox.onchange();
              });
              remove.classList.add("pwn-unlink");
            }
          }
          selectedNames.hidden = !selectedNames.childElementCount;
        };
        for (const reference of references) {
          const label = picker.createEl("label");
          const checkbox = label.createEl("input", { attr: { type: "checkbox" } });
          label.appendText(reference.title);
          checkboxes.set(reference.file.path, checkbox);
          const selected = record.references.includes(reference.file.path);
          checkbox.checked = selected;
          checkbox.onchange = () => {
            if (checkbox.checked === selected) referenceChanges.delete(reference.file.path);
            else referenceChanges.set(reference.file.path, checkbox.checked);
            updateReferenceNames();
          };
        }
        updateReferenceNames();
      }
      dialog.contentEl.classList.add("pwn-editor");
      const actions = dialog.contentEl.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "打开原笔记", cls: "pwn-open-original" }).onclick = () => { dialog.close(); open(record.file); };
      addNoteDelete(actions, record.file, record.title, dialog, () => { if (submit.disabled) throw new Error("请等保存完成"); });
      const submit = actions.createEl("button", { text: "保存", cls: "mod-cta" });
      submit.onclick = async () => {
        if (submit.disabled) return;
        const text = title.value.trim();
        if (!text) { title.focus(); return; }
        if (reminderEnabled && !reminder?.value) {
          if (reminder) reminder.focus();
          new Notice("请选择提醒日期和时间");
          return;
        }
        submit.disabled = true;
        try {
          const edited = schedule.read(record.kind);
          const scheduleChanged = ["plan", "due", "time"].some(key => edited[key] !== initialSchedule[key]);
          const nextSchedule = record.kind === "task" ? resolveCaptureSchedule(edited) : edited;
          await this.store.update(record, text, scheduleChanged ? nextSchedule : undefined, referenceChanges,
            note && note.value.trim() !== record.note ? note.value.trim() : undefined,
            reminder && (reminderEnabled ? reminder.value : "") !== record.reminder ? (reminderEnabled ? reminder.value : "") : undefined);
          dialog.close();
          void refresh();
        } catch (error) {
          new Notice("保存失败：" + (error.message ?? String(error)));
        } finally {
          submit.disabled = false;
        }
      };
      dialog.open();
      title.focus();
    };

    const addPilotBadge = (row, file, label, current, choices, property, redraw = refresh) => {
      row.addClass("pwn-pilot-row");
      const button = row.createEl("button", { cls: "pwn-row-badge pwn-detail-badge pwn-pilot-badge" });
      detailChoices(button, label, choices, async value => {
        availableFile(file);
        if (property === "project") await this.store.setProjectStatus(file, value);
        else await this.app.fileManager.processFrontMatter(file, data => { data[property] = value; });
        void redraw();
      }).set(current);
    };

    const rows = (list, displayed, empty, details, toggle) => {
      list.empty();
      if (!displayed.length) list.createEl("li", { cls: "pwn-empty", text: empty });
      for (const [index, record] of displayed.entries()) {
        const row = list.createEl("li");
        bindDeleteGesture(row, "删除", target => removeNote(record.file, record.title, undefined, undefined, target), () => title, () => moveNote(record.file, record.title), undefined, undefined, record.file);
        const isTaskControl = toggle && record.kind === "task";
        const checkbox = isTaskControl ? row.createEl("input", {
          attr: { type: "checkbox", "aria-label": "完成状态：" + record.title },
        }) : undefined;
        const text = row.createDiv();
        const title = text.createEl("button", { text: record.title, cls: "pwn-link" });
        alignOpeningTitlePunctuation(title);

        const restoreOnClick = isTaskControl && record.completed;
        if (restoreOnClick) {
          title.setAttribute("title", "恢复为未完成");
          title.setAttribute("aria-label", "恢复为未完成：" + record.title);
        }
        const setCompleted = async completed => {
          if (checkbox.disabled) return;
          checkbox.disabled = true;
          title.disabled = true;
          try {
            await this.store.complete(record.file, completed);
            const current = records.find(item => item.file.path === record.file.path);
            if (current) current.completed = completed;
            render();
          } catch (error) {
            checkbox.checked = record.completed;
            new Notice("更新待办失败：" + String(error));
          } finally {
            checkbox.disabled = false;
            title.disabled = false;
          }
        };
        if (checkbox) {
          checkbox.checked = record.completed;
          checkbox.onchange = () => setCompleted(checkbox.checked);
        }
        title.onclick = () => {
          if (restoreOnClick) return setCompleted(false);
          if (record.kind === "task" || record.kind === "event") return editRecord(record);
          if (record.kind === "reference") return void openDetail(record.file, () => previewReference(record.file, record.title));
          if (record.kind === "technique") return void openDetail(record.file, () => techniqueDetail(record.file, record.title, false, true));
          if (record.kind === "project") return void openDetail(record.file, () => openProject(record.file, record.title));
          return open(record.file);
        };
        if (record.kind === "project") {
          const finished = record.finished || /^(已完成|已完工|完工|completed|done|finished)$/i.test(record.status);
          addPilotBadge(row, record.file, "项目状态", finished ? "已完成" : record.status || "构思中", projectStates, "project");
        } else if (record.kind === "reference") {
          row.addClass("pwn-pilot-row");
          const badge = row.createEl("button", { cls: "pwn-row-badge pwn-detail-badge pwn-pilot-badge" });
          detailChoices(badge, "参考分类", referenceFolders, async next => {
            await changeReferenceGroup(record.file, next);
            void refresh();
          }, false).set(referenceGroup(record.file));
        } else if (record.kind === "technique") {
          addPilotBadge(row, record.file, "工艺分类", record.label, techniqueCategories, "technique_category");
        }
        const subtitle = rowPreview(details(record));
        if (subtitle) text.createEl("small", { cls: "pwn-row-preview", text: subtitle });
        if (toggle && record.kind === "task") {
          for (const path of record.references) {
            const reference = this.app.vault.getAbstractFileByPath(path);
            if (reference?.extension === "md") {
              const label = referencesByPath.get(path)?.title ?? reference.basename;
              text.createEl("button", { text: label, cls: "pwn-link pwn-reference-link",
                attr: { "aria-label": "打开参考：" + label } }).onclick = () => openLinkedReference(reference, label);
            }
          }

        }
        if (record.kind === "reference" || record.kind === "technique") row.addClass("pwn-reference-row");
      }
    };

    const scheduleFor = day => records.filter(record => isScheduleRecord(record) && occurs(record, day))
      .sort((a, b) => a.time.localeCompare(b.time));
    const scheduleLabel = record => record.time ? [record.time, record.end].filter(Boolean).join("–") :
      record.kind === "event" ? "全天" : "待办";

    const repeatLabels = { daily: "每天", weekly: "每周", monthly: "每月", yearly: "每年" };
    const renderCalendar = () => {
      const today = dayKey();
      const { offset, dates } = monthDays(month);
      monthLabel.setText(month.getFullYear() + "年" + (month.getMonth() + 1) + "月");
      calendarGrid.empty();
      for (const name of ["一", "二", "三", "四", "五", "六", "日"]) calendarGrid.createEl("span", { text: name, cls: "pwn-weekday" });
      for (let index = 0; index < offset; index++) calendarGrid.createEl("span", { attr: { "aria-hidden": "true" } });
      for (const date of dates) {
        const count = scheduleFor(date).length;
        const button = calendarGrid.createEl("button", { text: String(Number(date.slice(-2))),
          attr: { "aria-label": date + (count ? "，" + count + "项日程" : ""), "aria-pressed": String(!showAllSchedules && date === selectedDay) } });
        if (date === today) button.setAttribute("aria-current", "date");
        if (count) button.addClass("pwn-has-event");
        button.onclick = () => {
          selectedDay = date;
          showAllSchedules = false;
          renderCalendar();
          calendarGrid.querySelector('[aria-pressed="true"]')?.focus();
        };
      }
      allButton.setAttribute("aria-pressed", String(showAllSchedules));
      dayLabel.setText(showAllSchedules ? "全部安排" : selectedDay === today ? "当天日程" : selectedDay + " 日程");
      if (showAllSchedules) {
        rows(eventRows, allSchedules(records), "没有日程", record =>
          [record.plan || "未设置日期", scheduleLabel(record), repeatLabels[record.repeat]].filter(Boolean).join(" · "));
      } else {
        rows(eventRows, scheduleFor(selectedDay), "没有日程", scheduleLabel);
      }
    };

    const renderTechniques = () => {
      const query = makingSearch.value.trim();
      techniqueRows.empty();
      const entries = this.app.vault.getMarkdownFiles()
        .filter(file => inside(file.path, this.plugin.directory("techniques")) && !file.basename.startsWith("00-"))
        .sort((a, b) => b.stat.mtime - a.stat.mtime)
        .map(file => {
          const data = this.app.metadataCache.getFileCache(file)?.frontmatter;
          const root = this.plugin.directory("techniques");
          const folder = directoryGroup(file.parent?.path, root);
          const top = file.path.slice(root.length + 1).split("/")[0];
          const label = typeof data?.technique_category === "string" && data.technique_category.trim() ? data.technique_category.trim() : ({ 加工参数: "加工参数", 技巧: "技巧", 问题与解决: "问题解决" })[top] || folder;
          return { file, kind: "technique", title: typeof data?.title === "string" && data.title.trim() ? data.title : file.basename,
            category: folder, label, updated: data?.updated, created: data?.created,
            activity: (this.app.metadataCache.getFileCache(file)?.headings ?? []).map(item => /^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?$/.exec(item.heading))
              .filter(Boolean).map(match => match[1] + "T" + (match[2] || "00:00")).sort().at(-1) };
        });
      const sorted = sortedCard(entries.filter(matchesMaking), techniques, item => item.category);
      if (activeSection !== techniques) {
        rows(techniqueRows.createEl("ul"), makingEntries(sorted, techniques), query ? "没有匹配的技巧" : "还没有技巧记录", () => "");
        return;
      }
      const groups = new Map();
      for (const record of sorted) {
        const category = record.category || "未分类";
        if (!groups.has(category)) groups.set(category, []);
        groups.get(category).push(record);
      }
      if (!groups.size) techniqueRows.createEl("p", { cls: "pwn-empty", text: query ? "没有匹配的技巧" : "还没有技巧记录" });
      for (const [category, items] of groups) {
        const group = techniqueRows.createEl("section", { cls: "pwn-technique-group" });
        group.createEl("h3", { text: category });
        rows(group.createEl("ul"), items, "", () => "");
      }
    };
    learningSearch.oninput = renderLearning;
    projectFilter.onchange = () => render();

    const documentOutline = (dialog, toolbar, focusTarget) => {
      const toggle = iconButton(toolbar, "文档目录", "list-tree", () => render(!toggle.matches('[aria-expanded="true"]')));
      toggle.addClass("pwn-mode-icon", "pwn-outline-toggle");
      toggle.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      const overlay = dialog.modalEl.createDiv({ cls: "pwn-outline-overlay" });
      if (Platform.isMobile) overlay.addClass("pwn-outline-mobile");
      overlay.hidden = true;
      const menu = overlay.createEl("nav", { cls: "pwn-outline-pane", attr: { "aria-label": "文档目录" } });
      const scroll = dialog.contentEl;
      const win = scroll.ownerDocument.defaultView;
      const narrow = () => Platform.isMobile || win.matchMedia("(max-width: 768px)").matches;
      let targets = [];
      const collapsed = new Set();
      const active = () => {
        const top = scroll.getBoundingClientRect().top + 32;
        let index = 0;
        targets.forEach(({ heading }, i) => { if (heading.getClientRects().length && heading.getBoundingClientRect().top <= top) index = i; });
        targets.forEach(({ button }, i) => { if (i === index) button.setAttribute("aria-current", "location"); else button.removeAttribute("aria-current"); });
      };
      const render = open => {
        const headings = Array.from(scroll.querySelectorAll(
          ".pwn-markdown-content :is(h1,h2,h3,h4), [data-pwn-outline-heading]"
        )).filter(heading => heading.textContent.trim() &&
          !heading.closest(".internal-embed, .pwn-detail-duplicate-title, .pwn-reader-toolbar") &&
          !Array.from(scroll.querySelectorAll("[hidden]")).some(element =>
            element.contains(heading) && !element.classList.contains("pwn-detail-scroll") && !element.classList.contains("pwn-digest-scroll")));
        toggle.hidden = headings.length < 2;
        if (toggle.hidden) open = false;
        toggle.setAttribute("aria-expanded", String(open));
        overlay.hidden = !open;
        menu.empty();
        targets = [];
        if (!open) return;
        const top = menu.createDiv({ cls: "pwn-outline-heading" });
        top.createSpan({ text: "文档目录" });
        iconButton(top, "关闭文档目录", "arrow-left", () => { render(false); (focusTarget || toggle).focus(); });
        const base = Math.min(...headings.map(heading => Number(heading.tagName[1])));
        let children = menu;
        let sectionIndex = 0;
        for (const [index, heading] of headings.entries()) {
          const level = Number(heading.tagName[1]);
          if (level === 1) children = menu;
          const row = children.createDiv({ cls: "pwn-outline-row" });
          const parent = level === 1 && headings[index + 1] && Number(headings[index + 1].tagName[1]) > 1;
          if (parent) {
            const key = heading.textContent.trim() + "#" + sectionIndex++;
            children = menu.createDiv({ cls: "pwn-outline-children" });
            const arrow = iconButton(row, "折叠子标题", "chevron-down", () => {
              if (collapsed.has(key)) collapsed.delete(key);
              else collapsed.add(key);
              updateBranch();
            });
            arrow.addClass("pwn-outline-branch");
            const updateBranch = () => {
              const open = !collapsed.has(key);
              branch.hidden = !open;
              arrow.setAttribute("aria-expanded", String(open));
              const label = open ? "折叠子标题" : "展开子标题";
              arrow.title = label;
              arrow.setAttribute("aria-label", label + "：" + heading.textContent.trim());
            };
            const branch = children;
            updateBranch();
          }
          const button = row.createEl("button", { text: heading.textContent.trim(), cls: "pwn-outline-jump", attr: { type: "button" } });
          button.style.setProperty("--pwn-outline-depth", String(Number(heading.tagName[1]) - base));
          targets.push({ heading, button });
          button.onclick = () => {
            if (narrow()) render(false);
            for (let ancestor = heading.parentElement; ancestor && ancestor !== scroll; ancestor = ancestor.parentElement) {
              if (ancestor.matches("details")) ancestor.open = true;
              if (ancestor.hidden && typeof ancestor.pwnRevealOutline === "function") ancestor.pwnRevealOutline();
            }
            const offset = heading.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
            scroll.scrollTo({ top: scroll.scrollTop + offset - 10, behavior: win.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
            heading.classList.add("pwn-outline-flash");
            win.setTimeout(() => heading.classList.remove("pwn-outline-flash"), 1200);
          };
        }
        active();
      };
      scroll.addEventListener("scroll", () => { if (!overlay.hidden) active(); }, { passive: true });
      overlay.onclick = event => { if (event.target === overlay) render(false); };
      overlay.onkeydown = event => {
        if (event.key === "Escape") { event.stopPropagation(); render(false); (focusTarget || toggle).focus(); }
      };
      const observer = new MutationObserver(mutations => {
        if (mutations.some(item => !toolbar.contains(item.target))) render(toggle.getAttribute("aria-expanded") === "true");
      });
      observer.observe(scroll, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden"] });
      render(false);
      return toggle;
    };
    const inlineDocumentTitle = (heading, persist) => {
      heading.classList.add("pwn-inline-title");
      heading.tabIndex = 0;
      heading.setAttribute("role", "button");
      heading.setAttribute("aria-description", "双击修改标题");
      heading.ondblclick = () => {
        if (heading.hidden) return;
        const input = heading.parentElement.createEl("input", { attr: { "aria-label": "修改标题" } });
        heading.after(input);
        const previous = heading.textContent;
        input.value = previous;
        heading.hidden = true;
        input.onkeydown = event => {
          if (event.isComposing) return;
          if (event.key === "Escape") input.value = previous;
          if (["Enter", "Escape"].includes(event.key)) {
            event.preventDefault(); event.stopPropagation(); input.blur();
          }
        };
        input.onblur = async () => {
          const title = cleanNoteTitle(input.value) || previous;
          input.remove();
          if (title !== previous) {
            try { await persist(title); heading.setText(title); }
            catch (error) { new Notice("保存标题失败：" + String(error.message ?? error)); }
          }
          heading.hidden = false;
        };
        input.focus();
        input.select();
      };
    };
    const renameWorkbenchItem = async (item, original, name) => {
      const { vault, fileManager, metadataCache } = this.app;
      const folder = folderItem(item);
      if (item.path !== original || vault.getAbstractFileByPath(original) !== item) throw new Error("路径已变化，请重新打开后再试");
      const daily = !folder && /^\d{4}-\d{2}-\d{2}$/.test(item.basename) &&
        item.parent.path === this.plugin.directory("capture") + "/" + item.basename.slice(0, 7);
      const target = daily ? original : (item.parent.path === "/" ? "" : item.parent.path + "/") + name + (folder ? "" : ".md");
      if (target !== original && await vault.adapter.exists(target)) throw new Error("已有同名文件或目录");
      if (target !== original && vault.getConfig?.("alwaysUpdateLinks") === false) {
        throw new Error("请先在 Obsidian「文件与链接」中开启「始终更新内部链接」");
      }
      const remap = path => typeof path === "string" &&
        (path === original || folder && path.startsWith(original + "/")) ? target + path.slice(original.length) : path;
      const linked = target === original ? [] : vault.getMarkdownFiles().filter(note => {
        const data = metadataCache.getFileCache(note)?.frontmatter;
        return data && (remap(data.workbench_project_source) !== data.workbench_project_source ||
          Array.isArray(data.workbench_references) && data.workbench_references.some(path => remap(path) !== path));
      });
      const videoKeys = folder ? videoCategoryMappings().filter(([, path]) => path === original).map(([key]) => key) : [];
      if (target !== original) await fileManager.renameFile(item, target);
      if (target !== original && videoKeys.length) {
        for (const key of videoKeys) this.plugin.directories[key] = target;
        try { await this.plugin.saveWorkbenchState(state => state); }
        catch { new Notice("分类已改名，但卡片配置未能保存"); }
      }
      const failures = [];
      if (!folder) {
        try { await fileManager.processFrontMatter(item, data => { data.title = name; }); }
        catch { failures.push(item.path); }
      }
      for (const note of linked) {
        try {
          await fileManager.processFrontMatter(note, data => {
            if (typeof data.workbench_project_source === "string") data.workbench_project_source = remap(data.workbench_project_source);
            if (Array.isArray(data.workbench_references)) data.workbench_references = data.workbench_references.map(remap);
          });
        } catch { failures.push(note.path); }
      }
      if (categoryPath && remap(categoryPath) !== categoryPath) categoryPath = remap(categoryPath);
      if (categoryChild && remap(categoryChild) !== categoryChild) categoryChild = remap(categoryChild);
      schedule();
      if (failures.length) new Notice("已改名，以下文件的属性未能更新：" + failures.join("、"), 8000);
    };

    const renameDocumentTitle = (file, title) => renameWorkbenchItem(file, file.path, cleanNoteTitle(title) || file.basename);
    const promptRename = (item, title, ready, finished) => {
      const original = item.path;
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal");
      dialog.setTitle("重命名");
      const form = dialog.contentEl.createEl("form");
      const input = form.createEl("input", { type: "text", value: title, attr: { "aria-label": "新名称", required: "" } });
      const hint = form.createEl("p", { text: "将更新名称和库内引用路径。", attr: { role: "status" } });
      const save = form.createEl("button", { text: "重命名", cls: "mod-cta", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const name = input.value.trim();
        if (!name || name !== cleanNoteTitle(name) || name === "." || name === "..") {
          hint.setText("请输入有效的文件或目录名称");
          return;
        }
        save.disabled = input.disabled = true;
        try {
          await ready?.();
          await renameWorkbenchItem(item, original, name);
          dialog.close();
          finished?.();
        } catch (error) {
          hint.setText("重命名失败：" + String(error.message ?? error));
          save.disabled = input.disabled = false;
          input.focus();
        }
      };
      dialog.open();
      input.focus();
      input.select();
    };


    const parameterEntryLabel = (table, index) => {
      const row = table.rows[index];
      const nameColumn = table.headers.findIndex(header => /^(?:参数|项目|材料|木料|工序|工艺|规格)$/.test(parameterColumn(header)));
      const title = comparableParameterText(row[nameColumn] || row.find(Boolean) || "参数");
      return "第 " + (index + 1) + " 条 · " + [...title].slice(0, 45).join("");
    };

    const openParameterRowEditor = (file, snapshot, table, index, rerender) => {
      const range = table.records[index];
      if (!range) return;
      const values = table.rows[index].slice();
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-parameter-editor", "pwn-parameter-row-editor");
      modal.setTitle("编辑 · " + parameterEntryLabel(table, index));
      if (table.section) modal.contentEl.createEl("p", { cls: "pwn-parameter-edit-context", text: table.section });
      const form = modal.contentEl.createEl("form");
      const fields = values.map(parameterFieldText);
      const inputs = table.headers.map((header, column) => {
        if (!header) return null;
        const label = form.createEl("label", { text: header });
        const value = fields[column];
        if (value.complex) {
          label.createEl("small", { text: "含链接或混合格式，请从原文修改。" });
          return null;
        }
        const multiline = /结果|备注|效果/.test(header) || value.text.length > 60;
        const field = label.createEl(multiline ? "textarea" : "input", { attr: multiline ? { rows: "2" } : { type: "text" } });
        field.value = value.text;
        return field;
      });
      const status = form.createEl("p", { attr: { role: "status" } });
      const save = form.createEl("button", { text: "保存", cls: "mod-cta", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const next = values.map((value, i) => {
          const input = inputs[i];
          if (!input || input.value === fields[i].text) return value;
          const text = input.value.trim();
          return text ? fields[i].wrap + text + fields[i].wrap : "";
        });
        if (next.every((value, i) => value === values[i])) { modal.close(); return; }
        if (!next.some(Boolean)) { status.setText("请至少保留一个参数值。"); return; }
        const newline = snapshot.includes("\r\n") ? "\r\n" : "\n";
        const replacement = table.format === "list"
          ? next.flatMap((value, i) => value ? ["- " + table.headers[i] + "：" + value.replace(/\r?\n/g, "<br>")] : []).join(newline)
          : parameterRow(next);
        save.disabled = form.inert = true;
        try {
          const result = await this.app.vault.process(availableFile(file), current => {
            if (current !== snapshot) throw new Error("笔记已更新，请重新打开详情后再编辑。");
            return current.slice(0, range.start) + replacement + current.slice(range.end);
          });
          modal.close();
          await rerender(result);
          schedule();
          new Notice("已更新此条参数");
        } catch (error) {
          status.setText(String(error.message ?? error));
        } finally { save.disabled = form.inert = false; }
      };
      if (table.format !== "list") {
        const actions = form.createDiv({ cls: "pwn-actions" });
        const writeRow = async duplicate => {
          const eol = snapshot.includes("\r\n") ? "\r\n" : "\n";
          const next = await this.app.vault.process(availableFile(file), current => {
            if (current !== snapshot) throw new Error("笔记已更新，请重新打开详情后再编辑");
            if (duplicate) return current.slice(0, range.end) + eol + current.slice(range.start, range.end) + current.slice(range.end);
            const after = current.slice(range.end);
            return current.slice(0, range.start) + after.replace(/^\r?\n/, "");
          });
          modal.close();
          schedule();
          await rerender(next);
        };
        actions.createEl("button", { text: "复制为新行", attr: { type: "button" } }).onclick = async event => {
          const button = event.currentTarget;
          button.disabled = true;
          try { await writeRow(true); }
          catch (error) { status.setText(String(error.message ?? error)); }
          finally { button.disabled = false; }
        };
        actions.createEl("button", { text: "删除此行", attr: { type: "button" } }).onclick =
          () => confirmRemoval("删除此行参数？", "仅移除此行，原表格及其他记录保留。", () => writeRow(false));
      }
      modal.open();
      inputs.find(Boolean)?.focus();
    };

    const openParameterCreator = (folder, preset, appendTo) => {
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-parameter-editor");
      modal.setTitle(appendTo?.insert ? "插入表格" : appendTo ? "添加表格" : "新建参数速查表");
      const form = modal.contentEl.createEl("form");
      const name = form.createEl("label", { text: appendTo ? "表格名称" : "笔记名称" }).createEl("input", { type: "text", attr: appendTo?.insert ? { placeholder: "可选" } : { required: "" } });
      const template = form.createEl("label", { text: "创建方式" }).createEl("select");
      const templates = [
        ["laser", "激光参数表", ["材料", "速度", "功率", "遍数", "实测结果"]],
        ["cnc", "CNC 参数表", ["工序", "刀具", "转速 rpm", "进给 mm/min", "单层切深 mm", "走刀方式", "实际效果", "测试日期"]],
        ["equipment", "设备／规格档案", ["项目", "参数"]],
        ["material", "材料档案", ["材料", "规格", "用途", "备注"]],
        ["custom", "自定义字段", []],
        ["paste", "粘贴 Markdown 表格创建", []],
      ];
      for (const [value, label] of templates) template.createEl("option", { value, text: label });
      if (templates.some(([key]) => key === preset)) template.value = preset;
      const inputLabel = form.createEl("label");
      const labelText = inputLabel.createSpan();
      const input = inputLabel.createEl("textarea", { attr: { rows: "6" } });
      const status = form.createEl("p", { attr: { role: "status" } });
      const save = form.createEl("button", { text: appendTo?.insert ? "插入草稿" : "创建", cls: "mod-cta", attr: { type: "submit" } });
      let groups;
      const preview = () => {
        try {
          const preset = templates.find(([value]) => value === template.value);
          const headers = preset[2].length ? preset[2] : input.value.split(/[，,\r\n]/).map(value => value.trim()).filter(Boolean);
          groups = template.value === "paste"
            ? parameterTables(input.value.trim().replace(/^\x60{3,}(?:markdown|md)?[ \t]*\r?\n([\s\S]*)\r?\n\x60{3,}[ \t]*$/i, "$1"))
            : [{ section: "", headers, rows: [] }];
          if (groups.some(group => group.malformed)) throw new Error("有数据行的列数与表头不一致，请核对粘贴内容。");
          if (!groups.length || groups.some(group => group.headers.length < 2 || group.headers.some(header => !header.trim()) ||
            new Set(group.headers.map(parameterColumn)).size !== group.headers.length)) throw new Error("需要至少两个字段名，每张表的列名须非空且互不重复。");
          status.setText(groups.map(group => (group.section ? group.section + " · " : "") + group.rows.length + " 条 · " + group.headers.join("、") +
            (group.skippedHeaders ? " · 跳过 " + group.skippedHeaders + " 个重复表头" : "")).join("\n"));
        } catch (error) {
          groups = undefined;
          status.setText(error.message ?? String(error));
        }
        save.disabled = !groups;
      };
      const choose = () => {
        const showInput = ["custom", "paste"].includes(template.value);
        inputLabel.hidden = !showInput;
        labelText.setText(template.value === "paste" ? "粘贴 Markdown 表格" : "字段名称（逗号或换行分隔）");
        preview();
      };
      template.onchange = choose;
      input.oninput = preview;
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const title = cleanNoteTitle(name.value);
        if ((!title && !appendTo?.insert) || !groups) return;
        save.disabled = name.disabled = template.disabled = input.disabled = true;
        try {
          const { vault } = this.app;
          const content = groups.map((group, index) => {
            const section = group.section || (appendTo
              ? title && title + (groups.length > 1 ? " " + (index + 1) : "") : "表格 " + (index + 1));
            return (section ? "## " + section + "\n\n" : "") + parameterMarkdown(group.headers, group.rows);
          }).join("\n\n");
          if (appendTo?.insert) {
            modal.close();
            appendTo.insert(content);
          } else if (appendTo) {
            const next = await vault.process(availableFile(appendTo.file), current => {
              if (current !== appendTo.snapshot) throw new Error("笔记已更新，请重新打开后再添加表格");
              const eol = current.includes("\r\n") ? "\r\n" : "\n";
              const separator = current.endsWith(eol + eol) ? "" : current.endsWith(eol) ? eol : current ? eol + eol : "";
              return current + separator + content.replace(/\n/g, eol) + eol;
            });
            modal.close();
            schedule();
            await appendTo.rerender(next);
          } else {
            await ensureFolder(vault, folder);
            const path = namedNotePath(vault, folder, title);
            const file = await vault.create(path, "---\n" + stringifyYaml({ workbench_type: "parameter", title,
              created: new Date().toISOString() }).trimEnd() + "\n---\n\n" + content + "\n");
            modal.close();
            schedule();
            await showPlainCraft(file, title);
          }
        } catch (error) {
          status.setText("创建失败：" + String(error.message ?? error));
        } finally { save.disabled = name.disabled = template.disabled = input.disabled = false; }
      };
      choose();
      modal.open();
      name.focus();
    };

    const openParameterStructure = (file, snapshot, tables, rerender, selected = 0) => {
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-parameter-editor");
      modal.setTitle("编辑表格");
      const form = modal.contentEl.createEl("form");
      const picker = form.createEl("label", { text: "表格" }).createEl("select");
      tables.forEach((table, index) => picker.createEl("option", { value: String(index),
        text: (table.section || "未命名表格") + " · 第 " + (index + 1) + " 张" }));
      picker.value = String(selected);
      const name = form.createEl("label", { text: "表名" }).createEl("input", { attr: { type: "text" } });
      const columns = form.createDiv();
      const addColumn = form.createEl("button", { text: "＋ 加列", attr: { type: "button" } });
      const status = form.createEl("p", { attr: { role: "status" } });
      const save = createSaveIcon(form.createDiv({ cls: "pwn-actions" }), "submit");
      const appendColumn = (value = "", column = -1) => {
        const row = columns.createDiv({ cls: "pwn-parameter-column-editor-row" });
        const input = row.createEl("input", { value, attr: { type: "text", required: "", "aria-label": "列名" } });
        input.dataset.column = String(column);
        iconButton(row, "上移列", "arrow-up", () => row.previousElementSibling?.before(row));
        iconButton(row, "下移列", "arrow-down", () => row.nextElementSibling?.after(row));
        iconButton(row, "移除列", "trash-2", () => {
          if (columns.childElementCount <= 2) { status.setText("至少保留两列"); return; }
          if (column < 0) row.remove();
          else confirmRemoval("移除这一列？", "保存后会移除这一列及其所有值。", () => row.remove());
        });
        return input;
      };
      const render = () => {
        const current = tables[Number(picker.value)];
        name.value = current.section;
        columns.empty();
        current.headers.forEach(appendColumn);
        status.empty();
      };
      picker.onchange = render;
      addColumn.onclick = () => appendColumn().focus();
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const table = tables[Number(picker.value)];
        const title = name.value.trim();
        const inputs = [...columns.querySelectorAll("input")];
        const headers = inputs.map(input => input.value.trim());
        const order = inputs.map(input => Number(input.dataset.column));
        if ((!title && table.section) || headers.some(value => !parameterColumn(value)) ||
          new Set(headers.map(parameterColumn)).size !== headers.length) {
          status.setText("已有表名须保留，列名须非空且互不重复");
          return;
        }
        save.disabled = form.inert = true;
        try {
          const next = await this.app.vault.process(availableFile(file), current => {
            if (current !== snapshot) throw new Error("笔记已更新，请重新打开后再编辑");
            return editParameterTableStructure(current, table, title, headers, order);
          });
          modal.close();
          schedule();
          await rerender(next);
        } catch (error) { status.setText("保存失败：" + String(error.message ?? error)); }
        finally { save.disabled = form.inert = false; }
      };
      render();
      modal.open();
      name.focus();
    };

    const openParameterImport = async (file, rerender, mode) => {
      const { vault } = this.app;
      const snapshot = await vault.read(file);
      const tables = [...parameterTables(snapshot).filter(table => !table.malformed), ...parameterListTables(snapshot)];
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-parameter-editor");
      modal.setTitle("新增 / 导入参数");
      const form = modal.contentEl.createEl("form");
      const tabs = form.createDiv({ cls: "pwn-laser-filter-row" });
      const single = tabs.createEl("button", { text: "单条录入", attr: { type: "button" } });
      const bulk = tabs.createEl("button", { text: "批量粘贴导入", attr: { type: "button" } });
      const fields = form.createDiv();
      const status = form.createEl("p", { attr: { role: "status" } });
      const save = form.createEl("button", { text: "确认写入", cls: "mod-cta", attr: { type: "submit" } });
      const titleOf = (table, index) => (table.section || "未分组") + " · 表 " + (index + 1) + "（" + table.headers.filter(Boolean).join("、") + "）";
      let prepare;
      const preview = () => {
        try {
          const { batches, additions, count, summary } = prepare();
          status.setText(count ? count + " 条待写入\n" + summary : "填写或粘贴参数，核对后可提交。");
          save.disabled = !count;
          return { batches, additions, count };
        } catch (error) {
          status.setText(error.message ?? String(error));
          save.disabled = true;
        }
      };
      const switchTab = mode => {
        fields.empty();
        single.setAttribute("aria-pressed", String(mode === "single"));
        bulk.setAttribute("aria-pressed", String(mode === "bulk"));
        if (mode === "single") {
          if (!tables.length) {
            prepare = () => { throw new Error("这篇笔记没有可追加的表格，请用批量导入建立新分组。"); };
            preview();
            return;
          }
          const target = fields.createEl("label", { text: "目标表格" }).createEl("select");
          tables.forEach((table, i) => target.createEl("option", { value: String(i), text: titleOf(table, i) }));
          const entries = fields.createDiv({ cls: "pwn-parameter-form-fields" });
          const render = () => {
            entries.empty();
            const table = tables[Number(target.value)];
            const inputs = table.headers.map((header, index) => {
              if (!header) return undefined;
              const label = entries.createEl("label", { text: header });
              const input = label.createEl("input", { type: "text" });
              const values = /材料|木料|工艺|工序|规格/.test(header) ? [...new Set(table.rows.map(row => row[index]).filter(Boolean))] : [];
              if (values.length) {
                const options = label.createEl("select", { attr: { "aria-label": "已有" + header } });
                options.createEl("option", { value: "", text: "选已有值或直接输入" });
                for (const value of values) options.createEl("option", { value, text: value });
                options.onchange = () => { if (options.value) input.value = options.value; preview(); };
              }
              input.oninput = preview;
              return input;
            });
            prepare = () => {
              const row = inputs.map(input => input?.value.trim() || "");
              return { batches: new Map([[table.end, [row]]]), additions: [], count: Number(row.some(Boolean)),
                summary: titleOf(table, Number(target.value)) };
            };
            preview();
          };
          target.onchange = render;
          render();
        } else {
          const input = fields.createEl("textarea", { attr: { rows: "7", "aria-label": "粘贴参数", placeholder: "粘贴 Markdown 表格，或带标题的「- 字段：值」列表" } });
          const choices = fields.createDiv({ cls: "pwn-parameter-form-fields" });
          const read = () => {
            choices.empty();
            try {
              const groups = input.value.trim() ? parameterPastedGroups(input.value) : [];
              const targets = groups.map((group, i) => {
                const block = choices.createDiv();
                const select = block.createEl("label", { text: (group.section || "粘贴分组 " + (i + 1)) + " · " + group.rows.length + " 条" }).createEl("select");
                select.createEl("option", { value: "", text: "选择追加位置" });
                tables.forEach((table, index) => select.createEl("option", { value: String(index), text: titleOf(table, index) }));
                select.createEl("option", { value: "new", text: "新增分组表格" });
                const title = block.createEl("input", { type: "text", value: group.section, attr: { placeholder: "新分组名称", "aria-label": "新分组名称" } });
                const matches = tables.flatMap((table, index) => {
                  if (!group.section || parameterColumn(group.section) !== parameterColumn(table.section)) return [];
                  try { alignParameterRows(group, table); return [index]; } catch { return []; }
                });
                if (matches.length === 1) select.value = String(matches[0]);
                title.hidden = select.value !== "new";
                select.onchange = () => { title.hidden = select.value !== "new"; preview(); };
                title.oninput = preview;
                return { group, select, title };
              });
              prepare = () => {
                const batches = new Map(), additions = [], details = [];
                let count = 0;
                for (const { group, select, title } of targets) {
                  if (!select.value) throw new Error("请选择每组记录的追加位置。");
                  count += group.rows.length;
                  if (group.skippedHeaders) details.push("跳过 " + group.skippedHeaders + " 个重复表头");
                  if (select.value === "new") {
                    const section = title.value.trim();
                    if (!section || group.headers.length < 2 || group.headers.some(header => !header.trim()) ||
                      new Set(group.headers.map(parameterColumn)).size !== group.headers.length) {
                      throw new Error("新分组需要名称和至少两个不重复的字段。");
                    }
                    additions.push("## " + section + "\n\n" + parameterMarkdown(group.headers, group.rows));
                    details.push(section + " · 新分组 · " + group.headers.join("、"));
                    continue;
                  }
                  const table = tables[Number(select.value)];
                  const rows = alignParameterRows(group, table);
                  batches.set(table.end, [...(batches.get(table.end) || []), ...rows]);
                  const pastedFields = new Set(group.headers.map(parameterColumn));
                  const blank = table.headers.filter(header => header && !pastedFields.has(parameterColumn(header)));
                  details.push(titleOf(table, Number(select.value)) + " · 匹配 " + group.headers.filter(Boolean).join("、") +
                    (blank.length ? " · 留空 " + blank.join("、") : ""));
                }
                return { batches, additions, count, summary: details.join("\n") };
              };
              preview();
            } catch (error) {
              prepare = () => { throw error; };
              preview();
            }
          };
          input.oninput = read;
          read();
        }
      };
      single.onclick = () => switchTab("single");
      bulk.onclick = () => switchTab("bulk");
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const plan = preview();
        if (!plan?.count) return;
        save.disabled = form.inert = true;
        try {
          const next = await vault.process(availableFile(file), current => {
            if (current !== snapshot) throw new Error("笔记已更新，请关闭窗口重新导入。");
            const appended = parameterAppend(current, plan.batches, tables);
            const eol = current.includes("\r\n") ? "\r\n" : "\n";
            if (!plan.additions.length) return appended;
            const separator = appended.endsWith(eol + eol) ? "" : appended.endsWith(eol) ? eol : eol + eol;
            return appended + separator + plan.additions.join("\n\n").replace(/\n/g, eol) + eol;
          });
          modal.close();
          await rerender(next);
          schedule();
          new Notice("已写入 " + plan.count + " 条参数");
        } catch (error) {
          status.setText("写入失败：" + String(error.message ?? error));
        } finally { save.disabled = form.inert = false; }
      };
      const initialMode = mode || (tables.length ? "single" : "bulk");
      switchTab(initialMode);
      modal.open();
      if (initialMode === "bulk") fields.querySelector("textarea")?.focus();
    };

    const showPlainCraft = async (file, fallback, source, profile) => {
      const markdown = source ?? await this.app.vault.read(file);
      const parts = splitReference(markdown);
      const isCapture = inside(file.path, this.plugin.directory("capture"));
      const title = String(parseYaml(parts.yaml)?.title || (isCapture ? file.basename : fallback) || file.basename);
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal", "pwn-plain-craft");
      if (isCapture) {
        dialog.modalEl.addClass("pwn-capture-detail");
        dialog.containerEl?.classList.add("pwn-capture-detail-container");
      }
      const component = this.addChild(new Component());
      dialog.onClose = () => this.removeChild(component);
      dialog.setTitle(title);
      dialog.titleEl.hidden = true;
      const head = dialog.contentEl.createDiv({ cls: "pwn-detail-inline-heading pwn-video-heading" });
      const titleHeading = head.createEl("h2", { text: title });
      const renameInPlace = next => file.parent?.path === this.plugin.directory("capture").concat("/", file.basename.slice(0, 7))
        ? this.app.fileManager.processFrontMatter(file, data => { data.title = next; })
        : renameDocumentTitle(file, next);
      inlineDocumentTitle(titleHeading, renameInPlace);
      const body = dialog.contentEl.createDiv({ cls: "pwn-plain-craft-body" });
      if (file.basename === "小叶紫檀银丝镶嵌参数") body.classList.add("pwn-parameter-silver-comparison");
      const parameterMode = !isCapture && (profile || parameterProfile(file, markdown));
      if (parameterMode) {
        const editTitle = titleHeading.ondblclick;
        titleHeading.ondblclick = null;
        titleHeading.onclick = editTitle;
        titleHeading.setAttribute("aria-description", "点击修改笔记标题");
        titleHeading.onkeydown = event => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); titleHeading.click(); }
        };
      }
      const parameterFilters = new Map();
      let revision = 0;
      const renderBody = async snapshot => {
        const id = ++revision;
        const parsed = splitReference(snapshot);
        const records = [...projectTimeline(parsed.body, timelineFallback(file, parsed.yaml))].sort((a, b) => a.start - b.start);
        body.empty();
        let offset = 0, timeline;
        const drawFreeText = async raw => {
          const text = isCapture ? raw.replace(/^##[ \t]+记录时间轴[ \t]*\r?$/gm, "") : raw;
          const emptyStamp = /^#{1,6}[ \t]+(\d{4}-\d{2}-\d{2})[ T]\d{2}:\d{2}$/.exec(text.trim());
          if (isCapture && emptyStamp?.[1] === file.basename) return;
          if (text.trim()) await renderWorkbenchMarkdown(this.app, text, body.createDiv(), file.path, component);
        };
        for (const record of records) {
          if (id !== revision) return;
          const text = parsed.body.slice(offset, record.start);
          if (text.trim()) {
            await drawFreeText(text);
            if (body.lastElementChild !== timeline) timeline = undefined;
          }
          offset = record.end;
          if (id !== revision) return;
          if (isCapture && isCapturePlaceholder(record)) continue;
          if (isCapture && !timeline) {
            timeline = body.createDiv({ cls: "pwn-capture-detail-timeline" });
            timeline.createEl("h3", { cls: "pwn-capture-detail-section-title", text: "记录时间轴" });
          }
          const label = isCapture && /^\d{4}-\d{2}-\d{2}$/.test(title) && record.timeLabel?.startsWith(title + " ")
            ? record.timeLabel.slice(title.length + 1) : record.timeLabel;
          const { step, content } = createTimelineItem(timeline || body, label);
          bindTimelineActions(step, file, snapshot, snapshot.length - parsed.body.length, record, renderBody);
          const captureContent = isCapture ? captureRecordContent(record.body) : null;
          if (captureContent) {
            const header = step.querySelector(".pwn-timeline-item-header");
            renderCaptureConditions(header, captureContent);
            addDiaryMark(iconButton, header, this.app, file, snapshot, snapshot.length - parsed.body.length, record, renderBody);
          }
          await renderWorkbenchMarkdown(this.app, captureContent?.body ?? record.body, content, file.path, component);
        }
        if (id !== revision) return;
        await drawFreeText(parsed.body.slice(offset));
        if (parameterMode && id === revision) {
          const tables = parameterTables(snapshot).filter(table => !table.malformed);
          const sources = [...tables, ...parameterListTables(snapshot)];
          const toolRow = renderParameterGroups(body, parameterFilters, sources, (table, index) =>
            openParameterRowEditor(file, snapshot, table, index, renderBody), parameterMode === "equipment");
          const actions = toolRow ?? body.createDiv({ cls: "pwn-parameter-actions" });
          if (!toolRow) body.prepend(actions);
          const add = actions.createEl("button", { text: "＋ 录入", cls: "pwn-control pwn-filter-pill pwn-parameter-add", attr: { type: "button", title: "新增 / 导入参数", "aria-label": "新增 / 导入参数" } });
          add.onclick = () => void openParameterImport(file, renderBody).catch(error => new Notice("无法打开参数录入：" + String(error.message ?? error)));
          iconButton(actions, "粘贴识别参数", "clipboard-paste", () => {
            void openParameterImport(file, renderBody, "bulk").catch(error => new Notice("无法打开粘贴导入：" + String(error.message ?? error)));
          }).addClass("pwn-paste-trigger");
          const structure = index => openParameterStructure(file, snapshot, tables, renderBody, index);
          const tableTools = iconButton(actions, "管理表格", "ellipsis", () => {
            const options = [
              { value: "add", text: "添加表格", icon: "plus" },
              ...(tables.length ? [
                { value: "structure", text: "编辑表名和列", icon: "table" },
                { value: "copy-markdown", text: "复制 Markdown 表格", icon: "copy" },
              ] : []),
            ];
            choiceMenu(tableTools, "管理表格", options, value => {
              if (value === "structure") return structure(0);
              if (value === "copy-markdown") return navigator.clipboard.writeText(tables.map(table =>
                (table.section ? "## " + table.section + "\n\n" : "") + snapshot.slice(table.start, table.end)
              ).join("\n\n")).then(() => new Notice("已复制 Markdown 表格"));
              return openParameterCreator(file.parent?.path, undefined, { file, snapshot, rerender: renderBody });
            });
          });
          for (const heading of body.querySelectorAll("h2, h3, h4")) {
            if (heading.closest(".internal-embed, blockquote, .callout") || heading.querySelector("a, button, input")) continue;
            const indexes = tables.map((table, index) => table.section === heading.textContent.trim() ? index : -1).filter(index => index >= 0);
            if (indexes.length !== 1 || [...body.querySelectorAll("h2, h3, h4")].filter(node => node.textContent.trim() === heading.textContent.trim()).length !== 1) continue;
            const label = heading.textContent.trim();
            const trigger = heading.createEl("button", { cls: "pwn-link", attr: { type: "button", title: "编辑表名和列", "aria-label": "编辑表格 " + label } });
            while (heading.firstChild !== trigger) trigger.append(heading.firstChild);
            trigger.onclick = () => structure(indexes[0]);
          }
        }
        if (isCapture && !body.childElementCount) body.createEl("p", { cls: "pwn-empty", text: "这一天还没有记录" });
      };
      const ordinary = !isCapture && !parameterMode && (inside(file.path, "手工项目") ||
        inside(file.path, "生活资料") && !inside(file.path, this.plugin.directory("reading")));
      if (ordinary) {
        const append = timelineAppend(this.app, dialog.contentEl, file, file);
        const images = noteImages(append.body, append.tools);
        const save = createSaveIcon(append.tools, "button", "保存补记");
        save.onclick = async () => {
          const text = append.body.value.trim();
          if (save.disabled || (!text && !images.images.length)) return;
          append.refreshDate();
          if (!append.date.value || !append.date.reportValidity()) return;
          save.disabled = true;
          try {
            const target = availableFile(file);
            const next = await this.store.withAttachments(target.path, images.images, links =>
              this.app.vault.process(target, current => appendTimeline(current, append.date.value, [text, ...links].filter(Boolean).join("\n\n"))));
            append.body.value = "";
            images.clear();
            append.resetDate();
            append.draft.clear();
            await renderBody(next);
            schedule();
          } catch (error) { new Notice("补记失败：" + String(error.message ?? error)); }
          finally { save.disabled = false; }
        };
      }
      detailFooter(dialog, file, title, undefined, undefined, { body, render: renderBody, afterTags: renderBody, parameters: Boolean(parameterMode),
      });
      dialog.open();
      await renderBody(markdown);
    };
    const kindForPath = path => inside(path, bgmFolder()) ? "bgm" : inside(path, this.plugin.directory("video")) ? "video"
      : inside(path, this.plugin.directory("reading")) ? "reading"
      : this.plugin.isConfig(path) ? "config" : inside(path, "生活资料") ? "life"
      : inside(path, this.plugin.directory("projects")) ? "project"
      : inside(path, this.plugin.directory("resources")) ? "reference" : "technique";
    const filesIn = path => this.app.vault.getMarkdownFiles().filter(file =>
      (inside(file.path, path) || path === LIFE_SKILLS && inside(file.path, LEGACY_HOME_MAINTENANCE)) &&
      (path !== videoFolder() || !inside(file.path, bgmFolder())));
    const titleFor = file => {
      const title = taggedNoteTitle(file, this.app.metadataCache.getFileCache(file)?.frontmatter);
      return kindForPath(file.path) === "reading" ? this.plugin.readingDisplay[file.path]?.title || compactBookTitle(title) : title;
    };
    const createFolderNote = folder => {
      if (isHandsOn(folder.path)) { quickNote("video", folder.path); return; }
      if (inside(folder.path, "手工项目")) { quickNote("plain", folder.path); return; }
      const kind = kindForPath(folder.path);
      if (kind === "bgm") editBgm(folder.path);
      else if (kind === "project") startProject(undefined, "", undefined, folder.path);
      else quickNote(kind === "reading" ? "life" : kind, folder.path);
    };
    const craftOrder = (scope, values, key) => {
      const ranks = new Map((this.plugin.craftOrder[scope] || []).map((path, index) => [path, index]));
      const unranked = scope.startsWith("files:") ? ranks.size : -1;
      return [...values].sort((a, b) => (ranks.get(key(a)) ?? unranked) - (ranks.get(key(b)) ?? unranked));
    };
    const documentSortDate = item => {
      const data = this.app.metadataCache.getFileCache(item.file)?.frontmatter;
      const filenameDate = /^\d{4}-\d{2}-\d{2}(?!\d)/.exec(item.file.basename)?.[0];
      for (const candidate of [data?.updated ?? item.updated, data?.created ?? item.created, filenameDate]) {
        if (typeof candidate !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(candidate)) continue;
        const value = candidate.replace(" ", "T");
        // Older notes store local timestamps. Use the same reference zone on both devices.
        const time = Date.parse(value.includes("T") && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value + "Z" : value);
        if (Number.isFinite(time)) return time;
      }
      return Number.NEGATIVE_INFINITY;
    };
    const compareDocumentDates = (a, b) => {
      const dateOrder = documentSortDate(b) - documentSortDate(a);
      return dateOrder || (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0);
    };
    const orderDocuments = items => pinnedFirst([...items].sort(compareDocumentDates), item => item.file.path);
    const orderVideoDocuments = (items, view = videoView) => {
      if (view.establishedOrder) return [...items].sort((a, b) =>
        compareVideoEstablishedDates(a, b, view.establishedOrder) || compareDocumentDates(a, b));
      if (!view.states.length) return orderDocuments(items);
      const ranks = new Map(view.states.map((state, index) => [state, index]));
      return [...items].sort((a, b) =>
        (ranks.get(a.state) ?? ranks.size) - (ranks.get(b.state) ?? ranks.size) || compareDocumentDates(a, b));
    };
    const sortedCard = items => orderDocuments(items);
    const sortedFolderFiles = (folder, files, videoEntries) => {
      const items = files.map(file => videoEntries?.get(file.path) || { file, title: titleFor(file) });
      if (!inside(folder.path, "手工项目")) return (cardSortMode(folder.path) === "oldest" ? pinnedFirst(items.sort((a, b) => compareDocumentDates(b, a)), item => item.file.path) : orderDocuments(items)).map(item => item.file);
      const mode = cardSortMode(folder.path);
      const status = new Map();
      if (mode === "status" || mode === "idea") {
        for (const file of files) {
          const value = this.app.metadataCache.getFileCache(file)?.frontmatter?.status;
          if (typeof value === "string" && value.trim()) status.set(file, isHandsOn(folder.path) ? handsOnState(value) : value.trim());
        }
      }
      const priority = mode === "idea" ? ["点子", ...handsOnPriority.filter(state => state !== "点子")] : handsOnPriority;
      const states = [...new Set(status.values())].sort((a, b) =>
        (priority.includes(a) ? priority.indexOf(a) : priority.length) -
        (priority.includes(b) ? priority.indexOf(b) : priority.length) || a.localeCompare(b, "zh-CN"));
      const ranks = new Map(states.map((state, index) => [state, index]));
      items.sort((a, b) =>
        (ranks.get(status.get(a.file)) ?? ranks.size) - (ranks.get(status.get(b.file)) ?? ranks.size)
        || (mode === "oldest" ? compareDocumentDates(b, a) : compareDocumentDates(a, b)));
      return pinnedFirst(items.map(item => item.file), file => file.path);
    };
    const folderCardHeader = (card, folder, total, redraw) => {
      const { header, count } = categoryCardHeader(card, libraryLabel(folder.name),
        () => openCategory(folder.path), () => folder.path === costRoot ? openCostCalculator() : createFolderNote(folder));
      count.setText(total + " 篇");
      if (folder.path === LIFE_SKILLS) {
        const create = header.querySelector(".pwn-folder-create");
        const options = [
          { value: "note", text: "新建笔记", icon: "file-plus" },
          { value: "maintenance", text: "记录家庭维护", icon: "wrench" },
        ];
        create.title = "新建生活技能记录";
        create.setAttribute("aria-label", create.title);
        create.setAttribute("aria-haspopup", "menu");
        create.onclick = () => choiceMenu(create, "新建生活技能记录", options,
          value => value === "maintenance" ? openHomeMaintenance() : createFolderNote(folder));
      }
      const preset = folder.path === "手工项目/CNC" ? "cnc"
        : folder.path === "手工项目/激光雕刻机" ? "laser" : "";
      if (preset) {
        const create = header.querySelector(".pwn-folder-create");
        create.setAttribute("aria-label", "录入或新建");
        create.setAttribute("aria-haspopup", "menu");
        create.setAttribute("title", "录入或新建");
        create.onclick = () => {
          const actions = [
            { value: "create-table", text: "新建参数表", icon: "table",
              run: () => openParameterCreator(folder.path, preset) },
            { value: "create-note", text: "新建普通笔记", icon: "file-text", run: () => createFolderNote(folder) },
          ];
          choiceMenu(create, "录入或新建", actions, key => actions.find(action => action.value === key).run());
        };
      }
      bindFolderCardMenu(header, folder);
    };
    const setCardHidden = async (path, hidden) => {
      await this.plugin.saveWorkbenchState(state => ({
        ...state,
        hiddenCards: hidden ? [...new Set([...state.hiddenCards, path])]
          : state.hiddenCards.filter(value => value !== path),
      }));
      schedule();
    };
    const createBoardCard = root => {
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-compact-field-dialog");
      modal.setTitle("添加卡片 · " + root);
      const form = modal.contentEl.createEl("form");
      const input = form.createEl("label", { text: "卡片名称" }).createEl("input", {
        attr: { type: "text", required: "", maxlength: "100" },
      });
      const actions = form.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => modal.close();
      const save = actions.createEl("button", { text: "添加", cls: "mod-cta", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const name = cleanNoteTitle(input.value);
        if (!name || name !== input.value.trim() || name.startsWith(".")) {
          new Notice("请输入有效的卡片名称");
          return;
        }
        save.disabled = true;
        try {
          const { vault } = this.app;
          if (!folderItem(vault.getAbstractFileByPath(root))) throw new Error("找不到板块目录");
          const path = root + "/" + name;
          if (await vault.adapter.exists(path)) throw new Error("已经有同名文件或卡片");
          await vault.createFolder(path);
          if (root === videoFolder()) {
            const key = "video-card:" + name;
            const configured = this.plugin.directories[key];
            const newKey = configured && configured !== path ? "video-card:" + path : key;
            this.plugin.directories[newKey] = path;
            await this.plugin.saveWorkbenchState(state => state);
          }
          if (this.plugin.hiddenCards.includes(path)) await setCardHidden(path, false);
          modal.close();
          schedule();
        } catch (error) { new Notice("添加卡片失败：" + String(error.message ?? error)); }
        finally { save.disabled = false; }
      };
      modal.open();
      input.focus();
    };
    const bindFolderCardMenu = (header, folder) => {
      if (!folderItem(folder) || folder.path === bgmFolder() || folder.path === handsOnRoot ||
        folder.path === "手工项目" || folder.path === "生活资料") return;
      const trigger = header.querySelector(".pwn-category-title");
      let hold, origin, suppressUntil = 0;
      const cancel = () => clearTimeout(hold);
      const open = (event, heldRow) => {
        const sort = inside(folder.path, "手工项目");
        const path = folder.path;
        const videoKeys = videoCategoryMappings().filter(([, value]) => value === path).map(([key]) => key);
        const canManage = videoKeys.length || ["手工项目", "生活资料"].includes(folder.parent?.path);
        const deleteEmpty = () => confirmRemoval("删除空卡片？", "将把空目录「" + folder.name + "」移到回收站。", async () => {
          const { vault, fileManager } = this.app;
          if (vault.getAbstractFileByPath(path) !== folder || folder.path !== path || folder.children.length) {
            throw new Error("卡片已变化或包含内容");
          }
          const entries = await vault.adapter.list(path);
          if (entries.files.length || entries.folders.length || folder.children.length || folder.path !== path) {
            throw new Error("卡片包含文件或子目录");
          }
          const previous = videoKeys.map(key => [key, this.plugin.directories[key]]);
          for (const key of videoKeys) this.plugin.directories[key] = null;
          try { await fileManager.trashFile(folder); }
          catch (error) {
            for (const [key, value] of previous) {
              if (value === undefined) delete this.plugin.directories[key];
              else this.plugin.directories[key] = value;
            }
            throw error;
          }
          if (videoKeys.length) await this.plugin.saveWorkbenchState(state => state);
          schedule();
        });
        choiceMenu(trigger, folder.name, [
          { value: "rename", text: "重命名", icon: "pencil" },
          ...(sort ? cardSortOptions(folder.path) : []),
          ...(canManage ? [
            { value: "hide-card", text: "隐藏卡片", icon: "eye-off", separatorBefore: true },
            ...(!folder.children.length ? [{ value: "delete-card", text: "删除空卡片", icon: "trash-2", danger: true }] : []),
          ] : []),
        ], value => {
          if (value === "rename") return promptRename(folder, folder.name);
          if (value === "hide-card") return setCardHidden(path, true);
          if (value === "delete-card") return deleteEmpty();
          return setCardSort(folder.path, value);
        },
        "end", { point: menuPointerPosition(event), heldRow });
      };
      header.addEventListener("contextmenu", event => {
        if (event.target.closest("button:not(.pwn-category-title)")) return;
        event.preventDefault();
        if (Date.now() >= suppressUntil && !["touch", "pen"].includes(event.pointerType) && !event.sourceCapabilities?.firesTouchEvents) open(event);
      });
      header.addEventListener("pointerdown", event => {
        if (!event.isPrimary || !["touch", "pen"].includes(event.pointerType) || event.target.closest("button:not(.pwn-category-title)")) return;
        cancel();
        suppressUntil = 0;
        origin = menuPointerPosition(event);
        hold = setTimeout(() => {
          if (!header.isConnected) return;
          suppressUntil = Date.now() + 950;
          open(event, header);
        }, 500);
      });
      header.addEventListener("pointermove", event => {
        if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 8) cancel();
      });
      for (const type of ["pointerup", "pointercancel", "pointerleave"]) header.addEventListener(type, cancel);
      header.addEventListener("click", event => {
        if (event.detail && Date.now() < suppressUntil) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }, true);
    };
    let cancelReorder;
    this.register(() => cancelReorder?.());
    const bindWorkbenchOrder = (row, handle, key, scope, container, redraw, axis = "vertical") => {
      const doc = row.ownerDocument;
      row.dataset.orderScope = scope;
      row.dataset.orderKey = key;
      row.addClass("pwn-sortable");
      handle.addClass("pwn-craft-drag-target");
      let suppressClick = false;
      handle.addEventListener("click", event => {
        if (!suppressClick || !event.detail) return;
        suppressClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
      handle.addEventListener("pointerdown", event => {
        suppressClick = false;
        if (!event.isPrimary || event.button !== 0 || event.target.closest("input, textarea, select, a, button:not(.pwn-category-title):not(.pwn-link):not(.pwn-board-tabs > button)")) return;
        if (axis !== "horizontal" && event.pointerType !== "mouse") return;
        const peers = Array.from(container.querySelectorAll("[data-order-scope]")).filter(item =>
          item.dataset.orderScope === scope && item.getClientRects().length)
          .sort((a,b) => (Number(a.style.order) || 0) - (Number(b.style.order) || 0));
        if (peers.length < 2) return;
        cancelReorder?.();
        const controller = new AbortController(), { signal } = controller;
        const pressed = performance.now();
        let active = false, target, after;
        const clear = () => target?.classList.remove("pwn-sort-before", "pwn-sort-after", "pwn-sort-side");
        const finish = () => {
          clear();
          row.removeClass("pwn-sort-lift");
          controller.abort();
          if (cancelReorder === finish) cancelReorder = undefined;
        };
        cancelReorder = finish;
        doc.addEventListener("pointermove", next => {
          if (next.pointerId !== event.pointerId) return;
          if (!active) {
            if (Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) < 9) return;
            if (performance.now() - pressed < 250 || !row.isConnected) { finish(); return; }
            cancelRowTouch?.();
            closeDeleteMenu?.();
            suppressClick = active = true;
            row.addClass("pwn-sort-lift");
          }
          next.preventDefault();
          clear();
          target = peers.find(item => {
            if (item === row) return false;
            const rect = item.getBoundingClientRect();
            return next.clientX >= rect.left && next.clientX <= rect.right && next.clientY >= rect.top && next.clientY <= rect.bottom;
          });
          if (!target) return;
          const rect = target.getBoundingClientRect();
          const horizontal = axis === "horizontal" || (axis === "grid" && Math.abs(row.getBoundingClientRect().left - rect.left) > 12);
          after = horizontal ? next.clientX > rect.left + rect.width / 2 : next.clientY > rect.top + rect.height / 2;
          target.classList.add(after ? "pwn-sort-after" : "pwn-sort-before");
          target.classList.toggle("pwn-sort-side", horizontal);
        }, { signal, capture: true, passive: false });
        doc.addEventListener("pointerup", next => {
          if (next.pointerId !== event.pointerId) return;
          const targetKey = target?.dataset.orderKey;
          finish();
          if (!active) return;
          next.preventDefault();
          if (!targetKey) return;
          const visible = peers.map(item => item.dataset.orderKey);
          const reordered = visible.filter(value => value !== key);
          reordered.splice(reordered.indexOf(targetKey) + Number(after), 0, key);
          if (reordered.every((value, index) => value === visible[index])) return;
          const previous = this.plugin.craftOrder[scope] || [];
          const selected = new Set(visible);
          const pending = [...reordered];
          this.plugin.craftOrder[scope] = [...previous.map(value => selected.has(value) ? pending.shift() : value), ...pending];
          redraw();
          saveDocumentOrdering();
        }, { signal });
        doc.addEventListener("pointercancel", finish, { signal });
        doc.defaultView.addEventListener("blur", finish, { signal });
      });
    };
    const listDateLabel = (date, today = dayKey()) => date.slice(0, 4) === today.slice(0, 4) ? date.slice(5) : date;
    const addUpdatedDate = (row, file) => {
      const date = dayKey(new Date(file.stat.mtime || file.stat.ctime));
      row.createEl("time", { cls: "pwn-row-updated", text: listDateLabel(date),
        attr: { datetime: date, title: "最近更新 · " + date } });
    };
    const populateProjectCard = (file, row, text, button, title, videoEntry) => {
      const cache = this.app.metadataCache;
      const metadata = cache.getFileCache(file);
      const image = (metadata?.embeds || []).map(({ link }) =>
        cache.getFirstLinkpathDest(link.split("#")[0], file.path))
        .find(item => /^(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i.test(item?.extension || ""));
      if (image) {
        const thumbnail = text.createEl("img", { cls: "pwn-project-card-image", attr: {
          alt: "", loading: "lazy", decoding: "async",
        } });
        thumbnail.onerror = () => thumbnail.remove();
        text.prepend(thumbnail);
        thumbnail.src = this.app.vault.getResourcePath(image);
      }
      const next = String(metadata?.frontmatter?.video_next_step ?? "").trim();
      if (!videoEntry && next) text.createDiv({ cls: "pwn-project-card-next", text: "下一步 · " + next });
      if (!videoEntry) void this.app.vault.cachedRead(file).then(markdown => {
        if (!row.isConnected) return;
        const { summary, history } = splitTimelineBody(splitReference(markdown).body);
        const latest = newestTimeline(projectTimeline(history)).find(entry => previewLines(entry.body).length)?.body;
        const body = summary.replace(/^\s*#[ \t]+([^\r\n]+)(?:\r?\n|$)/, (line, heading) =>
          [title, file.basename].includes(heading.trim().replace(/[ \t]+#+$/, "")) ? "" : line);
        const previewText = value => Platform.isMobile ? String(value ?? "")
          .replace(/^(\s*(?:[-*+]|\d+[.)])[ \t]+)\[[ xX]\][ \t]+/gm, "$1")
          .replace(/(!?)\[\[([^|\]\r\n]+)(?:\|([^\]\r\n]+))?\]\]/g, (embed, image, path, alias) => {
            if (image) return embed;
            const [note, heading] = path.split("#", 2);
            return alias || note.split("/").pop().replace(/\.md$/i, "") || heading || "";
          }) : value;
        const preview = [...new Set([...previewLines(previewText(body)), ...previewLines(previewText(latest))])]
          .filter(line => line !== next).join("\n");
        if (preview && preview !== next) text.createDiv({ cls: "pwn-project-card-summary", text: preview });
      }).catch(() => {});
      row.addEventListener("click", event => {
        if (!event.defaultPrevented && !event.target.closest("button, a, input") &&
          !row.ownerDocument.getSelection()?.toString()) button.click();
      });
    };
    const addHandsOnPin = (button, file) => {
      if (!this.plugin.pinned.has(file.path)) return;
      const marker = button.createSpan({ cls: "pwn-video-row-markers", attr: { role: "img", "aria-label": "置顶", title: "置顶" } });
      setIcon(marker, "pin");
      button.prepend(marker, " ");
    };
    const folderRows = (parent, files, previewRoot, videoEntries, showVideoStatus = true, isVideoHome = false, projectCards = false) => {
      if (!files.length) return;
      const list = parent.createEl("ul", { cls: projectCards ? "pwn-board-note-list pwn-project-card-grid" : "pwn-board-note-list" });
      for (const file of files) {
        const row = list.createEl("li");
        const text = row.createDiv({ cls: "pwn-category-note" });
        const title = titleFor(file);
        const videoEntry = videoEntries?.get(file.path);
        const titleLine = videoEntry ? text.createDiv({ cls: "pwn-video-preview-title" }) : text;
        const { displayTitle, suffixTags } = videoEntry
          ? videoDisplayMetadata(title, noteTags(file)) : { displayTitle: title, suffixTags: [] };
        const button = titleLine.createEl("button", {
          cls: previewRoot || isVideoHome ? "pwn-link pwn-board-entry-title" : "pwn-link",
          text: displayTitle,
        });
        alignOpeningTitlePunctuation(button);
        if (videoEntry) {
          row.addClass("pwn-video-preview-row");
          const markers = [
            [this.plugin.pinned.has(file.path), "置顶"],
            [videoEntry.followUp, "跟进"],
          ];
          const markerRail = text.createSpan({ cls: "pwn-video-marker-rail" });
          for (const [active, label] of markers) {
            if (active) setIcon(markerRail.createSpan({ cls: "pwn-video-row-markers", attr: { role: "img", "aria-label": label, title: label } }), label === "置顶" ? "pin" : "circle-arrow-right");
          }
          const countLabel = videoEntry.entries.length + " 条";
          titleLine.createSpan({ cls: "pwn-video-entry-count", text: countLabel });
          button.append(" ");
          button.createSpan({ cls: "pwn-video-entry-count pwn-video-entry-count-inline", text: countLabel });

          if (isVideoHome) row.addClass("pwn-video-home-row");
          const cache = this.app.metadataCache;
          const metadata = cache.getFileCache(file);
          const related = new Map();
          for (const { link } of [...(metadata?.links || []), ...(metadata?.frontmatterLinks || []), ...(metadata?.embeds || [])]) {
            const target = cache.getFirstLinkpathDest(link, file.path);
            if (target?.extension === "md" && target.path !== file.path) related.set(target.path, target.basename);
          }
          const latest = videoEntry.entries.reduce((current, entry) => !current || entry.when >= current.when ? entry : current, null);
          const date = [videoEntry.updated, latest?.when].map(value => /^\d{4}-\d{2}-\d{2}(?=$|[T ])/.exec(String(value ?? ""))?.[0]).find(Boolean)
            || dayKey(new Date(file.stat.mtime || file.stat.ctime));
          const dateLabel = listDateLabel(date);
          const summary = videoEntry.nextStep ? "下一步 · " + videoEntry.nextStep : rowPreview(latest?.body).replace(/^\[[ xX]\](?:\s+|$)/, "");
          if (summary || dateLabel) {
            const preview = text.createDiv({ cls: "pwn-video-latest-preview" });
            if (videoEntry.nextStep) {
              const step = preview.createEl("button", { cls: "pwn-link pwn-video-summary-text", text: summary,
                attr: { type: "button", title: summary + " · 点击编辑", "aria-label": "编辑" + summary } });
              step.onclick = () => editVideoNextStep(file);
              step.oncontextmenu = event => showNextStepActions(event, step, file, videoEntry.nextStep);
            } else if (summary) {
              preview.createSpan({ cls: "pwn-video-summary-text", text: summary, attr: { title: summary } });
            }
            const due = videoEntry.nextStep && videoEntry.nextDue;
            if (due || date) preview.createEl("time", { text: due ? upkeepText(due, "") : dateLabel,
              attr: { datetime: due || date, title: due ? "下一步目标日期" : "最近更新" } });
          }
          if (related.size) {
            const names = [...related.values()].join("、");
            const hint = text.createDiv({ cls: "pwn-video-related", attr: { title: names } });
            setIcon(hint.createSpan({ cls: "pwn-video-related-icon", attr: { "aria-hidden": "true" } }), "link");
            hint.createSpan({ text: names, attr: { "aria-label": "关联笔记：" + names } });
          }
        }
        button.onclick = () => {
          const kind = kindForPath(file.path);
          void openDetail(file, () => isHandsOn(file.path) ? showVideo(file) : inside(file.path, "手工项目") ? showPlainCraft(file, title) : kind === "bgm" ? showBgm(file) : kind === "video" ? showVideo(file)
            : kind === "reading" ? showReading(file, title)
            : kind === "project" ? openProject(file, title)
            : kind === "reference" ? previewReference(file, title)
            : techniqueDetail(file, title, false, kind === "technique", kind === "technique" ? undefined : kind));
        };
        const titleTags = inside(file.path, this.plugin.directory("projects")) ? noteTags(file) : suffixTags;
        for (const tag of titleTags) button.createSpan({ cls: "pwn-video-ongoing-label", text: tag.slice(1) });
        if (projectCards) populateProjectCard(file, row, text, button, title, videoEntry);
        if (!projectCards && inside(file.path, costRoot)) {
          void this.app.vault.cachedRead(file).then(content => {
            if (!row.isConnected) return;
            const summary = content.match(/^合格 \d+ 件 · 批次 .+ · 单件 .+$/m)?.[0];
            if (summary) text.createEl("small", { cls: "pwn-row-preview", text: summary });
          }).catch(() => {});
        }
        if (kindForPath(file.path) === "bgm") {
          const song = bgmInfo(file);
          row.addClass("pwn-bgm-row");
          const onHomeCard = parent === bgm;
          const meta = text.createDiv({ cls: "pwn-bgm-meta" });
          const badges = onHomeCard && song.genre ? row.createDiv({ cls: "pwn-bgm-home-genres" }) : null;

          for (const genre of bgmGenres(song.genre)) {
            if (previewRoot) {
              (badges || meta).createSpan({ text: genre, attr: { title: genre } });
              continue;
            }
            const chip = meta.createEl("button", { text: genre, cls: "pwn-bgm-genre", attr: {
              type: "button", "aria-label": "筛选风格：" + genre, "aria-pressed": String(bgmGenre === genre),
            } });
            chip.onclick = () => setBgmGenre(genre);
          }
          const url = bgmExternalUrl(song.source);
          const source = onHomeCard && url
            && /^https?:\/\/\S+$/i.test(song.source.trim()) ? "" : song.source;
          const note = [song.artist, source].filter(Boolean).join(" · ");
          if (note) meta.createSpan({ cls: "pwn-bgm-note", text: (meta.childElementCount ? "· " : "") + note });
          if (!meta.childElementCount && !(onHomeCard && url)) meta.remove();
          if (url) {
            const label = "打开配乐链接";
            const link = (onHomeCard ? meta : row).createEl("a", { cls: "pwn-bgm-external", href: url,
              attr: { target: "_blank", rel: "noopener noreferrer", title: label, "aria-label": label } });
            setIcon(link, "external-link");
            link.addEventListener("click", event => event.stopPropagation());
          }
        }
        if (previewRoot && file.parent.path !== previewRoot && !inside(file.path, "手工项目")) {
          text.createEl("small", { cls: "pwn-row-preview", text: file.parent.path.slice(previewRoot.length + 1).replaceAll("/", " / ") });
        }
        if (inside(file.path, "手工项目") || inside(file.path, "生活资料")) {
          addUpdatedDate(row, file);
        }
        if (isHandsOn(file.path)) {
          row.addClass("pwn-hands-on-row");
          if (!videoEntry) addHandsOnPin(button, file);
          const next = videoPlanning(file).video_next_step;
          if (!projectCards && !videoEntry && typeof next === "string" && next.trim()) {
            text.createDiv({ cls: "pwn-project-card-next", text: "下一步 · " + next.trim() });
          }
          const status = this.app.metadataCache.getFileCache(file)?.frontmatter?.status;
          addPilotBadge(row, file, "项目状态", handsOnState(status), handsOnStates, "status", () => { if (categoryPath) refreshCategory(); else void refresh(); });
        }
        if (videoEntry && isVideoHome && !showVideoStatus) {
          row.createSpan({ cls: "pwn-video-home-status", text: videoStatusLabel(videoEntry.state) });
        }
        if (videoEntry && showVideoStatus) {
          addPilotBadge(row, file, "视频状态", videoEntry.state, videoStates, "status", () => {
            if (categoryPath) refreshCategory();
            else refreshVideo();
          });
        }
        bindDeleteGesture(row, "删除", target => removeNote(file, title, undefined, undefined, target),
          () => button, () => moveNote(file, title), file.path, () => {
            if (isHandsOn(file.path)) renderHomeProjects();
            if (categoryPath) refreshCategory();
            else if (board === "video") refreshVideo();
            else if (board === "life") refreshLife();
            else render();
          });
      }
    };
    let bgmGenre = "";
    const bgmFields = [["title", "歌名"], ["artist", "歌手／作者"], ["genre", "风格／情绪"], ["source", "备注／链接"]];
    const copySongTitle = async title => {
      try { await navigator.clipboard.writeText(title); new Notice("已复制歌名"); }
      catch { new Notice("无法访问剪贴板，可在详情中选中歌名复制"); }
    };
    const setBgmGenre = genre => {
      bgmGenre = genre === bgmGenre ? "" : genre;
      refreshCategory();
    };
    const bgmGenreBar = (parent, files, selectedGenre, selectGenre, allLabel = "全部风格") => {
      const genres = [...new Set(files.flatMap(file => bgmGenres(bgmInfo(file).genre)))].sort((a, b) => a.localeCompare(b, "zh-CN"));
      if (!genres.length && parent !== bgm) return;
      const bar = parent.createDiv({ cls: "pwn-bgm-filter", attr: { role: "group", "aria-label": "筛选风格" } });
      for (const genre of ["", ...genres]) {
        const button = bar.createEl("button", { text: genre || allLabel, attr: { type: "button", "aria-pressed": String(selectedGenre === genre) } });
        button.onclick = () => selectGenre(genre);
      }
    };
    const bgmInfo = file => {
      const meta = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
      return { title: String(meta.title || file.basename), artist: String(meta.artist || ""),
        genre: String(meta.genre || ""), source: String(meta.source || "") };
    };
    const createBgmFields = (form, current, compact = false) => {
      const fields = compact ? [["title", "歌名"], ["source", "歌手／备注或链接"], ["genre", "风格／情绪"]] : bgmFields;
      return fields.map(([key, label]) => {
        const input = form.createEl("label", { text: label }).createEl("input", { attr: {
          type: "text", placeholder: key === "source" ? (compact ? "选填" : "可选，出处、用途或网址") : label,
        } });
        input.value = current[key] || "";
        input.required = key === "title";
        if (key === "genre") {
          input.placeholder = "点选下方标签，或输入自定义风格";
          const presets = form.createDiv({ cls: "pwn-bgm-genres", attr: { role: "group", "aria-label": "常用风格" } });
          const presetsList = compact ? ["轻快", "治愈", "抒情", "浪漫", "动感", "纯音乐"]
            : ["轻快", "治愈", "日常", "温馨", "抒情", "浪漫", "燃系", "动感", "纯音乐", "搞笑", "复古"];
          const chips = presetsList
            .map(genre => {
              const button = presets.createEl("button", { text: genre, attr: { type: "button" } });
              button.onclick = () => { input.value = genre; input.dispatchEvent(new Event("input", { bubbles: true })); };
              return [genre, button];
            });
          const syncGenres = () => {
            for (const [genre, button] of chips) button.setAttribute("aria-pressed", String(input.value.trim() === genre));
          };
          input.addEventListener("input", syncGenres);
          syncGenres();
        }
        return [key, input];
      });
    };
    const editBgm = (folder, file) => {
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal", "pwn-bgm-dialog");
      dialog.setTitle(file ? "编辑配乐" : "新建 · " + (folder?.split("/").filter(Boolean).pop() || "BGM 歌单"));
      const form = dialog.contentEl.createEl("form", { cls: "pwn-bgm-form" });
      const current = file ? bgmInfo(file) : {};
      const fieldArea = Platform.isMobile ? form.createDiv({ cls: "pwn-bgm-field-scroll" }) : form;
      if (Platform.isMobile) dialog.modalEl.classList.add("pwn-mobile-bgm-form");
      if (!file) form.addClass("pwn-bgm-create-form");
      const fields = createBgmFields(fieldArea, current, !file);
      const bgmDraft = localDetailDraft(this.app, file || { path: folder }, file ? "bgm-edit" : "bgm-create", fields.map(([, input]) => input));
      dialog.workbenchDraft = bgmDraft.persist;
      dialog.discardWorkbenchDraft = bgmDraft.clear;
      const actions = form.createDiv({ cls: "pwn-actions" });
      if (file) {
        const back = actions.createEl("button", { text: "返回阅读", attr: { type: "button" } });
        setModeIcon(back, true);
        back.onclick = () => { dialog.close(); showBgm(file); };
      }
      const save = actions.createEl("button", { text: "保存", cls: "mod-cta", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        const song = Object.fromEntries(fields.map(([key, input]) => [key, input.value.trim()]));
        if (!song.title) { fields[0][1].focus(); return; }
        save.disabled = true;
        try {
          if (file) await this.app.fileManager.processFrontMatter(file, meta => {
            for (const [key, value] of Object.entries(song)) {
              if (value) meta[key] = value;
              else delete meta[key];
            }
          });
          else {
            const { vault } = this.app;
            await ensureFolder(vault, folder);
            const properties = Object.fromEntries(Object.entries(song).filter(([, value]) => value));
            await vault.create(namedNotePath(vault, folder, song.title), "---\n" +
              stringifyYaml({ workbench_type: "bgm", ...properties }).trimEnd() + "\n---\n");
          }
          bgmDraft.clear();
          dialog.close();
          schedule();
        } catch (error) { new Notice("保存失败：" + String(error.message ?? error)); }
        finally { save.disabled = false; }
      };
      bindInputDialog(dialog);
      dialog.open();
      bgmDraft.restore(values => !file && Array.isArray(values) && values.length === 4
        ? [values[0], [values[1], values[3]].filter(Boolean).join(" · "), values[2]] : values);
      fields[0][1].focus();
    };
    const showBgm = (file, song = bgmInfo(file)) => {
      const dialog = new WorkbenchModal(this.app);
      dialog.modalEl.addClass("pwn-modal", "pwn-bgm-dialog");
      dialog.setTitle(song.title);
      dialog.titleEl.empty();
      const title = dialog.titleEl.createSpan({ cls: "pwn-bgm-reader-title", text: song.title });
      inlineDocumentTitle(title, next => renameDocumentTitle(file, next));
      iconButton(dialog.titleEl, "复制歌名", "copy", () => void copySongTitle(title.textContent)).addClass("pwn-bgm-copy");
      const details = dialog.contentEl.createEl("dl", { cls: "pwn-bgm-fields" });
      for (const [key, label] of bgmFields.slice(1)) {
        if (!song[key]) continue;
        details.createEl("dt", { text: key === "genre" ? "风格" : key === "source" ? "备注" : label });
        const value = details.createEl("dd");
        if (key === "source" && /^https?:\/\//i.test(song.source)) {
          value.createEl("a", { text: song.source, href: song.source, attr: { target: "_blank", rel: "noopener noreferrer" } });
        } else value.setText(song[key]);
      }
      const form = dialog.contentEl.createDiv({ cls: "pwn-bgm-form pwn-reader-inline-edit" });
      const edit = dialog.titleEl.ownerDocument.createElement("button");
      const fields = createBgmFields(form, song).filter(([key, input]) => {
        if (key !== "title") return true;
        input.parentElement.remove();
        return false;
      });
      const editor = bindMarkdownEditor({
        edit, form, previews: [details], fields: fields.map(([, input]) => input),
        load: () => { const current = bgmInfo(file); for (const [key, input] of fields) input.value = current[key] || ""; },
        persist: async () => {
          await this.app.fileManager.processFrontMatter(file, meta => {
            for (const [key, input] of fields) {
              const value = input.value.trim();
              if (value) meta[key] = value;
              else delete meta[key];
            }
          });
          schedule();
        },
        render: () => { dialog.close(); showBgm(file, { ...song, ...Object.fromEntries(fields.map(([key, input]) => [key, input.value.trim()])) }); },
      });
      detailFooter(dialog, file, song.title, undefined, undefined, { body: details, edit: editor.begin });
      dialog.open();
    };
    let bgmHomeGenre = "";
    const renderBgm = () => {
      bgm.empty();
      const folder = this.app.vault.getAbstractFileByPath(bgmFolder());
      if (!folderItem(folder)) return;
      const files = filesIn(folder.path);
      folderCardHeader(bgm, folder, files.length, renderBgm);
      const matchingFiles = bgmHomeGenre
        ? files.filter(file => bgmGenres(bgmInfo(file).genre).includes(bgmHomeGenre)) : files;
      if (!matchingFiles.length) bgmHomeGenre = "";
      bgmGenreBar(bgm, files, bgmHomeGenre, genre => {
        if (genre === bgmHomeGenre) return;
        bgmHomeGenre = genre;
        renderBgm();
        bgm.querySelector('.pwn-bgm-filter [aria-pressed="true"]')?.focus({ preventScroll: true });
      }, "全部");
      folderRows(bgm, sortedFolderFiles(folder, bgmHomeGenre ? matchingFiles : files).slice(0, BOARD_PREVIEW_LIMIT), folder.path);
    };
    const categoryPanel = createCard(page, "pwn-board-panel pwn-board-content-card pwn-category-panel");
    categoryPanel.hidden = true;
    const categoryToolbar = categoryPanel.createDiv({ cls: "pwn-category-nav" });
    const categoryBack = iconButton(categoryToolbar, "返回工作台", "arrow-left", () => {});
    categoryBack.addClass("pwn-category-back");
    categoryBack.addClass("pwn-view-entry");

    const categoryTitle = categoryToolbar.createEl("h2");
    const categoryCount = categoryToolbar.createSpan({ cls: "pwn-category-count" });

    const categorySearch = boardSearch(categoryToolbar, categoryPanel, "搜索当前分类", "搜索当前分类", () => refreshCategory(), () => categoryPath, () => true);
    categoryToolbar.after(categorySearch.closest(".pwn-board-search"));
    const legacyProjectViewKey = "pwn-hands-on-card-view:" + (this.app.appId || this.app.vault.getName());
    const categoryViewKey = path => legacyProjectViewKey + ":category:" + path;
    const categoryViews = new Map();
    const usesCategoryCards = path => {

      try {
        const saved = localStorage.getItem(categoryViewKey(path));
        return (saved ?? (isHandsOn(path) ? localStorage.getItem(legacyProjectViewKey) : null)) === "cards";
      } catch { return categoryViews.get(path) ?? false; }
    };
    const projectViewButton = iconButton(categoryToolbar, "切换到卡片视图", "layout-grid", () => {
      const cards = !usesCategoryCards(categoryPath);
      categoryViews.set(categoryPath, cards);
      try { localStorage.setItem(categoryViewKey(categoryPath), cards ? "cards" : "list"); } catch {}
      refreshCategory(true);
    });
    projectViewButton.hidden = true;
    const categoryFilters = categoryPanel.createDiv({ cls: "pwn-category-filters" });
    const categoryStateBar = categoryFilters.createDiv({ cls: "pwn-board-toolbar pwn-video-state-bar" });
    categoryStateBar.hidden = true;
    const categoryMajorTabs = categoryPanel.createDiv({ cls: "pwn-video-major-tabs", attr: { role: "group", "aria-label": "视频大类筛选" } });
    categoryFilters.before(categoryMajorTabs);
    const categoryScope = categoryFilters.createEl("button", { cls: "pwn-link pwn-video-scope-hint",
      attr: { type: "button", hidden: "", "aria-label": "清除年份与关注筛选" } });
    categoryMajorTabs.hidden = true;
    let homeVideoCategory = "", homeVideoList = false;
    const { sync: syncCategoryVideoView, sort: categorySort, button: categoryStatus, open: openCategoryStatus, openSort: openCategorySort } = addVideoView(categoryStateBar, () => refreshCategory());
    const { button: categoryYear, open: openCategoryVideoYear, sync: syncCategoryVideoYear } = addVideoYear(categoryStateBar);
    const categoryFocus = categoryStateBar.createEl("button", {
      text: "关注", cls: "pwn-select-trigger pwn-control pwn-video-focus",
      attr: { type: "button", "aria-haspopup": "menu", "aria-expanded": "false" },
    });
    categoryFocus.onclick = () => openVideoFocus(categoryFocus);
    categoryStateBar.append(categoryScope);
    const openVideoFocus = anchor => choiceMenu(anchor, "关注筛选", [
      { value: "", text: "不限关注" }, ...videoFocusOptions,
    ].map(option => ({ ...option, selected: option.value === videoFocus })), value => {
      videoFocus = value;
      refreshCategory();
    }, "start");
    categoryScope.onclick = () => {
      videoYear = "";
      videoFocus = "";
      syncCategoryVideoYear();
      refreshCategory();
    };
    const categoryChips = categoryFilters.createDiv({ cls: "pwn-category-chips", attr: { role: "group", "aria-label": "子分类筛选" } });
    let categoryChild = "", showEmptyCategories = false, manageSubcategories = false, createSubfolder;
    const categoryRows = categoryPanel.createDiv({ cls: "pwn-category-rows" });
    let categoryPath = "", categoryRevision = 0, unclassifiedVideo = false, majorVideoList = false;
    const renderCategory = async (keepChips = false) => {
      const request = ++categoryRevision;
      const folder = this.app.vault.getAbstractFileByPath(categoryPath);
      if (!folderItem(folder)) {
        if (categoryPath) categoryBack.click();
        return;
      }
      const projectCards = usesCategoryCards(folder.path);
      projectViewButton.hidden = false;
      projectViewButton.setAttribute("aria-pressed", String(projectCards));
      projectViewButton.title = projectCards ? "切换到列表视图" : "切换到卡片视图";
      projectViewButton.setAttribute("aria-label", projectViewButton.title);
      setIcon(projectViewButton, projectCards ? "list" : "layout-grid");
      let allFiles = filesIn(folder.path).filter(file => !unclassifiedVideo || !inVideoCategory(file.path));
      const videoEntries = isVideoLibrary(folder.path)
        ? new Map((await Promise.all(allFiles.map(getVideo))).map(item => [item.file.path, item])) : null;
      if (request !== categoryRevision || categoryPath !== folder.path) return;
      if (homeVideoList && videoEntries) {
        allFiles = allFiles.filter(file => matchesVideoYear(videoEntries.get(file.path)));
        const focusLabel = videoFocusOptions.find(option => option.value === videoFocus)?.text;
        const scope = [videoYear && videoYear + " 年", focusLabel].filter(Boolean);
        categoryScope.setText(scope.length ? scope.join(" · ") + "  ×" : "");
        categoryScope.hidden = categoryStateBar.hidden = !scope.length;
        categoryFocus.setText((focusLabel || "关注"));
        categoryFocus.classList.toggle("is-active", Boolean(videoFocus));
      }
      const published = videoStatusFilter === "已发布";
      let files = !videoEntries || majorVideoList ? allFiles : allFiles.filter(file => {
        const item = videoEntries.get(file.path);
        return matchesVideoStatus(item) && matchesVideoFilter(item, videoFocus);
      });
      const isBgm = inside(folder.path, bgmFolder());
      if (isBgm && bgmGenre && !allFiles.some(file => bgmGenres(bgmInfo(file).genre).includes(bgmGenre))) bgmGenre = "";
      if (isBgm && bgmGenre) files = files.filter(file => bgmGenres(bgmInfo(file).genre).includes(bgmGenre));
      const children = folder.children.filter(child => folderItem(child) &&
        (folder.path !== videoFolder() || (child.path !== bgmFolder() && (!unclassifiedVideo || !inVideoCategory(child.path)))));
      const scope = (videoEntries ? "video-subcategories:" : "cards:") + folder.path;
      const ranks = new Map((this.plugin.craftOrder[scope] || []).map((path, index) => [path, index]));
      const orderedChildren = videoEntries ? [...children].sort((a, b) =>
        (ranks.get(a.path) ?? ranks.size) - (ranks.get(b.path) ?? ranks.size) ||
        a.name.localeCompare(b.name, "zh-CN", { numeric: true })
      ) : craftOrder(scope, [...children].sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true })), child => child.path);
      const matchesChild = (file, path) => inside(file.path, path) ||
        (folder.path === handsOnRoot && noteTags(file).some(tag =>
          tag.toLowerCase() === ('#' + path.slice(path.lastIndexOf('/') + 1)).toLowerCase()));
      const chips = (homeVideoList ? [] : orderedChildren).map(child => ({ child, count: allFiles.filter(file => matchesChild(file, child.path)).length }))
        .filter(({ count }) => count || videoEntries || showEmptyCategories || manageSubcategories || folder.path === handsOnRoot);
      if (!chips.some(({ child }) => child.path === categoryChild)) categoryChild = "";
      if (!keepChips) {
        categoryChips.empty();
        categoryChips.hidden = !chips.length && !manageSubcategories;
        if (manageSubcategories) iconButton(categoryChips, "新建子分类", "plus", () => createSubfolder());
        for (const { child, count } of chips.length ? [{ child: null }, ...chips] : []) {
          const path = child?.path ?? "";
          const managed = Boolean(child && (videoEntries || manageSubcategories) && !videoCategories().includes(path));
          const group = managed ? categoryChips.createDiv({ cls: "pwn-video-subcategory" }) : categoryChips;
          const chip = group.createEl("button", {
            cls: managed ? "pwn-video-subcategory-name" : "",
            text: child ? child.name + " " + count : videoEntries ? "全部子分类" : "全部",
            attr: { type: "button", "data-subcategory": path, "aria-pressed": String(path === categoryChild) },
          });
          chip.onclick = () => {
            categoryChild = path;
            if (videoEntries) {
              for (const button of categoryChips.querySelectorAll("[data-subcategory]")) {
                button.setAttribute("aria-pressed", String(button.dataset.subcategory === path));
              }
            }
            refreshCategory(Boolean(videoEntries));
          };
          if (!managed) continue;
          const rename = () => {
            if (chip.hidden) return;
            const input = group.createEl("input", { attr: { "aria-label": "子分类名称" } });
            input.value = child.name;
            chip.hidden = true;
            const close = () => { input.remove(); chip.hidden = false; chip.focus({ preventScroll: true }); };
            input.onkeydown = async event => {
              if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.key === "Escape") { close(); return; }
              if (input.disabled) return;
              const name = input.value.trim();
              if (!name || name === "." || name === ".." || /[\\/:*?"<>|]/.test(name)) {
                new Notice("请输入有效的子分类名称");
                return;
              }
              if (name === child.name) { close(); return; }
              if (folder.children.some(item => item !== child && item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
                new Notice("已有同名子分类：" + name);
                return;
              }
              input.disabled = true;
              try {
                const target = folder.path + "/" + name;
                await this.app.fileManager.renameFile(child, target);
                if (categoryPath === folder.path && categoryChild === path) categoryChild = target;
                const order = this.plugin.craftOrder[scope];
                if (order?.includes(path)) {
                  this.plugin.craftOrder[scope] = order.map(item => item === path ? target : item);
                  await this.plugin.saveWorkbenchState(state => state).catch(reportVideo);
                }
                refreshCategory();
              } catch (error) {
                new Notice("重命名失败：" + String(error.message ?? error));
                input.disabled = false;
                input.focus();
              }
            };
            input.focus();
            input.select();
          };
          chip.ondblclick = rename;
          const showSubcategoryMenu = event => {
            const index = orderedChildren.indexOf(child);
            const close = choiceMenu(more, "子分类操作：" + child.name, [
              { value: "rename", text: "重命名", icon: "pencil", group: child.name },
              { value: "up", text: "上移", icon: "arrow-up", disabled: index === 0 },
              { value: "down", text: "下移", icon: "arrow-down", disabled: index === orderedChildren.length - 1 },
              { value: "name", text: "按名称／编号排序", icon: "list-ordered" },
              { value: "delete", text: "删除子分类", icon: "trash-2", danger: true, separatorBefore: true },
            ], async value => {
              if (value === "rename") { rename(); return; }
              if (value === "delete") {
                confirmRemoval("删除子分类「" + child.name + "」？", "该子分类及其中所有内容将移到笔记库废纸篓。", async () => {
                  if (this.app.vault.getAbstractFileByPath(path) !== child) throw new Error("子分类已移动或删除");
                  await this.app.vault.trash(child, false);
                  if (categoryChild === path) categoryChild = "";
                  const order = this.plugin.craftOrder[scope];
                  if (order?.includes(path)) {
                    this.plugin.craftOrder[scope] = order.filter(item => item !== path);
                    await this.plugin.saveWorkbenchState(state => state).catch(reportVideo);
                  }
                  refreshCategory();
                });
                return;
              }
              if (value === "name") delete this.plugin.craftOrder[scope];
              else {
                const paths = orderedChildren.map(item => item.path);
                paths.splice(index, 1);
                paths.splice(index + (value === "up" ? -1 : 1), 0, path);
                this.plugin.craftOrder[scope] = paths;
              }
              await this.plugin.saveWorkbenchState(state => state);
              refreshCategory();
            }, "end", {
              menuClass: "pwn-video-subcategory-menu",
              point: event ? menuPointerPosition(event) : undefined,
              heldRow: event?.type === "pointerdown" ? group : undefined,
              onClose: () => group.classList.remove("pwn-video-subcategory-target"),
            });
            if (close) group.classList.add("pwn-video-subcategory-target");
          };
          const more = iconButton(group, "子分类操作：" + child.name, "ellipsis", () => showSubcategoryMenu());
          let hold, start, suppressUntil = 0;
          const cancelHold = () => { clearTimeout(hold); start = undefined; };
          chip.addEventListener("pointerdown", event => {
            if (!event.isPrimary || event.button !== 0 || !["touch", "pen"].includes(event.pointerType)) return;
            cancelHold();
            suppressUntil = 0;
            start = menuPointerPosition(event);
            hold = setTimeout(() => {
              if (!chip.isConnected) return;
              suppressUntil = Date.now() + 950;
              showSubcategoryMenu(event);
            }, 500);
          });
          chip.addEventListener("pointermove", event => {
            if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) cancelHold();
          });
          for (const type of ["pointerup", "pointercancel", "pointerleave"]) chip.addEventListener(type, cancelHold);
          chip.addEventListener("click", event => {
            if (event.detail && Date.now() < suppressUntil) {
              event.preventDefault();
              event.stopImmediatePropagation();
            }
          }, true);
          group.addEventListener("contextmenu", event => {
            if (event.target.closest("input")) return;
            event.preventDefault();
            event.stopPropagation();
            if (Date.now() < suppressUntil || ["touch", "pen"].includes(event.pointerType) || event.sourceCapabilities?.firesTouchEvents) return;
            cancelHold();
            showSubcategoryMenu(event);
          });
          more.setAttribute("aria-haspopup", "menu");
        }
      }
      if (homeVideoList) {
        const majorPaths = videoCategories().filter(path => !this.plugin.hiddenCards.includes(path));
        if (homeVideoCategory !== "unclassified" && !majorPaths.includes(homeVideoCategory)) homeVideoCategory = "";
        const matchesMajor = (file, path) => path === "unclassified"
          ? !inVideoCategory(file.path) : inside(file.path, path);
        const countMajor = path => files.filter(file => matchesMajor(file, path)).length;
        const choices = [["", "全部"], ...majorPaths.map(path => {
          const name = path.split("/").pop();
          return [path, name.replace(/^\d+[_＿]\s*/, "") || name, countMajor(path)];
        }), ["unclassified", "未分类", countMajor("unclassified")]];
        const signature = JSON.stringify(choices);
        if (categoryMajorTabs.dataset.choices !== signature) {
          categoryMajorTabs.empty();
          categoryMajorTabs.dataset.choices = signature;
          for (const [value, text, count] of choices) {
            const tab = categoryMajorTabs.createEl("button", { text, attr: { type: "button" } });
            if (count !== undefined) tab.createEl("small", { text: " " + count, attr: { style: "color:var(--text-muted)" } });
            tab.dataset.major = value;
            tab.onclick = () => { homeVideoCategory = value; refreshCategory(); };
          }
        }
        for (const tab of categoryMajorTabs.children) tab.setAttribute("aria-pressed", String(tab.dataset.major === homeVideoCategory));
        if (homeVideoCategory) files = files.filter(file => matchesMajor(file, homeVideoCategory));
      }
      if (categoryChild) files = files.filter(file => matchesChild(file, categoryChild));
      categoryTitle.setText(homeVideoList ? "视频记录" : unclassifiedVideo ? "未分类" :
        majorVideoList ? folder.name.replace(/^\d+[_＿]\s*/, "") || folder.name : libraryLabel(folder.name));
      categoryCount.setText((majorVideoList ? allFiles.length : files.length) + " 篇");
      const query = categorySearch.value.trim().toLocaleLowerCase();
      const matches = query ? new Set((await Promise.all(files.map(async file => {
        if (videoEntries) return matchesVideoSearch(videoEntries.get(file.path), query) ? file.path : "";
        const tags = noteTags(file);
        if (query.startsWith("#")) return tags.some(tag => tag.toLowerCase() === query) ? file.path : "";
        const text = await this.app.vault.cachedRead(file).catch(() => "");
        return [titleFor(file), file.path, ...tags, text].join(" ").toLocaleLowerCase().includes(query) ? file.path : "";
      }))).filter(Boolean)) : null;
      if (request !== categoryRevision || categoryPath !== folder.path) return;
      categoryRows.empty();
      if (isBgm) bgmGenreBar(categoryRows, allFiles, bgmGenre, setBgmGenre);
      const visible = matches ? files.filter(file => matches.has(file.path)) : files;
      const sorted = videoEntries && !majorVideoList
        ? orderVideoDocuments(visible.map(file => videoEntries.get(file.path)), videoView).map(item => item.file)
        : sortedFolderFiles(folder, visible);
      folderRows(categoryRows, sorted, undefined, videoEntries, true, homeVideoList || majorVideoList, projectCards);
      if (!sorted.length) categoryRows.createEl("p", { cls: "pwn-empty",
        text: matches ? "没有匹配的笔记" : homeVideoList && published ? "暂无已发布视频" : "还没有笔记" });
    };
    const refreshCategory = (keepChips = false) => void renderCategory(keepChips === true).catch(error => new Notice("读取分类失败：" + String(error)));
    const categoryFolderSort = iconButton(categoryToolbar, "排序", "list-filter", () => {
      choiceMenu(categoryFolderSort, "排序", cardSortOptions(categoryPath), value => setCardSort(categoryPath, value));
    });
    categoryFolderSort.setAttribute("aria-haspopup", "menu");
    categoryToolbar.append(categorySort);
    const videoFilterMenu = iconButton(categoryToolbar, "筛选与排序", "list-filter", () => {
      const options = [
        { value: "status", text: "状态", icon: "tag", hint: videoStatusFilter ? videoStatusText() : "全部未发布", run: openCategoryStatus },
        { value: "year", text: "年份", icon: "calendar", hint: videoYear ? videoYear + " 年" : "全部年份", run: openCategoryVideoYear },
        { value: "focus", text: "关注", icon: "flag", hint: videoFocusOptions.find(option => option.value === videoFocus)?.text || "不限关注", run: openVideoFocus },
        { value: "sort", text: "排序", icon: "list-ordered", hint: videoView.text, run: openCategorySort },
      ];
      choiceMenu(videoFilterMenu, "筛选与排序", options, value => options.find(option => option.value === value)?.run(videoFilterMenu));
    });
    videoFilterMenu.setAttribute("aria-haspopup", "menu");
    videoFilterMenu.hidden = true;
    const categoryCreate = iconButton(categoryToolbar, "新建笔记", "plus", () => {});
    const categoryMore = categoryToolbar.createEl("button", { attr: { type: "button", "aria-label": "分类操作", "aria-haspopup": "menu", "aria-expanded": "false" } });
    setIcon(categoryMore, "ellipsis");

    const openVideoList = (category = "") => {
      homeVideoCategory = category;
      openCategory(videoFolder());
    };
    const openCategory = (path, filter = "all", unclassified = false) => {
      const folder = this.app.vault.getAbstractFileByPath(path);
      if (!folderItem(folder)) { new Notice("找不到分类：" + path); return; }
      if (!categoryPath) homeScroll = this.contentEl.scrollTop;
      categoryPath = path;
      unclassifiedVideo = unclassified;
      homeVideoList = path === videoFolder() && !unclassified;
      if (filter !== "all") videoStatusFilter = filter;
      categoryMajorTabs.hidden = !homeVideoList;
      if (homeVideoList) categoryMajorTabs.scrollLeft = 0;
      majorVideoList = videoCategories().includes(path);
      categoryPanel.toggleClass("pwn-home-video-list", homeVideoList || majorVideoList);
      categoryPanel.toggleClass("pwn-home-video-summary", homeVideoList);
      const searchButton = categoryToolbar.querySelector(".pwn-board-search-toggle");
      searchButton.hidden = true;
      categorySort.hidden = !isVideoLibrary(path) || majorVideoList || homeVideoList;
      videoFilterMenu.hidden = !homeVideoList;
      categoryStatus.hidden = homeVideoList;
      categoryFolderSort.hidden = isVideoLibrary(path);
      const backLabel = homeVideoList ? (board === "capture" ? "返回首页" : "返回分类概览") : majorVideoList ? "返回视频记录 · " + folder.name : "返回工作台";
      categoryBack.title = backLabel;
      categoryBack.setAttribute("aria-label", backLabel);
      categoryChild = "";
      showEmptyCategories = manageSubcategories = false;
      categoryPanel.hidden = false;
      const searchPanel = categorySearch.closest(".pwn-board-search");
      if (!searchPanel.hidden) searchPanel.querySelector(".pwn-board-search-close").click();
      categoryStateBar.hidden = !isVideoLibrary(path) || majorVideoList || homeVideoList;
      categoryYear.hidden = categoryFocus.hidden = true;
      categoryScope.hidden = true;
      categoryFilters.toggleClass("pwn-video-filters", isVideoLibrary(path));
      categoryChips.toggleClass("pwn-video-subcategory-list", isVideoLibrary(path));
      syncCategoryVideoYear();
      syncCategoryVideoView();
      categoryCreate.onclick = () => path === costRoot ? openCostCalculator() : homeVideoList ? quickNote("video", videoCategories().includes(homeVideoCategory) ? homeVideoCategory : path)
        : majorVideoList ? quickNote("video", path) : createFolderNote(this.app.vault.getAbstractFileByPath(categoryChild) ?? folder);
      createSubfolder = () => {
        const dialog = new WorkbenchModal(this.app);
        dialog.setTitle("新建子分类");
        const form = dialog.contentEl.createEl("form");
        const input = form.createEl("input", { attr: { placeholder: "分类名称", "aria-label": "分类名称", required: "" } });
        const save = form.createEl("button", { text: "创建", cls: "mod-cta", attr: { type: "submit" } });
        form.onsubmit = async event => {
          event.preventDefault();
          const name = input.value.trim();
          if (!name || name === "." || name === ".." || /[\\/:*?"<>|]/.test(name)) { new Notice("请输入有效的分类名称"); return; }
          if (save.disabled) return;
          save.disabled = true;
          try {
            await this.app.vault.createFolder(folder.path + "/" + name);
            dialog.close();
            refreshCategory();
          } catch (error) { new Notice("创建分类失败：" + String(error.message ?? error)); }
          finally { save.disabled = false; }
        };
        dialog.open();
        input.focus();
      };
      categoryMore.onclick = () => {
        choiceMenu(categoryMore, "分类操作", [
          { value: "search", text: "搜索当前分类", icon: "search" },
          { value: "trash", text: "废纸篓", icon: "trash-2" },
          ...(path === LIFE_SKILLS ? [{ value: "home-maintenance", text: "记录家庭维护", icon: "wrench" }] : []),
          ...((unclassifiedVideo || homeVideoList && homeVideoCategory === "unclassified")
            ? [{ value: "classify-batch", text: "批量移动到栏目", icon: "folder-input" }] : []),
          ...(!homeVideoList ? [{ value: "manage-subcategories", text: manageSubcategories ? "结束子分类管理" : "管理子分类", icon: "folder-cog" }] : []),
          ...(isVideoLibrary(path) ? [] : [{ value: "empty", icon: "folder", text: showEmptyCategories ? "隐藏空分类" : "显示空分类" }]),
        ], value => {
          if (value === "home-maintenance") return openHomeMaintenance();
          if (value === "classify-batch") return showVideoBatchMove();
          if (value === "search") return searchButton.click();
          if (value === "trash") return this.plugin.openTrash();
          else if (value === "manage-subcategories") { manageSubcategories = !manageSubcategories; refreshCategory(); }
          else if (value === "empty") { showEmptyCategories = !showEmptyCategories; refreshCategory(); }
        });
      };
      syncSections();
      this.contentEl.scrollTop = 0;
      if (Platform.isMobile) categoryPanel.scrollIntoView({ block: "start", behavior: "instant" });
      refreshCategory();
    };
    categoryBack.onclick = () => {
      categoryPath = "";
      categoryRevision++;
      categoryPanel.hidden = true;
      syncSections();
      this.contentEl.scrollTop = homeScroll;
      render();
      if (board === "life") refreshLife();
      if (board === "video" || board === "capture") refreshVideo();
    };
    const folderFilters = new Map();
    let makingSortFolders = [];
    const renderFolderTree = (rootPath, tree, matches) => {
      tree.empty();
      const root = this.app.vault.getAbstractFileByPath(rootPath);
      if (!folderItem(root)) return;
      const fixedLifeOrder = rootPath === "生活资料";
      const priority = fixedLifeOrder ? ["软件配置", "生活技能", "学习记录", "数字素材", "阅读笔记"]
        : rootPath === "手工项目" ? ["激光雕刻机", "CNC", "工艺经验"] : [];
      const rank = name => priority.includes(name) ? priority.indexOf(name) : priority.length;
      const hidden = root.children.filter(folder => folderItem(folder) && this.plugin.hiddenCards.includes(folder.path));
      const branches = root.children.filter(folder => folderItem(folder) && !hidden.includes(folder) &&
        !(fixedLifeOrder && folder.path === LEGACY_HOME_MAINTENANCE && folderItem(this.app.vault.getAbstractFileByPath(LIFE_SKILLS)))).sort((a, b) =>
        rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, "zh-CN"));
      if (root.children.some(file => file.extension === "md")) {
        if (fixedLifeOrder) branches.push(root);
        else branches.unshift(root);
      }
      if (rootPath === "手工项目") makingSortFolders = branches;
      tree.addClass("pwn-category-masonry");
      let state = folderFilters.get(tree);
      if (!state) {
        const toolbar = tree === makingTree ? makingToolbar : lifeToolbar;
        const filter = toolbar.createEl("select", { attr: { "aria-label": "筛选分类" } });
        toolbar.prepend(filter);
        replaceNativeSelect(filter);
        state = { filter };
        folderFilters.set(tree, state);
      }
      const { filter } = state;
      const options = [["", "全部分类"], ...branches.map(folder => [folder.path, libraryLabel(folder.name)])];
      const signature = JSON.stringify(options);
      if (state.signature !== signature) {
        const selected = filter.value;
        filter.empty();
        if (rootPath === "手工项目") {
          filter.createEl("option", { value: "", text: "全部分类" });
          const projects = filter.createEl("optgroup", { attr: { label: "做项目" } });
          const reference = filter.createEl("optgroup", { attr: { label: "查资料" } });
          for (const folder of branches) {
            const group = folder.path === rootPath || isHandsOn(folder.path) ? projects : reference;
            group.createEl("option", { value: folder.path, text: libraryLabel(folder.name) });
          }
        } else {
          for (const [value, text] of options) filter.createEl("option", { value, text });
        }
        filter.value = options.some(([value]) => value === selected) ? selected : "";
        state.signature = signature;
      }
      filter.onchange = () => renderFolderTree(rootPath, tree, matches);
      const visibleBranches = filter.value ? branches.filter(folder => folder.path === filter.value) : branches;
      boardOrderDefaults.set(rootPath, branches.map(folder => folder.path));
      const shown = craftOrder("cards:" + rootPath, visibleBranches, folder => folder.path);
      const lanes = [tree.createDiv({ cls: "pwn-category-lane" }), tree.createDiv({ cls: "pwn-category-lane" })];
      for (const [index, folder] of shown.entries()) {
        const card = createCard(lanes[index % 2], "pwn-board-content-card");
        card.style.order = String(index);
        const files = filesIn(folder.path);
        folderCardHeader(card, folder, files.length, () => renderFolderTree(rootPath, tree, matches));
        if (!fixedLifeOrder) bindWorkbenchOrder(card, card.querySelector(".pwn-category-card-header"), folder.path, "cards:" + rootPath,
          tree, () => renderFolderTree(rootPath, tree, matches), "grid");
        const visible = files.filter(file => matches ? matches.has(file.path) : matchesMaking({ file, title: titleFor(file) }));
        folderRows(card, sortedFolderFiles(folder, visible).slice(0, BOARD_PREVIEW_LIMIT), folder.path);
      }
    };
    const render = () => {
      if (categoryPath) refreshCategory();
      if (board === "making") renderFolderTree("手工项目", makingTree);
      refreshVideo();
      renderHomeDue();
      renderLearning();
      renderTechniques();
      const available = [...referencesByPath.values()].filter(item => !projectByReference.has(item.file.path) && matchesMaking(item));
      const references = sortedCard(available, referenceCard, item => item.file.parent?.path);
      referenceResults.empty();
        rows(referenceResults.createEl("ul"), makingEntries(references, referenceCard), makingSearch.value.trim() ? "没有匹配的参考" : "暂无手工参考", () => "",
          false);
      const making = records.filter(record => record.kind === "project" && !record.file.basename.startsWith("00-") &&
        (record.hasProjectTitle || !/^\d{4}-\d{2}-\d{2}T|^未命名/.test(record.file.basename)));
      const isFinished = record => record.finished || ["已完成", "已完工", "完工", "completed", "done", "finished"].includes(record.status.toLowerCase());
      const projectDetails = record => record.latest ? record.latest.when.replace("T", " ") + " · " +
        (rowPreview(record.latest.body) || "有过程记录") : "";
      const ordered = sortedCard(making.filter(matchesMaking), projects, item => isFinished(item) ? "已完成" : item.status || "构思中");
      const shown = activeSection === projects && projectFilter.value !== "all"
        ? ordered.filter(record => isFinished(record) === (projectFilter.value === "finished"))
        : activeSection === projects ? ordered : ordered.filter(record => !isFinished(record));
      rows(projectRows, makingEntries(shown, projects), makingSearch.value.trim() ? "没有匹配的项目" : "暂无项目", projectDetails);
    };
    const refresh = async () => {
      const current = ++revision;
      try {
        const [result] = await Promise.all([this.store.list(), readSyncedVideoView()]);
        if (current !== revision) return;
        records = result;
        void refreshUpkeep();
        projectByReference = projectsByReference(result);
        referencesByPath = new Map(result.filter(record => record.kind === "reference").map(record => [record.file.path, record]));
        status.setText("");
        render();
      } catch (error) {
        if (current === revision) status.setText("读取记录失败：" + String(error));
      }
    };
    const captureRoot = () => this.plugin.directory("capture");
    const { panel: capturePanel, toolbar: captureToolbar } = createBoardPanel("pwn-capture-panel");
    const homeVideo = capturePanel.createDiv({ cls: "pwn-home-video" });
    homeVideo.append(video);
    const captureBoard = createCard(capturePanel, "pwn-board-content-card pwn-capture-board");
    captureBoard.after(homeVideo);
    const taskCard = createCard(capturePanel, "pwn-board-content-card pwn-home-tasks");
    homeVideo.after(taskCard);
    const homeProjects = createCard(capturePanel, "pwn-board-content-card pwn-home-projects");
    homeVideo.after(homeProjects);
    const renderHomeProjects = () => {
      homeProjects.empty();
      const head = homeProjects.createDiv({ cls: "pwn-project-header pwn-folder-heading pwn-category-card-header" });
      const title = head.createEl("h2").createEl("button", { cls: "pwn-link pwn-category-title pwn-view-entry",
        text: "手工项目推进", attr: { type: "button", title: "打开动手项目" } });
      title.onclick = () => openCategory(handsOnRoot);
      const files = this.app.vault.getMarkdownFiles().filter(file => {
        if (!isHandsOn(file.path)) return false;
        const status = this.app.metadataCache.getFileCache(file)?.frontmatter?.status;
        return !["已完成", "已发布"].includes(handsOnState(status));
      });
      const ordered = sortedFolderFiles({ path: handsOnRoot }, files);
      const actions = head.createDiv({ cls: "pwn-toolbar-actions" });
      actions.createEl("small", { cls: "pwn-toolbar-count", text: files.length + " 篇" });
      const sort = iconButton(actions, "排序", "list-filter", () => showCardSort(sort, handsOnRoot, "动手项目"));
      sort.setAttribute("aria-haspopup", "menu");
      sort.setAttribute("aria-expanded", "false");
      iconButton(actions, "新建手工项目", "plus", () => quickNote("video", handsOnRoot));
      if (!files.length) homeProjects.createEl("p", { cls: "pwn-empty", text: "暂无推进中的手工项目" });
      const cards = homeProjects.createDiv({ cls: "pwn-category-rows" });
      const list = cards.createEl("ul", { cls: "pwn-board-note-list pwn-project-card-grid" });
      for (const file of ordered.slice(0, 5)) {
        const data = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
        const row = list.createEl("li");
        const detail = row.createDiv({ cls: "pwn-category-note" });
        const name = titleFor(file);
        const button = detail.createEl("button", { cls: "pwn-link", text: name });
        button.onclick = () => void openDetail(file, () => showVideo(file));
        populateProjectCard(file, row, detail, button, name);
        addHandsOnPin(button, file);
        bindDeleteGesture(row, "删除", target => removeNote(file, name, undefined, undefined, target),
          () => button, () => moveNote(file, name), file.path, () => {
            renderHomeProjects();
            if (categoryPath) refreshCategory();
          });
        const status = projectStatusLabel(handsOnState(data.status));
        row.createSpan({ cls: "pwn-status-control pwn-home-project-status", text: status,
          attr: { "data-status-label": status } });
      }
    };
    const upkeepFolder = "99-系统与附件/订阅档案";
    const upkeepCard = createCard(lifeBoard, "pwn-board-content-card pwn-subscription-overview");
    lifeGrid.before(upkeepCard);
    let upkeepItems = [], upkeepRevision = 0;
    const upkeepDate = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value ?? "")) && Number.isFinite(Date.parse(value)) ? String(value) : "";
    const subscriptionAmount = value => {
      const text = String(value ?? "").normalize("NFKC").replace(/\*\*/g, "").trim();
      const match = /^(?:¥|CNY\s*|人民币\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?:\s*(?:元|CNY|人民币))?$/i.exec(text);
      if (!match) return undefined;
      const amount = Number(match[1].replace(/,/g, ""));
      return Number.isSafeInteger(Math.round(amount * 100)) ? amount : undefined;
    };
    const subscriptionNameKey = title => title.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
    const subscriptionMoney = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" });
    const subscriptionPasteTables = text => parameterTables(text.trim()
      .replace(/^\x60{3,}(?:markdown|md)?[ \t]*\r?\n([\s\S]*)\r?\n\x60{3,}[ \t]*$/i, "$1"));
    const subscriptionFieldTable = table => table.headers.length === 2 && /^(?:字段|项目|属性)$/.test(table.headers[0]);
    const recognizeSubscription = text => {
      const result = {};
      const tables = subscriptionPasteTables(text);
      if (tables.some(table => table.malformed)) throw new Error("表格有行与表头列数不一致");
      const keyValue = tables.length === 1 && subscriptionFieldTable(tables[0]);
      if (!keyValue && (tables.length > 1 || tables[0]?.rows.length > 1)) throw new Error("请使用批量导入预览");
      const table = tables[0];
      const pairs = !table ? [] : keyValue ? table.rows : table.headers.map((label, i) => [label, table.rows[0]?.[i]]);
      const input = table ? pairs.filter(([, value]) => value).map(([label, value]) => label + ": " + value).join("\n") : text;
      const lines = input.normalize("NFKC").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const dateIn = line => {
        const match = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?:日|\b)/.exec(line);
        if (!match) return "";
        const date = [match[1], match[2].padStart(2, "0"), match[3].padStart(2, "0")].join("-");
        const parsed = new Date(date + "T00:00:00Z");
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : "";
      };
      for (const line of lines) {
        const name = /^(?:服务名称|订阅名称|会员名称|服务|产品|会员|名称)\s*:\s*(.+)$/.exec(line);
        if (name) { result.title = name[1].trim(); continue; }
        const remark = /^(?:备注|说明)\s*:\s*(.+)$/.exec(line);
        if (remark) { result.note = remark[1].trim(); continue; }
        const price = /^(?:每期费用|每期金额|每期价格|订阅费用|费用|金额|价格|单价|每月费用|每季费用|每年费用)(?:\s*\((?:元|人民币|CNY)\))?\s*:\s*(.+)$/i.exec(line);
        if (price) {
          const amount = subscriptionAmount(price[1]);
          if (amount !== undefined) result.amount = amount;
          else result.invalidAmount = true;
          if (line.startsWith("每月费用")) result.period ||= "monthly";
          if (line.startsWith("每季费用")) result.period ||= "quarterly";
          if (line.startsWith("每年费用")) result.period ||= "yearly";
          continue;
        }
        if (/续费周期|订阅周期|计费周期/.test(line)) {
          if (/按月|月付|每月|月度/.test(line)) result.period = "monthly";
          else if (/按季|季付|每季|季度/.test(line)) result.period = "quarterly";
          else if (/按年|年付|每年|年度/.test(line)) result.period = "yearly";
        }
        const date = dateIn(line);
        if (date && /订阅日期|开通日期|订阅开始|本期开始/.test(line)) result.started = date;
        else if (date && /下次扣[费款]|预计扣[费款]|扣[费款]日期|下次付款|下次续[订费]|next billing/i.test(line)) result.charge = date;
        else if (date && /到期|失效|有效期至|有效至|expires?/i.test(line)) result.expires = date;
        if (/(?:自动续[订费]|auto.?renew)/i.test(line)) {
          if (/关闭|取消|已停|(?:^|[\s:])(?:否|未开启|未启用|off|disabled)(?:$|[\s,。])/i.test(line)) result.automatic = false;
          else if (/开启|已开通|已启用|(?:^|[\s:])(?:是|on|enabled)(?:$|[\s,。])/i.test(line)) result.automatic = true;
        }
      }
      const first = lines[0];
      if (!result.title && Object.keys(result).length && first && first.length <= 48 &&
          !/[:：]|到期|扣款|扣费|自动续|有效期|expires?|billing|auto.?renew/i.test(first) && !dateIn(first)) result.title = first;
      return result;
    };
    const subscriptionPeriods = { monthly: ["按月", 1], quarterly: ["按季", 3], yearly: ["按年", 12] };
    const advanceSubscriptionDate = (value, months) => {
      if (!value || !months) return "";
      const [year, month, day] = value.split("-").map(Number);
      const next = new Date(Date.UTC(year, month - 1 + months, 1));
      const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
      next.setUTCDate(Math.min(day, lastDay));
      return next.toISOString().slice(0, 10);
    };
    const recognizeSubscriptionLine = text => {
      const line = text.normalize("NFKC").replace(/^\s*(?:[-*•]\s+|\d+[.)、]\s*)/u, "").trim();
      const match = /^(.*?)\s*(?:¥|CNY\s*|人民币\s*)(\d[\d,]*(?:\.\d{1,2})?)\s*(?:元\s*)?\/\s*(月|季|季度|年)(?=\s|[,，;；。]|$)(.*)$/iu.exec(line);
      if (!match || !match[1].trim()) return null;
      const [, title, price, unit, remainder] = match;
      const tail = remainder.replace(/^[\s,，;；。]+/u, "").trim();
      const date = /\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}(?:日)?/u.exec(tail)?.[0];
      const parsed = recognizeSubscription(date ? (/扣[费款]|付款|续费日/u.test(tail) ? "扣费日期: " : "到期日期: ") + date : "");
      parsed.title = title.trim();
      const amount = subscriptionAmount(price);
      if (amount !== undefined) parsed.amount = amount;
      else parsed.invalidAmount = true;
      parsed.period = unit === "月" ? "monthly" : unit === "年" ? "yearly" : "quarterly";
      if (/手动续[费订]|关闭自动续[费订]|不自动续[费订]/u.test(tail)) parsed.automatic = false;
      else if (/自动续[费订]/u.test(tail)) parsed.automatic = true;
      const note = date && (parsed.expires || parsed.charge)
        ? tail.replace(date, "").replace(/^(?:到期|扣费|扣款)?[\s,，;；。]*$/u, "") : tail;
      if (note.trim()) parsed.note = note.trim();
      return parsed;
    };
    const subscriptionImportRows = text => {
      const tables = subscriptionPasteTables(text);
      if (tables.some(table => table.malformed)) throw new Error("表格有行与表头列数不一致");
      if (!tables.length) {
        const lines = text.trim().split(/\r?\n/).filter(line => line.trim() && !/^\s*\x60{3,}/u.test(line));
        if (lines.length < 2) return null;
        const rows = lines.map(recognizeSubscriptionLine);
        return rows.some(Boolean) ? rows.map((row, index) => row || { note: "未识别：" + lines[index].trim() }) : null;
      }
      if (tables.length === 1 && (subscriptionFieldTable(tables[0]) || tables[0].rows.length <= 1)) return null;
      if (tables.some(subscriptionFieldTable)) throw new Error("批量表格请把每项订阅放在单独一行");
      return tables.flatMap(table => table.rows.map(row => recognizeSubscription(
        table.headers.map((label, index) => label + ": " + row[index]).filter((_, index) => row[index]?.trim()).join("\n"))));
    };
    const subscriptionImportData = row => {
      const next = advanceSubscriptionDate(row.started, subscriptionPeriods[row.period]?.[1]);
      return {
        title: row.title, workbench_type: "subscription", created: new Date().toISOString(), subscription_started: row.started || "",
        subscription_period: row.period || "", subscription_automatic: row.automatic === true,
        subscription_stopped: false, subscription_expires: next || row.expires || "",
        subscription_charge: row.automatic === true ? next || row.charge || "" : "",
        ...(row.amount !== undefined ? { subscription_amount: row.amount } : {}),
        ...(row.note ? { subscription_note: row.note } : {}),
      };
    };
    const saveSubscriptionBatch = async rows => {
      const { vault } = this.app;
      await ensureFolder(vault, upkeepFolder);
      const existing = await Promise.all(vault.getMarkdownFiles().filter(file => inside(file.path, upkeepFolder))
        .map(async file => {
          const meta = parseYaml(splitReference(await vault.read(file)).yaml);
          return subscriptionNameKey(String(meta?.title || file.basename));
        }));
      const names = new Set(existing);
      const results = [];
      for (const row of rows) {
        try {
          const key = subscriptionNameKey(row.title);
          if (names.has(key)) throw new Error("同名订阅已存在");
          const name = cleanNoteTitle(row.title);
          if (!name || name.startsWith(".")) throw new Error("服务名称无法用于创建订阅");
          const path = namedNotePath(vault, upkeepFolder, name);
          await vault.create(path, "---\n" + stringifyYaml(subscriptionImportData(row)).trimEnd() + "\n---\n");
          names.add(key);
          results.push({ row });
        } catch (error) { results.push({ row, error: String(error.message ?? error) }); }
      }
      return results;
    };
    const editSubscription = entry => {
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-maintenance", "pwn-subscription-dialog");
      modal.setTitle(entry ? "编辑订阅" : "添加订阅");
      const form = modal.contentEl.createEl("form");
      const basic = form.createEl("section", { cls: "pwn-subscription-section" });
      basic.createEl("h3", { text: "基础信息" });
      const fields = basic.createDiv({ cls: "pwn-maintenance-fields" });
      const field = (name, type, value) => {
        const label = fields.createEl("label", { text: name });
        const input = label.createEl("input", { attr: { type } });
        input.value = value ?? "";
        return input;
      };
      const title = field("服务名称", "text", entry?.title);
      title.required = true;
      title.parentElement.classList.add("pwn-subscription-wide");
      const amount = field("每期费用（元）", "number", entry?.amount);
      amount.min = "0";
      amount.step = "0.01";
      amount.placeholder = "可选";
      const period = fields.createEl("label", { text: "续费周期" }).createEl("select");
      period.createEl("option", { value: "", text: "手动填写" });
      for (const [key, [label]] of Object.entries(subscriptionPeriods)) period.createEl("option", { value: key, text: label });
      period.value = entry?.period || "";
      const started = field("本期开始日期", "date", entry?.started);
      const expires = field("预计到期日期", "date", entry?.expires);
      const charge = field("预计扣费日期", "date", entry?.charge);
      const renewal = form.createEl("fieldset", { cls: "pwn-subscription-section pwn-subscription-renewal" });
      renewal.createEl("legend", { text: "续费设置" });
      const radio = (value, text) => {
        const label = renewal.createEl("label");
        const input = label.createEl("input", { attr: { type: "radio", name: "renewal", value } });
        label.append(text);
        return input;
      };
      const manual = radio("manual", "手动续费");
      const automatic = radio("automatic", "自动续费");
      const stopped = radio("stopped", "不再续订，停止提醒");
      let previousAutomatic = entry?.automatic === true;
      (entry?.stopped ? stopped : previousAutomatic ? automatic : manual).checked = true;
      const isAutomatic = () => stopped.checked ? previousAutomatic : automatic.checked;
      const syncDates = () => {
        const next = advanceSubscriptionDate(started.value, subscriptionPeriods[period.value]?.[1]);
        expires.readOnly = Boolean(next);
        charge.parentElement.hidden = Boolean(next) || !automatic.checked;
        if (!next) return;
        expires.value = next;
        charge.value = isAutomatic() ? next : "";
      };
      for (const input of [started, period]) input.addEventListener("input", syncDates);
      renewal.onchange = () => {
        if (!stopped.checked) previousAutomatic = automatic.checked;
        syncDates();
      };
      const recognize = form.createDiv({ cls: "pwn-subscription-paste", attr: { hidden: "" } });
      const paste = iconButton(modal.titleEl, "粘贴识别订阅", "clipboard-paste", () => {
        recognize.hidden = !recognize.hidden;
        paste.setAttribute("aria-expanded", String(!recognize.hidden));
        if (!recognize.hidden) source.focus();
        else if (batchMode) {
          source.value = "";
          source.dispatchEvent(new Event("input"));
        }
      });
      paste.addClass("pwn-paste-trigger");
      modal.titleEl.addClass("pwn-subscription-title");
      paste.setAttribute("aria-expanded", "false");
      const source = recognize.createEl("textarea", { attr: { rows: "4", "aria-label": "粘贴订阅信息",
        placeholder: entry ? "粘贴一项订阅说明或 Markdown 表格" : "粘贴会员清单或 Markdown 表格，每行一项" } });
      const feedback = recognize.createEl("small", { attr: { role: "status" } });
      const batchPreview = recognize.createDiv({ cls: "pwn-subscription-batch" });
      let batchMode = false;
      const previewBatch = rows => {
        batchMode = true;
        save.disabled = true;
        if (entry) {
          feedback.setText("请从「添加订阅」打开批量导入");
          return;
        }
        feedback.setText("已识别 " + rows.length + " 行，请核对并勾选要导入的订阅。");
        const existing = new Set(upkeepItems.filter(item => item.subscription).map(item => subscriptionNameKey(item.title)));
        const seen = new Set();
        const checks = rows.map(row => {
          const label = batchPreview.createEl("label", { cls: "pwn-subscription-batch-row" });
          const box = label.createEl("input", { attr: { type: "checkbox" } });
          const content = label.createDiv();
          content.createEl("strong", { text: row.title || "缺少服务名称" });
          const key = row.title ? subscriptionNameKey(row.title) : "";
          const duplicate = existing.has(key) || seen.has(key);
          if (key) seen.add(key);
          const meta = subscriptionImportData(row);
          const detail = [meta.subscription_started && "订阅 " + meta.subscription_started,
            meta.subscription_expires && "到期 " + meta.subscription_expires,
            subscriptionPeriods[row.period]?.[0], row.amount !== undefined ? subscriptionMoney.format(row.amount) + "／期" : "",
            row.automatic === undefined ? "" : row.automatic ? "自动续费" : "手动续费", row.note,
            duplicate ? "同名，已跳过" : "", row.invalidAmount ? "费用无法识别为人民币金额" : ""].filter(Boolean);
          if (detail.length) content.createEl("small", { text: detail.join(" · ") });
          box.disabled = !key || duplicate || !!row.invalidAmount;
          box.checked = !box.disabled;
          return { row, box, content };
        });
        const button = batchPreview.createEl("button", { cls: "mod-cta", attr: { type: "button" } });
        const selected = () => checks.filter(({ box }) => box.checked && !box.disabled).map(({ row }) => row);
        const updateButton = () => {
          const count = selected().length;
          button.setText("导入所选 · " + count + " 项");
          button.disabled = !count;
        };
        for (const { box } of checks) box.onchange = updateButton;
        updateButton();
        button.onclick = async () => {
          if (button.disabled) return;
          const pending = selected();
          button.disabled = form.inert = true;
          try {
            const results = await saveSubscriptionBatch(pending);
            const issues = results.filter(item => item.error);
            for (const result of results) {
              const check = checks.find(item => item.row === result.row);
              if (result.error) check.content.createEl("small", { text: result.error });
              else { check.box.checked = false; check.box.disabled = true; }
            }
            void refreshUpkeep();
            if (!issues.length) {
              modal.close();
              new Notice("已导入 " + results.length + " 项订阅");
            } else feedback.setText("已导入 " + (results.length - issues.length) + " 项，请查看其余条目的提示。");
          } catch (error) { feedback.setText("导入失败：" + String(error.message ?? error)); }
          finally { form.inert = false; updateButton(); }
        };
      };
      source.addEventListener("input", () => {
        batchMode = false;
        batchPreview.empty();
        save.disabled = false;
        let parsed;
        try {
          const rows = subscriptionImportRows(source.value);
          if (rows) { previewBatch(rows); return; }
          parsed = recognizeSubscriptionLine(source.value) || recognizeSubscription(source.value);
        } catch (error) { feedback.setText(String(error.message ?? error)); return; }
        const invalidAmount = parsed.invalidAmount;
        delete parsed.invalidAmount;
        if (parsed.amount !== undefined) amount.value = String(parsed.amount);
        if (parsed.note) note.value = parsed.note;
        if (parsed.period) period.value = parsed.period;
        if (parsed.title) title.value = parsed.title;
        if (parsed.started) started.value = parsed.started;
        if (parsed.expires) expires.value = parsed.expires;
        if (parsed.charge) charge.value = parsed.charge;
        if (typeof parsed.automatic === "boolean") {
          previousAutomatic = parsed.automatic;
          if (!stopped.checked) (parsed.automatic ? automatic : manual).checked = true;
        }
        syncDates();
        const names = Object.keys(parsed).map(key => ({ title: "服务名称", started: "订阅日期", expires: "到期日", charge: "扣费日", automatic: "续费状态", period: "续费周期", note: "备注", amount: "每期费用" })[key]);
        const summary = names.length ? "已填入" + names.join("、") + "，请核对后保存。"
          : source.value.trim() ? "未识别到明确字段，可在下方手动填写。" : "";
        feedback.setText(summary + (invalidAmount ? " 费用无法识别为人民币金额，请手动核对。" : ""));
      });
      form.prepend(recognize);
      const notes = form.createEl("section", { cls: "pwn-subscription-section" });
      notes.createEl("h3", { text: "备注" });
      const note = notes.createEl("textarea", { cls: "pwn-subscription-note-input",
        attr: { rows: "3", placeholder: "补一句备注（可选）", "aria-label": "订阅备注" } });
      note.value = entry?.note || "";
      syncDates();
      let renewalEntry;
      if (entry?.history?.length) {
        const history = form.createEl("details", { cls: "pwn-subscription-section" });
        history.createEl("summary", { text: "续费历史 · " + entry.history.length + " 条" });
        const list = history.createEl("ul");
        for (const item of [...entry.history].reverse()) {
          list.createEl("li", { text: item.date + " · " + (item.amount === undefined ? "金额未记" : subscriptionMoney.format(item.amount)) });
        }
      }
      const paid = form.createEl("section", { cls: "pwn-subscription-section", attr: { hidden: "" } });
      paid.createEl("h3", { text: "本次续费" });
      const paidFields = paid.createDiv({ cls: "pwn-maintenance-fields" });
      const paidDate = paidFields.createEl("label", { text: "实际续费日期" }).createEl("input", { attr: { type: "date" } });
      const paidAmount = paidFields.createEl("label", { text: "实际支出（元）" }).createEl("input", {
        attr: { type: "number", min: "0", step: "0.01", placeholder: "可选" },
      });
      const footer = form.createDiv({ cls: "pwn-subscription-footer pwn-subscription-section" });
      if (entry) {
        const renew = footer.createEl("button", { cls: "pwn-subscription-renew", text: "已续费，开始下一期", attr: { type: "button" } });
        renew.onclick = () => {
          if (!period.value) { period.focus(); new Notice("请选择续费周期"); return; }
          if (!expires.value) { expires.focus(); new Notice("请先填写本期到期日"); return; }
          renewalEntry = true;
          paid.hidden = false;
          paidDate.required = true;
          paidDate.value = dayKey();
          started.value = expires.value;
          (previousAutomatic ? automatic : manual).checked = true;
          syncDates();
          renew.disabled = true;
          paidDate.focus();
        };
      }
      const actions = footer.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => modal.close();
      const save = actions.createEl("button", {
        text: entry ? "保存修改" : "保存", cls: "mod-cta", attr: { type: "submit" },
      });
      form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled || batchMode || !title.value.trim()) return;
        const price = subscriptionAmount(amount.value);
        if (amount.value && price === undefined) { new Notice("请输入有效的每期人民币费用"); return; }
        const actual = subscriptionAmount(paidAmount.value);
        if (renewalEntry && (!upkeepDate(paidDate.value) || paidAmount.value && actual === undefined)) {
          new Notice("请核对实际续费日期和支出");
          return;
        }
        save.disabled = true;
        const data = { title: title.value.trim(), workbench_type: "subscription",
          subscription_expires: expires.value, subscription_automatic: isAutomatic(), subscription_charge: charge.value,
          subscription_started: started.value, subscription_period: period.value, subscription_stopped: stopped.checked };
        try {
          const { vault, fileManager } = this.app;
          const remark = note.value.trim();
          if (remark) data.subscription_note = remark;
          if (price !== undefined) data.subscription_amount = price;
          if (entry) await fileManager.processFrontMatter(availableFile(entry.file), meta => {
            if (renewalEntry) {
              if (meta.subscription_history != null && !Array.isArray(meta.subscription_history)) throw new Error("无法识别原续费历史");
              if ((meta.subscription_started || "") !== entry.started || (meta.subscription_expires || "") !== entry.expires) {
                throw new Error("订阅日期已变化，请重新打开后续费");
              }
              meta.subscription_history = [...(meta.subscription_history || []), {
                date: paidDate.value, ...(actual === undefined ? {} : { amount: actual }),
              }];
            }
            Object.assign(meta, data);
            if (!remark) delete meta.subscription_note;
            if (price === undefined) delete meta.subscription_amount;
          });
          else {
            data.created = new Date().toISOString();
            await ensureFolder(vault, upkeepFolder);
            const path = namedNotePath(vault, upkeepFolder, cleanNoteTitle(data.title) || "订阅");
            await vault.create(path, "---\n" + stringifyYaml(data).trimEnd() + "\n---\n");
          }
          modal.close();
          void refreshUpkeep();
        } catch (error) { new Notice("订阅保存失败：" + String(error.message ?? error)); }
        finally { save.disabled = false; }
      };
      modal.open();
    };
    const upkeepText = (date, label) => {
      if (!date) return "待补日期";
      const days = Math.round((Date.parse(date) - Date.parse(dayKey())) / 86400000);
      return (label ? label + " " : "") + date + " · " + (days === 0 ? "今天" : days < 0 ? "已过 " + -days + " 天" : "剩 " + days + " 天");
    };
    const openHomeMaintenance = () => {
      const vault = this.app.vault;
      const root = HOME_MAINTENANCE;
      const devices = vault.getMarkdownFiles().filter(file => inside(file.path, root) || inside(file.path, LEGACY_HOME_MAINTENANCE))
        .sort((a, b) => a.basename.localeCompare(b.basename, "zh-CN"));
      const modal = new WorkbenchModal(this.app);
      modal.modalEl.addClass("pwn-modal", "pwn-compact-field-dialog");
      modal.setTitle("记录家庭维护");
      const form = modal.contentEl.createEl("form");
      let select;
      if (devices.length) {
        const device = form.createEl("div");
        device.style.marginBlockEnd = "10px";
        device.createEl("label", { text: "设备" }).style.display = "block";
        select = device.createEl("select", { attr: { "aria-label": "设备" } });
        select.style.inlineSize = "100%";
        for (const file of devices) select.createEl("option", { value: file.path, text: titleFor(file) });
        select.createEl("option", { value: "", text: "新建设备档案" });
      }
      const name = form.createEl("label", { text: "设备名称" });
      const input = name.createEl("input", { attr: { type: "text", maxlength: "100", placeholder: "例如净水器、家里照明" } });
      const sync = () => {
        name.style.display = select?.value ? "none" : "grid";
        name.style.gap = "5px";
        input.required = !select?.value;
      };
      if (select) select.onchange = sync;
      const actions = form.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消", attr: { type: "button" } }).onclick = () => modal.close();
      const next = actions.createEl("button", { cls: "mod-cta", text: "填写维护记录", attr: { type: "submit" } });
      form.onsubmit = async event => {
        event.preventDefault();
        if (next.disabled) return;
        next.disabled = true;
        try {
          let file = devices.find(note => note.path === select?.value);
          if (!file) {
            const title = cleanNoteTitle(input.value);
            if (!title || title !== input.value.trim() || title.startsWith(".")) throw new Error("请输入有效的设备名称");
            const existing = devices.filter(note => subscriptionNameKey(titleFor(note)) === subscriptionNameKey(title));
            if (existing.length) throw new Error("已有同名设备，请从列表选择");
            await ensureFolder(vault, root);
            const path = root + "/" + title + ".md";
            file = vault.getAbstractFileByPath(path);
            if (file && file.extension !== "md") throw new Error("已有同名文件夹");
            if (!file) file = await vault.create(path, "");
            schedule();
          }
          await openMaintenance(file);
          modal.close();
        } catch (error) { new Notice("无法打开维护记录：" + String(error.message ?? error)); }
        finally { next.disabled = false; }
      };
      sync();
      modal.open();
    };
    const subscriptionSummary = (subscriptions, now = new Date()) => {
      const today = dayKey(now);
      const end = new Date(now);
      end.setDate(now.getDate() + 30);
      const limit = dayKey(end);
      const active = subscriptions.filter(item => !item.stopped && (!item.expires || item.expires >= today));
      const costs = active.filter(item =>
        item.amount !== undefined && subscriptionPeriods[item.period]);
      const annual = costs.reduce((total, item) => total + item.amount * 12 / subscriptionPeriods[item.period][1], 0);
      const upcoming = subscriptions.filter(item => item.expires && item.expires >= today && item.expires <= limit)
        .sort((a, b) => a.expires.localeCompare(b.expires) || a.title.localeCompare(b.title, "zh-CN")).slice(0, 3);
      return { annual, activeCount: active.length, hasCosts: costs.length > 0, upcoming };
    };
    const subscriptionFilters = [
      ["all", "全部"], ["soon", "即将到期"], ["expired", "已到期"],
      ["automatic", "自动续费"], ["manual", "手动续费"], ["stopped", "不再续订"],
    ];
    const subscriptionSorts = [["expires", "到期时间"], ["cost", "年度折算费用"], ["name", "名称"], ["added", "添加时间"]];
    const subscriptionView = { query: "", filter: "all", sort: "expires", layout: "cards" };
    const expiryDays = item => item.expires ? Math.round((Date.parse(item.expires) - Date.parse(dayKey())) / 86400000) : undefined;
    const annualCost = item => item.amount !== undefined && subscriptionPeriods[item.period]
      ? item.amount * 12 / subscriptionPeriods[item.period][1] : undefined;
    const renewalLabel = item => item.stopped ? "不再续订" : item.automatic ? "自动续费" : "手动续费";
    const renderSubscriptionCountdown = (parent, item) => {
      const days = expiryDays(item);
      if (days === undefined) return;
      parent.createEl("small", { cls: "pwn-subscription-countdown " + (days < 0 ? "is-expired" : days <= 30 ? "is-soon" : ""),
        text: days < 0 ? "已到期 " + -days + " 天" : days === 0 ? "今天到期" : "剩余 " + days + " 天" });
    };
    const openSubscriptions = () => {
      subscriptionPageScroll = this.contentEl.scrollTop;
      subscriptionPageOpen = true;
      syncSections();
      renderUpkeep();
      this.contentEl.scrollTop = 0;
      subscriptionPage.querySelector("button")?.focus({ preventScroll: true });
    };
    const renderUpkeep = () => {
      upkeepCard.empty();
      const subscriptions = upkeepItems.filter(item => item.subscription);
      const { annual, activeCount, hasCosts, upcoming } = subscriptionSummary(subscriptions);
      const head = upkeepCard.createDiv({ cls: "pwn-project-header pwn-folder-heading" });
      const all = head.createEl("h2").createEl("button", { cls: "pwn-link pwn-category-title pwn-view-entry",
        text: "订阅管理", attr: { type: "button", "aria-label": "订阅管理，打开全部订阅" } });
      all.onclick = openSubscriptions;
      const stats = upkeepCard.createDiv({ cls: "pwn-subscription-costs", attr: { "aria-label": "订阅费用与数量" } });
      for (const [label, value] of [
        ["年度折算", hasCosts ? subscriptionMoney.format(annual) : "—"],
        ["月均费用", hasCosts ? subscriptionMoney.format(annual / 12) : "—"],
        ["订阅总数", subscriptions.length + " 项"],
      ]) {
        const cell = stats.createDiv();
        cell.createEl("small", { text: label });
        cell.createEl("strong", { text: value });
      }
      if (upcoming.length) {
        const list = upkeepCard.createEl("ul", { cls: "pwn-board-note-list pwn-subscription-upcoming",
          attr: { "aria-label": "未来 30 天内即将到期的订阅" } });
        for (const item of upcoming) {
          const row = list.createEl("li");
          row.createEl("button", { cls: "pwn-link", text: item.title, attr: { type: "button" } }).onclick = openSubscriptions;
          row.createEl("time", { text: item.expires + " · " + renewalLabel(item), attr: { datetime: item.expires } });
          renderSubscriptionCountdown(row, item);
        }
      }
      if (!subscriptionPageOpen) return;
      subscriptionPage.empty();
      const navigation = subscriptionPage.createDiv({ cls: "pwn-category-nav" });
      iconButton(navigation, "返回资料库", "arrow-left", () => {
        subscriptionPageOpen = false;
        syncSections();
        this.contentEl.scrollTop = subscriptionPageScroll;
        all.focus({ preventScroll: true });
      });
      navigation.createEl("h2", { text: "全部订阅" });
      navigation.createEl("span", { cls: "pwn-category-count", text: subscriptions.length + " 项" });
      iconButton(navigation, "添加订阅", "plus", () => editSubscription());
      const overview = subscriptionPage.createDiv({ cls: "pwn-subscription-page-stats", attr: { "aria-label": "订阅费用统计" } });
      for (const [label, amount, detail] of [
        ["预计年度支出", annual, activeCount + " 项有效订阅"],
        ["平均每月支出", annual / 12, ""],
      ]) {
        const metric = overview.createDiv({ cls: "pwn-subscription-metric" });
        metric.createEl("small", { text: label });
        metric.createEl("strong", { text: hasCosts || !activeCount ? subscriptionMoney.format(amount) : "—" });
        if (detail) metric.createEl("small", { text: detail });
      }
      const today = dayKey();
      const latest = subscriptions.flatMap(item => item.history.map(payment => ({ ...payment, title: item.title })))
        .filter(payment => payment.date <= today).sort((a, b) => b.date.localeCompare(a.date))[0];
      const renewal = overview.createDiv({ cls: "pwn-subscription-metric pwn-subscription-latest" });
      renewal.createEl("small", { text: "最近续费" });
      renewal.createEl("strong", { text: latest ? latest.title + " · " + (latest.amount === undefined ? "金额未记" : subscriptionMoney.format(latest.amount)) : "暂无续费记录" });
      if (latest) renewal.createEl("time", { text: latest.date, attr: { datetime: latest.date } });
      const tools = subscriptionPage.createDiv({ cls: "pwn-subscription-tools" });
      const search = tools.createEl("input", { attr: { type: "search", placeholder: "搜索订阅名称", "aria-label": "搜索订阅名称" } });
      search.value = subscriptionView.query;
      const selector = (label, options, key) => {
        const select = tools.createEl("select", { attr: { "aria-label": label } });
        for (const [value, text] of options) select.createEl("option", { value, text });
        select.value = subscriptionView[key];
        replaceNativeSelect(select);
        select.onchange = () => { subscriptionView[key] = select.value; draw(); };
      };
      selector("筛选订阅", subscriptionFilters, "filter");
      selector("排序", subscriptionSorts.map(([key, label]) => [key, "按" + label + "排序"]), "sort");
      const list = subscriptionPage.createEl("ul", { cls: "pwn-board-note-list pwn-subscription-list" });
      const switchView = iconButton(navigation, "", "list", () => {
        subscriptionView.layout = subscriptionView.layout === "cards" ? "list" : "cards";
        draw();
      });
      const draw = () => {
        const compact = subscriptionView.layout === "list";
        list.toggleClass("is-compact", compact);
        const switchLabel = compact ? "切换到卡片视图" : "切换到列表视图";
        switchView.setAttribute("aria-label", switchLabel);
        switchView.setAttribute("title", switchLabel);
        setIcon(switchView, compact ? "layout-grid" : "list");
        const query = subscriptionNameKey(subscriptionView.query);
        const visible = subscriptions.filter(item => {
          if (!subscriptionNameKey(item.title).includes(query)) return false;
          const days = expiryDays(item);
          switch (subscriptionView.filter) {
            case "soon": return days >= 0 && days <= 30;
            case "expired": return days < 0;
            case "automatic": return !item.stopped && item.automatic;
            case "manual": return !item.stopped && !item.automatic;
            case "stopped": return item.stopped;
            default: return true;
          }
        });
        const byName = (a, b) => a.title.localeCompare(b.title, "zh-CN");
        const byExpiry = (a, b) => {
          const rank = item => !item.expires ? 2 : expiryDays(item) < 0 ? 1 : 0;
          return rank(a) - rank(b) || (rank(a) === 1 ? b.expires.localeCompare(a.expires) : a.expires.localeCompare(b.expires));
        };
        const sorters = { expires: byExpiry, cost: (a, b) => (annualCost(b) ?? -1) - (annualCost(a) ?? -1),
          name: byName, added: (a, b) => b.added - a.added };
        visible.sort((a, b) => sorters[subscriptionView.sort](a, b) || byName(a, b));
        list.empty();
        if (!visible.length) list.createEl("li", { cls: "pwn-empty", text: subscriptions.length ? "没有符合条件的订阅" : "暂无订阅" });
        for (const item of visible) {
          const row = list.createEl("li", { cls: "pwn-interactive-row pwn-subscription-list-row" });
          const label = row.createDiv();
          const button = label.createEl("button", { cls: "pwn-link pwn-subscription-name", text: item.title });
          button.onclick = item.open;
          bindDeleteGesture(row, "删除订阅", target => removeNote(item.file, item.title, refreshUpkeep, undefined, target), () => button);
          const dates = [item.expires ? "到期 " + item.expires : "待补日期", renewalLabel(item),
            item.automatic && !item.stopped && item.charge && item.charge !== item.expires ? "扣费 " + item.charge : ""].filter(Boolean);
          label.createEl("small", { cls: "pwn-subscription-row-meta", text: dates.join(" · ") });
          if (item.note) label.createEl("small", { cls: "pwn-subscription-note-preview", text: item.note.replace(/\s+/g, " "), attr: { title: item.note } });
          const right = row.createDiv({ cls: "pwn-subscription-row-right" });
          if (item.amount !== undefined) {
            const price = right.createDiv();
            price.createEl("strong", { text: subscriptionMoney.format(item.amount) });
            price.createEl("small", { text: "／" + ({ monthly: "月", quarterly: "季", yearly: "年" }[item.period] || "期") });
          }
          renderSubscriptionCountdown(right, item);
        }
      };
      search.oninput = () => { subscriptionView.query = search.value; draw(); };
      draw();
    };
    const refreshUpkeep = async () => {
      const request = ++upkeepRevision;
      try {
        const { vault } = this.app;
        const files = vault.getMarkdownFiles().filter(file => [upkeepFolder, "手工项目", "生活资料"].some(root => inside(file.path, root)));
        const entries = await Promise.all(files.map(async file => {
          const markdown = await vault.cachedRead(file).catch(() => "");
          if (inside(file.path, upkeepFolder)) {
            let data;
            try { data = parseYaml(splitReference(markdown).yaml); } catch { return []; }
            if (data?.workbench_type !== "subscription") return [];
            const expires = upkeepDate(data.subscription_expires);
            const charge = upkeepDate(data.subscription_charge);
            const automatic = data.subscription_automatic === true;
            const item = { file, title: String(data.title || file.basename), subscription: true, expires, charge, automatic,
              note: typeof data.subscription_note === "string" ? data.subscription_note.trim() : "",
              amount: subscriptionAmount(data.subscription_amount),
              added: Date.parse(data.created) || file.stat.ctime || 0,
              history: Array.isArray(data.subscription_history) ? data.subscription_history
                .filter(item => upkeepDate(item?.date)).map(item => ({ date: item.date, amount: subscriptionAmount(item.amount) })) : [],
              started: upkeepDate(data.subscription_started), period: Object.hasOwn(subscriptionPeriods, data.subscription_period) ? data.subscription_period : "", stopped: data.subscription_stopped === true };
            const events = [{ date: expires, label: "到期" }, { date: automatic ? charge : "", label: "扣费" }]
              .filter(event => !item.stopped && event.date >= dayKey()).sort((a, b) => a.date.localeCompare(b.date));
            return [{ ...item, ...events[0], open: () => editSubscription(item) }];
          }
          const latest = new Map();
          for (const entry of readMaintenanceHistory(markdown)) {
            if (entry.mode !== "service" && entry.mode !== "replace") continue;
            const key = entry.mode + ":" + entry.part;
            if (!latest.has(key) || latest.get(key).date <= entry.date) latest.set(key, entry);
          }
          return [...latest.values()].map(entry => ({
            file, title: titleFor(file) + " · " + entry.part, date: upkeepDate(entry.next),
            label: "维护", open: () => void openDetail(file, () => showPlainCraft(file, titleFor(file))),
          }));
        }));
        if (request !== upkeepRevision) return;
        upkeepItems = entries.flat().sort((a, b) =>
          (a.date || "9999").localeCompare(b.date || "9999") || a.title.localeCompare(b.title, "zh-CN"));
        renderUpkeep();
        renderHomeDue();
      } catch (error) { if (request === upkeepRevision) new Notice("读取订阅与维护记录失败：" + String(error.message ?? error)); }
    };

    const homeDue = createCard(capturePanel, "pwn-home-due");
    homeDue.hidden = true;
    let videoDeadlines = [];
    const renderHomeDue = () => {
      const now = new Date();
      const end = new Date(now);
      end.setDate(now.getDate() + 14);
      const today = dayKey(now), limit = dayKey(end);
      const tasks = records.filter(record => record.kind === "task" && !record.completed)
        .flatMap(record => [...new Set([record.due, record.reminder.slice(0, 10)])]
          .filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= today && date <= limit)
          .sort().slice(0, 1).map(date => ({ file: record.file, title: record.title, date, open: () => void open(record.file) })));
      const upcoming = [...tasks, ...upkeepItems, ...videoDeadlines]
        .filter(item => item.date && item.date >= today && item.date <= limit)
        .sort((a, b) => a.date.localeCompare(b.date) || a.file.path.localeCompare(b.file.path));
      homeDue.hidden = captureView !== "home" || !upcoming.length;
      homeDue.empty();
      if (homeDue.hidden) return;
      homeDue.createEl("h2", { text: "近期提醒" });
      const renderRow = (parent, { title, date, open: openItem, label, description }) => {
        const row = parent.createDiv({ cls: "pwn-project-header" });
        row.createEl("button", { cls: "pwn-link", text: title, attr: description ? { title: description } : {} }).onclick = openItem;
        const time = row.createEl("time", { cls: "pwn-home-due-date", attr: { datetime: date } });
        const [dateLabel, countdown] = upkeepText(date, label || "").split(" · ");
        time.createSpan({ text: dateLabel });
        time.createSpan({ cls: "pwn-home-due-countdown", text: countdown });
      };
      upcoming.slice(0, 2).forEach(item => renderRow(homeDue, item));
      if (upcoming.length > 2) {
        const more = homeDue.createEl("details");
        more.createEl("summary", { text: "还有 " + (upcoming.length - 2) + " 项" });
        upcoming.slice(2).forEach(item => renderRow(more, item));
      }
    };
    let captureMonth = "", captureMonths = new Map();
    let captureMode = "list", calendarDate = dayKey();
    const captureModeButton = iconButton(captureToolbar, "切换到列表", "list", () => {
      captureMode = captureMode === "calendar" ? "list" : "calendar";
      expandedCaptureDays.clear();
      refreshCapture();
    });
    captureModeButton.hidden = true;
    const monthButton = captureToolbar.createEl("button", { text: "全部月份", cls: "pwn-select-trigger",
      attr: { type: "button", "aria-haspopup": "menu", "aria-expanded": "false" } });
    monthButton.hidden = true;
    captureModeButton.addClass("pwn-capture-mode-toggle");
    const captureMonthChoices = () => {
      const months = [...captureMonths].sort(([a], [b]) => b.localeCompare(a));
      const years = [...new Set(months.map(([month]) => month.slice(0, 4)))];
      const multiYear = years.length > 1;
      if (captureMode === "calendar") {
        const year = calendarDate.slice(0, 4);
        const currentMonth = calendarDate.slice(0, 7);
        return [
          ...Array.from(new Set([year, String(new Date().getFullYear()), ...years])).sort().reverse()
            .map(value => ({ value: value + currentMonth.slice(4), text: value + "年", group: "年份", selected: value === year })),
          ...Array.from({ length: 12 }, (_, index) => {
            const value = year + "-" + String(index + 1).padStart(2, "0");
            return { value, text: value, group: "月份", selected: value === currentMonth };
          }),
        ];
      }
      return [
        { value: "", text: "全部月份", selected: !captureMonth },
        ...years.map(value => ({ value, text: value + " 全年", selected: captureMonth === value })),
        ...months.map(([value, count]) => ({
          value, text: value + " · " + count + "天", selected: captureMonth === value,
          group: multiYear ? value.slice(0, 4) + "年" : "",
        })),
      ];
    };
    monthButton.onclick = () => choiceMenu(monthButton, "按月份筛选", captureMonthChoices(), value => {
      if (captureMode === "calendar") calendarDate = value + "-01";
      else captureMonth = value;
      refreshCapture();
    }, "start", { textOnly: true, menuClass: "pwn-capture-month-menu" });
    let captureView = "home";
    let historyQuery = "", historySearchOpen = false;
    const expandedCaptureDays = new Set();
    const diaryNav = captureBoard.createDiv({ cls: "pwn-diary-nav", attr: { hidden: "" } });
    const diaryBack = iconButton(diaryNav, "返回首页", "arrow-left", () => setCaptureView("home"));
    const diaryTitle = diaryNav.createEl("h2");
    const toHistory = diaryNav.createEl("button", { cls: "pwn-control pwn-diary-to-history",
      attr: { type: "button", title: "全部记录", "aria-label": "全部记录" } });
    toHistory.createSpan({ cls: "pwn-diary-history-text", text: "全部记录" });
    setIcon(toHistory.createSpan({ cls: "pwn-diary-history-symbol", attr: { "aria-hidden": "true" } }), "list");
    toHistory.onclick = () => setCaptureView("history");
    const historyButton = captureToolbar.createEl("button", { text: "全部记录", cls: "pwn-capture-history-toggle pwn-view-entry" });
    historyButton.empty();
    const historyIcon = historyButton.createSpan({ cls: "pwn-capture-history-icon", attr: { "aria-hidden": "true" } });
    setIcon(historyIcon, "history");
    const historyLabel = historyButton.createSpan({ cls: "pwn-capture-history-label", text: "全部记录" });
    const historyCount = historyButton.createSpan({ cls: "pwn-capture-history-count", attr: { "aria-hidden": "true" } });
    historyButton.onclick = () => setCaptureView("history");
    const setCaptureView = view => {
      const previous = captureView;
      if (previous === view) return;
      const home = view === "home", history = view === "history";
      const searchPanel = captureSearch.closest(".pwn-board-search");
      if (previous === "history") {
        historyQuery = captureSearch.value;
        historySearchOpen = !searchPanel.hidden;
      }
      captureView = view;
      captureBoard.toggleClass("pwn-capture-history", history);
      captureBoard.toggleClass("pwn-capture-today", view === "today");
      homeVideo.hidden = !home;
      taskCard.hidden = !home;
      homeProjects.hidden = !home;
      if (home) renderHomeProjects();
      renderHomeDue();
      diaryNav.hidden = home;
      diaryTitle.setText(history ? "" : "今日时间轴");
      diaryTitle.hidden = history;
      toHistory.hidden = home || history;
      captureToolbar.hidden = view === "today";
      monthButton.hidden = !history;
      captureModeButton.hidden = !history;
      captureSearchTrigger.hidden = !home;
      captureHistoryMore.hidden = !history;
      capturePanel.querySelector(".pwn-board-search-close").click();
      if (history) {
        captureSearch.value = historyQuery;
        if (historySearchOpen) {
          captureSearchTrigger.click();
          captureSearch.dispatchEvent(new Event("input"));
        }
      }
      historyButton.hidden = captureCompose.hidden = !home;
      captureDateControl.hidden = !home;
      if (home) refreshVideo();
      refreshCapture();
      this.contentEl.scrollTop = 0;
      const focus = home ? historyButton : diaryBack;
      focus.focus({ preventScroll: true });
    };
    const captureFilters = { mood: "", weather: "" };
    let markedDiaryOnly = false;
    const captureSourceModes = [
      { value: "diary", text: "只看日记", icon: "book-open" },
      { value: "both", text: "日记和日记外", icon: "layers" },
      { value: "outside", text: "只看日记外", icon: "video" },
    ];
    let captureSourceMode = "diary";
    const captureSearch = boardSearch(captureToolbar, capturePanel, "搜索随记", "搜索当前视图的标题或正文", () => refreshCapture(), captureRoot, () => captureView === "history");
    captureBoard.prepend(diaryNav, captureToolbar, captureSearch.closest(".pwn-board-search"));
    const captureSearchTrigger = captureToolbar.querySelector(".pwn-board-search-toggle");
    const captureHistoryMore = iconButton(captureToolbar, "记录筛选", "ellipsis", () => {
      const filters = Object.entries(captureConditions).map(([key, group]) => ({
        value: key, text: group.label, icon: group.icon, hint: (captureFilters[key] || "全部") + " ›",
      }));
      const sourceLabel = captureSourceModes.find(mode => mode.value === captureSourceMode).text;
      if (captureMonth || captureFilters.mood || captureFilters.weather || captureSearch.value.trim() || captureSourceMode !== "diary") {
        filters.push({ value: "clear", text: "清除筛选", icon: "filter-x" });
      }
      filters.unshift(
        { value: "marks", text: markedDiaryOnly ? "退出标记回看" : "标记回看", icon: "circle" },
        { value: "search", text: "搜索随记", icon: "search" },
        { value: "sources", text: "记录来源", icon: "layers", hint: sourceLabel });
      choiceMenu(captureHistoryMore, "记录操作", filters, key => {
        if (key === "marks") {
          markedDiaryOnly = !markedDiaryOnly;
          if (markedDiaryOnly) {
            captureSourceMode = "diary";
            captureMonth = captureFilters.mood = captureFilters.weather = "";
            captureSearch.value = "";
          }
          refreshCapture();
          return;
        }
        if (key === "search") { captureSearchTrigger.click(); return; }
        if (key === "sources") return choiceMenu(captureHistoryMore, "记录来源", captureSourceModes.map(mode => ({
          ...mode, selected: mode.value === captureSourceMode,
        })), value => { captureSourceMode = value; refreshCapture(); });
        if (key === "clear") {
          captureSourceMode = "diary";
          captureMonth = captureFilters.mood = captureFilters.weather = "";
          capturePanel.querySelector(".pwn-board-search-close")?.click();
          refreshCapture();
          return;
        }
        const { label, icon, choices } = captureConditions[key];
        choiceMenu(captureHistoryMore, "按" + label + "筛选", [
          { value: "", text: "全部" + label, icon, selected: !captureFilters[key] },
          ...choices.map(([value, emoji]) => ({ value, text: value, emoji, selected: captureFilters[key] === value })),
        ], value => { captureFilters[key] = value; refreshCapture(); }, "end", { menuClass: "pwn-capture-condition-menu" });
      });
    });
    captureHistoryMore.addClass("pwn-capture-history-more");
    captureHistoryMore.setAttribute("aria-haspopup", "menu");
    captureHistoryMore.hidden = true;
    captureHistoryMore.before(captureModeButton);
    const captureCompose = captureBoard.createDiv({ cls: "pwn-capture-compose" });

    const captureInput = timelineAppend(this.app, captureCompose, { path: captureRoot() + "/随时记录.md" });
    const dateLabel = captureInput.date.parentElement;
    captureInput.date.setAttribute("aria-label", "记录日期与时间");
    const captureDateControl = captureToolbar.createDiv({ cls: "pwn-capture-date-control" });
    historyButton.before(captureDateControl);
    const displayDate = captureDateControl.createSpan({ cls: "pwn-capture-date-display", attr: { "aria-hidden": "true" } });
    setIcon(displayDate.createSpan(), "calendar-days");
    const dateText = displayDate.createSpan();
    captureDateControl.append(captureInput.date);
    dateLabel.remove();
    const syncCaptureDate = () => {
      const value = captureInput.date.value;
      const date = new Date(value);
      const label = Number.isFinite(date.getTime())
        ? (date.getMonth() + 1) + "月" + date.getDate() + "日 周" + "日一二三四五六"[date.getDay()] + " " + value.slice(11, 16)
        : "选择日期与时间";
      dateText.setText(label);
      captureInput.date.setAttribute("aria-label", "记录日期与时间，" + label);
    };
    captureInput.date.addEventListener("input", syncCaptureDate);
    captureInput.date.addEventListener("change", syncCaptureDate);
    syncCaptureDate();
    captureInput.body.setAttribute("placeholder", "写点什么…");
    captureInput.body.rows = 2;
    let captureDay = dayKey(), rollover;
    const updateCaptureClock = () => {
      const now = new Date();
      const today = dayKey(now);
      const crossedDay = today !== captureDay;
      captureDay = today;
      captureInput.refreshDate(now);
      syncCaptureDate();
      if (crossedDay) void refreshUpkeep();
      if (crossedDay && board === "capture") {
        renderHomeDue();
        if (captureView === "home") this.contentEl.scrollTop = 0;
        refreshCapture();
      }
    };
    captureInput.body.addEventListener("focus", updateCaptureClock);
    const scheduleCaptureDay = () => {
      clearTimeout(rollover);
      updateCaptureClock();
      const next = new Date();
      next.setHours(24, 0, 0, 100);
      rollover = setTimeout(scheduleCaptureDay, Math.max(100, next.getTime() - Date.now()));
    };
    const doc = captureBoard.ownerDocument;
    this.registerDomEvent(doc, "visibilitychange", () => { if (!doc.hidden) scheduleCaptureDay(); });
    this.registerDomEvent(doc.defaultView, "focus", scheduleCaptureDay);
    this.register(() => clearTimeout(rollover));
    const captureImages = noteImages(captureInput.body, captureInput.tools, { pasteOnly: true });
    const upload = captureInput.tools.createEl("input", { attr: { type: "file", multiple: "" } });
    upload.hidden = true;
    const attachments = [];
    const pendingFiles = captureInput.form.createDiv({ cls: "pwn-capture-attachments" });
    const queueFile = file => {
      attachments.push(file);
      const chip = pendingFiles.createEl("button", { text: file.name + " ×", attr: { type: "button", "aria-label": "移除 " + file.name } });
      chip.onclick = () => { if (captureSave.disabled) return; attachments.splice(attachments.indexOf(file), 1); chip.remove(); };
    };
    const uploadButton = iconButton(captureInput.tools, "添加图片或附件", "paperclip", () => upload.click());
    uploadButton.addClass("pwn-capture-secondary-tool");
    upload.onchange = () => { Array.from(upload.files || []).forEach(queueFile); upload.value = ""; };
    let recorder, startingRecording = false;
    const voice = iconButton(captureInput.tools, "录制语音", "mic", async () => {
      if (recorder?.state === "recording") { recorder.stop(); return; }
      if (startingRecording || recorder) return;
      startingRecording = true;
      let stream;
      try {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("当前客户端不支持录音");
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!voice.isConnected || board !== "capture") { stream.getTracks().forEach(track => track.stop()); return; }
        const chunks = [];
        const session = recorder = new MediaRecorder(stream);
        session.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        const finish = () => {
          stream.getTracks().forEach(track => track.stop());
          recorder = undefined;
          voice.setAttribute("aria-pressed", "false");
          voice.setAttribute("aria-label", "录制语音");
          voice.title = "录制语音";
          setIcon(voice, "mic");
        };
        session.onstop = () => {
          finish();
          if (!voice.isConnected || !chunks.length) return;
          const type = session.mimeType || chunks[0].type || "audio/webm";
          const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
          queueFile(new File(chunks, "语音-" + Date.now() + "." + ext, { type }));
        };
        session.onerror = () => { finish(); new Notice("录制语音失败"); };
        session.start();
        voice.setAttribute("aria-pressed", "true");
        voice.setAttribute("aria-label", "停止录音");
        voice.title = "停止录音";
        setIcon(voice, "square");
      } catch (error) {
        stream?.getTracks().forEach(track => track.stop());
        recorder = undefined;
        new Notice("无法录音：" + String(error.message ?? error));
      } finally { startingRecording = false; }
    });
    this.register(() => { if (recorder?.state === "recording") recorder.stop(); });
    voice.addClass("pwn-capture-secondary-tool");
    const captureSelection = { weather: "", mood: "" };
    let captureMark = "";
    const conditionChips = captureInput.form.createDiv({ cls: "pwn-capture-conditions" });
    captureInput.tools.before(conditionChips);
    const renderConditions = () => {
      conditionChips.empty();
      for (const [key, group] of Object.entries(captureConditions)) {
        const choice = group.choices.find(([value]) => value === captureSelection[key]);
        if (!choice) continue;
        const chip = conditionChips.createEl("button", {
          text: choice[1] + " " + choice[0] + " ×",
          attr: { type: "button", "aria-label": "清除" + group.label + "：" + choice[0] },
        });
        chip.onclick = () => {
          if (captureSave.disabled) return;
          captureSelection[key] = "";
          renderConditions();
        };
      }
      const mark = diaryMarks.find(([value]) => value === captureMark);
      if (mark) {
        const chip = conditionChips.createEl("button", { attr: { type: "button", "aria-label": "清除标记：" + mark[1] } });
        drawMarkColors(chip, new Set([mark[0]]));
        chip.append(" " + mark[1] + " ×");
        chip.onclick = () => {
          if (captureSave.disabled) return;
          captureMark = "";
          renderConditions();
        };
      }
      conditionChips.hidden = !conditionChips.childElementCount;
    };
    const tools = captureInput.tools;
    const editorActions = [
      ["关联笔记", "link"], ["有序列表", "list-ordered"], ["无序列表", "list"],
    ].map(([text, icon]) => ({ text, icon, button: tools.querySelector('button[aria-label="' + text + '"]') }));
    const sourceControls = [...tools.children].filter(control => control !== uploadButton);
    const originalTools = captureInput.form.createDiv({ attr: { hidden: "" } });
    originalTools.append(...sourceControls);

    const strip = tools.createDiv({ cls: "pwn-capture-tool-strip" });
    strip.append(uploadButton);
    const infoGroups = [
      ...Object.entries(captureConditions).map(([key, group]) => ({ key, ...group })),
      { key: "red", label: "红点", icon: "circle", choices: diaryMarks.slice(0, 3) },
      { key: "blue", label: "蓝点", icon: "circle", choices: diaryMarks.slice(3) },
    ];
    const menuContext = { visibleViewport: true };
    const info = iconButton(strip, "记录信息", "sliders-horizontal", () => {
      if (captureSave.disabled) return;
      choiceMenu(info, "记录信息", infoGroups.map(({ key, label, icon }) => ({ value: key, text: label, icon, hint: "›" })), key => {
        const group = infoGroups.find(item => item.key === key);
        const isCondition = Object.hasOwn(captureSelection, key);
        const selected = isCondition ? captureSelection[key] : captureMark;
        choiceMenu(info, group.label, [
          ...group.choices.map(([value, emoji]) => ({
            value, text: isCondition ? value : emoji, emoji: isCondition ? emoji : undefined,
            icon: group.icon, selected: value === selected,
          })),
          ...(group.choices.some(([value]) => value === selected) ? [{ value: "", text: "清除选择", icon: "x" }] : []),
        ], value => {
          if (isCondition) captureSelection[key] = value;
          else captureMark = value;
          renderConditions();
        }, "end", menuContext);
      }, "end", menuContext);
    });
    const more = iconButton(strip, "更多编辑工具", "ellipsis", () => {
      if (captureSave.disabled) return;
      const recording = recorder?.state === "recording";
      const actions = [
        ...editorActions,
        { text: recording ? "停止录音" : "录制语音", icon: recording ? "square" : "mic", button: voice },
      ].filter(action => action.button);
      choiceMenu(more, "更多编辑工具", actions.map((action, value) => ({ ...action, value })), index => {
        actions[index].button.click();
      }, "end", menuContext);
    });
    for (const trigger of [info, more]) {
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.onpointerdown = event => {
        if (captureInput.body === trigger.ownerDocument.activeElement) event.preventDefault();
      };
    }
    const captureSave = createSaveIcon(tools, "button", "保存记录");
    renderConditions();
    const captureRows = captureBoard.createDiv({ cls: "pwn-project-timeline pwn-capture-records" });

    const appendTimeline = (current, when, body) => {
      requireConflictFreeNote(current);
      const eol = current.includes("\r\n") ? "\r\n" : "\n";
      const section = splitReference(current).body;
      const time = formatTimelineStamp(when);
      const heading = timelineBoundary.test(section) ? "" : "## 记录时间轴" + eol + eol;
      const separator = !current || current.endsWith(eol + eol) ? "" : current.endsWith(eol) ? eol : eol + eol;
      return current + separator + heading + "### " + time + eol + eol + body.replace(/\r?\n/g, eol) + eol;
    };
    const syncCapture = (source, record) => {
      const app = this.app;
      const key = recordPinKey(source, record);
      const destinations = () => [
        [videoFolder(), "视频记录"], ["手工项目", "手工项目"], ["生活资料", "资料库"],
      ];
      const eligible = path => destinations().some(([root]) => inside(path, root)) &&
        !inside(path, bgmFolder()) && !inside(path, this.plugin.directory("reading"));
      const body = captureRecordContent(record.body).body.replace(/(!?\[\[)([^\]|#]+)([^\]]*\]\])/g, (whole, prefix, link, suffix) => {
        const target = app.metadataCache.getFirstLinkpathDest(link.trim(), source.path);
        return target ? prefix + target.path + suffix : whole;
      });
      const dialog = new WorkbenchModal(app);
      dialog.modalEl.addClass("pwn-modal", "pwn-sync-target");
      dialog.setTitle("存入文档");
      const search = dialog.contentEl.createEl("input", { attr: {
        type: "search", placeholder: "搜索已有文档，或输入新文档标题", "aria-label": "搜索或输入标题",
      } });
      const modes = dialog.contentEl.createDiv({ cls: "pwn-sync-modes", attr: { role: "group", "aria-label": "同步方式" } });
      const modeButtons = ["新建独立文档", "追加到已有文档"].map(text =>
        modes.createEl("button", { text, attr: { type: "button" } }));
      const searchRow = dialog.contentEl.createDiv();
      searchRow.append(search);
      const toolbar = dialog.contentEl.createDiv({ cls: "pwn-sync-create-bar" });
      const create = toolbar.createEl("button", { cls: "mod-cta pwn-sync-create", attr: { type: "button" } });
      const folderInput = toolbar.createEl("select", { attr: { "aria-label": "新文档目标文件夹" } });
      const updateFolders = () => {
        const selected = folderInput.value || this.plugin.syncTargetFolders.capture;
        const realFolders = app.vault.getAllLoadedFiles().filter(folderItem).map(folder => folder.path).filter(eligible);
        folderInput.empty();
        for (const [root, name] of destinations()) {
          const paths = realFolders.filter(path => inside(path, root)).sort((left, right) => left.localeCompare(right, "zh-CN"));
          if (!paths.length) continue;
          const group = folderInput.createEl("optgroup", { attr: { label: name } });
          for (const path of paths) group.createEl("option", { value: path, text: path === root ? name : path.slice(root.length + 1).replaceAll("/", " / ") });
        }
        if (realFolders.includes(selected)) folderInput.value = selected;
      };
      updateFolders();
      const folderButton = replaceNativeSelect(folderInput);
      const list = dialog.contentEl.createDiv({ cls: "pwn-sync-document-list", attr: { "aria-label": "已有文档", role: "group" } });
      let mode = 0;
      const fallbackTitle = cleanNoteTitle([...rowPreview(record.body)].slice(0, 28).join("")) || record.when.slice(0, 10) + " 随记";
      const newTitle = () => search.value.trim() ? cleanNoteTitle(search.value) : fallbackTitle;
      let busy = false;
      const sync = async (folder, title, write) => {
        if (busy) return;
        busy = true;
        list.inert = search.disabled = folderInput.disabled = create.disabled = true;
        try {
          await write();
          this.plugin.syncTargetFolders.capture = folder;
          this.plugin.captureSyncHistory[key] = true;
          dialog.close();
          schedule();
          new Notice("已同步到 " + title);
          void this.plugin.saveWorkbenchState(state => state).catch(error =>
            new Notice("同步已完成，记住目录失败：" + String(error.message ?? error)));
        } catch (error) {
          new Notice("同步失败：" + String(error.message ?? error));
        } finally {
          busy = false;
          list.inert = search.disabled = folderInput.disabled = false;
          create.disabled = !newTitle() || !folderInput.value;
        }
      };
      create.onclick = () => {
        const title = newTitle();
        const folder = folderInput.value;
        if (!title || !folder || !eligible(folder)) return;
        void sync(folder, title, async () => {
          const isVideo = inside(folder, videoFolder());
          if (!folderItem(app.vault.getAbstractFileByPath(folder))) throw new Error("目标文件夹已不存在");
          const data = { title, workbench_type: isVideo ? "video" : isHandsOn(folder) ? "handson" : "plain", created: new Date().toISOString() };
          if (isVideo || isHandsOn(folder)) data.status = videoStates[0];
          if (isVideoLibrary(folder)) data.established_date = dayKey();
          const header = "---\n" + stringifyYaml(data).trimEnd() + "\n---\n";
          await app.vault.create(namedNotePath(app.vault, folder, title), appendTimeline(header, record.writeWhen || record.when, body));
        });
      };
      const renderMatches = () => {
        toolbar.hidden = mode !== 0;
        list.hidden = mode === 0;
        search.placeholder = mode === 0 ? "输入标题，可留空" : "搜索已有文档";
        modeButtons.forEach((button, index) => {
          button.disabled = busy;
          button.setAttribute("aria-pressed", String(mode === index));
        });
        const title = newTitle();
        create.setText(title ? "＋ 新建「" + title + "」并同步" : "请输入有效标题");
        create.title = create.textContent;
        create.disabled = busy || !title || !folderInput.value;
        if (mode === 0) return;
        const query = search.value.trim().toLocaleLowerCase();
        list.empty();
        const candidates = app.vault.getMarkdownFiles().filter(file => file !== source && eligible(file.path))
          .sort((left, right) => right.stat.mtime - left.stat.mtime || left.path.localeCompare(right.path, "zh-CN"));
        for (const file of candidates) {
          const label = titleFor(file);
          if (!(label + " " + file.path).toLocaleLowerCase().includes(query)) continue;
          const row = list.createEl("button", { cls: "pwn-sync-document", attr: { type: "button" } });
          row.createSpan({ text: label });
          row.createEl("small", { text: file.path });
          row.onclick = () => {
            const folder = file.parent.path;
            if (!eligible(file.path) || app.vault.getAbstractFileByPath(file.path) !== file) {
              new Notice("目标文档已移出该板块");
              return;
            }
            void sync(folder, titleFor(file), () => app.vault.process(file, current => appendTimeline(current, record.writeWhen || record.when, body)));
          };
        }
        if (!list.childElementCount) list.createEl("p", { cls: "pwn-empty", text: "没有匹配的已有文档" });
        list.scrollTop = 0;
      };
      modeButtons.forEach((button, index) => { button.onclick = () => {
        if (busy) return;
        mode = index;
        search.value = "";
        updateFolders();
        renderMatches();
      }; });
      search.oninput = renderMatches;
      search.onkeydown = event => {
        if (event.isComposing || busy) return;
        if (event.key === "Enter" && mode === 0) { event.preventDefault(); create.click(); }
        else if (event.key === "ArrowDown") { event.preventDefault(); list.querySelector("button")?.focus(); }
      };
      list.onkeydown = event => {
        if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "ArrowDown" ? event.target.nextElementSibling : event.target.previousElementSibling || search;
        next?.focus();
      };
      const folderEvents = ["create", "delete", "rename"].map(event => app.vault.on(event, () => {
        if (!busy) { updateFolders(); renderMatches(); }
      }));
      dialog.onClose = () => {
        for (const event of folderEvents) app.vault.offref(event);
        const menu = activeChoiceMenus.get(folderButton.ownerDocument);
        if (menu?.trigger === folderButton) menu.close();
      };
      renderMatches();
      dialog.open();
      search.focus();
    };
    let captureRevision = 0, captureComponent;
    const renderCapture = async () => {
      const request = ++captureRevision;
      const reviewMarks = captureView === "history" && markedDiaryOnly;
      const sourceMode = captureView === "history" && !reviewMarks ? captureSourceMode : "diary";
      const files = sourceMode === "outside" ? [] : filesIn(captureRoot());
      const videoFiles = sourceMode === "diary" ? [] : this.app.vault.getMarkdownFiles().filter(file => isVideoLibrary(file.path));
      const [documents, sources] = await Promise.all([
        Promise.all(files.map(async file => ({ file, raw: await this.app.vault.cachedRead(file) }))),
        Promise.all(videoFiles.map(async file => {
          try { return { file, raw: await this.app.vault.cachedRead(file), sourceVideo: true }; }
          catch { return null; }
        })),
      ]);
      if (board !== "capture" || request !== captureRevision) return;
      if (captureComponent) this.removeChild(captureComponent);
      const component = captureComponent = this.addChild(new Component());
      captureRows.empty();
      const days = new Map();
      for (const { file, raw, sourceVideo } of [...documents, ...sources.filter(Boolean)]) {
        const { body, yaml } = splitReference(raw);
        const meta = parseYaml(yaml) || {};
        for (const record of projectTimeline(body, timelineFallback(file, yaml))) {
          if (!record.when || (sourceVideo ? !timelineDayKey(record) : isCapturePlaceholder(record))) continue;
          const date = record.when.slice(0, 10);
          if (!days.has(date)) days.set(date, []);
          days.get(date).push({ file, raw, offset: raw.length - body.length, record,
            title: String(meta.title || (sourceVideo ? file.basename : "")), sourceVideo });
        }
      }
      const today = dayKey();
      const recordedDates = [...days.keys()].sort().reverse();
      const historyText = "全部记录 · " + recordedDates.length + " 天";
      historyLabel.setText(historyText);
      historyCount.setText(recordedDates.length + " 天");
      historyButton.title = historyText;
      historyButton.setAttribute("aria-label", historyText);
      captureMonths = new Map();
      for (const date of recordedDates) {
        const month = date.slice(0, 7);
        captureMonths.set(month, (captureMonths.get(month) || 0) + 1);
      }
      if (captureMonth && ![...captureMonths.keys()].some(month => month.startsWith(captureMonth))) captureMonth = "";
      const captureHistory = captureView === "history";
      const todayView = captureView === "today";
      const calendar = captureHistory && !reviewMarks && captureMode === "calendar";
      const calendarMonth = calendarDate.slice(0, 7);
      const listRange = captureHistory && !calendar ? captureMonth : "";
      const rangeLabel = listRange.length === 4 ? listRange + " 全年" : listRange;
      monthButton.empty();
      setIcon(monthButton.createSpan({ attr: { "aria-hidden": "true" } }), "filter");
      monthButton.createSpan({ text: (calendar ? calendarMonth : rangeLabel || "全部月份") });
      const modeLabel = calendar ? "切换到列表" : "切换到日历";
      setIcon(captureModeButton, calendar ? "list" : "calendar-days");
      captureModeButton.title = modeLabel;
      captureModeButton.setAttribute("aria-label", modeLabel);
      const searchScope = captureHistory ? (calendar ? calendarMonth : rangeLabel || "全部月份") : "今日记录";
      captureSearch.placeholder = "搜索" + searchScope + "的标题或正文";
      captureSearch.setAttribute("aria-label", captureSearch.placeholder);
      const query = todayView ? "" : captureSearch.value.trim().toLocaleLowerCase();
      const activeFilters = captureHistory ? Object.entries(captureFilters).filter(([, value]) => value) : [];
      captureHistoryMore.setAttribute("aria-pressed", String(Boolean(listRange || activeFilters.length || sourceMode !== "diary")));
      captureHistoryMore.title = sourceMode === "diary" ? "记录筛选" : "记录筛选 · " + captureSourceModes.find(mode => mode.value === sourceMode).text;
      captureHistoryMore.setAttribute("aria-label", captureHistoryMore.title);
      const dayMatches = new Map();
      const dates = calendar ? recordedDates.filter(date => date.startsWith(calendarMonth))
        : captureHistory ? recordedDates.filter(date => !listRange || date.startsWith(listRange)) : [today];
      for (const date of dates) {
        const entries = days.get(date);
        if (!entries) continue;
        entries.sort((a, b) => a.record.when.localeCompare(b.record.when) || a.record.start - b.record.start);
        const daily = entries.find(entry => entry.file.path === captureRoot() + "/" + date.slice(0, 7) + "/" + date + ".md")
          || entries.find(entry => !entry.sourceVideo);
        const summary = entries.map(entry => rowPreview(entry.record.body)).find(Boolean) || "随时记录";
        const title = daily?.title || (captureHistory ? summary : [...summary].slice(0, 28).join(""));
        const matching = entries.filter(({ record, sourceVideo, title: sourceTitle }) => {
          const content = sourceVideo ? { body: record.body } : captureRecordContent(record.body);
          return (!reviewMarks || Boolean(content.mark)) && activeFilters.every(([key, value]) => content[key] === value)
            && (!query || [date, sourceVideo ? sourceTitle : title, content.body].join(" ").toLocaleLowerCase().includes(query));
        });
        if (matching.length) dayMatches.set(date, { daily, title, matching });
      }
      const periodDates = Object.keys(this.plugin.periodMarks).sort().reverse();
      if (reviewMarks) {
        const review = captureRows.createDiv({ cls: "pwn-calendar-nav" });
        review.createEl("strong", { text: "标记回看" });
        iconButton(review, "退出标记回看", "x", () => { markedDiaryOnly = false; refreshCapture(); });
        for (const date of periodDates) {
          const marker = captureRows.createEl("button", { cls: "pwn-link", attr: { type: "button" } });
          marker.createSpan({ text: date + " " });
          drawMarkColors(marker, new Set([this.plugin.periodMarks[date]]));
          marker.onclick = () => { markedDiaryOnly = false; captureMode = "calendar"; calendarDate = date; refreshCapture(); };
        }
      }
      if (calendar) {
        const [year, month] = calendarMonth.split("-").map(Number);
        const panel = captureRows.createDiv({ cls: "pwn-capture-calendar" });
        const nav = panel.createDiv({ cls: "pwn-calendar-nav" });
        const shiftMonth = delta => {
          calendarDate = dayKey(new Date(year, month - 1 + delta, 1));
          refreshCapture();
        };
        iconButton(nav, "上个月", "chevron-left", () => shiftMonth(-1));
        nav.createEl("strong", { text: calendarMonth });
        iconButton(nav, "下个月", "chevron-right", () => shiftMonth(1));
        const grid = panel.createDiv({ cls: "pwn-calendar-grid", attr: { role: "group", "aria-label": calendarMonth + "月历" } });
        for (const weekday of ["一", "二", "三", "四", "五", "六", "日"]) grid.createSpan({ text: weekday });
        const offset = (new Date(year, month - 1, 1).getDay() + 6) % 7;
        for (let index = 0; index < offset; index++) grid.createSpan({ attr: { "aria-hidden": "true" } });
        for (let number = 1; number <= new Date(year, month, 0).getDate(); number++) {
          const date = calendarMonth + "-" + String(number).padStart(2, "0");
          const count = dayMatches.get(date)?.matching.length || 0;
          const cell = grid.createEl("button", { text: String(number), cls: count ? "has-records" : "", attr: {
            type: "button", "aria-pressed": String(date === calendarDate), "aria-label": date + " · " + count + " 条",
          } });
          const marks = (days.get(date) || []).filter(entry => !entry.sourceVideo).map(entry => entry.record);
          const dots = cell.createSpan({ cls: "pwn-diary-calendar-marks" });
          const colors = new Set(marks.map(record => captureRecordContent(record.body).mark));
          colors.add(this.plugin.periodMarks[date]);
          drawMarkColors(dots, colors);
          if (dots.childElementCount) cell.setAttribute("aria-label", cell.getAttribute("aria-label") + " · " +
            Array.from(dots.children, dot => dot.getAttribute("aria-label")).join("、"));
          cell.onclick = () => { calendarDate = date; refreshCapture(); };
        }
      }
      const hits = query && !calendar ? captureRows.createDiv({ cls: "pwn-capture-hits" }) : null;
      const openTodayButton = preview => {
        const button = iconButton(preview, "查看今日时间轴", "book-open", () => setCaptureView("today"));
        button.addClass("pwn-diary-timeline-link");
      };
      const yesterday = new Date(today + "T12:00:00");
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayKey = dayKey(yesterday);
      const renderDiaryDate = (parent, date, count) => {
        const parsed = new Date(date + "T12:00:00");
        const valid = Number.isFinite(parsed.getTime());
        const label = valid ? (date.slice(0, 4) === today.slice(0, 4) ? "" : parsed.getFullYear() + "年") +
          (parsed.getMonth() + 1) + "月" + parsed.getDate() + "日" : date;
        const relative = date === today ? "今天" : date === yesterdayKey ? "昨天" : "";
        const weekday = valid ? "周" + "日一二三四五六"[parsed.getDay()] : "";
        if (relative) parent.createSpan({ cls: "pwn-diary-date-main", text: relative });
        parent.createEl("time", { cls: relative ? "pwn-diary-date-meta" : "pwn-diary-date-main",
          text: relative && weekday ? label + " " + weekday : label, attr: { datetime: date } });
        if (!relative && weekday) parent.createSpan({ cls: "pwn-diary-date-meta", text: weekday });
        parent.createSpan({ cls: "pwn-diary-date-count", text: count + " 条" });
      };
      const todayHeading = todayView ? captureRows.createDiv({ cls: "pwn-diary-today-date" }) : null;
      if (todayHeading) renderDiaryDate(todayHeading, today, dayMatches.get(today)?.matching.length ?? 0);
      let visible = 0;
      for (const [date, { daily, title, matching }] of dayMatches) {
        if (board !== "capture" || request !== captureRevision) return;
        if (calendar && date !== calendarDate) continue;
        visible++;
        if (captureView === "home") {
          const preview = captureRows.createDiv({ cls: "pwn-diary-preview" });
          const openDiary = file => void openDetail(file, () => showPlainCraft(file, title));
          const rows = preview.createDiv({ cls: "pwn-diary-preview-lines" });
          openTodayButton(preview);
          for (const { file, record } of matching.slice().reverse().slice(0, 2)) {
            const recordContent = captureRecordContent(record.body);
            const summary = rowPreview(recordContent.body) || diaryMarks.find(([value]) => value === recordContent.mark)?.[1] || "查看记录";
            const row = rows.createEl("button", { cls: "pwn-link pwn-diary-preview-row", attr: { type: "button", title: summary } });
            row.createEl("time", { text: record.when.slice(11, 16) || date });
            renderCaptureConditions(row, recordContent, ["weather"]);
            drawDiaryMarks(row, [record]);
            row.createSpan({ text: summary });
            row.onclick = () => openDiary(file);
          }
          continue;
        }
        const day = captureRows.createEl("section", { cls: "pwn-folder-group pwn-capture-day" });
        const head = day.createDiv({ cls: "pwn-project-header pwn-folder-heading" });
        const timeline = day.createDiv({ cls: "pwn-capture-day-records" });
        const setDayExpanded = open => {
          timeline.hidden = !open;
          if (dayToggle) {
            dayToggle.empty();
            const indicator = dayToggle.createSpan({ cls: "pwn-diary-expand-icon", attr: { "aria-hidden": "true" } });
            setIcon(indicator, open ? "chevron-down" : "chevron-right");
            renderDiaryDate(dayToggle, date, matching.length);
            if (!open) renderCaptureConditions(dayToggle, dayWeather, ["weather"]);
            drawDiaryMarks(dayToggle, matching.filter(entry => !entry.sourceVideo).map(entry => entry.record));
          }
          day.classList.toggle("is-expanded", open);
          dayToggle?.setAttribute("aria-expanded", String(open));
          if (open) expandedCaptureDays.add(date);
          else expandedCaptureDays.delete(date);
        };
        const dayToggle = captureHistory && !calendar
          ? head.createEl("button", { text: date + " · " + matching.length + " 条", cls: "pwn-capture-date-toggle pwn-view-entry", attr: { type: "button" } })
          : null;
        const dayWeather = dayToggle ? matching.map(({ record }) => captureRecordContent(record.body))
          .findLast(item => captureConditions.weather.choices.some(([value]) => value === item.weather)) : null;
        if (dayToggle) {
          head.addClass("pwn-capture-history-heading");
          dayToggle.onclick = event => {
            event.stopPropagation();
            setDayExpanded(timeline.hidden);
          };
          head.addEventListener("click", event => {
            if (!event.target.closest("button, input, a")) setDayExpanded(timeline.hidden);
          });
          setDayExpanded(reviewMarks || expandedCaptureDays.has(date));
        } else if (calendar) {
          head.createEl("time", { cls: "pwn-capture-calendar-day-label", text: date, attr: { datetime: date } });
        } else if (todayView) {
          head.hidden = true;
        } else if (Platform.isMobile) {
          head.createEl("time", { text: date });
        } else {
          head.createEl("time", { cls: "pwn-capture-today-label", text: "今日日记 · " + date, attr: { datetime: date } });
        }
        const openDiary = () => void openDetail(daily.file, () => showPlainCraft(daily.file, title));
        if (!dayToggle && daily) iconButton(todayHeading || head, "查看当天文档", "book-open", openDiary).addClass("pwn-capture-open-day");
        if (dayToggle) {
          const latest = matching.at(-1);
          const latestContent = latest.sourceVideo ? { body: latest.record.body } : captureRecordContent(latest.record.body);
          const excerpt = rowPreview(latestContent.body) || diaryMarks.find(([value]) => value === latestContent.mark)?.[1] || "查看当天记录";
          day.createDiv({ cls: "pwn-diary-day-preview", text: latest.sourceVideo ? latest.title + " · " + excerpt : excerpt });
        }
        if (!todayView && !calendar && !dayToggle && Platform.isMobile) {
          const titleButton = head.createEl("button", { text: title, cls: "pwn-link pwn-category-title pwn-inline-title pwn-board-entry-title", attr: { title: "双击修改当天标题" } });
          if (dayToggle) {
            head.prepend(titleButton);
            head.onclick = event => {
              if (event.detail === 1 && (event.target === titleButton || !event.target.closest("button, input"))) setDayExpanded(timeline.hidden);
            };
          }
          titleButton.ondblclick = () => {
            if (titleButton.hidden) return;
            titleButton.hidden = true;
            const input = head.createEl("input", { attr: { "aria-label": "当天标题" } });
            if (dayToggle) head.prepend(input);
            input.value = title;
            let cancel = false;
            input.onkeydown = event => {
              if (event.isComposing) return;
              if (event.key === "Escape") { cancel = true; input.blur(); }
              else if (event.key === "Enter") { event.preventDefault(); input.blur(); }
            };
            input.onblur = async () => {
              const value = input.value.trim();
              input.remove();
              titleButton.hidden = false;
              if (cancel || value === title) return;
              try {
                await this.app.fileManager.processFrontMatter(daily.file, data => { if (value) data.title = value; else delete data.title; });
                refreshCapture();
              } catch (error) { new Notice("保存标题失败：" + String(error.message ?? error)); }
            };
            input.focus();
            input.select();
          };
        }
        for (const { file, raw, offset, record, sourceVideo, title: sourceTitle } of matching) {
          const clock = sourceVideo ? /\d{2}:\d{2}$/.exec(record.timeLabel || "")?.[0] || "—" : record.when.slice(11, 16) || "—";
          const { step, content } = createTimelineItem(timeline, dayToggle || todayView || calendar ? clock : record.timeLabel);
          const recordContent = sourceVideo ? { body: record.body } : captureRecordContent(record.body);
          const header = step.querySelector(".pwn-timeline-item-header");
          renderCaptureConditions(header, recordContent);
          if (!sourceVideo) addDiaryMark(iconButton, header, this.app, file, raw, offset, record, renderCapture);
          if (hits) {
            const hit = hits.createEl("button", { cls: "pwn-link",
              text: [formatTimelineTimestamp(record.timeLabel), sourceVideo ? sourceTitle : "", rowPreview(record.body) || title].filter(Boolean).join(" · ") });
            hit.onclick = () => { if (dayToggle) setDayExpanded(true); step.scrollIntoView({ block: "center" }); step.focus({ preventScroll: true }); };
          }
          let markdownTarget = content;
          if (sourceVideo) {
            const origin = content.createEl("button", { cls: "pwn-link pwn-diary-video-source",
              text: "视频 · " + sourceTitle, attr: { type: "button", title: "打开原视频笔记" } });
            origin.onclick = () => void openDetail(file, () => showVideo(file));
            markdownTarget = content.createDiv();
          } else bindTimelineActions(step, file, raw, offset, record, renderCapture, undefined, false, [
            { value: "sync", text: "存入文档", icon: "send",
              hint: this.plugin.captureSyncHistory[recordPinKey(file, record)] ? "已同步" : "",
              run: () => syncCapture(file, record) },
          ]);
          await renderWorkbenchMarkdown(this.app, recordContent.body, markdownTarget, file.path, component);
        }
        if (dayToggle && daily && matching.some(entry => !entry.sourceVideo)) timeline.createEl("button", { text: "查看详情", cls: "pwn-link pwn-diary-day-detail",
          attr: { type: "button", "aria-label": "查看 " + date + " 的日记详情" } }).onclick = openDiary;
      }
      if (!visible && !(reviewMarks && periodDates.length)) {
        const emptyText = reviewMarks ? "没有匹配的标记记录" : calendar ? calendarDate + " · 没有匹配的记录"
          : query || activeFilters.length || listRange ? "没有匹配的随记"
          : captureHistory ? (sourceMode === "outside" ? "还没有日记外记录" : "还没有记录") : "今天还没有记录";
        if (captureView === "home") {
          const preview = captureRows.createDiv({ cls: "pwn-diary-preview" });
          preview.createEl("p", { cls: "pwn-empty", text: emptyText });
          openTodayButton(preview);
        } else {
          captureRows.createEl("p", { cls: "pwn-empty", text: emptyText });
          if (todayView) {
            const add = captureRows.createEl("button", { text: "补记今天", cls: "pwn-control", attr: { type: "button" } });
            add.onclick = () => {
              setCaptureView("home");
              captureInput.body.focus();
            };
          }
        }
      }
    };
    const refreshCapture = () => void renderCapture().catch(error => new Notice("读取随时记录失败：" + String(error.message ?? error)));
    captureSave.onclick = async () => {
      if (captureSave.disabled) return;
      updateCaptureClock();
      const body = captureInput.body.value.trim(), date = captureInput.date.value;
      if (recorder || startingRecording) { new Notice("请先结束录音"); return; }
      if (captureSave.disabled || !date || (!body && !captureImages.images.length && !attachments.length)) return;
      captureSave.disabled = captureInput.body.disabled = captureInput.date.disabled = uploadButton.disabled = voice.disabled = true;
      try {
        const { vault } = this.app;
        const folder = captureRoot() + "/" + date.slice(0, 7), destination = folder + "/" + date.slice(0, 10) + ".md";
        await ensureFolder(vault, folder);
        await this.store.withAttachments(destination, [...captureImages.images, ...attachments], async links => {
          const { weather, mood } = captureSelection;
          const metadata = weather || mood || captureMark
            ? "<!-- pwn-capture weather=" + weather + " mood=" + mood + (captureMark ? " mark=" + captureMark : "") + " -->" : "";
          const text = [metadata, body, ...links].filter(Boolean).join("\n\n");
          const file = vault.getAbstractFileByPath(destination);
          if (file?.extension === "md") return vault.process(file, current => appendTimeline(current, date, text));
          return vault.create(destination, appendTimeline("---\nworkbench_type: capture\n---", date, text));
        });
        captureInput.draft?.clear();
        captureInput.body.value = "";
        captureSelection.weather = captureSelection.mood = captureMark = "";
        renderConditions();
        captureImages.clear();
        attachments.length = 0;
        pendingFiles.empty();
        captureInput.resetDate();
        syncCaptureDate();
        finishInputSave(captureSave);
        refreshCapture();
      } catch (error) { new Notice("追加失败：" + String(error.message ?? error)); }
      finally { captureSave.disabled = captureInput.body.disabled = captureInput.date.disabled = uploadButton.disabled = voice.disabled = false; }
    };
    let timer;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (cancelRowTouch || cancelReorder) { schedule(); return; }
        closeDeleteMenu?.();
        void refresh();
        refreshLife();
        if (board === "capture" && !captureRows.contains(captureRows.ownerDocument.activeElement)) refreshCapture();
        if (activeSection === cnc) refreshCnc();
        this.renderTodayBar?.();
      }, 80);
    };
    const tabs = [[captureTab, captureRoot()], [videoTab, videoFolder()], [makingTab, "手工项目"], [lifeTab, "生活资料"]];
    const orderTabs = () => {
      for (const [tab] of craftOrder("tabs:/", tabs, item => item[1])) boardTabs.append(tab);
    };
    for (const [tab, key] of tabs) bindWorkbenchOrder(tab, tab, key, "tabs:/", boardTabs, orderTabs, "horizontal");
    orderTabs();
    scheduleCaptureDay();
    queuePurchaseRefresh();
    this.refreshFolders = schedule;
    this.register(() => { clearTimeout(timer); revision++; lifeRevision++; this.refreshFolders = undefined; });
    this.registerEvent(this.app.metadataCache.on("changed", file => schedule(file)));
    for (const event of ["create", "modify", "delete", "rename"]) {
      this.registerEvent(this.app.vault.on(event, (file, oldPath) => { refreshPurchasePath(file, oldPath); schedule(); }));
    }


    const todayBar = createCard(capturePanel, "pwn-today-bar");
    captureToolbar.after(todayBar);
    this.renderTodayBar = () => {
      const now = new Date();
      const today = dayKey(now);
      const notes = this.app.vault.getMarkdownFiles().filter(file => !file.path.startsWith("."));
      const frontmatter = file => this.app.metadataCache.getFileCache(file)?.frontmatter || {};
      const remainingTasks = purchaseGroups.flatMap(group => group.tasks).filter(task => !task.completed).length;
      const videoActive = notes.filter(file => inside(file.path, videoFolder())
        && /制作中|拍摄中|剪辑中|待剪辑/.test(String(frontmatter(file).status || ""))).length;
      const makingActive = notes.filter(file => isHandsOn(file.path)
        && /制作中|进行中|完善中/.test(String(frontmatter(file).status || ""))).length;
      const expiryLimit = dayKey(new Date(Date.now() + 14 * 24 * 60 * 60 * 1000));
      const expiring = notes.filter(file => {
        const data = frontmatter(file);
        const expires = String(data.subscription_expires || "").slice(0, 10);
        return data.workbench_type === "subscription" && expires && expires <= expiryLimit
          && data.subscription_stopped !== true;
      }).length;
      const editedToday = notes.filter(file => dayKey(new Date(file.stat.mtime)) === today).length;
      const recent = [...notes].sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, 3);
      todayBar.empty();
      const head = todayBar.createDiv({ cls: "pwn-today-head" });
      const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][now.getDay()];
      head.createEl("h2", { text: "今天 · " + (now.getMonth() + 1) + "月" + now.getDate() + "日 " + weekday });
      const actions = head.createDiv({ cls: "pwn-today-actions" });
      const action = (label, icon, run) => {
        const button = actions.createEl("button", { cls: "pwn-today-action", attr: { type: "button" } });
        setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), icon);
        button.createSpan({ text: label });
        button.onclick = run;
      };
      action("记一条", "pen-line", () => {
        switchBoard("capture");
        setTimeout(() => captureInput.body.focus({ preventScroll: true }), 60);
      });
      action("待办", "list-checks", () => openTaskOverview());
      action("搜索", "search", () => {
        switchBoard("capture");
        const panel = captureSearch.closest(".pwn-board-search");
        if (panel) panel.hidden = false;
        setTimeout(() => captureSearch.focus({ preventScroll: true }), 60);
      });
      action("新建项目", "plus", () => startProject());
      action("健康检查", "clipboard-check", () => this.plugin.openHealthCheck());
      const stats = todayBar.createDiv({ cls: "pwn-today-stats" });
      const stat = (label, value, run) => {
        const item = stats.createEl("button", { cls: "pwn-today-stat", attr: { type: "button" } });
        item.createSpan({ cls: "pwn-today-stat-value", text: String(value) });
        item.createSpan({ cls: "pwn-today-stat-label", text: label });
        item.onclick = run;
      };
      stat("未完成待办", remainingTasks, () => openTaskOverview());
      stat("视频进行中", videoActive, () => switchBoard("video"));
      stat("手工进行中", makingActive, () => switchBoard("making"));
      stat("订阅快到期", expiring, () => this.plugin.openHealthCheck());
      stat("今日已编辑", editedToday, () => switchBoard("capture"));
      if (recent.length) {
        const recentRow = todayBar.createDiv({ cls: "pwn-today-recent" });
        recentRow.createSpan({ cls: "pwn-today-recent-label", text: "最近编辑" });
        for (const file of recent) {
          const button = recentRow.createEl("button", { cls: "pwn-link", text: file.basename, attr: { type: "button", title: file.path } });
          button.onclick = () => void this.app.workspace.getLeaf(false).openFile(file);
        }
      }
    };
    this.renderTodayBar();

    this.runWorkbenchAction = action => {
      if (action === "capture") {
        switchBoard("capture");
        setTimeout(() => captureInput.body.focus({ preventScroll: true }), 60);
      } else if (action === "today") {
        switchBoard("capture");
      } else if (action === "tasks") {
        openTaskOverview();
      } else if (action === "search") {
        switchBoard("capture");
        const panel = captureSearch.closest(".pwn-board-search");
        if (panel) panel.hidden = false;
        setTimeout(() => captureSearch.focus({ preventScroll: true }), 60);
      }
    };
    syncSections();
    refreshCapture();
    await refresh();
    if (this.plugin.pendingWorkbenchAction) {
      const action = this.plugin.pendingWorkbenchAction;
      this.plugin.pendingWorkbenchAction = "";
      this.runWorkbenchAction(action);
    }
  }
}

module.exports = class WorkbenchPlugin extends Plugin {
  directory(key) {
    const vault = this.app.vault;
    const saved = this.directories[key];
    if (saved && folderItem(vault.getAbstractFileByPath(saved))) return saved;
    if (roots[key]) return roots[key];
    return key === "techniqueCapture" ? this.directory("techniques") + "/实操技巧" : this.directory("resources");
  }

  isConfig(path) {
    return inside(path, this.directory("config")) ||
      ["CNC", "激光雕刻机"].some(machine => inside(path, "手工项目/" + machine + "/设备信息"));
  }

  setDirectory(key, path) {
    if (path) this.directories[key] = path; else delete this.directories[key];
    return this.persistDirectories();
  }

  persistDirectories() {
    return this.saveWorkbenchState(state => state).then(() => {
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) leaf.view.refreshFolders?.();
    }).catch(error => new Notice("保存目录设置失败：" + String(error)));
  }

  remapCategoryViews(remap, storage) {
    const prefix = "pwn-hands-on-card-view:" + (this.app.appId || this.app.vault.getName()) + ":category:";
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    for (const key of keys) {
      if (!key?.startsWith(prefix)) continue;
      const path = key.slice(prefix.length);
      const next = remap(path);
      if (next === path) continue;
      const value = storage.getItem(key);
      if (value !== "cards" && value !== "list") continue;
      storage.setItem(prefix + next, value);
      storage.removeItem(key);
    }
  }

  followRename(file, old) {
    const remap = path => inside(path, old) ? file.path + path.slice(old.length) : path;
    if (folderItem(file)) {
      try { this.remapCategoryViews(remap, localStorage); } catch { /* View preferences are optional. */ }
    }
    let sortChanged = false;
    for (const [scope, paths] of Object.entries(this.craftOrder)) {
      const separator = scope.indexOf(":") + 1;
      const next = scope.slice(0, separator) + remap(scope.slice(separator));
      const ordered = paths.map(remap);
      if (next === scope && ordered.every((path, index) => path === paths[index])) continue;
      delete this.craftOrder[scope];
      this.craftOrder[next] = ordered;
      sortChanged = true;
    }
    const pins = [...this.pinned].map(key => inside(key, old) || key.startsWith(old + "#记录#") ? file.path + key.slice(old.length) : key);
    const hidden = this.hiddenCards.map(remap);
    const sortEntries = Object.entries(this.makingCardSort);
    const pathSettingsChanged = hidden.some((path, index) => path !== this.hiddenCards[index]) ||
      sortEntries.some(([path]) => remap(path) !== path);
    if (pathSettingsChanged) {
      this.hiddenCards = hidden;
      this.makingCardSort = Object.fromEntries(sortEntries.map(([path, mode]) => [remap(path), mode]));
    }
    if (sortChanged || pathSettingsChanged || pins.some(key => !this.pinned.has(key))) {
      this.pinned = new Set(pins);
      void this.saveWorkbenchState(state => state).catch(error => new Notice(String(error)));
    }
    if (!folderItem(file)) {
      if (Object.hasOwn(this.readingDisplay, old)) {
        void this.saveWorkbenchState(state => {
          const entries = { ...state.readingDisplay, [file.path]: state.readingDisplay[old] };
          delete entries[old];
          return { ...state, readingDisplay: entries };
        }).catch(error => new Notice("阅读显示设置更新失败：" + String(error)));
      }
      return;
    }
    let changed = false;
    for (const [key, root] of Object.entries(roots)) {
      if (!this.directories[key] && old === root) { this.directories[key] = file.path; changed = true; }
    }
    const parent = old.slice(0, old.lastIndexOf("/"));
    const name = old.slice(old.lastIndexOf("/") + 1);
    const hints = [
      ["reading", "life", /阅读笔记|读书笔记|reeden/i], ["video", "projects", /视频/],
      ["techniqueCapture", "techniques", /技巧/], ["referenceCapture", "resources", /灵感|手工/],
    ];
    for (const [key, root, pattern] of hints) {
      if (!this.directories[key] && parent === this.directory(root) && pattern.test(name)) {
        this.directories[key] = file.path;
        changed = true;
      }
    }
    const moved = path => typeof path === "string" && inside(path, old) ? file.path + path.slice(old.length) : path;
    for (const [key, path] of Object.entries(this.directories)) {
      const next = moved(path);
      if (next !== path) { this.directories[key] = next; changed = true; }
    }
    for (const [path, group] of Object.entries(this.groups)) {
      const next = moved(path);
      if (next !== path) { delete this.groups[path]; this.groups[next] = group; changed = true; }
    }
    if (changed) void this.persistDirectories();
  }

  async onload() {
    this.registerMarkdownPostProcessor(prepareResponsiveTables);
    const data = await this.loadData();
    const paths = key => Array.isArray(data?.[key]) ? [...new Set(data[key].filter(path => typeof path === "string"))] : [];
    this.order = { task: paths("task"), reference: paths("reference") };
    this.hiddenCards = paths("hiddenCards");
    this.craftOrder = Object.fromEntries(Object.entries(data?.craftOrder || {}).filter(([scope]) => !scope.startsWith("files:")));
    this.pinned = new Set(Array.isArray(data?.pinned) ? data.pinned.filter(key => typeof key === "string") : []);
    this.directories = data?.directories ?? {};
    this.groups = data?.groups ?? {};
    this.readingDisplay = data?.readingDisplay ?? {};
    this.makingCardSort = data?.makingCardSort ?? {};
    this.handsOnSort = ["status", "idea"].includes(data?.handsOnSort) ? data.handsOnSort : "recent";
    this.syncTargetFolders = data?.syncTargetFolders ?? {};
    this.captureSyncHistory = data?.captureSyncHistory ?? {};
    this.periodMarks = data?.periodMarks ?? {};
    this.trashOrigins = data?.trashOrigins ?? {};
    this.trashDeletedAt = data?.trashDeletedAt ?? {};
    this.addSettingTab(new WorkbenchSettings(this.app, this));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.followRename(file, oldPath)));
    this.registerView(VIEW, leaf => new WorkbenchView(leaf, this));
    const show = async action => {
      const workspace = this.app.workspace;
      const leaf = workspace.getLeavesOfType(VIEW)[0] ?? workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW, active: true });
      await workspace.revealLeaf(leaf);
      if (!action) return;
      if (leaf.view?.runWorkbenchAction) leaf.view.runWorkbenchAction(action);
      else this.pendingWorkbenchAction = action;
    };
    const open = action => void show(action).catch(error => new Notice("打开工作台失败：" + String(error)));
    this.addRibbonIcon("layout-dashboard", "打开个人工作台", open);
    this.addCommand({ id: "open", name: "打开个人工作台", callback: open });
    this.addCommand({ id: "quick-capture", name: "快速记一条", callback: () => open("capture") });
    this.addCommand({ id: "today", name: "打开今日记录", callback: () => open("today") });
    this.addCommand({ id: "tasks", name: "打开待办汇总", callback: () => open("tasks") });
    this.addCommand({ id: "search", name: "搜索工作台", callback: () => open("search") });
    this.addCommand({ id: "health", name: "工作台健康检查", callback: () => this.openHealthCheck() });
    this.addCommand({ id: "trash", name: "打开工作台废纸篓", callback: () => this.openTrash() });
    this.addCommand({ id: "check-update", name: "检查工作台更新", callback: () => void this.checkForUpdate(true) });
    setTimeout(() => void this.checkForUpdate(false), 10000);
  }

  async checkForUpdate(manual) {
    const base = "https://raw.githubusercontent.com/330-xmy/obsidian-personal-workbench/main/";
    try {
      if (!manual) {
        const last = Number(localStorage.getItem("personal-workbench-update-check") || 0);
        if (Date.now() - last < 12 * 60 * 60 * 1000) return;
      }
      localStorage.setItem("personal-workbench-update-check", String(Date.now()));
      const remote = (await requestUrl({ url: base + "manifest.json?t=" + Date.now() })).json;
      const newer = String(remote.version).split(".").map(Number);
      const current = String(this.manifest.version).split(".").map(Number);
      const isNewer = newer.some((part, index) => part !== (current[index] || 0)
        && newer.slice(0, index).every((value, i) => value === (current[i] || 0)) && part > (current[index] || 0));
      if (!isNewer) {
        if (manual) new Notice("个人工作台已是最新版本 " + this.manifest.version);
        return;
      }
      const dialog = new WorkbenchModal(this.app);
      dialog.setTitle("个人工作台有新版本");
      dialog.contentEl.createEl("p", { text: "当前 " + this.manifest.version + " → 新版 " + remote.version + "。更新会先备份旧版代码，装好后自动重载插件，笔记数据不受影响。" });
      const actions = dialog.contentEl.createDiv({ cls: "pwn-health-actions" });
      actions.createEl("button", { text: "稍后再说" }).onclick = () => dialog.close();
      const updateButton = actions.createEl("button", { cls: "mod-cta", text: "立即更新" });
      updateButton.onclick = async () => {
        updateButton.disabled = true;
        updateButton.setText("更新中…");
        try {
          const files = {};
          for (const name of ["main.js", "styles.css", "manifest.json"]) {
            files[name] = (await requestUrl({ url: base + name + "?t=" + Date.now() })).text;
          }
          if (files["main.js"].length < 100000 || !files["main.js"].includes("personal-workbench-next")) {
            throw new Error("下载到的代码不完整，已取消更新");
          }
          const adapter = this.app.vault.adapter;
          const dir = this.manifest.dir;
          const oldMain = await adapter.read(dir + "/main.js").catch(() => "");
          if (oldMain) await adapter.write(dir + "/main-backup.js", oldMain);
          for (const name of ["styles.css", "manifest.json", "main.js"]) {
            await adapter.write(dir + "/" + name, files[name]);
          }
          dialog.close();
          new Notice("已更新到 " + remote.version + "，正在重载插件…");
          const plugins = this.app.plugins;
          setTimeout(async () => {
            try {
              await plugins.disablePlugin(this.manifest.id);
              await plugins.enablePlugin(this.manifest.id);
              new Notice("个人工作台 " + remote.version + " 已生效");
            } catch { new Notice("更新已装好，重启 Obsidian 后生效"); }
          }, 300);
        } catch (error) {
          updateButton.disabled = false;
          updateButton.setText("立即更新");
          new Notice("更新失败：" + String(error.message ?? error));
        }
      };
      dialog.open();
    } catch (error) {
      if (manual) new Notice("检查更新失败，请确认网络：" + String(error.message ?? error));
    }
  }

  async trashNote(file) {
    const { vault } = this.app;
    const original = file.path;
    let before, raw;
    try {
      before = new Set(await vaultTrashNotes(vault.adapter));
      raw = await vault.read(file);
    } catch { /* Deletion still works if the adapter cannot enumerate the trash. */ }
    if (file.path !== original || vault.getAbstractFileByPath(original) !== file) throw new Error("笔记已移动或删除");
    await vault.trash(file, false);
    if (!before || raw === undefined) return;
    try {
      const added = (await vaultTrashNotes(vault.adapter)).filter(path => !before.has(path));
      const matches = (await Promise.all(added.map(async path =>
        await vault.adapter.read(path).catch(() => null) === raw ? path : null))).filter(Boolean);
      if (matches.length === 1) {
        this.trashOrigins[matches[0]] = original;
        this.trashDeletedAt[matches[0]] = Date.now();
        await this.saveWorkbenchState(state => state);
      }
    } catch { /* Older or untracked items can still be restored to a selected folder. */ }
  }


  openHealthCheck() {
    const { vault, metadataCache } = this.app;
    const notes = vault.getMarkdownFiles().filter(file => !file.path.startsWith("."));
    const today = dayKey();
    const staleBefore = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const expirySoon = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
    const expiryLimit = dayKey(expirySoon);
    const groups = [];
    const addGroup = (title, hint, items) => groups.push({ title, hint, items });

    addGroup("空笔记", "正文是空的，可以补内容或删掉。",
      notes.filter(file => file.stat.size === 0).map(file => ({ file, detail: file.path })));

    const broken = [];
    for (const [path, links] of Object.entries(metadataCache.unresolvedLinks || {})) {
      const file = vault.getAbstractFileByPath(path);
      if (!file || file.extension !== "md") continue;
      for (const link of Object.keys(links || {})) broken.push({ file, detail: path + " → [[" + link + "]]" });
    }
    addGroup("断掉的双链", "链接指向的笔记不存在，点开原笔记改一下链接或补建笔记。", broken);

    const referenced = new Set();
    for (const links of Object.values(metadataCache.resolvedLinks || {}))
      for (const target of Object.keys(links || {})) referenced.add(target);
    const orphans = vault.getFiles().filter(file =>
      file.extension !== "md" && !file.path.startsWith(".") && !referenced.has(file.path));
    addGroup("没被引用的附件", "图片或文件没有被任何笔记引用。确认不用了再删，这里只列出来，不会自动删除。",
      orphans.map(file => ({ file, detail: file.path })));

    const stale = [], expiring = [];
    for (const file of notes) {
      const data = metadataCache.getFileCache(file)?.frontmatter || {};
      const status = String(data.status || "");
      if (/制作中|进行中|拍摄中|剪辑中/.test(status) && file.stat.mtime < staleBefore)
        stale.push({ file, detail: status + " · 上次更新 " + dayKey(new Date(file.stat.mtime)) + " · " + file.path });
      const expires = String(data.subscription_expires || "").slice(0, 10);
      if (data.workbench_type === "subscription" && expires && expires <= expiryLimit && data.subscription_stopped !== true)
        expiring.push({ file, detail: (expires < today ? "已过期 " : "到期 ") + expires + " · " + file.path });
    }
    addGroup("订阅到期提醒", "14 天内到期或已经过期的订阅。", expiring);
    addGroup("久未更新的进行中项目", "状态是进行中、但超过 30 天没更新的。", stale);

    const byName = new Map();
    for (const file of notes) {
      const list = byName.get(file.basename) || [];
      list.push(file);
      byName.set(file.basename, list);
    }
    const duplicates = [];
    for (const [name, files] of byName)
      if (files.length > 1) for (const file of files) duplicates.push({ file, detail: name + " · " + file.path });
    addGroup("重名笔记", "同名笔记会让双链容易指错，改个名字更稳妥。", duplicates);

    const dialog = new WorkbenchModal(this.app);
    dialog.modalEl.addClass("pwn-modal", "pwn-health-modal");
    dialog.setTitle("工作台健康检查");
    const total = groups.reduce((sum, group) => sum + group.items.length, 0);
    dialog.contentEl.createEl("p", { cls: "pwn-health-summary",
      text: total ? "共发现 " + total + " 项，点任意一条可以打开对应文件。这里只检查，不会自动修改或删除任何东西。"
                  : "没有发现问题，工作台很健康。" });
    for (const group of groups) {
      if (!group.items.length) continue;
      const section = dialog.contentEl.createDiv({ cls: "pwn-health-group" });
      section.createEl("h3", { text: group.title + " · " + group.items.length });
      section.createEl("p", { cls: "pwn-health-hint", text: group.hint });
      const list = section.createEl("ul", { cls: "pwn-health-list" });
      for (const item of group.items.slice(0, 50)) {
        const row = list.createEl("li");
        const button = row.createEl("button", { cls: "pwn-health-item", attr: { type: "button" } });
        button.createSpan({ text: item.file.basename });
        button.createSpan({ cls: "pwn-health-detail", text: item.detail });
        button.onclick = () => {
          dialog.close();
          void this.app.workspace.getLeaf(false).openFile(item.file);
        };
      }
      if (group.items.length > 50)
        section.createEl("p", { cls: "pwn-health-hint", text: "只显示前 50 条，共 " + group.items.length + " 条。" });
    }
    dialog.open();
  }

  openTrash() {
    const { vault } = this.app, { adapter } = vault;
    const dialog = new WorkbenchModal(this.app);
    dialog.modalEl.addClass("pwn-modal", "pwn-trash-modal");
    dialog.setTitle("废纸篓");
    const controls = dialog.contentEl.createDiv({ cls: "pwn-trash-controls" });
    const search = collapsibleSearch(controls, "搜索已删除文档");
    const allLabel = controls.createEl("label");
    const selectAll = allLabel.createEl("input", { attr: { type: "checkbox" } });
    allLabel.createSpan({ text: "全选当前列表" });
    const sort = controls.createEl("select", { attr: { "aria-label": "废纸篓排序" } });
    for (const [value, text] of [["new", "删除时间 · 最近"], ["old", "删除时间 · 最早"], ["large", "大小 · 从大到小"], ["small", "大小 · 从小到大"]]) {
      sort.createEl("option", { value, text });
    }
    const sortButton = replaceNativeSelect(sort);
    const list = dialog.contentEl.createDiv({ cls: "pwn-sync-document-list" });
    const destination = dialog.contentEl.createEl("select", { attr: { "aria-label": "恢复到文件夹" } });
    const folderButton = replaceNativeSelect(destination);
    const restore = dialog.contentEl.createEl("button", { text: "恢复", cls: "mod-cta", attr: { type: "button" } });
    const purge = dialog.contentEl.createEl("button", { text: "永久删除", cls: "mod-warning", attr: { type: "button" } });
    const checked = new Set(), stats = new Map();
    let notes = [], selected = "", busy = false;
    const folders = () => vault.getAllLoadedFiles().filter(folderItem).map(folder => folder.path)
      .filter(path => path && path !== "/" && !path.startsWith(".")).sort((a, b) => a.localeCompare(b, "zh-CN"));
    const syncButton = () => {
      restore.disabled = busy || !selected || !destination.value;
      purge.disabled = busy || !checked.size;
      purge.setText(checked.size ? "永久删除 · " + checked.size : "永久删除");
    };
    const choose = path => {
      selected = path;
      destination.empty();
      destination.createEl("option", { value: "", text: "选择恢复位置" });
      const origin = this.trashOrigins[path];
      const parent = origin?.includes("/") ? origin.slice(0, origin.lastIndexOf("/")) : "/";
      const choices = folders();
      if (origin && parent === "/") choices.unshift("/");
      for (const folder of choices) destination.createEl("option", { value: folder, text: folder === parent && origin ? folder + "（原位置）" : folder });
      if (origin && choices.includes(parent)) destination.value = parent;
      syncButton();
      renderList();
    };
    const filteredNotes = () => {
      const query = search.value.trim().toLocaleLowerCase();
      const value = path => ["large", "small"].includes(sort.value) ? stats.get(path)?.size
        : this.trashDeletedAt[path] || stats.get(path)?.mtime;
      const ascending = ["old", "small"].includes(sort.value);
      return notes.filter(path => (path + " " + (this.trashOrigins[path] || "")).toLocaleLowerCase().includes(query))
        .sort((a, b) => {
          const left = value(a), right = value(b);
          if (left == null || right == null) return Number(left == null) - Number(right == null) || a.localeCompare(b, "zh-CN");
          return (ascending ? left - right : right - left) || a.localeCompare(b, "zh-CN");
        });
    };
    const renderList = () => {
      list.empty();
      list.inert = busy;
      const query = search.value.trim().toLocaleLowerCase();
      const visible = filteredNotes();
      const count = visible.filter(path => checked.has(path)).length;
      selectAll.checked = !!visible.length && count === visible.length;
      selectAll.indeterminate = count > 0 && count < visible.length;
      selectAll.disabled = busy || !visible.length;
      for (const path of visible) {
        const original = this.trashOrigins[path];
        const line = list.createDiv({ cls: "pwn-trash-row" });
        const check = line.createEl("input", { attr: { type: "checkbox", "aria-label": "选择 " + (original || path).split("/").pop() } });
        check.checked = checked.has(path);
        check.onchange = () => {
          if (check.checked) checked.add(path); else checked.delete(path);
          if (checked.size === 1) choose([...checked][0]); else renderList();
        };
        const row = line.createEl("button", { cls: "pwn-sync-document", attr: { type: "button", "aria-pressed": String(path === selected) } });
        row.createSpan({ text: (original || path).split("/").pop().replace(/\.md$/i, "") });
        const stat = stats.get(path), deleted = this.trashDeletedAt[path];
        const date = deleted || stat?.mtime;
        const size = stat?.size;
        row.createEl("small", { text: [original || path.slice(7),
          date ? (deleted ? "删除 " : "文件时间 ") + new Date(date).toLocaleString() : "",
          size == null ? "" : size < 1024 ? size + " B" : (size / 1024).toFixed(1) + " KB",
        ].filter(Boolean).join(" · ") });
        row.onclick = () => choose(path);
      }
      if (!list.childElementCount) list.createEl("p", { cls: "pwn-empty", text: query ? "未找到匹配文档" : "废纸篓里没有文档" });
      syncButton();
    };
    destination.onchange = syncButton;
    sort.onchange = search.oninput = renderList;
    selectAll.onchange = () => {
      for (const path of filteredNotes()) { if (selectAll.checked) checked.add(path); else checked.delete(path); }
      renderList();
    };
    purge.onclick = () => {
      if (busy || !checked.size) return;
      const targets = notes.filter(path => checked.has(path) && safeTrashPath(path));
      if (!targets.length) return;
      const confirm = new WorkbenchModal(this.app);
      confirm.setTitle("永久删除 " + targets.length + " 篇文档？");
      confirm.contentEl.createEl("p", { text: "这些文档将从当前库的废纸篓移除，无法再在工作台恢复。" });
      const actions = confirm.contentEl.createDiv({ cls: "pwn-actions" });
      actions.createEl("button", { text: "取消" }).onclick = () => confirm.close();
      const remove = actions.createEl("button", { text: "确认永久删除", cls: "mod-warning" });
      remove.onclick = async () => {
        if (busy || remove.disabled) return;
        busy = remove.disabled = true;
        renderList();
        let failed = 0, removed = 0;
        for (const path of targets) {
          try {
            const current = await adapter.stat(path), listed = stats.get(path);
            if (current?.type !== "file" || current.size !== listed?.size || current.mtime !== listed?.mtime) {
              throw new Error("文件已变化，请重新打开废纸篓");
            }
            await adapter.remove(path);
            notes = notes.filter(value => value !== path);
            checked.delete(path);
            stats.delete(path);
            delete this.trashOrigins[path];
            delete this.trashDeletedAt[path];
            removed++;
          } catch { failed++; }
        }
        busy = false;
        confirm.close();
        if (!notes.includes(selected)) choose(""); else renderList();
        new Notice("已永久删除 " + removed + " 篇" + (failed ? "，失败 " + failed + " 篇" : ""));
        if (removed) void this.saveWorkbenchState(state => state).catch(() => {});
      };
    };
    restore.onclick = async () => {
      if (busy || !safeTrashPath(selected) || !destination.value) return;
      const source = selected, folder = destination.value;
      const name = (this.trashOrigins[source] || source).split("/").pop();
      if (!name || /[\\/:*?"<>|]/.test(name) || !/\.md$/i.test(name)) return;
      const target = folder === "/" ? name : folder + "/" + name;
      busy = true;
      destination.disabled = list.inert = true;
      syncButton();
      try {
        if (!folderItem(vault.getAbstractFileByPath(folder))) throw new Error("目标文件夹已不存在");
        if (await adapter.exists(target)) throw new Error("目标位置已有同名文档，请选其他文件夹");
        await adapter.rename(source, target);
        notes = notes.filter(path => path !== source);
        delete this.trashOrigins[source];
        delete this.trashDeletedAt[source];
        checked.delete(source);
        choose("");
        new Notice("已恢复：" + target);
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) leaf.view.refreshFolders?.();
        void this.saveWorkbenchState(state => state).catch(() => {});
      } catch (error) { new Notice("恢复失败：" + String(error.message ?? error)); }
      finally { busy = destination.disabled = list.inert = false; syncButton(); }
    };
    dialog.onClose = () => {
      const menu = activeChoiceMenus.get(folderButton.ownerDocument);
      if (menu?.trigger === folderButton || menu?.trigger === sortButton) menu.close();
    };
    choose("");
    dialog.open();
    void vaultTrashNotes(adapter).then(async paths => {
      await Promise.all(paths.map(async path => {
        const stat = await adapter.stat(path).catch(() => null);
        if (stat?.type === "file") stats.set(path, stat);
      }));
      notes = paths.filter(path => stats.has(path));
      renderList();
    })
      .catch(error => list.setText("无法读取废纸篓：" + String(error.message ?? error)));
  }

  saveReadingDisplay(path, display) {
    return this.saveWorkbenchState(state => ({ ...state, readingDisplay: { ...state.readingDisplay, [path]: display } }));
  }

  saveWorkbenchState(update) {
    const previous = this.stateQueue ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      const state = update({ ...this.order, readingDisplay: this.readingDisplay, hiddenCards: this.hiddenCards, periodMarks: this.periodMarks });
      await this.saveData({ ...state, periodMarks: state.periodMarks ?? this.periodMarks, handsOnSort: this.handsOnSort, makingCardSort: this.makingCardSort, directories: this.directories, groups: this.groups, pinned: [...this.pinned], craftOrder: this.craftOrder, syncTargetFolders: this.syncTargetFolders, captureSyncHistory: this.captureSyncHistory, trashOrigins: this.trashOrigins, trashDeletedAt: this.trashDeletedAt });
      this.order = { task: state.task, reference: state.reference };
      this.readingDisplay = state.readingDisplay;
      this.hiddenCards = state.hiddenCards;
      this.periodMarks = state.periodMarks ?? this.periodMarks;
    });
    this.stateQueue = pending;
    return pending;
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW);
  }
};
