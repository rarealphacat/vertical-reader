const { Plugin, ItemView, MarkdownRenderer, PluginSettingTab, Setting, Notice, Platform, setIcon } = require("obsidian");
const VIEW = "vertical-reader";
const DEFAULTS = { fontSize: 20, lineHeight: 1.8, margin: 24, bottom: 100, font: "serif", quotes: true, titleRtl: false, direction: "rl", scroll: true, followFont: true, positions: {} };

class VerticalView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
    this.page = 0;
    this.pages = 1;
    this.ratio = 0;
    this.ready = false;
    this.token = 0;
  }
  getViewType() { return VIEW; }
  getDisplayText() { return this.file ? this.file.basename : "直排閱讀"; }
  getIcon() { return "book-open"; }
  getState() { return { file: this.file?.path }; }

  async setState(state, result) {
    await this.stopEdit();
    this.file = this.app.vault.getFileByPath(state?.file ?? "");
    await this.render();
    await super.setState(state, result);
    this.leaf.updateHeader?.();
    this.titleEl?.setText(this.getDisplayText());
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("vr-root");
    root.dataset.ignoreSwipe = "true";
    this.viewport = root.createDiv("vr-viewport");
    this.flow = this.viewport.createDiv("vr-flow markdown-rendered");
    this.flow.lang = "zh-Hant";
    this.status = root.createDiv("vr-status");
    const button = (text, label, d) => {
      const b = this.status.createEl("button", { text, attr: { "aria-label": label } });
      this.registerDomEvent(b, "click", () => this.turn(d));
    };
    button("◀", "向左（下一頁）", 1);
    this.label = this.status.createSpan();
    button("▶", "向右（上一頁）", -1);
    this.addAction("file-text", "返回一般模式", () => this.plugin.toNormal(this.leaf, this.file));
    this.editButton = this.addAction("pencil", "直排編輯", () => this.editing ? this.stopEdit() : this.startEdit());
    this.editor = root.createEl("textarea", { cls: "vr-editor" });
    this.editor.lang = "zh-Hant";
    this.editor.hide();
    this.registerDomEvent(this.editor, "input", () => {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = window.setTimeout(() => this.flush(), 800);
    });
    for (const type of ["touchstart", "touchmove", "touchend"]) {
      this.registerDomEvent(this.editor, type, (e) => e.stopPropagation(), { passive: true });
    }

    let x = 0, y = 0;
    this.registerDomEvent(this.viewport, "touchstart", (e) => {
      e.stopPropagation();
      x = e.touches[0].clientX; y = e.touches[0].clientY;
    });
    this.registerDomEvent(this.viewport, "touchmove", (e) => {
      e.stopPropagation();
      if (!this.plugin.settings.scroll) e.preventDefault();
    }, { passive: false });
    this.registerDomEvent(this.viewport, "touchend", (e) => {
      e.stopPropagation();
      if (this.plugin.settings.scroll) return; // 捲動模式由系統處理
      if (!window.getSelection()?.isCollapsed) return; // 正在選取文字
      const dx = e.changedTouches[0].clientX - x;
      const dy = e.changedTouches[0].clientY - y;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) {
        e.preventDefault();
        this.turn(dx > 0 ? -this.sign() : this.sign());
      }
    }, { passive: false });

    // 滑鼠滾輪：向下 = 向左前進
    let wheelAt = 0;
    this.registerDomEvent(this.viewport, "wheel", (e) => {
      if (e.ctrlKey) return;
      const vertical = Math.abs(e.deltaY) > Math.abs(e.deltaX);
      if (this.plugin.settings.scroll) {
        if (!vertical) return;
        e.preventDefault();
        this.viewport.scrollLeft -= e.deltaY;
      } else {
        e.preventDefault();
        const delta = vertical ? e.deltaY : -e.deltaX;
        if (delta && Date.now() - wheelAt > 250) {
          wheelAt = Date.now();
          this.turn(delta > 0 ? 1 : -1);
        }
      }
    }, { passive: false });

    // 滑鼠拖曳
    let drag = null, dragged = false, hadSelection = false;
    const selecting = () => !window.getSelection()?.isCollapsed;
    this.registerDomEvent(this.viewport, "pointerdown", (e) => {
      dragged = false;
      hadSelection = selecting();
      if (e.pointerType === "mouse" && e.button === 1) e.preventDefault();
      if (e.pointerType === "mouse" && e.button === 1) drag = { start: e.clientX, last: e.clientX };
    });
    this.registerDomEvent(document, "pointermove", (e) => {
      if (!drag) return;
      if (Math.abs(e.clientX - drag.start) > 5) dragged = true;
      if (dragged && this.plugin.settings.scroll) this.viewport.scrollLeft -= e.clientX - drag.last;
      drag.last = e.clientX;
    });
    this.registerDomEvent(document, "pointerup", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.start;
      drag = null;
      if (!this.plugin.settings.scroll && Math.abs(dx) > 40) this.turn(dx > 0 ? 1 : -1);
    });
    this.registerDomEvent(this.viewport, "dragstart", (e) => e.preventDefault());

    // 方向鍵翻頁
    this.registerDomEvent(document, "keydown", (e) => {
      if (this.editing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (this.app.workspace.getActiveViewOfType(VerticalView) !== this) return;
      if (e.target.closest?.("input, textarea, select, .modal, .prompt")) return;
      const d = { ArrowLeft: 1, PageDown: 1, ArrowRight: -1, PageUp: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      this.turn(d);
    });

    this.registerDomEvent(this.viewport, "click", (e) => {
      if (dragged) { dragged = false; e.preventDefault(); return; }
      // 選取文字或點擊取消選取時不翻頁
      if ((selecting() || hadSelection) && !e.target.closest("a")) return;
      const link = e.target.closest("a");
      if (link) {
        if (link.hasClass("internal-link")) {
          e.preventDefault();
          this.app.workspace.openLinkText(link.dataset.href, this.file.path);
        }
        return;
      }
      const box = this.viewport.getBoundingClientRect();
      const pos = (e.clientX - box.left) / box.width;
      if (pos < 0.4) this.turn(-this.sign());
      else if (pos > 0.6) this.turn(this.sign());
    });
    this.registerDomEvent(this.flow, "load", () => this.layout(), { capture: true });

    this.registerDomEvent(this.viewport, "scroll", () => {
      if (!this.ready || !this.plugin.settings.scroll || !this.viewport.clientWidth) return;
      this.updateScroll();
      this.plugin.settings.positions[this.file.path] = this.ratio;
      this.plugin.save();
    });
    this.registerEvent(this.app.workspace.on("css-change", () => this.layout()));
    this.observer = new ResizeObserver(() => this.layout());
    this.observer.observe(this.viewport);
    this.registerEvent(this.app.vault.on("modify", async (f) => {
      if (f !== this.file) return;
      if (!this.editing) return this.render();
      const disk = await this.app.vault.read(f);
      // 其他裝置同步了新內容，且本機未作修改：直接載入
      if (this.editing && disk !== this.saved && !this.dirty()) {
        this.saved = disk;
        this.editor.value = disk;
      }
    }));
  }

  async onClose() {
    await this.flush();
    this.observer?.disconnect();
  }

  normalized(text) { return text.replace(/\r\n/g, "\n"); }
  dirty() { return this.editor.value !== this.normalized(this.saved); }

  async startEdit() {
    if (!this.file) return;
    const file = this.file;
    const text = await this.app.vault.read(file);
    if (file !== this.file) return;
    this.saved = text;
    this.editing = true;
    this.editor.value = text;
    this.viewport.hide();
    this.status.hide();
    this.editor.show();
    this.editor.style.fontSize = this.fontSize() + "px";
    this.editor.style.fontFamily = this.plugin.settings.font;
    this.editor.scrollLeft = this.sign() * this.ratio * (this.editor.scrollWidth - this.editor.clientWidth);
    setIcon(this.editButton, "check");
  }

  flush() {
    window.clearTimeout(this.saveTimer);
    const file = this.file;
    this.queue = (this.queue ?? Promise.resolve()).then(async () => {
      if (!this.editing || file !== this.file || !this.dirty()) return;
      const text = this.editor.value;
      let conflict = false;
      await this.app.vault.process(file, (disk) => {
        conflict = disk !== this.saved;
        if (conflict) return disk;
        this.saved = text;
        return text;
      });
      if (conflict) {
        const path = file.path.replace(/\.md$/, ` (衝突副本 ${Date.now()}).md`);
        await this.app.vault.create(path, text);
        this.saved = text;
        new Notice("檔案已在其他地方修改，您的版本已另存為衝突副本");
      }
    }).catch(() => new Notice("儲存失敗，請先複製您輸入的內容"));
    return this.queue;
  }

  async stopEdit() {
    if (!this.editing) return;
    await this.flush();
    if (this.dirty()) return; // 儲存失敗則停留在編輯模式
    const range = this.editor.scrollWidth - this.editor.clientWidth;
    if (range > 0) this.plugin.settings.positions[this.file.path] = Math.min(1, Math.abs(this.editor.scrollLeft) / range);
    this.editing = false;
    this.editor.hide();
    this.viewport.show();
    this.status.show();
    setIcon(this.editButton, "pencil");
    this.plugin.save();
    await this.render();
  }

  async render() {
    if (!this.file || !this.flow) return;
    this.titleEl?.toggleClass("vr-rtl-title", this.plugin.settings.titleRtl);
    const token = ++this.token;
    this.ready = false;
    const text = (await this.app.vault.cachedRead(this.file)).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    const holder = createDiv();
    await MarkdownRenderer.render(this.app, text, holder, this.file.path, this);
    if (token !== this.token) return;
    if (this.plugin.settings.quotes && /[\u4e00-\u9fff]/.test(text)) this.fixQuotes(holder);
    this.flow.empty();
    while (holder.firstChild) this.flow.appendChild(holder.firstChild);
    if (this.flow.querySelector("h1")?.textContent.trim() !== this.file.basename) {
      this.flow.prepend(createEl("h1", { cls: "vr-title", text: this.file.basename }));
    }
    this.ratio = this.plugin.settings.positions[this.file.path] ?? 0;
    this.ready = true;
    this.layout();
    window.setTimeout(() => this.layout(), 300);
  }

  fixQuotes(el) {
    const map = { "“": "「", "”": "」", "‘": "『", "’": "』" };
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (n.parentElement.closest("code, pre")) continue;
      // 英文的撇號 (don't) 保持不變
      n.nodeValue = n.nodeValue.replace(/(?<![A-Za-z])[“”‘’]|[“”‘’](?![A-Za-z])/g, (c) => map[c]);
    }
  }

  layout() {
    if (!this.ready) return;
    const s = this.plugin.settings;
    this.contentEl.style.setProperty("--vr-margin", s.margin + "px");
    this.contentEl.style.setProperty("--vr-bottom", (Platform.isMobile ? s.bottom : 8) + "px");
    this.contentEl.toggleClass("vr-ltr", s.direction === "lr");
    const w = this.viewport.clientWidth, h = this.viewport.clientHeight;
    if (!w || !h) return;
    const size = this.fontSize();
    const line = size * s.lineHeight;
    this.viewport.toggleClass("vr-scroll", s.scroll);
    if (s.scroll) {
      Object.assign(this.flow.style, {
        width: "auto", height: h + "px", marginLeft: "0", columnWidth: "auto", transform: "none",
        fontSize: size + "px", lineHeight: line + "px", fontFamily: s.font,
      });
      this.step = Math.max(1, Math.floor(w / line)) * line;
      const ratio = this.ratio;
      this.viewport.scrollLeft = this.sign() * ratio * (this.viewport.scrollWidth - w);
      this.updateScroll();
      return;
    }
    this.viewport.scrollLeft = 0;
    const width = Math.floor(w / line) * line; // 整數行，避免切半個字
    Object.assign(this.flow.style, {
      width: width + "px", height: h + "px", marginLeft: (w - width) / 2 + "px",
      columnWidth: h + "px", columnGap: "40px",
      fontSize: size + "px", lineHeight: line + "px", fontFamily: s.font,
    });
    this.step = h + 40;
    this.flow.style.transform = "none";
    this.pages = Math.max(1, Math.ceil((this.flow.scrollHeight + 40) / this.step - 0.05));
    this.show(Math.round(this.ratio * (this.pages - 1)));
  }

  // 由左至右為 1，由右至左為 -1
  sign() { return this.plugin.settings.direction === "lr" ? 1 : -1; }

  fontSize() {
    const s = this.plugin.settings;
    const own = parseFloat(getComputedStyle(document.body).getPropertyValue("--font-text-size"));
    return (s.followFont && own) || s.fontSize;
  }

  updateScroll() {
    const range = this.viewport.scrollWidth - this.viewport.clientWidth;
    const pos = Math.abs(this.viewport.scrollLeft);
    this.ratio = range > 0 ? Math.min(1, pos / range) : 0;
    this.label.setText(`${Math.round(this.ratio * 100)}%`);
  }

  show(page) {
    this.page = Math.min(Math.max(page, 0), this.pages - 1);
    this.flow.style.transform = `translateY(${-this.page * this.step}px)`;
    this.label.setText(`${this.page + 1} / ${this.pages}`);
  }

  turn(d) {
    if (!this.ready) return;
    if (this.plugin.settings.scroll) return this.viewport.scrollBy({ left: this.sign() * d * this.step });
    this.show(this.page + d);
    this.ratio = this.pages > 1 ? this.page / (this.pages - 1) : 0;
    this.plugin.settings.positions[this.file.path] = this.ratio;
    this.plugin.save();
  }
}

class Settings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const el = this.containerEl, s = this.plugin.settings;
    el.empty();
    const update = async (key, value) => {
      s[key] = value;
      await this.plugin.saveData(s);
      this.app.workspace.getLeavesOfType(VIEW).forEach((l) => l.view.render?.());
    };
    const slider = (name, key, min, max, stepSize) =>
      new Setting(el).setName(name).addSlider((c) => c.setLimits(min, max, stepSize)
        .setValue(s[key]).setDynamicTooltip().onChange((v) => update(key, v)));
    new Setting(el).setName("閱讀方向").addDropdown((c) => c
      .addOptions({ rl: "由右至左", lr: "由左至右" })
      .setValue(s.direction).onChange((v) => update("direction", v)));
    new Setting(el).setName("左右捲動").setDesc("關閉後改為逐頁翻閱").addToggle((c) => c
      .setValue(s.scroll).onChange((v) => update("scroll", v)));
    new Setting(el).setName("字體大小跟 Obsidian").addToggle((c) => c
      .setValue(s.followFont).onChange((v) => update("followFont", v)));
    slider("自訂字體大小（關閉上述選項後生效）", "fontSize", 14, 36, 1);
    slider("行距", "lineHeight", 1.4, 2.4, 0.1);
    slider("頁邊距", "margin", 8, 56, 4);
    slider("底部留空（手機）", "bottom", 0, 160, 4);
    new Setting(el).setName("字型").addDropdown((c) => c
      .addOptions({ serif: "明體／宋體", "sans-serif": "黑體" })
      .setValue(s.font).onChange((v) => update("font", v)));
    new Setting(el).setName("頂部書名由右至左").addToggle((c) => c
      .setValue(s.titleRtl).onChange((v) => update("titleRtl", v)));
    new Setting(el).setName("引號轉成「」").addToggle((c) => c
      .setValue(s.quotes).onChange((v) => update("quotes", v)));
  }
}

module.exports = class VerticalReader extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.registerView(VIEW, (leaf) => new VerticalView(leaf, this));
    this.addSettingTab(new Settings(this.app, this));
    this.addRibbonIcon("book-open", "切換直排閱讀", () => this.toggle());
    this.addCommand({ id: "toggle", name: "切換直排閱讀", callback: () => this.toggle() });
  }
  save() {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.saveData(this.settings), 500);
  }
  async toggle() {
    const current = this.app.workspace.getActiveViewOfType(VerticalView);
    if (current) return this.toNormal(current.leaf, current.file);
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") return new Notice("請先打開一個 Markdown 筆記");
    await this.app.workspace.getLeaf(false).setViewState({ type: VIEW, state: { file: file.path }, active: true });
  }
  async toNormal(leaf, file) {
    await leaf.view.flush?.();
    await leaf.setViewState({ type: "markdown", state: { file: file?.path }, active: true });
  }
};
