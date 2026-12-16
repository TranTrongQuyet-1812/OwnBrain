/**
 * Zero-build vanilla JavaScript client served at `/assets/app.js`.
 *
 * SECURITY GUARANTEES:
 * - Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `new Function`.
 * - Every memory string, scene, device, or error is placed strictly via `textContent`.
 * - CSRF token lives ONLY in JS closure memory (never persisted to `localStorage`).
 */
export const DASHBOARD_APP_JS = `"use strict";
(function () {
  var PAGE_SIZE = 20;

  var I18N = {
    en: {
      skipToContent: "Skip to main content",
      navMemories: "Memories",
      navTokens: "Tokens",
      navTransfer: "Export / Import",
      signOut: "Sign out",
      loginTitle: "Sign in to OwnBrain",
      loginDesc: "Paste a device token once to start a short-lived HttpOnly session. Revoking the token terminates this session immediately.",
      tokenLabel: "Device token",
      loginHelp: 'Create a token via CLI: ownbrain token create --name "home-pc" --scenes "*" --permissions admin',
      signIn: "Sign in",
      scenesHeading: "Scenes",
      allScenes: "All scenes",
      filterType: "Type",
      allTypes: "All types",
      filterDevice: "Device",
      allDevices: "All devices",
      includeSuperseded: "Include superseded",
      driverLabel: "Storage",
      scopeLabel: "Scope",
      memoriesHeading: "Memory Timeline",
      newMemory: "New memory",
      searchLabel: "Search memories",
      searchPlaceholder: "Search Vietnamese or English keywords...",
      clearSearch: "Clear",
      emptyMemories: "No memories match the current filter.",
      prevPage: "Previous",
      nextPage: "Next",
      tokensHeading: "Device Tokens",
      tokensSubtitle: "Issue short-lived scoped tokens for shared or mobile devices. Revoking a token kills its active web sessions immediately.",
      createTokenTitle: "Create temporary or scoped token",
      quickPresets: "Quick duration:",
      noExpiryOption: "No expiry (admin)",
      tokNameLabel: "Device name",
      tokNamePlaceholder: "e.g. lab-pc, school-laptop",
      tokScenesLabel: "Allowed scenes (comma-separated)",
      tokPermLabel: "Permission",
      tokHoursLabel: "Expires in (hours, 0 = none for admin)",
      createTokenBtn: "Create token",
      tokenOnceWarn: "Copy this token now — it is shown only once and is never stored in plaintext.",
      copyToken: "Copy",
      dismiss: "Dismiss",
      activeTokensTitle: "Issued tokens",
      refresh: "Refresh",
      transferHeading: "Export & Import",
      transferSubtitle: "Download portable snapshots of your memories in one click or restore an OwnBrain JSON export.",
      exportTitle: "One-click Export",
      exportNotice: "Security notice: exported files contain plaintext memories. Store them securely (0600 permissions, encrypted off-site) and never commit them to git.",
      exportSceneLabel: "Filter scene (optional)",
      exportJsonBtn: "Export JSON",
      exportMdBtn: "Export Markdown",
      importTitle: "One-click JSON Import (Admin)",
      importHelp: "Choose an OwnBrain JSON export file. Duplicates are skipped automatically and items containing secrets are blocked by Secret Guard.",
      importPickBtn: "Choose JSON file & Import",
      dangerTitle: "Danger Zone (Admin)",
      clearHelp: "Permanently delete every memory in storage. Device tokens are preserved. Export a backup first.",
      clearAllBtn: "Clear all memories",
      editMemoryTitle: "Edit memory",
      newMemoryTitle: "New memory",
      contentLabel: "Content",
      sceneLabel: "Scene",
      typeLabel: "Type",
      priorityLabel: "Priority (1-100)",
      cancel: "Cancel",
      save: "Save",
      confirm: "Confirm",
      editAction: "Edit",
      deleteAction: "Delete",
      restoreAction: "Restore",
      supersededBadge: "Superseded",
      markSupersededBtn: "Mark superseded",
      summaryTimeline: "{total} memories",
      summarySearch: "{count} search results",
      pageOf: "Page {page} of {pages}",
      deleteMemoryTitle: "Delete memory?",
      deleteMemoryMsg: "This permanently removes the selected memory from storage.",
      revokeTokenTitle: "Revoke device token?",
      revokeTokenMsg: "Revoking immediately invalidates the token and any active web sessions created from it.",
      clearAllTitle: "Clear ALL memories?",
      clearAllMsg: "Every memory in storage will be permanently deleted. Device tokens will remain intact.",
      revokeBtn: "Revoke",
      statusActive: "active",
      statusExpired: "expired",
      statusRevoked: "revoked",
      toastSaved: "Memory saved.",
      toastSavedNoSuggestions: "Memory saved (similar suggestions temporarily unavailable).",
      toastNoChanges: "No changes to save.",
      toastDeleted: "Memory deleted.",
      toastRestored: "Superseded mark cleared.",
      toastSuperseded: "Old memory marked as superseded.",
      toastTokenCreated: "Token created.",
      toastTokenCopied: "Token copied to clipboard.",
      toastTokenRevoked: "Token revoked.",
      toastExported: "Export downloaded ({count} memories).",
      toastCleared: "Cleared {count} memories.",
      toastSignedOut: "Signed out.",
      errUnauthorized: "Invalid, expired, or revoked token.",
      errRateLimit: "Too many failed attempts. Please wait and try again.",
      errNetwork: "Cannot reach OwnBrain server. Check that the server is running and try again.",
      errSessionExpired: "Your session has expired. Please sign in again.",
      errSessionExpiredDraft: "Your session has expired. Your unsaved draft is preserved — sign in again to continue.",
      errInvalidJson: "Selected file is not valid JSON.",
      importSummary: "Imported: {imported} | Skipped duplicates: {skipped} | Conflicted: {conflicted} | Blocked by Secret Guard: {blocked}",
      conflictGroupLine: "Conflict group {groupId} ({size} item(s), skipped indices: {indices})",
      conflictReason_target_active_import_superseded: "target is active, import marks it superseded",
      conflictReason_target_superseded_import_active: "target is superseded, import marks it active",
      conflictReason_different_replacement: "target and import point to different replacements",
      conflictReason_in_file_conflicting_states: "conflicting states within the import file",
      conflictReason_missing_superseded_target: "missing replacement target (not found in import file or target store)",
      expiresPrefix: "Expires: ",
      neverText: "never",
      neverUsedText: "never",
      lastUsedPrefix: "Last used: ",
      emptyTokens: "No device tokens found.",
      duplicateNotice: "Identical memory already exists in this scene.",
      restoreInProgressBanner: "Restore in progress: normal memory access is temporarily locked until the restore finishes or is aborted via CLI (ownbrain restore status / ownbrain restore <file.json> / ownbrain restore abort --confirm).",
      doneBtn: "Done"
    },
    vi: {
      skipToContent: "Chuyển tới nội dung chính",
      navMemories: "Ký ức",
      navTokens: "Token",
      navTransfer: "Xuất / Nhập",
      signOut: "Đăng xuất",
      loginTitle: "Đăng nhập OwnBrain",
      loginDesc: "Dán token thiết bị một lần để mở phiên cookie HttpOnly ngắn hạn. Thu hồi token sẽ chấm dứt phiên ngay lập tức.",
      tokenLabel: "Token thiết bị",
      loginHelp: 'Tạo token qua CLI: ownbrain token create --name "home-pc" --scenes "*" --permissions admin',
      signIn: "Đăng nhập",
      scenesHeading: "Scene",
      allScenes: "Tất cả scene",
      filterType: "Loại",
      allTypes: "Tất cả loại",
      filterDevice: "Thiết bị",
      allDevices: "Tất cả thiết bị",
      includeSuperseded: "Hiện cả bản đã thay",
      driverLabel: "Lưu trữ",
      scopeLabel: "Phạm vi",
      memoriesHeading: "Dòng thời gian ký ức",
      newMemory: "Thêm ký ức",
      searchLabel: "Tìm ký ức",
      searchPlaceholder: "Tìm nhanh từ khóa tiếng Việt hoặc tiếng Anh...",
      clearSearch: "Xóa",
      emptyMemories: "Không có ký ức nào khớp bộ lọc hiện tại.",
      prevPage: "Trang trước",
      nextPage: "Trang sau",
      tokensHeading: "Quản lý Token thiết bị",
      tokensSubtitle: "Tạo token tạm giới hạn scene cho máy chung hoặc điện thoại. Thu hồi token sẽ khóa phiên web ngay lập tức.",
      createTokenTitle: "Tạo token tạm hoặc giới hạn scene",
      quickPresets: "Thời hạn nhanh:",
      noExpiryOption: "Không giới hạn (admin)",
      tokNameLabel: "Tên thiết bị",
      tokNamePlaceholder: "vd: may-truong, dien-thoai",
      tokScenesLabel: "Scene cho phép (cách nhau dấu phẩy)",
      tokPermLabel: "Quyền",
      tokHoursLabel: "Hết hạn sau (giờ, 0 = không hạn cho admin)",
      createTokenBtn: "Tạo token",
      tokenOnceWarn: "Hãy sao chép token này ngay — chỉ hiển thị đúng một lần và không lưu dạng thô.",
      copyToken: "Sao chép",
      dismiss: "Đóng",
      activeTokensTitle: "Danh sách token đã cấp",
      refresh: "Làm mới",
      transferHeading: "Xuất & Nhập dữ liệu",
      transferSubtitle: "Tải bản sao lưu ký ức chỉ với một bấm hoặc nhập lại từ file JSON của OwnBrain.",
      exportTitle: "Xuất dữ liệu một bấm",
      exportNotice: "Lưu ý bảo mật: file xuất ra chứa ký ức dạng thô (chưa mã hóa). Hãy giữ quyền 0600, mã hóa nếu lưu ngoài máy và không commit lên git.",
      exportSceneLabel: "Lọc theo scene (tùy chọn)",
      exportJsonBtn: "Xuất JSON",
      exportMdBtn: "Xuất Markdown",
      importTitle: "Nhập JSON một bấm (Admin)",
      importHelp: "Chọn file JSON xuất từ OwnBrain. Bản trùng sẽ tự bỏ qua và mục chứa bí mật bị Secret Guard chặn.",
      importPickBtn: "Chọn file JSON & Nhập",
      dangerTitle: "Vùng nguy hiểm (Admin)",
      clearHelp: "Xóa vĩnh viễn toàn bộ ký ức đang lưu. Token thiết bị vẫn được giữ nguyên. Hãy xuất bản sao lưu trước.",
      clearAllBtn: "Xóa toàn bộ ký ức",
      editMemoryTitle: "Sửa ký ức",
      newMemoryTitle: "Thêm ký ức mới",
      contentLabel: "Nội dung",
      sceneLabel: "Scene",
      typeLabel: "Loại",
      priorityLabel: "Độ ưu tiên (1-100)",
      cancel: "Hủy",
      save: "Lưu",
      confirm: "Xác nhận",
      editAction: "Sửa",
      deleteAction: "Xóa",
      restoreAction: "Gỡ đánh dấu",
      supersededBadge: "Đã thay",
      markSupersededBtn: "Đánh dấu đã thay",
      summaryTimeline: "{total} ký ức",
      summarySearch: "{count} kết quả tìm kiếm",
      pageOf: "Trang {page} / {pages}",
      deleteMemoryTitle: "Xóa ký ức này?",
      deleteMemoryMsg: "Hành động này sẽ xóa vĩnh viễn ký ức đã chọn khỏi bộ nhớ.",
      revokeTokenTitle: "Thu hồi token thiết bị?",
      revokeTokenMsg: "Token và mọi phiên web đang dùng token này sẽ mất hiệu lực ngay lập tức.",
      clearAllTitle: "Xóa TOÀN BỘ ký ức?",
      clearAllMsg: "Mọi ký ức sẽ bị xóa vĩnh viễn. Danh sách token thiết bị vẫn được giữ lại.",
      revokeBtn: "Thu hồi",
      statusActive: "hoạt động",
      statusExpired: "hết hạn",
      statusRevoked: "đã thu hồi",
      toastSaved: "Đã lưu ký ức.",
      toastSavedNoSuggestions: "Đã lưu ký ức (gợi ý ký ức tương tự tạm thời không khả dụng).",
      toastNoChanges: "Không có thay đổi để lưu.",
      toastDeleted: "Đã xóa ký ức.",
      toastRestored: "Đã gỡ đánh dấu thay thế.",
      toastSuperseded: "Đã đánh dấu bản cũ là đã thay.",
      toastTokenCreated: "Đã tạo token mới.",
      toastTokenCopied: "Đã sao chép token.",
      toastTokenRevoked: "Đã thu hồi token.",
      toastExported: "Đã tải bản xuất ({count} ký ức).",
      toastCleared: "Đã xóa {count} ký ức.",
      toastSignedOut: "Đã đăng xuất.",
      errUnauthorized: "Token không hợp lệ, đã hết hạn hoặc bị thu hồi.",
      errRateLimit: "Thử sai quá nhiều lần. Vui lòng chờ một lúc rồi thử lại.",
      errNetwork: "Không kết nối được tới máy chủ OwnBrain. Hãy kiểm tra server đang chạy rồi thử lại.",
      errSessionExpired: "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
      errSessionExpiredDraft: "Phiên đăng nhập đã hết hạn. Nội dung đang soạn đã được giữ lại — hãy đăng nhập lại để tiếp tục.",
      errInvalidJson: "File đã chọn không phải JSON hợp lệ.",
      importSummary: "Đã nhập: {imported} | Bỏ qua trùng: {skipped} | Xung đột: {conflicted} | Secret Guard chặn: {blocked}",
      conflictGroupLine: "Nhóm xung đột {groupId} ({size} mục, bỏ qua các chỉ số: {indices})",
      conflictReason_target_active_import_superseded: "kho đích đang hiệu lực, file nhập đánh dấu đã thay thế",
      conflictReason_target_superseded_import_active: "kho đích đã thay thế, file nhập coi là đang hiệu lực",
      conflictReason_different_replacement: "kho đích và file nhập trỏ tới hai bản thay thế khác nhau",
      conflictReason_in_file_conflicting_states: "xung đột trạng thái ngay bên trong file nhập",
      conflictReason_missing_superseded_target: "thiếu bản thay thế đích (không có trong file nhập lẫn kho nhận)",
      expiresPrefix: "Hết hạn: ",
      neverText: "không giới hạn",
      neverUsedText: "chưa dùng",
      lastUsedPrefix: "Dùng gần nhất: ",
      emptyTokens: "Chưa có token thiết bị nào.",
      duplicateNotice: "Ký ức giống hệt đã tồn tại trong scene này.",
      restoreInProgressBanner: "Đang có phiên phục hồi dữ liệu: mọi thao tác đọc/ghi ký ức bình thường đang tạm khóa cho tới khi phiên hoàn tất hoặc bị hủy qua CLI (ownbrain restore status / ownbrain restore <file.json> / ownbrain restore abort --confirm).",
      doneBtn: "Xong"
    }
  };

  // Application state (CSRF token lives strictly in memory, NEVER localStorage)
  var state = {
    lang: "en",
    theme: "light",
    csrfToken: null,
    session: null,
    activeTab: "memories",
    stats: null,
    scene: "",
    type: "",
    device: "",
    includeSuperseded: false,
    query: "",
    offset: 0,
    total: 0,
    loadSeq: 0,
    sessionEpoch: 0,
    searchTimer: null,
    toastTimer: null,
    confirmAction: null,
    lastCreatedMemoryId: null,
    editingOriginal: null,
    pendingDraft: null,
    restoreInProgress: false
  };

  function $(id) {
    return document.getElementById(id);
  }

  function clearChildren(el) {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function t(key, vars) {
    var dict = I18N[state.lang] || I18N.en;
    var text = dict[key] || I18N.en[key] || key;
    if (!vars) return text;
    return text.replace(/\\{([a-zA-Z0-9_]+)\\}/g, function (_, k) {
      return vars[k] !== undefined ? String(vars[k]) : "";
    });
  }

  function applyTranslations() {
    document.documentElement.lang = state.lang;
    var nodes = document.querySelectorAll("[data-i18n]");
    for (var i = 0; i < nodes.length; i++) {
      var key = nodes[i].getAttribute("data-i18n");
      if (key) nodes[i].textContent = t(key);
    }
    var placeholders = document.querySelectorAll("[data-i18n-placeholder]");
    for (var j = 0; j < placeholders.length; j++) {
      var pKey = placeholders[j].getAttribute("data-i18n-placeholder");
      if (pKey) placeholders[j].setAttribute("placeholder", t(pKey));
    }
    $("btn-lang-vi").setAttribute("aria-pressed", state.lang === "vi" ? "true" : "false");
    $("btn-lang-en").setAttribute("aria-pressed", state.lang === "en" ? "true" : "false");
  }

  function setLang(nextLang) {
    state.lang = nextLang === "vi" ? "vi" : "en";
    try {
      localStorage.setItem("ownbrain_lang", state.lang);
    } catch (_) {}
    applyTranslations();
    if (state.session) {
      renderRestoreBanner();
      renderSidebar();
      if (state.activeTab === "memories") loadMemories();
      if (state.activeTab === "tokens") loadTokens();
    }
  }

  function setTheme(nextTheme) {
    state.theme = nextTheme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
    $("btn-theme").setAttribute("aria-pressed", state.theme === "dark" ? "true" : "false");
    $("icon-sun").hidden = state.theme === "dark";
    $("icon-moon").hidden = state.theme !== "dark";
    try {
      localStorage.setItem("ownbrain_theme", state.theme);
    } catch (_) {}
  }

  function showToast(message) {
    var toast = $("toast");
    toast.textContent = message;
    toast.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      toast.hidden = true;
    }, 3200);
  }

  function canWrite() {
    return (
      state.session &&
      (state.session.token.permissions === "read_write" ||
        state.session.token.permissions === "admin")
    );
  }

  function isAdmin() {
    return state.session && state.session.token.permissions === "admin";
  }

  function formatIsoDate(iso) {
    if (!iso) return t("neverText");
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString(state.lang === "vi" ? "vi-VN" : "en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function clearRevealedToken() {
    $("token-reveal-value").textContent = "";
    $("token-reveal").hidden = true;
  }

  function resetSessionUiState() {
    if (state.searchTimer) {
      clearTimeout(state.searchTimer);
      state.searchTimer = null;
    }
    state.stats = null;
    state.scene = "";
    state.type = "";
    state.device = "";
    state.includeSuperseded = false;
    state.query = "";
    state.offset = 0;
    state.total = 0;
    state.loadSeq++;
    state.lastCreatedMemoryId = null;
    state.editingOriginal = null;
    state.confirmAction = null;
    state.restoreInProgress = false;

    clearRevealedToken();
    closeEditor();
    closeConfirm();

    var listIds = ["memory-list", "scene-list", "token-list", "similar-list"];
    for (var i = 0; i < listIds.length; i++) {
      var listEl = $(listIds[i]);
      if (listEl) clearChildren(listEl);
    }
    var importResultEl = $("import-result");
    if (importResultEl) {
      clearChildren(importResultEl);
      importResultEl.hidden = true;
    }

    var clearInputIds = [
      "search-input",
      "filter-type",
      "filter-device",
      "export-scene",
      "tok-name",
      "edit-id",
      "edit-content",
      "edit-scene"
    ];
    for (var j = 0; j < clearInputIds.length; j++) {
      var inp = $(clearInputIds[j]);
      if (inp) inp.value = "";
    }
    var supChk = $("filter-superseded");
    if (supChk) supChk.checked = false;
    var clearSearchBtn = $("btn-clear-search");
    if (clearSearchBtn) clearSearchBtn.hidden = true;
    var summaryEl = $("stream-summary");
    if (summaryEl) summaryEl.textContent = "";
    var emptyEl = $("memory-empty");
    if (emptyEl) emptyEl.hidden = true;
    var pageEl = $("pagination");
    if (pageEl) pageEl.hidden = true;
    var tokErrEl = $("token-form-error");
    if (tokErrEl) {
      tokErrEl.textContent = "";
      tokErrEl.hidden = true;
    }
    var sName = $("session-name");
    if (sName) sName.textContent = "";
    var sPerm = $("session-perm");
    if (sPerm) sPerm.textContent = "";
    var mScope = $("meta-scope");
    if (mScope) mScope.textContent = "";
    var mDriver = $("meta-driver");
    if (mDriver) mDriver.textContent = "—";
  }

  function handleSessionExpired() {
    clearRevealedToken();
    var ownerTokenId = state.session && state.session.token ? state.session.token.id : null;
    var preservedDraft = null;
    if ($("editor-dialog").open && ownerTokenId) {
      preservedDraft = {
        tokenId: ownerTokenId,
        id: $("edit-id").value,
        content: $("edit-content").value,
        scene: $("edit-scene").value,
        type: $("edit-type").value,
        priority: $("edit-priority").value,
        original: state.editingOriginal
      };
      closeEditor();
    }
    state.pendingDraft = preservedDraft;
    closeConfirm();
    showLoginView();
    var errEl = $("login-error");
    errEl.textContent = state.pendingDraft
      ? t("errSessionExpiredDraft")
      : t("errSessionExpired");
    errEl.hidden = false;
  }

  function apiFetch(path, options) {
    var opts = options ? Object.assign({}, options) : {};
    var headers = Object.assign({}, opts.headers || {});
    var method = (opts.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && state.csrfToken) {
      headers["X-CSRF-Token"] = state.csrfToken;
    }
    if (opts.body !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    opts.headers = headers;
    opts.credentials = "same-origin";
    var isAuthEndpoint = path.indexOf("/api/auth/") === 0;
    var reqEpoch = state.sessionEpoch;
    return fetch(path, opts)
      .then(function (res) {
        return res.text().then(function (txt) {
          if (!isAuthEndpoint && reqEpoch !== state.sessionEpoch) {
            return { ok: false, status: 0, staleSession: true, sessionExpired: true, data: null };
          }
          var data = null;
          try {
            data = txt ? JSON.parse(txt) : null;
          } catch (_) {}
          if (res.status === 401 && !isAuthEndpoint) {
            handleSessionExpired();
            return { ok: false, status: 401, sessionExpired: true, data: data };
          }
          if (res.status === 503 && data && data.code === "RESTORE_IN_PROGRESS") {
            state.restoreInProgress = true;
            renderRestoreBanner();
          }
          return { ok: res.ok, status: res.status, data: data };
        });
      })
      .catch(function () {
        if (!isAuthEndpoint && reqEpoch !== state.sessionEpoch) {
          return { ok: false, status: 0, staleSession: true, sessionExpired: true, data: null };
        }
        return {
          ok: false,
          status: 0,
          networkError: true,
          data: { error: t("errNetwork") }
        };
      });
  }

  function renderRestoreBanner() {
    var banner = $("restore-banner");
    var textEl = $("restore-banner-text");
    if (!banner || !textEl) return;
    if (state.restoreInProgress) {
      textEl.textContent = t("restoreInProgressBanner");
      banner.hidden = false;
    } else {
      banner.hidden = true;
      textEl.textContent = "";
    }
  }

  function showLoginView() {
    state.sessionEpoch++;
    state.session = null;
    state.csrfToken = null;
    resetSessionUiState();
    renderRestoreBanner();
    $("login-view").hidden = false;
    $("app-view").hidden = true;
    $("main-nav").hidden = true;
    $("session-pill").hidden = true;
    $("btn-mobile-filters").hidden = true;
    $("login-token").value = "";
    $("login-error").hidden = true;
    $("login-token").focus();
  }

  function showAppView(sessionData) {
    state.sessionEpoch++;
    resetSessionUiState();
    state.session = sessionData;
    state.csrfToken = sessionData.csrf_token || null;

    $("login-view").hidden = true;
    $("app-view").hidden = false;
    $("main-nav").hidden = false;
    $("session-pill").hidden = false;
    $("btn-mobile-filters").hidden = false;

    $("session-name").textContent = sessionData.token.name || "";
    $("session-perm").textContent = sessionData.token.permissions || "";
    $("meta-scope").textContent = (sessionData.token.allowed_scenes || []).join(", ");

    $("nav-tab-tokens").hidden = !isAdmin();
    $("btn-new-memory").hidden = !canWrite();
    $("import-block").hidden = !isAdmin();
    $("danger-block").hidden = !isAdmin();

    setActiveTab("memories");
    var loginEpoch = state.sessionEpoch;
    loadStatus().then(function () {
      if (loginEpoch !== state.sessionEpoch) return;
      loadMemories();
    });

    if (state.pendingDraft) {
      var draft = state.pendingDraft;
      state.pendingDraft = null;
      var sameIdentity =
        Boolean(draft.tokenId) &&
        Boolean(sessionData.token && sessionData.token.id === draft.tokenId);
      if (canWrite() && sameIdentity) {
        restoreEditorDraft(draft);
      }
    }
  }

  function setActiveTab(tab) {
    if (tab === "tokens" && !isAdmin()) tab = "memories";
    state.activeTab = tab;
    var tabs = document.querySelectorAll(".nav-tab");
    for (var i = 0; i < tabs.length; i++) {
      var active = tabs[i].getAttribute("data-tab") === tab;
      tabs[i].classList.toggle("is-active", active);
      if (active) {
        tabs[i].setAttribute("aria-current", "page");
      } else {
        tabs[i].removeAttribute("aria-current");
      }
    }
    $("panel-memories").hidden = tab !== "memories";
    $("panel-tokens").hidden = tab !== "tokens";
    $("panel-transfer").hidden = tab !== "transfer";
    $("btn-mobile-filters").hidden = tab !== "memories";
    closeMobileSidebar();

    if (tab === "tokens") {
      loadTokens();
    } else if (tab === "memories") {
      loadMemories();
    }
  }

  function openMobileSidebar() {
    $("sidebar").classList.add("is-open");
    $("sidebar-backdrop").hidden = false;
    $("btn-mobile-filters").setAttribute("aria-expanded", "true");
  }

  function closeMobileSidebar() {
    $("sidebar").classList.remove("is-open");
    $("sidebar-backdrop").hidden = true;
    $("btn-mobile-filters").setAttribute("aria-expanded", "false");
  }

  function loadStatus() {
    var reqEpoch = state.sessionEpoch;
    return apiFetch("/api/status").then(function (res) {
      if (reqEpoch !== state.sessionEpoch || res.staleSession || res.sessionExpired || !res.ok || !res.data) return;
      state.stats = res.data;
      state.restoreInProgress = Boolean(res.data.restore_in_progress);
      renderRestoreBanner();
      $("meta-driver").textContent = res.data.driver || "—";
      renderSidebar();
    });
  }

  function renderSidebar() {
    var list = $("scene-list");
    clearChildren(list);
    var stats = state.stats || { total: 0, by_scene: {}, by_device: {} };

    function addSceneItem(sceneValue, labelText, count) {
      var li = document.createElement("li");
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "scene-btn" + (state.scene === sceneValue ? " is-active" : "");
      var spanLabel = document.createElement("span");
      spanLabel.className = "scene-btn-label";
      spanLabel.textContent = labelText;
      var spanCount = document.createElement("span");
      spanCount.className = "scene-count";
      spanCount.textContent = String(count);
      btn.appendChild(spanLabel);
      btn.appendChild(spanCount);
      btn.addEventListener("click", function () {
        state.scene = sceneValue;
        state.offset = 0;
        renderSidebar();
        closeMobileSidebar();
        loadMemories();
      });
      li.appendChild(btn);
      list.appendChild(li);
    }

    addSceneItem("", t("allScenes"), stats.total || 0);
    var scenes = Object.keys(stats.by_scene || {}).sort(function (a, b) {
      return a.localeCompare(b);
    });
    for (var i = 0; i < scenes.length; i++) {
      addSceneItem(scenes[i], scenes[i], stats.by_scene[scenes[i]]);
    }

    // Populate device select & export scene select cleanly
    var devSelect = $("filter-device");
    var currentDev = state.device;
    clearChildren(devSelect);
    var allDevOpt = document.createElement("option");
    allDevOpt.value = "";
    allDevOpt.textContent = t("allDevices");
    devSelect.appendChild(allDevOpt);
    var devices = Object.keys(stats.by_device || {}).sort();
    for (var j = 0; j < devices.length; j++) {
      var opt = document.createElement("option");
      opt.value = devices[j];
      opt.textContent = devices[j] + " (" + stats.by_device[devices[j]] + ")";
      devSelect.appendChild(opt);
    }
    devSelect.value = currentDev;

    var exportSelect = $("export-scene");
    var prevExportScene = exportSelect.value;
    clearChildren(exportSelect);
    var allExpOpt = document.createElement("option");
    allExpOpt.value = "";
    allExpOpt.textContent = t("allScenes");
    exportSelect.appendChild(allExpOpt);
    for (var k = 0; k < scenes.length; k++) {
      var eOpt = document.createElement("option");
      eOpt.value = scenes[k];
      eOpt.textContent = scenes[k];
      exportSelect.appendChild(eOpt);
    }
    exportSelect.value = prevExportScene;
  }

  function loadMemories() {
    var params = new URLSearchParams();
    if (state.scene) params.set("scene", state.scene);
    if (state.type) params.set("type", state.type);
    if (state.device) params.set("device", state.device);
    if (state.includeSuperseded) params.set("include_superseded", "true");

    var isSearch = state.query.trim().length > 0;
    var endpoint;
    if (isSearch) {
      params.set("q", state.query.trim());
      params.set("limit", "30");
      endpoint = "/api/memories/search?" + params.toString();
    } else {
      params.set("limit", String(PAGE_SIZE));
      params.set("offset", String(state.offset));
      endpoint = "/api/memories?" + params.toString();
    }

    var reqSeq = ++state.loadSeq;
    var reqEpoch = state.sessionEpoch;
    return apiFetch(endpoint).then(function (res) {
      if (reqEpoch !== state.sessionEpoch || reqSeq !== state.loadSeq || res.staleSession || res.sessionExpired) {
        return;
      }
      if (!res.ok || !res.data) {
        showToast((res.data && res.data.error) || "Failed to load memories");
        return;
      }
      var items = res.data.items || [];
      state.total = isSearch ? items.length : (res.data.total || 0);
      renderMemories(items, isSearch);
    });
  }

  function renderMemories(items, isSearch) {
    if (!isSearch && items.length === 0 && state.offset > 0) {
      var nextOffset =
        state.total > 0
          ? Math.floor((state.total - 1) / PAGE_SIZE) * PAGE_SIZE
          : Math.max(0, state.offset - PAGE_SIZE);
      if (nextOffset !== state.offset) {
        state.offset = nextOffset;
        loadMemories();
        return;
      }
    }

    var list = $("memory-list");
    clearChildren(list);

    $("stream-summary").textContent = isSearch
      ? t("summarySearch", { count: items.length })
      : t("summaryTimeline", { total: state.total });

    $("memory-empty").hidden = items.length > 0;

    for (var i = 0; i < items.length; i++) {
      list.appendChild(buildMemoryCard(items[i]));
    }

    var pagination = $("pagination");
    if (isSearch || state.total <= PAGE_SIZE) {
      pagination.hidden = true;
    } else {
      pagination.hidden = false;
      var page = Math.floor(state.offset / PAGE_SIZE) + 1;
      var pages = Math.max(1, Math.ceil(state.total / PAGE_SIZE));
      $("page-indicator").textContent = t("pageOf", { page: page, pages: pages });
      $("btn-prev-page").disabled = state.offset <= 0;
      $("btn-next-page").disabled = state.offset + PAGE_SIZE >= state.total;
    }
  }

  function buildMemoryCard(item) {
    var article = document.createElement("article");
    article.className = "memory-item" + (item.superseded_by ? " is-superseded" : "");

    var metaRow = document.createElement("div");
    metaRow.className = "memory-meta-row";

    var badges = document.createElement("div");
    badges.className = "memory-badges";

    var sceneBadge = document.createElement("span");
    sceneBadge.className = "badge badge-scene";
    sceneBadge.textContent = item.scene;
    badges.appendChild(sceneBadge);

    var typeBadge = document.createElement("span");
    typeBadge.className = "badge";
    typeBadge.textContent = item.type;
    badges.appendChild(typeBadge);

    var prioBadge = document.createElement("span");
    prioBadge.className = "badge";
    prioBadge.textContent = "P" + String(item.priority);
    badges.appendChild(prioBadge);

    if (item.superseded_by) {
      var supBadge = document.createElement("span");
      supBadge.className = "badge badge-superseded";
      supBadge.textContent = t("supersededBadge");
      badges.appendChild(supBadge);
    }

    var timeEl = document.createElement("time");
    timeEl.className = "memory-time";
    timeEl.setAttribute("datetime", item.created_at);
    timeEl.textContent = formatIsoDate(item.created_at);

    metaRow.appendChild(badges);
    metaRow.appendChild(timeEl);
    article.appendChild(metaRow);

    // Strictly textContent: XSS payloads like <script>alert(1)</script> ALWAYS render as literal text!
    var body = document.createElement("p");
    body.className = "memory-content";
    body.textContent = item.content;
    article.appendChild(body);

    var footer = document.createElement("div");
    footer.className = "memory-footer";

    var origin = document.createElement("span");
    origin.className = "memory-origin";
    var originParts = [item.id];
    if (item.device) originParts.push(item.device);
    if (item.client) originParts.push(item.client);
    origin.textContent = originParts.join(" · ");
    footer.appendChild(origin);

    if (canWrite()) {
      var actions = document.createElement("div");
      actions.className = "memory-actions";

      if (item.superseded_by) {
        var restoreBtn = document.createElement("button");
        restoreBtn.type = "button";
        restoreBtn.className = "btn btn-ghost btn-sm";
        restoreBtn.textContent = t("restoreAction");
        restoreBtn.addEventListener("click", function () {
          restoreMemory(item.id);
        });
        actions.appendChild(restoreBtn);
      }

      var editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-ghost btn-sm";
      editBtn.textContent = t("editAction");
      editBtn.addEventListener("click", function () {
        openEditor(item);
      });
      actions.appendChild(editBtn);

      var delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-ghost btn-sm";
      delBtn.textContent = t("deleteAction");
      delBtn.addEventListener("click", function () {
        var preview = item.content.length > 140 ? item.content.slice(0, 140) + "..." : item.content;
        openConfirm(t("deleteMemoryTitle"), t("deleteMemoryMsg"), item.id + " — " + preview, function () {
          deleteMemory(item.id);
        });
      });
      actions.appendChild(delBtn);

      footer.appendChild(actions);
    }

    article.appendChild(footer);
    return article;
  }

  function normalizeTextareaLineEndings(text) {
    return String(text == null ? "" : text).replace(/\\r\\n|\\r/g, "\\n");
  }

  function openEditor(item) {
    state.lastCreatedMemoryId = null;
    $("editor-error").hidden = true;
    $("similar-panel").hidden = true;
    clearChildren($("similar-list"));
    $("btn-editor-save").hidden = false;
    $("btn-editor-cancel").textContent = t("cancel");

    if (item) {
      $("editor-title").textContent = t("editMemoryTitle");
      $("edit-id").value = item.id;
      $("edit-content").value = item.content;
      $("edit-scene").value = item.scene;
      $("edit-type").value = item.type;
      $("edit-priority").value = String(item.priority);
      // Capture baseline AFTER assigning control values and normalize CRLF/CR to LF
      // so <textarea>.value normalization never causes false content diffs.
      state.editingOriginal = {
        id: item.id,
        content: normalizeTextareaLineEndings($("edit-content").value),
        scene: $("edit-scene").value.trim(),
        type: $("edit-type").value,
        priority: Number(item.priority)
      };
    } else {
      state.editingOriginal = null;
      $("editor-title").textContent = t("newMemoryTitle");
      $("edit-id").value = "";
      $("edit-content").value = "";
      $("edit-scene").value = state.scene || "General";
      $("edit-type").value = state.type || "fact";
      $("edit-priority").value = "85";
    }

    $("editor-dialog").showModal();
    $("edit-content").focus();
  }

  function restoreEditorDraft(draft) {
    state.lastCreatedMemoryId = null;
    state.editingOriginal = draft.original
      ? {
          id: draft.original.id,
          content: normalizeTextareaLineEndings(draft.original.content),
          scene: String(draft.original.scene == null ? "" : draft.original.scene).trim(),
          type: draft.original.type,
          priority: Number(draft.original.priority)
        }
      : null;
    $("editor-error").hidden = true;
    $("similar-panel").hidden = true;
    clearChildren($("similar-list"));
    $("btn-editor-save").hidden = false;
    $("btn-editor-cancel").textContent = t("cancel");
    $("editor-title").textContent = draft.id ? t("editMemoryTitle") : t("newMemoryTitle");
    $("edit-id").value = draft.id || "";
    $("edit-content").value = draft.content || "";
    $("edit-scene").value = draft.scene || "General";
    $("edit-type").value = draft.type || "fact";
    $("edit-priority").value = draft.priority || "85";
    $("editor-dialog").showModal();
    $("edit-content").focus();
  }

  function closeEditor() {
    state.editingOriginal = null;
    $("edit-id").value = "";
    $("edit-content").value = "";
    $("edit-scene").value = "";
    $("edit-type").value = "fact";
    $("edit-priority").value = "85";
    $("editor-error").hidden = true;
    $("similar-panel").hidden = true;
    clearChildren($("similar-list"));
    if ($("editor-dialog").open) {
      $("editor-dialog").close();
    }
  }

  function renderSimilarSuggestions(newId, notice, suggestions) {
    state.lastCreatedMemoryId = newId;
    $("similar-notice").textContent = notice || "";
    var list = $("similar-list");
    clearChildren(list);

    for (var i = 0; i < suggestions.length; i++) {
      (function (sim) {
        var li = document.createElement("li");
        li.className = "similar-item";
        var text = document.createElement("span");
        text.textContent = "[" + sim.scene + "] " + sim.content;
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-secondary btn-sm";
        btn.textContent = t("markSupersededBtn");
        btn.addEventListener("click", function () {
          btn.disabled = true;
          apiFetch("/api/memories/" + encodeURIComponent(sim.id), {
            method: "PATCH",
            body: JSON.stringify({ superseded_by: newId })
          }).then(function (res) {
            if (res.sessionExpired) {
              btn.disabled = false;
              return;
            }
            if (!res.ok) {
              btn.disabled = false;
              showToast((res.data && res.data.error) || "Error");
              return;
            }
            btn.textContent = t("supersededBadge");
            showToast(t("toastSuperseded"));
            loadStatus().then(loadMemories);
          });
        });
        li.appendChild(text);
        li.appendChild(btn);
        list.appendChild(li);
      })(suggestions[i]);
    }

    $("similar-panel").hidden = false;
    $("btn-editor-save").hidden = true;
    $("btn-editor-cancel").textContent = t("doneBtn");
  }

  function restoreMemory(id) {
    apiFetch("/api/memories/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ superseded_by: null })
    }).then(function (res) {
      if (res.sessionExpired) return;
      if (!res.ok) {
        showToast((res.data && res.data.error) || "Error");
        return;
      }
      showToast(t("toastRestored"));
      loadStatus().then(loadMemories);
    });
  }

  function deleteMemory(id) {
    apiFetch("/api/memories/" + encodeURIComponent(id), {
      method: "DELETE"
    }).then(function (res) {
      if (res.sessionExpired) return;
      if (!res.ok) {
        showToast((res.data && res.data.error) || "Error");
        return;
      }
      showToast(t("toastDeleted"));
      loadStatus().then(loadMemories);
    });
  }

  function openConfirm(title, message, targetText, onConfirm) {
    $("confirm-title").textContent = title;
    $("confirm-message").textContent = message;
    var targetEl = $("confirm-target");
    if (targetText) {
      targetEl.textContent = targetText;
      targetEl.hidden = false;
    } else {
      targetEl.hidden = true;
    }
    state.confirmAction = onConfirm;
    $("confirm-dialog").showModal();
  }

  function closeConfirm() {
    state.confirmAction = null;
    if ($("confirm-dialog").open) {
      $("confirm-dialog").close();
    }
  }

  // ===== Token Management =====
  function loadTokens() {
    if (!isAdmin()) return;
    var reqEpoch = state.sessionEpoch;
    apiFetch("/api/tokens").then(function (res) {
      if (reqEpoch !== state.sessionEpoch || res.staleSession || res.sessionExpired || !res.ok || !res.data) return;
      renderTokens(res.data.items || []);
    });
  }

  function computeTokenStatus(tok) {
    if (tok.revoked_at) return { label: t("statusRevoked"), cls: "badge-revoked", active: false };
    if (tok.expires_at && Date.parse(tok.expires_at) <= Date.now()) {
      return { label: t("statusExpired"), cls: "badge-superseded", active: false };
    }
    return { label: t("statusActive"), cls: "badge-active", active: true };
  }

  function renderTokens(items) {
    var list = $("token-list");
    clearChildren(list);
    if (items.length === 0) {
      var p = document.createElement("p");
      p.className = "field-help";
      p.textContent = t("emptyTokens");
      list.appendChild(p);
      return;
    }

    for (var i = 0; i < items.length; i++) {
      (function (tok) {
        var row = document.createElement("div");
        row.className = "token-row";

        var info = document.createElement("div");
        info.className = "token-row-info";

        var head = document.createElement("div");
        head.className = "token-row-head";

        var nameEl = document.createElement("span");
        nameEl.className = "token-row-name";
        nameEl.textContent = tok.name;
        head.appendChild(nameEl);

        var permBadge = document.createElement("span");
        permBadge.className = "badge";
        permBadge.textContent = tok.permissions;
        head.appendChild(permBadge);

        var st = computeTokenStatus(tok);
        var statusBadge = document.createElement("span");
        statusBadge.className = "badge " + st.cls;
        statusBadge.textContent = st.label;
        head.appendChild(statusBadge);

        var scenesBadge = document.createElement("span");
        scenesBadge.className = "badge badge-scene";
        scenesBadge.textContent = (tok.allowed_scenes || []).join(", ");
        head.appendChild(scenesBadge);

        var meta = document.createElement("div");
        meta.className = "token-row-meta";
        meta.textContent =
          tok.id +
          " · " +
          t("expiresPrefix") +
          (tok.expires_at ? formatIsoDate(tok.expires_at) : t("neverText")) +
          " · " +
          t("lastUsedPrefix") +
          (tok.last_used_at ? formatIsoDate(tok.last_used_at) : t("neverUsedText"));

        info.appendChild(head);
        info.appendChild(meta);
        row.appendChild(info);

        if (st.active) {
          var revBtn = document.createElement("button");
          revBtn.type = "button";
          revBtn.className = "btn btn-secondary btn-sm";
          revBtn.textContent = t("revokeBtn");
          revBtn.addEventListener("click", function () {
            openConfirm(t("revokeTokenTitle"), t("revokeTokenMsg"), tok.name + " (" + tok.id + ")", function () {
              apiFetch("/api/tokens/" + encodeURIComponent(tok.id), {
                method: "DELETE"
              }).then(function (r) {
                if (r.sessionExpired) return;
                if (!r.ok) {
                  showToast((r.data && r.data.error) || "Error");
                  return;
                }
                showToast(t("toastTokenRevoked"));
                loadTokens();
              });
            });
          });
          row.appendChild(revBtn);
        }

        list.appendChild(row);
      })(items[i]);
    }
  }

  // ===== Export & Import =====
  function runExport(format) {
    var params = new URLSearchParams();
    params.set("format", format);
    var sc = $("export-scene").value;
    if (sc) params.set("scene", sc);

    apiFetch("/api/export?" + params.toString()).then(function (res) {
      if (res.sessionExpired) return;
      if (!res.ok || !res.data) {
        showToast((res.data && res.data.error) || "Export failed");
        return;
      }
      var mime = format === "markdown" ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8";
      var ext = format === "markdown" ? "md" : "json";
      var stamp = new Date().toISOString().slice(0, 10);
      var blob = new Blob([res.data.content || ""], { type: mime });
      var url = URL.createObjectURL(blob);
      var link = document.createElement("a");
      link.href = url;
      link.download = "ownbrain-export-" + stamp + "." + ext;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      showToast(t("toastExported", { count: res.data.count || 0 }));
    });
  }

  // ===== Event Wiring =====
  function bindEvents() {
    $("btn-lang-vi").addEventListener("click", function () { setLang("vi"); });
    $("btn-lang-en").addEventListener("click", function () { setLang("en"); });
    $("btn-theme").addEventListener("click", function () {
      setTheme(state.theme === "dark" ? "light" : "dark");
    });

    var navTabs = document.querySelectorAll(".nav-tab");
    for (var i = 0; i < navTabs.length; i++) {
      navTabs[i].addEventListener("click", function (ev) {
        var tab = ev.currentTarget.getAttribute("data-tab");
        if (tab) setActiveTab(tab);
      });
    }

    $("btn-mobile-filters").addEventListener("click", function () {
      if ($("sidebar").classList.contains("is-open")) {
        closeMobileSidebar();
      } else {
        openMobileSidebar();
      }
    });
    $("btn-close-sidebar").addEventListener("click", closeMobileSidebar);
    $("sidebar-backdrop").addEventListener("click", closeMobileSidebar);

    // Login form
    $("login-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var rawToken = $("login-token").value.trim();
      if (!rawToken) return;
      var errEl = $("login-error");
      errEl.hidden = true;
      $("btn-login-submit").disabled = true;

      apiFetch("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ token: rawToken })
      }).then(function (res) {
        $("btn-login-submit").disabled = false;
        $("login-token").value = "";
        if (!res.ok || !res.data) {
          errEl.textContent =
            res.status === 429
              ? t("errRateLimit")
              : res.status === 401
                ? t("errUnauthorized")
                : (res.data && res.data.error) || "Sign in failed";
          errEl.hidden = false;
          return;
        }
        showAppView(res.data);
      });
    });

    // Logout — invalidate server session, immediately wipe all client state/DOM/drafts, and reload
    $("btn-logout").addEventListener("click", function () {
      state.pendingDraft = null;
      var logoutPromise = apiFetch("/api/auth/logout", { method: "POST" });
      showLoginView();
      logoutPromise.then(function () {
        window.location.reload();
      });
    });

    // Search & Filters
    $("search-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      state.query = $("search-input").value;
      $("btn-clear-search").hidden = state.query.length === 0;
      loadMemories();
    });

    $("search-input").addEventListener("input", function (ev) {
      state.query = ev.target.value;
      $("btn-clear-search").hidden = state.query.length === 0;
      if (state.searchTimer) clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(function () {
        loadMemories();
      }, 220);
    });

    $("btn-clear-search").addEventListener("click", function () {
      state.query = "";
      $("search-input").value = "";
      $("btn-clear-search").hidden = true;
      loadMemories();
    });

    $("filter-type").addEventListener("change", function (ev) {
      state.type = ev.target.value;
      state.offset = 0;
      loadMemories();
    });

    $("filter-device").addEventListener("change", function (ev) {
      state.device = ev.target.value;
      state.offset = 0;
      loadMemories();
    });

    $("filter-superseded").addEventListener("change", function (ev) {
      state.includeSuperseded = Boolean(ev.target.checked);
      state.offset = 0;
      loadMemories();
    });

    $("btn-prev-page").addEventListener("click", function () {
      state.offset = Math.max(0, state.offset - PAGE_SIZE);
      loadMemories();
    });

    $("btn-next-page").addEventListener("click", function () {
      state.offset += PAGE_SIZE;
      loadMemories();
    });

    // Memory editor
    $("btn-new-memory").addEventListener("click", function () {
      openEditor(null);
    });
    $("btn-editor-close").addEventListener("click", closeEditor);
    $("btn-editor-cancel").addEventListener("click", closeEditor);

    $("editor-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var id = $("edit-id").value;
      var currentContent = $("edit-content").value;
      var currentScene = $("edit-scene").value.trim();
      var currentType = $("edit-type").value;
      var currentPriority = Number.parseInt($("edit-priority").value, 10);
      var errEl = $("editor-error");
      errEl.hidden = true;

      var req;
      if (id) {
        // Send ONLY fields the user actually modified so concurrent AI edits to other fields are preserved.
        var orig =
          state.editingOriginal && state.editingOriginal.id === id
            ? state.editingOriginal
            : null;
        var patch = {};
        if (
          !orig ||
          normalizeTextareaLineEndings(currentContent) !==
            normalizeTextareaLineEndings(orig.content)
        ) {
          patch.content = currentContent;
        }
        if (!orig || currentScene !== orig.scene) {
          patch.scene = currentScene;
        }
        if (!orig || currentType !== orig.type) {
          patch.type = currentType;
        }
        if (!orig || currentPriority !== orig.priority) {
          patch.priority = currentPriority;
        }
        if (Object.keys(patch).length === 0) {
          showToast(t("toastNoChanges"));
          closeEditor();
          return;
        }
        $("btn-editor-save").disabled = true;
        req = apiFetch("/api/memories/" + encodeURIComponent(id), {
          method: "PATCH",
          body: JSON.stringify(patch)
        });
      } else {
        var payload = {
          content: currentContent,
          scene: currentScene,
          type: currentType,
          priority: currentPriority
        };
        $("btn-editor-save").disabled = true;
        req = apiFetch("/api/memories", {
          method: "POST",
          body: JSON.stringify(payload)
        });
      }

      req.then(function (res) {
        $("btn-editor-save").disabled = false;
        if (res.sessionExpired) {
          return;
        }
        if (!res.ok || !res.data) {
          errEl.textContent = (res.data && res.data.error) || "Save failed";
          errEl.hidden = false;
          return;
        }
        loadStatus().then(loadMemories);
        if (!id && res.data.duplicate) {
          showToast(t("duplicateNotice"));
          closeEditor();
          return;
        }
        if (!id && res.data.similar_memories && res.data.similar_memories.length > 0) {
          showToast(t("toastSaved"));
          renderSimilarSuggestions(
            res.data.id,
            res.data.similar_memories_notice,
            res.data.similar_memories
          );
          return;
        }
        showToast(
          !id && res.data.similar_memories_unavailable
            ? t("toastSavedNoSuggestions")
            : t("toastSaved")
        );
        closeEditor();
      });
    });

    // Confirm dialog
    $("btn-confirm-cancel").addEventListener("click", closeConfirm);
    $("btn-confirm-ok").addEventListener("click", function () {
      var fn = state.confirmAction;
      closeConfirm();
      if (fn) fn();
    });

    // Token quick presets (2h / 4h / 24h / 7d / none)
    var presetBtns = document.querySelectorAll(".preset-btn");
    for (var p = 0; p < presetBtns.length; p++) {
      presetBtns[p].addEventListener("click", function (ev) {
        var hrs = Number.parseInt(ev.currentTarget.getAttribute("data-preset-hours") || "4", 10);
        for (var q = 0; q < presetBtns.length; q++) {
          presetBtns[q].classList.toggle("is-selected", presetBtns[q] === ev.currentTarget);
        }
        $("tok-hours").value = String(hrs);
        if (hrs === 0) {
          $("tok-perm").value = "admin";
          $("tok-scenes").value = "*";
        } else if ($("tok-perm").value === "admin" && $("tok-scenes").value === "*") {
          $("tok-perm").value = "read_write";
          $("tok-scenes").value = "General";
        }
      });
    }

    $("tok-perm").addEventListener("change", function (ev) {
      if (ev.target.value === "admin") {
        $("tok-scenes").value = "*";
      } else if ($("tok-scenes").value.trim() === "*") {
        $("tok-scenes").value = "General";
      }
    });

    $("token-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var errEl = $("token-form-error");
      errEl.hidden = true;
      var name = $("tok-name").value.trim();
      var scenes = $("tok-scenes").value
        .split(",")
        .map(function (s) { return s.trim(); })
        .filter(function (s) { return s.length > 0; });
      var permissions = $("tok-perm").value;
      var hours = Number.parseInt($("tok-hours").value || "0", 10);
      var body = {
        name: name,
        allowed_scenes: scenes,
        permissions: permissions
      };
      if (hours > 0) {
        body.expires_at = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      } else {
        body.expires_at = null;
      }

      apiFetch("/api/tokens", {
        method: "POST",
        body: JSON.stringify(body)
      }).then(function (res) {
        if (res.sessionExpired) return;
        if (!res.ok || !res.data) {
          errEl.textContent = (res.data && res.data.error) || "Failed to create token";
          errEl.hidden = false;
          return;
        }
        $("tok-name").value = "";
        $("token-reveal-value").textContent = res.data.token || "";
        $("token-reveal").hidden = false;
        showToast(t("toastTokenCreated"));
        loadTokens();
      });
    });

    $("btn-copy-token").addEventListener("click", function () {
      var val = $("token-reveal-value").textContent || "";
      if (navigator.clipboard && val) {
        navigator.clipboard.writeText(val).then(function () {
          showToast(t("toastTokenCopied"));
        });
      }
    });

    $("btn-dismiss-token").addEventListener("click", clearRevealedToken);

    $("btn-refresh-tokens").addEventListener("click", loadTokens);

    // Export / Import / Clear
    $("btn-export-json").addEventListener("click", function () { runExport("json"); });
    $("btn-export-md").addEventListener("click", function () { runExport("markdown"); });

    $("btn-import-pick").addEventListener("click", function () {
      $("import-file").value = "";
      $("import-file").click();
    });

    $("import-file").addEventListener("change", function (ev) {
      var file = ev.target.files && ev.target.files[0];
      if (!file) return;
      var resultBox = $("import-result");
      clearChildren(resultBox);
      resultBox.hidden = true;

      file.text().then(function (rawText) {
        var parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch (_) {
          resultBox.textContent = t("errInvalidJson");
          resultBox.hidden = false;
          return;
        }
        apiFetch("/api/import", {
          method: "POST",
          body: JSON.stringify(parsed)
        }).then(function (res) {
          if (res.sessionExpired) return;
          if (!res.ok || !res.data) {
            resultBox.textContent = (res.data && res.data.error) || "Import failed";
            resultBox.hidden = false;
            return;
          }
          var summary = document.createElement("p");
          summary.textContent = t("importSummary", {
            imported: res.data.imported || 0,
            skipped: res.data.skipped || 0,
            conflicted: res.data.conflicted || 0,
            blocked: res.data.blocked || 0
          });
          resultBox.appendChild(summary);
          var conflictGroups = res.data.conflict_groups || [];
          for (var g = 0; g < conflictGroups.length; g++) {
            var grp = conflictGroups[g];
            var grpLine = document.createElement("p");
            grpLine.className = "field-help";
            grpLine.textContent = t("conflictGroupLine", {
              groupId: String(grp.group_id || ("grp_" + (g + 1))),
              size: Number(grp.group_size || 0),
              indices: (grp.skipped_source_indices || []).map(function (idx) {
                return "#" + String(idx);
              }).join(", ")
            });
            resultBox.appendChild(grpLine);
            var cItems = grp.conflicting_items || [];
            for (var ci = 0; ci < cItems.length; ci++) {
              var item = cItems[ci];
              var reasonKey = "conflictReason_" + String(item.reason || "");
              var reasonLabel = t(reasonKey);
              if (reasonLabel === reasonKey) reasonLabel = String(item.reason || "");
              var detailLine = document.createElement("p");
              detailLine.className = "field-help";
              var missingSuffix = item.missing_target_id ? " (" + String(item.missing_target_id) + ")" : "";
              detailLine.textContent =
                "  #" + String(item.source_index) +
                " [" + String(item.scene || "") + "]: " +
                reasonLabel +
                missingSuffix;
              resultBox.appendChild(detailLine);
            }
          }
          var blockedItems = res.data.blocked_items || [];
          for (var b = 0; b < blockedItems.length; b++) {
            var line = document.createElement("p");
            line.className = "field-help";
            line.textContent = "#" + String(blockedItems[b].index) + ": " + String(blockedItems[b].reason);
            resultBox.appendChild(line);
          }
          resultBox.hidden = false;
          loadStatus().then(loadMemories);
        });
      });
    });

    $("btn-clear-all").addEventListener("click", function () {
      openConfirm(t("clearAllTitle"), t("clearAllMsg"), "", function () {
        apiFetch("/api/memories/clear", {
          method: "POST",
          body: JSON.stringify({ confirm: true })
        }).then(function (res) {
          if (res.sessionExpired) return;
          if (!res.ok || !res.data) {
            showToast((res.data && res.data.error) || "Clear failed");
            return;
          }
          showToast(t("toastCleared", { count: res.data.deleted || 0 }));
          loadStatus().then(loadMemories);
        });
      });
    });
  }

  // ===== Boot =====
  function boot() {
    var rootEl = document.documentElement;
    var defaultLang = rootEl.getAttribute("data-default-lang") === "vi" ? "vi" : "en";
    var savedLang = null;
    var savedTheme = null;
    try {
      savedLang = localStorage.getItem("ownbrain_lang");
      savedTheme = localStorage.getItem("ownbrain_theme");
    } catch (_) {}

    if (savedLang === "vi" || savedLang === "en") {
      state.lang = savedLang;
    } else if (defaultLang === "vi" || (navigator.language || "").toLowerCase().indexOf("vi") === 0) {
      state.lang = "vi";
    } else {
      state.lang = "en";
    }

    var prefersDark =
      window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    setTheme(savedTheme === "dark" || savedTheme === "light" ? savedTheme : (prefersDark ? "dark" : "light"));
    applyTranslations();
    bindEvents();

    // Check if an active HttpOnly Q6 session cookie already exists
    apiFetch("/api/auth/session").then(function (res) {
      if (res.ok && res.data && res.data.authenticated) {
        showAppView(res.data);
      } else {
        showLoginView();
      }
    });
  }

  boot();
})();
`;
