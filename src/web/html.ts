import type { Language } from "../i18n/index.js";

export interface DashboardHtmlOptions {
  isPublic: boolean;
  defaultLang: Language;
}

/**
 * Renders the zero-build OwnBrain Web Dashboard HTML shell.
 * Zero inline `<script>` or `<style>` blocks so strict CSP (`script-src 'self'; style-src 'self'`)
 * applies with zero `'unsafe-inline'`.
 */
export function renderDashboardHtml(options: DashboardHtmlOptions): string {
  const isPublicAttr = options.isPublic ? "true" : "false";
  const lang = options.defaultLang;
  const publicBannerHidden = options.isPublic ? "" : " hidden";

  return `<!DOCTYPE html>
<html lang="${lang}" data-public="${isPublicAttr}" data-default-lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>OwnBrain Dashboard</title>
  <link rel="icon" type="image/svg+xml" href="/assets/favicon.svg">
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>
  <a class="skip-link" href="#main-content" data-i18n="skipToContent">Skip to main content</a>

  <div id="public-banner" class="public-banner" role="alert"${publicBannerHidden}>
    <div class="public-banner-inner">
      <svg class="icon icon-warn" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3 2.5 20h19L12 3Zm0 6v5m0 3.5h.01" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <div class="public-banner-copy">
        <p class="public-banner-vi"><strong>CẢNH BÁO BẢO MẬT (chế độ công khai / OWNBRAIN_PUBLIC=true):</strong> Điểm cuối này đang mở ra internet. Lộ token là lộ ký ức trong phạm vi token đó; nhà cung cấp hạ tầng về mặt kỹ thuật đọc được dữ liệu; Secret Guard không thể bắt mọi bí mật. Không dùng token admin trên máy chung — hãy tạo token tạm 2h/4h giới hạn scene.</p>
        <p class="public-banner-en"><strong>SECURITY WARNING (PUBLIC MODE / OWNBRAIN_PUBLIC=true):</strong> This endpoint is exposed to the internet. A leaked token exposes all memories in its scope, hosting providers can technically inspect stored data, and Secret Guard cannot catch every secret. Never use an admin token on shared devices — issue scoped 2h/4h temporary tokens instead.</p>
      </div>
    </div>
  </div>

  <div id="restore-banner" class="public-banner" role="alert" hidden>
    <div class="public-banner-inner">
      <svg class="icon icon-warn" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3 2.5 20h19L12 3Zm0 6v5m0 3.5h.01" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <div class="public-banner-copy">
        <p id="restore-banner-text"></p>
      </div>
    </div>
  </div>

  <header class="topbar">
    <div class="topbar-left">
      <button id="btn-mobile-filters" class="btn-icon mobile-only" type="button" aria-expanded="false" aria-controls="sidebar" aria-label="Toggle filters" hidden>
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 6h16M4 12h16M4 18h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
        </svg>
      </button>
      <a class="brand" href="/" aria-label="OwnBrain Dashboard">
        <svg class="brand-mark" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <g fill="#f0f0e6">
            <path d="M29.6 10.9Q32 9.5 34.4 10.9L48.2 18.9Q50.4 20.2 48.2 21.5L43.2 24.4Q41.4 25.4 39.8 24A11.4 11.4 0 0 0 24.2 24Q22.6 25.4 20.8 24.4L15.8 21.5Q13.6 20.2 15.8 18.9Z"/>
            <path d="M29.6 10.9Q32 9.5 34.4 10.9L48.2 18.9Q50.4 20.2 48.2 21.5L43.2 24.4Q41.4 25.4 39.8 24A11.4 11.4 0 0 0 24.2 24Q22.6 25.4 20.8 24.4L15.8 21.5Q13.6 20.2 15.8 18.9Z" transform="rotate(120 32 32)"/>
            <path d="M29.6 10.9Q32 9.5 34.4 10.9L48.2 18.9Q50.4 20.2 48.2 21.5L43.2 24.4Q41.4 25.4 39.8 24A11.4 11.4 0 0 0 24.2 24Q22.6 25.4 20.8 24.4L15.8 21.5Q13.6 20.2 15.8 18.9Z" transform="rotate(240 32 32)"/>
          </g>
          <circle cx="32" cy="32" r="7.2" fill="#e5c683"/>
        </svg>
        <span class="brand-name">OwnBrain</span>
      </a>
      <nav id="main-nav" class="main-nav" aria-label="Primary navigation" hidden>
        <button type="button" class="nav-tab is-active" data-tab="memories" aria-current="page">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>
          <span data-i18n="navMemories">Memories</span>
        </button>
        <button type="button" id="nav-tab-tokens" class="nav-tab" data-tab="tokens" hidden>
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 7a4 4 0 1 0-3.87 5H3v4h3v2h4v-2h1.13A4 4 0 0 0 15 7Z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span data-i18n="navTokens">Tokens</span>
        </button>
        <button type="button" class="nav-tab" data-tab="transfer">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span data-i18n="navTransfer">Export / Import</span>
        </button>
      </nav>
    </div>

    <div class="topbar-right">
      <div class="segmented" role="group" aria-label="Language">
        <button type="button" id="btn-lang-vi" class="seg-btn" data-lang-choice="vi" aria-pressed="false">VI</button>
        <button type="button" id="btn-lang-en" class="seg-btn" data-lang-choice="en" aria-pressed="false">EN</button>
      </div>
      <button type="button" id="btn-theme" class="btn-icon" aria-label="Toggle color theme" aria-pressed="false">
        <svg id="icon-sun" class="icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.75"/>
          <path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>
        </svg>
        <svg id="icon-moon" class="icon" viewBox="0 0 24 24" aria-hidden="true" hidden>
          <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/>
        </svg>
      </button>
      <div id="session-pill" class="session-pill" hidden>
        <span id="session-name" class="session-name"></span>
        <span id="session-perm" class="badge"></span>
        <button type="button" id="btn-logout" class="btn btn-ghost btn-sm" data-i18n="signOut">Sign out</button>
      </div>
    </div>
  </header>

  <main id="main-content" class="main-root">
    <section id="login-view" class="login-shell" aria-labelledby="login-heading">
      <div class="login-panel">
        <h1 id="login-heading" class="login-title" data-i18n="loginTitle">Sign in to OwnBrain</h1>
        <p class="login-desc" data-i18n="loginDesc">Paste a device token once to start a short-lived HttpOnly session. Revoking the token terminates this session immediately.</p>
        <form id="login-form" class="stack" autocomplete="off">
          <div class="field">
            <label for="login-token" data-i18n="tokenLabel">Device token</label>
            <input id="login-token" name="token" type="password" required autocomplete="off" spellcheck="false" placeholder="ob_..." aria-describedby="login-help">
            <p id="login-help" class="field-help" data-i18n="loginHelp">Create a token via CLI: ownbrain token create --name "home-pc" --scenes "*" --permissions admin</p>
          </div>
          <p id="login-error" class="form-error" role="alert" hidden></p>
          <button type="submit" id="btn-login-submit" class="btn btn-primary" data-i18n="signIn">Sign in</button>
        </form>
      </div>
    </section>

    <div id="app-view" class="app-view" hidden>
      <section id="panel-memories" class="workbench" aria-labelledby="memories-heading">
        <div id="sidebar-backdrop" class="sidebar-backdrop" hidden></div>
        <aside id="sidebar" class="sidebar" aria-label="Filters and scenes">
          <div class="sidebar-head">
            <h2 class="sidebar-title" data-i18n="scenesHeading">Scenes</h2>
            <button type="button" id="btn-close-sidebar" class="btn-icon mobile-only" aria-label="Close filters">
              <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
            </button>
          </div>
          <ul id="scene-list" class="scene-list" role="list"></ul>

          <div class="filter-group">
            <div class="field">
              <label for="filter-type" data-i18n="filterType">Type</label>
              <select id="filter-type">
                <option value="" data-i18n="allTypes">All types</option>
                <option value="fact">fact</option>
                <option value="decision">decision</option>
                <option value="project">project</option>
                <option value="persona">persona</option>
              </select>
            </div>
            <div class="field">
              <label for="filter-device" data-i18n="filterDevice">Device</label>
              <select id="filter-device">
                <option value="" data-i18n="allDevices">All devices</option>
              </select>
            </div>
            <label class="check-row">
              <input type="checkbox" id="filter-superseded">
              <span data-i18n="includeSuperseded">Include superseded</span>
            </label>
          </div>

          <div class="sidebar-meta">
            <dl class="meta-kv">
              <div>
                <dt data-i18n="driverLabel">Storage</dt>
                <dd id="meta-driver">—</dd>
              </div>
              <div>
                <dt data-i18n="scopeLabel">Scope</dt>
                <dd id="meta-scope">—</dd>
              </div>
            </dl>
          </div>
        </aside>

        <div class="stream">
          <div class="stream-header">
            <div>
              <h1 id="memories-heading" class="page-title" data-i18n="memoriesHeading">Memory Timeline</h1>
              <p id="stream-summary" class="stream-summary" aria-live="polite"></p>
            </div>
            <button type="button" id="btn-new-memory" class="btn btn-primary" hidden>
              <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
              <span data-i18n="newMemory">New memory</span>
            </button>
          </div>

          <form id="search-form" class="search-bar" role="search">
            <label class="sr-only" for="search-input" data-i18n="searchLabel">Search memories</label>
            <svg class="icon search-icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="1.8"/>
              <path d="m20 20-3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
            </svg>
            <input id="search-input" type="search" autocomplete="off" data-i18n-placeholder="searchPlaceholder" placeholder="Search Vietnamese or English keywords...">
            <button type="button" id="btn-clear-search" class="btn btn-ghost btn-sm" hidden data-i18n="clearSearch">Clear</button>
          </form>

          <div id="memory-empty" class="empty-state" hidden>
            <p id="memory-empty-text" data-i18n="emptyMemories">No memories match the current filter.</p>
          </div>

          <div id="memory-list" class="memory-list" aria-live="polite"></div>

          <div id="pagination" class="pagination" hidden>
            <button type="button" id="btn-prev-page" class="btn btn-secondary btn-sm" data-i18n="prevPage">Previous</button>
            <span id="page-indicator" class="page-indicator"></span>
            <button type="button" id="btn-next-page" class="btn btn-secondary btn-sm" data-i18n="nextPage">Next</button>
          </div>
        </div>
      </section>

      <section id="panel-tokens" class="single-pane" aria-labelledby="tokens-heading" hidden>
        <div class="pane-header">
          <h1 id="tokens-heading" class="page-title" data-i18n="tokensHeading">Device Tokens</h1>
          <p class="pane-subtitle" data-i18n="tokensSubtitle">Issue short-lived scoped tokens for shared or mobile devices. Revoking a token kills its active web sessions immediately.</p>
        </div>

        <div class="surface-block">
          <h2 class="section-title" data-i18n="createTokenTitle">Create temporary or scoped token</h2>
          <div class="preset-bar" role="group" aria-label="Quick duration presets">
            <span class="preset-label" data-i18n="quickPresets">Quick duration:</span>
            <button type="button" class="btn btn-secondary btn-sm preset-btn" data-preset-hours="2">2h</button>
            <button type="button" class="btn btn-secondary btn-sm preset-btn is-selected" data-preset-hours="4">4h</button>
            <button type="button" class="btn btn-secondary btn-sm preset-btn" data-preset-hours="24">24h</button>
            <button type="button" class="btn btn-secondary btn-sm preset-btn" data-preset-hours="168">7d</button>
            <button type="button" class="btn btn-secondary btn-sm preset-btn" data-preset-hours="0" data-i18n="noExpiryOption">No expiry (admin)</button>
          </div>

          <form id="token-form" class="token-form-grid" autocomplete="off">
            <div class="field">
              <label for="tok-name" data-i18n="tokNameLabel">Device name</label>
              <input id="tok-name" type="text" required maxlength="100" data-i18n-placeholder="tokNamePlaceholder" placeholder="e.g. lab-pc, school-laptop">
            </div>
            <div class="field">
              <label for="tok-scenes" data-i18n="tokScenesLabel">Allowed scenes (comma-separated)</label>
              <input id="tok-scenes" type="text" required value="General" placeholder="School, General">
            </div>
            <div class="field">
              <label for="tok-perm" data-i18n="tokPermLabel">Permission</label>
              <select id="tok-perm">
                <option value="read_write">read_write</option>
                <option value="read">read</option>
                <option value="admin">admin</option>
              </select>
            </div>
            <div class="field">
              <label for="tok-hours" data-i18n="tokHoursLabel">Expires in (hours, 0 = none for admin)</label>
              <input id="tok-hours" type="number" min="0" max="87600" value="4">
            </div>
            <div class="token-form-actions">
              <button type="submit" class="btn btn-primary" data-i18n="createTokenBtn">Create token</button>
            </div>
          </form>
          <p id="token-form-error" class="form-error" role="alert" hidden></p>

          <div id="token-reveal" class="token-reveal" role="region" aria-live="polite" hidden>
            <p class="token-reveal-warn" data-i18n="tokenOnceWarn">Copy this token now — it is shown only once and is never stored in plaintext.</p>
            <div class="token-reveal-row">
              <code id="token-reveal-value" class="token-code"></code>
              <button type="button" id="btn-copy-token" class="btn btn-secondary btn-sm" data-i18n="copyToken">Copy</button>
              <button type="button" id="btn-dismiss-token" class="btn btn-ghost btn-sm" data-i18n="dismiss">Dismiss</button>
            </div>
          </div>
        </div>

        <div class="surface-block">
          <div class="section-head">
            <h2 class="section-title" data-i18n="activeTokensTitle">Issued tokens</h2>
            <button type="button" id="btn-refresh-tokens" class="btn btn-ghost btn-sm" data-i18n="refresh">Refresh</button>
          </div>
          <div id="token-list" class="token-list" aria-live="polite"></div>
        </div>
      </section>

      <section id="panel-transfer" class="single-pane" aria-labelledby="transfer-heading" hidden>
        <div class="pane-header">
          <h1 id="transfer-heading" class="page-title" data-i18n="transferHeading">Export &amp; Import</h1>
          <p class="pane-subtitle" data-i18n="transferSubtitle">Download portable snapshots of your memories in one click or restore an OwnBrain JSON export.</p>
        </div>

        <div class="surface-block">
          <h2 class="section-title" data-i18n="exportTitle">One-click Export</h2>
          <p class="field-help" data-i18n="exportNotice">Security notice: exported files contain plaintext memories. Store them securely (0600 permissions, encrypted off-site) and never commit them to git.</p>
          <div class="inline-controls">
            <div class="field field-compact">
              <label for="export-scene" data-i18n="exportSceneLabel">Filter scene (optional)</label>
              <select id="export-scene">
                <option value="" data-i18n="allScenes">All allowed scenes</option>
              </select>
            </div>
            <button type="button" id="btn-export-json" class="btn btn-primary" data-i18n="exportJsonBtn">Export JSON</button>
            <button type="button" id="btn-export-md" class="btn btn-secondary" data-i18n="exportMdBtn">Export Markdown</button>
          </div>
        </div>

        <div id="import-block" class="surface-block" hidden>
          <h2 class="section-title" data-i18n="importTitle">One-click JSON Import (Admin)</h2>
          <p class="field-help" data-i18n="importHelp">Choose an OwnBrain JSON export file. Duplicates are skipped automatically and items containing secrets are blocked by Secret Guard.</p>
          <div class="inline-controls">
            <input id="import-file" type="file" accept="application/json,.json" class="sr-only">
            <button type="button" id="btn-import-pick" class="btn btn-primary" data-i18n="importPickBtn">Choose JSON file &amp; Import</button>
          </div>
          <div id="import-result" class="import-result" role="status" aria-live="polite" hidden></div>
        </div>

        <div id="danger-block" class="surface-block danger-block" hidden>
          <h2 class="section-title danger-title" data-i18n="dangerTitle">Danger Zone (Admin)</h2>
          <p class="field-help" data-i18n="clearHelp">Permanently delete every memory in storage. Device tokens are preserved. Export a backup first.</p>
          <button type="button" id="btn-clear-all" class="btn btn-danger" data-i18n="clearAllBtn">Clear all memories</button>
        </div>
      </section>
    </div>
  </main>

  <dialog id="editor-dialog" class="dialog" aria-labelledby="editor-title">
    <form id="editor-form" class="dialog-body">
      <div class="dialog-head">
        <h2 id="editor-title" class="dialog-title" data-i18n="editMemoryTitle">Edit memory</h2>
        <button type="button" id="btn-editor-close" class="btn-icon" aria-label="Close">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <input type="hidden" id="edit-id">
      <div class="field">
        <label for="edit-content" data-i18n="contentLabel">Content</label>
        <textarea id="edit-content" rows="5" required maxlength="10000"></textarea>
      </div>
      <div class="editor-grid">
        <div class="field">
          <label for="edit-scene" data-i18n="sceneLabel">Scene</label>
          <input id="edit-scene" type="text" required maxlength="100" value="General">
        </div>
        <div class="field">
          <label for="edit-type" data-i18n="typeLabel">Type</label>
          <select id="edit-type">
            <option value="fact">fact</option>
            <option value="decision">decision</option>
            <option value="project">project</option>
            <option value="persona">persona</option>
          </select>
        </div>
        <div class="field">
          <label for="edit-priority" data-i18n="priorityLabel">Priority (1-100)</label>
          <input id="edit-priority" type="number" min="1" max="100" value="85" required>
        </div>
      </div>
      <p id="editor-error" class="form-error" role="alert" hidden></p>

      <div id="similar-panel" class="similar-panel" hidden>
        <p id="similar-notice" class="similar-notice"></p>
        <ul id="similar-list" class="similar-list" role="list"></ul>
      </div>

      <div class="dialog-actions">
        <button type="button" id="btn-editor-cancel" class="btn btn-ghost" data-i18n="cancel">Cancel</button>
        <button type="submit" id="btn-editor-save" class="btn btn-primary" data-i18n="save">Save</button>
      </div>
    </form>
  </dialog>

  <dialog id="confirm-dialog" class="dialog dialog-sm" aria-labelledby="confirm-title">
    <div class="dialog-body">
      <h2 id="confirm-title" class="dialog-title"></h2>
      <p id="confirm-message" class="confirm-message"></p>
      <p id="confirm-target" class="confirm-target" hidden></p>
      <div class="dialog-actions">
        <button type="button" id="btn-confirm-cancel" class="btn btn-ghost" data-i18n="cancel">Cancel</button>
        <button type="button" id="btn-confirm-ok" class="btn btn-danger" data-i18n="confirm">Confirm</button>
      </div>
    </div>
  </dialog>

  <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>

  <script src="/assets/app.js" defer></script>
</body>
</html>
`;
}
