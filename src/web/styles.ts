/**
 * Zero-build CSS stylesheet served at `/assets/app.css`.
 * Design direction (Operate mode): Warm Archival Parchment & Deep Spruce Ink (Light) /
 * Deep Slate & Spruce-Mint Ink (Dark). Every color token satisfies WCAG AA >= 4.5:1 contrast.
 */
export const DASHBOARD_CSS = `/* ===== Tokens: Light (Warm Archival Parchment) & Dark (Deep Slate) ===== */
:root,
[data-theme="light"] {
  color-scheme: light;
  --bg-ground: #f4f1ea;
  --bg-surface: #fffdf9;
  --bg-subtle: #ebe5d9;
  --bg-hover: #e4ddd0;
  --bg-topbar: #163a3b;
  --fg-topbar: #f7f4ec;
  --fg-topbar-muted: #c2d6d5;

  --fg-primary: #1a1e23;
  --fg-secondary: #49525c;
  --fg-muted: #5a636e;

  --border: #d9d1c2;
  --border-strong: #bfb5a2;

  --accent: #174e4f;
  --accent-hover: #103a3b;
  --accent-fg: #ffffff;
  --accent-soft: #e2efef;
  --accent-soft-fg: #123e3f;

  --brand-fg: #f4f1ea;
  --brand-accent-soft: #9dd5d3;
  --brand-dot: #f2b950;

  --danger: #a61f24;
  --danger-hover: #83171b;
  --danger-bg: #fdeeee;
  --danger-border: #e5b4b6;

  --warn-fg: #7a4400;
  --warn-bg: #fdf3dc;
  --warn-border: #e5c683;

  --ok-fg: #155c35;
  --ok-bg: #e6f5ec;

  --shadow-sm: 0 1px 2px rgba(20, 26, 30, 0.06);
  --shadow-dialog: 0 18px 42px rgba(15, 22, 26, 0.22);

  --radius-sm: 6px;
  --radius-md: 12px;
  --radius-pill: 999px;

  --font-sans: "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, "Cascadia Mono", "SFMono-Regular", Consolas, monospace;

  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;
}

[data-theme="dark"] {
  color-scheme: dark;
  --bg-ground: #11161a;
  --bg-surface: #182026;
  --bg-subtle: #202a32;
  --bg-hover: #28343e;
  --bg-topbar: #0d1317;
  --fg-topbar: #eff2f5;
  --fg-topbar-muted: #9eb1bc;

  --fg-primary: #efece4;
  --fg-secondary: #bcc6cf;
  --fg-muted: #9aa7b3;

  --border: #2c3842;
  --border-strong: #41515e;

  --accent: #5ec0bd;
  --accent-hover: #7ad0cd;
  --accent-fg: #0b1819;
  --accent-soft: #1a3335;
  --accent-soft-fg: #a9e4e2;

  --brand-fg: #11161a;
  --brand-accent-soft: #1b4b4c;
  --brand-dot: #f2b950;

  --danger: #f0767b;
  --danger-hover: #f59397;
  --danger-bg: #32181a;
  --danger-border: #6b2b30;

  --warn-fg: #f7c96d;
  --warn-bg: #2e2412;
  --warn-border: #6b5220;

  --ok-fg: #6fd398;
  --ok-bg: #142c1e;

  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
  --shadow-dialog: 0 22px 48px rgba(0, 0, 0, 0.55);
}

/* ===== Base & Browser Surfaces ===== */
*,
*::before,
*::after {
  box-sizing: border-box;
}

html {
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.55;
  color: var(--fg-primary);
  background: var(--bg-ground);
  text-size-adjust: 100%;
}

body {
  margin: 0;
  min-height: 100vh;
  background: var(--bg-ground);
  color: var(--fg-primary);
  caret-color: var(--accent);
}

::selection {
  background: var(--accent-soft);
  color: var(--accent-soft-fg);
}

:focus-visible {
  outline: 2.5px solid var(--accent);
  outline-offset: 2px;
}

::-webkit-scrollbar {
  width: 9px;
  height: 9px;
}

::-webkit-scrollbar-track {
  background: var(--bg-ground);
}

::-webkit-scrollbar-thumb {
  background: var(--border-strong);
  border-radius: 999px;
  border: 2px solid var(--bg-ground);
}

[hidden] {
  display: none !important;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.skip-link {
  position: absolute;
  top: -48px;
  left: var(--space-4);
  z-index: 200;
  padding: var(--space-2) var(--space-4);
  background: var(--accent);
  color: var(--accent-fg);
  border-radius: var(--radius-sm);
  font-weight: 600;
  text-decoration: none;
}

.skip-link:focus {
  top: var(--space-2);
}

.icon {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  display: inline-block;
}

/* ===== Public Security Warning Banner ===== */
.public-banner {
  background: var(--warn-bg);
  color: var(--warn-fg);
  border-bottom: 1px solid var(--warn-border);
  padding: var(--space-3) var(--space-5);
}

.public-banner-inner {
  max-width: 1280px;
  margin: 0 auto;
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
}

.public-banner-copy {
  display: grid;
  gap: var(--space-1);
  font-size: 0.88rem;
  line-height: 1.45;
}

.public-banner-copy p {
  margin: 0;
}

.icon-warn {
  margin-top: 2px;
}

/* ===== Topbar (Committed Spruce Rail) ===== */
.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  background: var(--bg-topbar);
  color: var(--fg-topbar);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  padding: 0 var(--space-5);
  min-height: 58px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}

.topbar-left,
.topbar-right {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg-topbar);
  text-decoration: none;
  font-weight: 700;
  font-size: 1.05rem;
  letter-spacing: -0.02em;
  flex-shrink: 0;
}

.brand-mark {
  width: 26px;
  height: 26px;
  color: var(--accent);
}

[data-theme="dark"] .brand-mark {
  color: var(--accent);
}

.main-nav {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin-left: var(--space-3);
}

.nav-tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--fg-topbar-muted);
  font: inherit;
  font-size: 0.92rem;
  font-weight: 500;
  padding: var(--space-2) var(--space-3);
  min-height: 38px;
  border-radius: var(--radius-sm);
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.nav-tab:hover {
  background: rgba(255, 255, 255, 0.1);
  color: var(--fg-topbar);
}

.nav-tab.is-active {
  background: rgba(255, 255, 255, 0.16);
  color: #ffffff;
  font-weight: 600;
}

.topbar .btn-icon,
.topbar .btn-ghost {
  color: var(--fg-topbar);
}

.topbar .btn-icon:hover,
.topbar .btn-ghost:hover {
  background: rgba(255, 255, 255, 0.12);
}

.segmented {
  display: inline-flex;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.seg-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--fg-topbar-muted);
  font: inherit;
  font-size: 0.8rem;
  font-weight: 600;
  padding: 5px 10px;
  min-height: 32px;
  cursor: pointer;
}

.seg-btn[aria-pressed="true"] {
  background: rgba(255, 255, 255, 0.2);
  color: #ffffff;
}

.session-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  padding-left: var(--space-3);
  border-left: 1px solid rgba(255, 255, 255, 0.18);
}

.session-name {
  font-size: 0.88rem;
  font-weight: 500;
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ===== Buttons & Form Controls ===== */
.btn,
.btn-icon {
  appearance: none;
  font: inherit;
  font-weight: 600;
  font-size: 0.9rem;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  min-height: 40px;
  padding: 0 var(--space-4);
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}

.btn-sm {
  min-height: 34px;
  padding: 0 var(--space-3);
  font-size: 0.84rem;
}

.btn-icon {
  min-width: 40px;
  padding: 0;
  background: transparent;
  color: var(--fg-secondary);
}

.btn-icon:hover {
  background: var(--bg-hover);
  color: var(--fg-primary);
}

.btn-primary {
  background: var(--accent);
  color: var(--accent-fg);
}

.btn-primary:hover {
  background: var(--accent-hover);
}

.btn-secondary {
  background: var(--bg-surface);
  color: var(--fg-primary);
  border-color: var(--border-strong);
}

.btn-secondary:hover {
  background: var(--bg-hover);
}

.btn-ghost {
  background: transparent;
  color: var(--fg-secondary);
}

.btn-ghost:hover {
  background: var(--bg-hover);
  color: var(--fg-primary);
}

.btn-danger {
  background: var(--danger);
  color: #ffffff;
}

[data-theme="dark"] .btn-danger {
  color: #1a0708;
}

.btn-danger:hover {
  background: var(--danger-hover);
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field label {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--fg-primary);
}

.field input,
.field select,
.field textarea {
  width: 100%;
  font: inherit;
  font-size: 0.94rem;
  color: var(--fg-primary);
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 9px 12px;
  min-height: 40px;
}

.field textarea {
  resize: vertical;
  line-height: 1.55;
  min-height: 112px;
}

.field-help {
  margin: 0;
  font-size: 0.84rem;
  color: var(--fg-muted);
}

.form-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--danger-bg);
  border: 1px solid var(--danger-border);
  color: var(--danger);
  font-size: 0.88rem;
  font-weight: 500;
}

.stack {
  display: grid;
  gap: var(--space-4);
}

/* ===== Login View ===== */
.main-root {
  max-width: 1280px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-8);
}

.login-shell {
  min-height: calc(100vh - 180px);
  display: grid;
  place-items: center;
}

.login-panel {
  width: 100%;
  max-width: 440px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-6);
}

.login-title {
  margin: 0 0 var(--space-2);
  font-size: 1.45rem;
  letter-spacing: -0.025em;
  line-height: 1.25;
}

.login-desc {
  margin: 0 0 var(--space-5);
  font-size: 0.92rem;
  color: var(--fg-secondary);
}

/* ===== 2-Pane Memories Workbench ===== */
.workbench {
  display: grid;
  grid-template-columns: 256px minmax(0, 1fr);
  gap: var(--space-6);
  align-items: start;
}

.sidebar {
  position: sticky;
  top: 76px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.sidebar-title {
  margin: 0;
  font-size: 0.92rem;
  font-weight: 700;
  color: var(--fg-secondary);
}

.scene-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 300px;
  overflow-y: auto;
}

.scene-btn {
  appearance: none;
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--fg-primary);
  font: inherit;
  font-size: 0.9rem;
  padding: 7px 10px;
  min-height: 36px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  cursor: pointer;
  text-align: left;
}

.scene-btn:hover {
  background: var(--bg-hover);
}

.scene-btn.is-active {
  background: var(--accent-soft);
  color: var(--accent-soft-fg);
  font-weight: 600;
}

.scene-btn-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scene-count {
  font-variant-numeric: tabular-nums;
  font-size: 0.8rem;
  color: var(--fg-muted);
  flex-shrink: 0;
}

.scene-btn.is-active .scene-count {
  color: var(--accent-soft-fg);
}

.filter-group {
  display: grid;
  gap: var(--space-3);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
}

.check-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 0.88rem;
  color: var(--fg-primary);
  cursor: pointer;
  min-height: 34px;
}

.check-row input {
  width: 17px;
  height: 17px;
  accent-color: var(--accent);
}

.sidebar-meta {
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
}

.meta-kv {
  margin: 0;
  display: grid;
  gap: var(--space-2);
  font-size: 0.82rem;
}

.meta-kv > div {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
}

.meta-kv dt {
  color: var(--fg-muted);
}

.meta-kv dd {
  margin: 0;
  font-weight: 600;
  color: var(--fg-secondary);
  text-align: right;
  word-break: break-word;
}

/* ===== Main Stream Column ===== */
.stream {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-width: 0;
}

.stream-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-4);
  flex-wrap: wrap;
}

.page-title {
  margin: 0;
  font-size: 1.5rem;
  letter-spacing: -0.025em;
  line-height: 1.2;
}

.stream-summary {
  margin: 4px 0 0;
  font-size: 0.88rem;
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}

.search-bar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  padding: 4px 8px 4px 12px;
}

.search-bar:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.search-icon {
  color: var(--fg-muted);
}

.search-bar input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--fg-primary);
  font: inherit;
  font-size: 0.95rem;
  min-height: 36px;
  outline: none;
}

.search-bar input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}

/* ===== Memory Timeline Items ===== */
.memory-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.memory-item {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-4) var(--space-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.memory-item.is-superseded {
  opacity: 0.78;
  border-style: dashed;
}

.memory-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.memory-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  font-size: 0.76rem;
  font-weight: 600;
  background: var(--bg-subtle);
  color: var(--fg-secondary);
  font-variant-numeric: tabular-nums;
}

.topbar .badge {
  background: rgba(255, 255, 255, 0.16);
  color: #ffffff;
}

.badge-scene {
  background: var(--accent-soft);
  color: var(--accent-soft-fg);
}

.badge-superseded {
  background: var(--warn-bg);
  color: var(--warn-fg);
}

.badge-active {
  background: var(--ok-bg);
  color: var(--ok-fg);
}

.badge-revoked {
  background: var(--danger-bg);
  color: var(--danger);
}

.memory-time {
  font-size: 0.8rem;
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}

.memory-content {
  margin: 0;
  max-width: 74ch;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 0.96rem;
  line-height: 1.6;
  color: var(--fg-primary);
}

.memory-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
  padding-top: var(--space-2);
  border-top: 1px solid var(--bg-subtle);
}

.memory-origin {
  font-size: 0.78rem;
  color: var(--fg-muted);
  font-family: var(--font-mono);
}

.memory-actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}

.empty-state {
  background: var(--bg-surface);
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-md);
  padding: var(--space-8) var(--space-5);
  text-align: center;
  color: var(--fg-muted);
}

.pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding-top: var(--space-2);
}

.page-indicator {
  font-size: 0.86rem;
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}

/* ===== Tokens & Transfer Single-Pane Views ===== */
.single-pane {
  max-width: 860px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.pane-header {
  display: grid;
  gap: 6px;
}

.pane-subtitle {
  margin: 0;
  color: var(--fg-secondary);
  font-size: 0.92rem;
}

.surface-block {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.danger-block {
  border-color: var(--danger-border);
}

.danger-title {
  color: var(--danger);
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.section-title {
  margin: 0;
  font-size: 1.05rem;
  letter-spacing: -0.015em;
}

.preset-bar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.preset-label {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--fg-secondary);
}

.preset-btn.is-selected {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent-soft-fg);
}

.token-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-4);
}

.token-form-actions {
  grid-column: 1 / -1;
  display: flex;
  justify-content: flex-start;
}

.token-reveal {
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  border-radius: var(--radius-sm);
  padding: var(--space-4);
  display: grid;
  gap: var(--space-2);
}

.token-reveal-warn {
  margin: 0;
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--warn-fg);
}

.token-reveal-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.token-code {
  font-family: var(--font-mono);
  font-size: 0.86rem;
  background: var(--bg-surface);
  color: var(--fg-primary);
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  word-break: break-all;
  flex: 1;
}

.token-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.token-row {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-3) var(--space-4);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.token-row-info {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.token-row-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.token-row-name {
  font-weight: 600;
}

.token-row-meta {
  font-size: 0.82rem;
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}

.inline-controls {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.field-compact {
  min-width: 210px;
}

.import-result {
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  font-size: 0.88rem;
  display: grid;
  gap: var(--space-2);
}

/* ===== Dialogs & Toast ===== */
.dialog {
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  color: var(--fg-primary);
  padding: 0;
  width: min(600px, calc(100vw - 24px));
  box-shadow: var(--shadow-dialog);
}

.dialog-sm {
  width: min(440px, calc(100vw - 24px));
}

.dialog::backdrop {
  background: rgba(12, 18, 22, 0.56);
}

.dialog-body {
  padding: var(--space-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.dialog-title {
  margin: 0;
  font-size: 1.15rem;
}

.editor-grid {
  display: grid;
  grid-template-columns: 1.2fr 1fr 0.8fr;
  gap: var(--space-3);
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  padding-top: var(--space-2);
}

.confirm-message {
  margin: 0;
  color: var(--fg-secondary);
}

.confirm-target {
  margin: 0;
  padding: var(--space-3);
  background: var(--bg-subtle);
  border-radius: var(--radius-sm);
  font-size: 0.86rem;
  word-break: break-word;
}

.similar-panel {
  border: 1px solid var(--warn-border);
  background: var(--warn-bg);
  border-radius: var(--radius-sm);
  padding: var(--space-3);
  display: grid;
  gap: var(--space-2);
}

.similar-notice {
  margin: 0;
  font-size: 0.82rem;
  color: var(--warn-fg);
  font-weight: 600;
}

.similar-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: var(--space-2);
}

.similar-item {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-2) var(--space-3);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: 0.85rem;
}

.toast {
  position: fixed;
  right: var(--space-5);
  bottom: var(--space-5);
  z-index: 120;
  background: var(--bg-topbar);
  color: #ffffff;
  padding: 10px 16px;
  border-radius: var(--radius-sm);
  font-size: 0.88rem;
  font-weight: 500;
  box-shadow: var(--shadow-dialog);
  max-width: min(360px, calc(100vw - 32px));
}

.mobile-only {
  display: none;
}

/* ===== Responsive (Narrow Mobile Screens down to 360px) ===== */
@media (max-width: 860px) {
  .topbar {
    padding: var(--space-2) var(--space-3);
    flex-wrap: wrap;
    row-gap: var(--space-2);
  }

  .topbar-left {
    flex-wrap: wrap;
    flex: 1 1 auto;
  }

  .main-nav {
    margin-left: 0;
    width: 100%;
    flex-basis: 100%;
    order: 3;
    overflow-x: auto;
    padding-top: var(--space-1);
    border-top: 1px solid rgba(255, 255, 255, 0.1);
    gap: 4px;
  }

  .nav-tab {
    white-space: nowrap;
    flex-shrink: 0;
    padding: var(--space-1) var(--space-2);
    font-size: 0.86rem;
  }

  .session-pill {
    padding-left: var(--space-2);
  }

  .session-name {
    display: none;
  }

  .mobile-only {
    display: inline-flex;
  }

  .main-root {
    padding: var(--space-4) var(--space-3) var(--space-8);
  }

  .workbench {
    grid-template-columns: minmax(0, 1fr);
  }

  .sidebar {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    width: min(300px, 86vw);
    z-index: 90;
    border-radius: 0;
    overflow-y: auto;
    transform: translateX(-104%);
    transition: transform 180ms ease;
  }

  .sidebar.is-open {
    transform: translateX(0);
  }

  .sidebar-backdrop {
    position: fixed;
    inset: 0;
    z-index: 80;
    background: rgba(12, 18, 22, 0.5);
  }

  .token-form-grid,
  .editor-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .btn,
  .btn-icon,
  .nav-tab,
  .scene-btn {
    min-height: 44px;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    transition: none !important;
    animation: none !important;
    scroll-behavior: auto !important;
  }
}
`;
