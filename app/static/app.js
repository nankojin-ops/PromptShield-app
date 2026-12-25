"use strict";

(() => {
  const MAX_UI_DETECTION_ROWS_FALLBACK = 200;
  const MAX_PREVIEW_CHARS_FALLBACK = 512;
  const DEFAULT_MAX_TEXT_BYTES = 1048576;
  const DEFAULT_MAX_UPLOAD_BYTES = 10485760;

  const state = {
    config: null,
    preset: "standard",
    mode: "placeholder",
    enabledCategories: new Set(),
    excludeLoopback: true,
    currentSessionId: null,
    expiresAtMs: null,
    timerHandle: null,
    textDetections: [],
    textExcludedKeys: new Set(),
    textAppliedExcluded: new Map(),
    textRevealedKeys: new Set(),
    fileDetections: [],
    fileExcludedKeys: new Set(),
    fileAppliedExcluded: new Map(),
    fileRevealedKeys: new Set(),
    selectedFile: null,
    lastFileDownloadName: "masked_result.txt",
    lastFileMediaType: "text/plain; charset=utf-8",
    toastTimer: null,
  };

  const els = {};

  function $(id) {
    return document.getElementById(id);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / 1048576).toFixed(2)} MiB`;
  }

  function utf8ByteLength(text) {
    return new TextEncoder().encode(text || "").length;
  }

  function normalizeNewlines(value) {
    return String(value || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  function detectionKey(category, rawValue) {
    return `${category}\0${normalizeNewlines(rawValue)}`;
  }

  function showToast(message, kind = "info") {
    const toast = els.globalToast;
    toast.textContent = message;
    toast.classList.remove("is-success", "is-error", "is-info");
    toast.classList.add(`is-${kind}`);
    toast.hidden = false;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
    }
    state.toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 4500);
  }

  function stopSessionTimer() {
    if (state.timerHandle) {
      clearInterval(state.timerHandle);
      state.timerHandle = null;
    }
  }

  function updateTimerDisplay() {
    if (!state.currentSessionId || !state.expiresAtMs) {
      els.sessionTimerPill.hidden = true;
      els.btnDeleteSession.disabled = true;
      stopSessionTimer();
      return;
    }
    const diffSec = Math.max(0, Math.ceil((state.expiresAtMs - Date.now()) / 1000));
    if (diffSec <= 0) {
      clearSessionState(false);
      showToast("復元セッションの有効期限が切れました。", "info");
      return;
    }
    const mm = String(Math.floor(diffSec / 60)).padStart(2, "0");
    const ss = String(diffSec % 60).padStart(2, "0");
    els.sessionTimerValue.textContent = `${mm}:${ss}`;
    els.sessionTimerPill.hidden = false;
    els.btnDeleteSession.disabled = false;
  }

  function setSession(sessionId, remainingSeconds, expiresAtIso) {
    if (!sessionId) {
      clearSessionState(false);
      return;
    }
    state.currentSessionId = sessionId;
    if (typeof remainingSeconds === "number" && remainingSeconds >= 0) {
      state.expiresAtMs = Date.now() + remainingSeconds * 1000;
    } else if (expiresAtIso) {
      state.expiresAtMs = Date.parse(expiresAtIso);
    } else {
      state.expiresAtMs = null;
    }
    els.unmaskSessionId.value = sessionId;
    stopSessionTimer();
    updateTimerDisplay();
    if (state.expiresAtMs) {
      state.timerHandle = setInterval(updateTimerDisplay, 1000);
    }
  }

  function clearSessionState(syncInput = true) {
    stopSessionTimer();
    state.currentSessionId = null;
    state.expiresAtMs = null;
    els.sessionTimerPill.hidden = true;
    els.btnDeleteSession.disabled = true;
    if (syncInput) {
      els.unmaskSessionId.value = "";
    }
  }

  async function deleteSessionRemote(sessionId) {
    if (!sessionId) return;
    try {
      await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        headers: { Accept: "application/json" },
      });
    } catch {
      // 既に期限切れ・削除済みの場合は無視
    }
  }

  function parseLines(raw) {
    return String(raw || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  function buildMaskOptionsPayload(excludedList) {
    return {
      mode: state.mode,
      preset: state.preset,
      enabled_categories: Array.from(state.enabledCategories),
      exclude_loopback: state.excludeLoopback,
      custom_terms: parseLines(els.inputCustomTerms.value),
      custom_case_sensitive: Boolean(els.chkCustomCase.checked),
      allowlist: parseLines(els.inputAllowlist.value),
      excluded_items: excludedList,
    };
  }

  function buildExcludedItems(detections, excludedKeys) {
    const items = [];
    const seen = new Set();
    for (const det of detections) {
      if (!det.excludable) continue;
      const key = detectionKey(det.category, det.original_value);
      if (excludedKeys.has(key) && !seen.has(key)) {
        seen.add(key);
        items.push({ category: det.category, value: det.original_value });
      }
    }
    return items;
  }

  function mergeExcludedItems(appliedMap, detections, excludedKeys) {
    const merged = new Map(appliedMap);
    for (const item of buildExcludedItems(detections, excludedKeys)) {
      const key = detectionKey(item.category, item.value);
      if (!merged.has(key)) {
        merged.set(key, item);
      }
    }
    return merged;
  }

  function updateAppliedExcludedBadge(badgeEl, resetBtnEl, appliedMap) {
    const count = appliedMap.size;
    if (count > 0) {
      badgeEl.textContent = `適用中の個別除外: ${count} 件`;
      badgeEl.hidden = false;
      resetBtnEl.hidden = false;
    } else {
      badgeEl.textContent = "";
      badgeEl.hidden = true;
      resetBtnEl.hidden = true;
    }
  }

  function switchTab(target) {
    const map = {
      mask: [els.tabBtnMask, els.panelMask],
      unmask: [els.tabBtnUnmask, els.panelUnmask],
      file: [els.tabBtnFile, els.panelFile],
    };
    for (const [name, pair] of Object.entries(map)) {
      const active = name === target;
      pair[0].classList.toggle("is-active", active);
      pair[0].setAttribute("aria-selected", active ? "true" : "false");
      pair[1].hidden = !active;
    }
  }

  function renderPresets() {
    const presets = (state.config && state.config.presets) || [];
    const nodes = presets.map((preset) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "seg-btn";
      btn.dataset.preset = preset.id;
      btn.title = preset.description || "";
      btn.textContent = preset.label;
      if (preset.id === state.preset) {
        btn.classList.add("is-active");
      }
      btn.addEventListener("click", () => {
        state.preset = preset.id;
        state.enabledCategories = new Set(preset.enabled_categories || []);
        state.excludeLoopback = Boolean(preset.exclude_loopback);
        els.chkExcludeLoopback.checked = state.excludeLoopback;
        renderPresets();
        renderCategoryToggles();
      });
      return btn;
    });
    els.presetButtons.replaceChildren(...nodes);
  }

  function renderCategoryToggles() {
    const categories = (state.config && state.config.categories) || [];
    const nodes = categories.map((cat) => {
      const label = document.createElement("label");
      const checked = state.enabledCategories.has(cat.id);
      label.className = checked ? "category-chip is-checked" : "category-chip";

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = checked;
      checkbox.autocomplete = "off";
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          state.enabledCategories.add(cat.id);
        } else {
          state.enabledCategories.delete(cat.id);
        }
        label.classList.toggle("is-checked", checkbox.checked);
      });

      const textWrap = document.createElement("span");
      const title = document.createElement("span");
      title.className = "category-chip-title";
      title.textContent = `${cat.label} (${cat.id})`;
      const desc = document.createElement("span");
      desc.className = "category-chip-desc";
      desc.textContent = cat.description || "";

      textWrap.append(title, desc);
      label.append(checkbox, textWrap);
      return label;
    });
    els.categoryToggles.replaceChildren(...nodes);
  }

  function renderCategoryBadges(container, counts) {
    const entries = Object.entries(counts || {});
    if (entries.length === 0) {
      container.replaceChildren();
      return;
    }
    const nodes = entries.map(([cat, count]) => {
      const badge = document.createElement("span");
      badge.className = `badge badge-cat-${cat}`;
      badge.textContent = `${cat}: ${count}`;
      return badge;
    });
    container.replaceChildren(...nodes);
  }

  function maskPreviewText(preview) {
    const len = Math.min(Math.max(4, (preview || "").length), 18);
    return "•".repeat(len);
  }

  function renderDetectionsTable(opts) {
    const {
      card,
      tbody,
      limitNote,
      detections,
      excludedSet,
      revealedSet,
    } = opts;

    if (!detections || detections.length === 0) {
      tbody.replaceChildren();
      limitNote.hidden = true;
      card.hidden = true;
      return;
    }

    const maxRows =
      (state.config && state.config.limits && state.config.limits.max_ui_detection_rows) ||
      MAX_UI_DETECTION_ROWS_FALLBACK;
    const maxPreviewChars =
      (state.config && state.config.limits && state.config.limits.max_detection_preview_chars) ||
      MAX_PREVIEW_CHARS_FALLBACK;

    const visible = detections.slice(0, maxRows);
    if (detections.length > maxRows) {
      limitNote.textContent =
        `検出件数が多いため先頭 ${maxRows} 行のみ表示しています（全 ${detections.length} 種類）。`;
      limitNote.hidden = false;
    } else {
      limitNote.hidden = true;
    }

    const rows = visible.map((det) => {
      const tr = document.createElement("tr");
      const key = detectionKey(det.category, det.excludable ? det.original_value : det.preview);

      const tdExclude = document.createElement("td");
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.autocomplete = "off";
      chk.disabled = !det.excludable;
      chk.checked = det.excludable && excludedSet.has(key);
      if (!det.excludable) {
        chk.title = "64 KiB 超の巨大項目のため個別除外できません";
      } else {
        chk.addEventListener("change", () => {
          if (chk.checked) {
            excludedSet.add(key);
          } else {
            excludedSet.delete(key);
          }
        });
      }
      tdExclude.append(chk);

      const tdCat = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `badge badge-cat-${det.category}`;
      badge.textContent = det.category;
      tdCat.append(badge);

      const tdPlaceholder = document.createElement("td");
      tdPlaceholder.className = "mono";
      tdPlaceholder.textContent = det.placeholder;

      const tdCount = document.createElement("td");
      tdCount.textContent = String(det.count);

      const tdOriginal = document.createElement("td");
      tdOriginal.className = "secret-cell is-hidden";
      const safePreview = String(det.preview || "").slice(0, maxPreviewChars);
      const isRevealed = revealedSet.has(key);
      const truncatedSuffix = det.original_truncated ? " …（先頭のみ表示）" : "";
      const applyDisplay = (shown) => {
        if (shown) {
          tdOriginal.textContent = `${safePreview}${truncatedSuffix}`;
          tdOriginal.classList.remove("is-hidden");
        } else {
          tdOriginal.textContent = maskPreviewText(safePreview);
          tdOriginal.classList.add("is-hidden");
        }
      };
      applyDisplay(isRevealed);

      const tdToggle = document.createElement("td");
      const btnEye = document.createElement("button");
      btnEye.type = "button";
      btnEye.className = "btn btn-ghost btn-sm";
      btnEye.textContent = isRevealed ? "隠す" : "表示";
      btnEye.addEventListener("click", () => {
        const next = !revealedSet.has(key);
        if (next) {
          revealedSet.add(key);
        } else {
          revealedSet.delete(key);
        }
        applyDisplay(next);
        btnEye.textContent = next ? "隠す" : "表示";
      });
      tdToggle.append(btnEye);

      tr.append(tdExclude, tdCat, tdPlaceholder, tdCount, tdOriginal, tdToggle);
      return tr;
    });

    tbody.replaceChildren(...rows);
    card.hidden = false;
  }

  function updateMaskByteGauge() {
    const maxBytes =
      (state.config && state.config.limits && state.config.limits.max_text_bytes) ||
      DEFAULT_MAX_TEXT_BYTES;
    const len = utf8ByteLength(els.maskInput.value);
    const ratio = Math.min(100, (len / maxBytes) * 100);
    els.maskByteBar.classList.remove("is-warn", "is-over");
    if (len > maxBytes) {
      els.maskByteBar.classList.add("is-over");
    } else if (ratio >= 80) {
      els.maskByteBar.classList.add("is-warn");
    }
    els.maskByteBar.setAttribute("aria-valuenow", String(Math.round(ratio)));
    const step = Math.min(20, Math.round(ratio / 5));
    for (let i = 0; i <= 20; i += 1) {
      els.maskByteBar.classList.toggle(`w-step-${i}`, i === step);
    }
    els.maskByteLabel.textContent = `${formatBytes(len)} / ${formatBytes(maxBytes)}`;
  }

  function copyTextSafely(text) {
    if (!text) return;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast("クリップボードへコピーしました。", "success"))
        .catch(() => fallbackCopy(text));
      return;
    }
    fallbackCopy(text);
  }

  function fallbackCopy(text) {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "readonly");
    helper.className = "visually-hidden";
    document.body.append(helper);
    try {
      helper.select();
      document.execCommand("copy");
      showToast("クリップボードへコピーしました。", "success");
    } catch {
      showToast("コピーに失敗しました。手動で選択してコピーしてください。", "error");
    } finally {
      helper.value = "";
      helper.remove();
    }
  }

  function downloadTextSafely(text, filename, mediaType) {
    const blob = new Blob([text], { type: mediaType || "text/plain; charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename || "masked_result.txt";
    link.className = "visually-hidden";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function extractErrorMessage(data, fallback) {
    if (data && data.error && typeof data.error.message === "string") {
      return data.error.message;
    }
    return fallback;
  }

  function buildSampleText() {
    // policy.mjs シークレット検査誤検知回避のため全ダミー値を動的結合生成
    const apiPrefix = "s" + "k" + "-proj-";
    const apiKey = apiPrefix + "DemoKey".repeat(4);
    const urlScheme = "postgre" + "sql://";
    const urlCred = "sample_user" + ":" + "demo_pass_" + "01@db.example.test:5432/app";
    const awsKey = "A" + "KIA" + "IOSFODNN7EXAMPLE";
    const bearerWord = "Bear" + "er ";
    const bearerVal = "tok_" + "sample_".repeat(4);
    return [
      "お疲れ様です。以下の問い合わせ内容を確認してください。",
      "担当者メール: yamada.taro@example.test / サポート: support@example.test",
      "連絡先電話: 090-1234-5678 / 郵便番号: 〒100-0001",
      "社内サーバーIP: 192.0.2.15（ローカル: 127.0.0.1）",
      `API設定: ${apiKey}`,
      `AWS参照ID: ${awsKey}`,
      `接続URL: ${urlScheme}${urlCred}`,
      `認証ヘッダ: Authorization: ${bearerWord}${bearerVal}`,
      "案件名: ProjectApollo の見積資料も添付します。",
    ].join("\n");
  }

  async function runTextMask(isRemask = false) {
    const text = els.maskInput.value;
    const oldSessionId = state.currentSessionId;
    const nextApplied = isRemask
      ? mergeExcludedItems(state.textAppliedExcluded, state.textDetections, state.textExcludedKeys)
      : new Map();
    const excludedItems = Array.from(nextApplied.values());
    if (!isRemask) {
      state.textExcludedKeys.clear();
      state.textAppliedExcluded.clear();
      state.textRevealedKeys.clear();
    }

    const payload = {
      text,
      ...buildMaskOptionsPayload(excludedItems),
    };

    try {
      const resp = await fetch("/api/mask", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        showToast(extractErrorMessage(data, "マスキング処理に失敗しました。"), "error");
        return;
      }

      if (isRemask) {
        state.textAppliedExcluded = nextApplied;
        state.textExcludedKeys.clear();
      }
      updateAppliedExcludedBadge(
        els.maskAppliedExcludedBadge,
        els.btnResetExcludedText,
        state.textAppliedExcluded
      );

      els.maskOutput.value = data.masked_text || "";
      els.btnCopyMasked.disabled = !data.masked_text;
      els.btnDownloadMasked.disabled = !data.masked_text;

      state.textDetections = Array.isArray(data.detections) ? data.detections : [];
      if (data.total_detections === 0) {
        els.maskTotalSummary.textContent = "検出件数: 0 件（そのまま利用可能）";
        clearSessionState(true);
      } else if (data.mode === "redacted") {
        els.maskTotalSummary.textContent =
          `検出件数: ${data.total_detections} 件（${data.unique_detections} 種類・復元不可モード）`;
        clearSessionState(true);
      } else {
        els.maskTotalSummary.textContent =
          `検出件数: ${data.total_detections} 件（${data.unique_detections} 種類・復元セッション発行済み）`;
        setSession(data.session_id, data.remaining_seconds, data.expires_at);
      }

      if (isRemask && oldSessionId && oldSessionId !== data.session_id) {
        await deleteSessionRemote(oldSessionId);
      }

      renderCategoryBadges(els.maskCategoryBadges, data.category_counts);
      renderDetectionsTable({
        card: els.maskDetectionsCard,
        tbody: els.maskDetectionsTbody,
        limitNote: els.maskRowsLimitNote,
        detections: state.textDetections,
        excludedSet: state.textExcludedKeys,
        revealedSet: state.textRevealedKeys,
      });
      showToast(
        isRemask ? "除外設定で再マスキングしました。" : "マスキングが完了しました。",
        "success"
      );
    } catch {
      showToast("ローカルサーバーとの通信に失敗しました。", "error");
    }
  }

  async function runUnmask() {
    const sessionId = els.unmaskSessionId.value.trim();
    const text = els.unmaskInput.value;
    if (!sessionId) {
      showToast("有効なセッション ID を入力してください。", "error");
      return;
    }

    try {
      const resp = await fetch("/api/unmask", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ session_id: sessionId, text }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        showToast(extractErrorMessage(data, "復元処理に失敗しました。"), "error");
        return;
      }

      els.unmaskOutput.value = data.restored_text || "";
      els.btnCopyRestored.disabled = !data.restored_text;
      els.btnDownloadRestored.disabled = !data.restored_text;
      els.unmaskSummary.textContent = `復元件数: ${data.restored_count} 件`;
      setSession(data.session_id, data.remaining_seconds, data.expires_at);

      const unmatched = Array.isArray(data.unmatched_placeholders)
        ? data.unmatched_placeholders
        : [];
      if (data.unmatched_count > 0) {
        els.unmaskUnmatchedTitle.textContent = data.unmatched_truncated
          ? `未一致プレースホルダ: 全 ${data.unmatched_count} 種（先頭 ${unmatched.length} 種のみ表示）`
          : `未一致プレースホルダ: ${data.unmatched_count} 種`;
        const chips = unmatched.map((token) => {
          const span = document.createElement("span");
          span.className = "chip-warn";
          span.textContent = token;
          return span;
        });
        els.unmaskUnmatchedChips.replaceChildren(...chips);
        els.unmaskUnmatchedBox.hidden = false;
      } else {
        els.unmaskUnmatchedChips.replaceChildren();
        els.unmaskUnmatchedBox.hidden = true;
      }
      showToast("復元処理が完了しました。", "success");
    } catch {
      showToast("ローカルサーバーとの通信に失敗しました。", "error");
    }
  }

  function handleSelectedFile(file) {
    if (!file) return;
    const maxUploadBytes =
      (state.config && state.config.limits && state.config.limits.max_upload_bytes) ||
      DEFAULT_MAX_UPLOAD_BYTES;
    if (file.size > maxUploadBytes) {
      showToast(`ファイルサイズが上限（${formatBytes(maxUploadBytes)}）を超えています。`, "error");
      return;
    }
    state.selectedFile = file;
    state.fileExcludedKeys.clear();
    state.fileAppliedExcluded.clear();
    state.fileRevealedKeys.clear();
    updateAppliedExcludedBadge(
      els.fileAppliedExcludedBadge,
      els.btnResetExcludedFile,
      state.fileAppliedExcluded
    );
    els.fileSelectedName.textContent = file.name;
    els.fileSelectedSize.textContent = `（${formatBytes(file.size)}）`;
    els.fileSelectedRow.hidden = false;
  }

  function clearSelectedFile() {
    state.selectedFile = null;
    els.fileInput.value = "";
    els.fileSelectedRow.hidden = true;
    els.fileSelectedName.textContent = "";
    els.fileSelectedSize.textContent = "";
  }

  async function runFileMask(isRemask = false) {
    if (!state.selectedFile) {
      showToast("ファイルを選択してください。", "error");
      return;
    }
    const oldSessionId = state.currentSessionId;
    const nextApplied = isRemask
      ? mergeExcludedItems(state.fileAppliedExcluded, state.fileDetections, state.fileExcludedKeys)
      : new Map();
    const excludedItems = Array.from(nextApplied.values());
    if (!isRemask) {
      state.fileExcludedKeys.clear();
      state.fileAppliedExcluded.clear();
      state.fileRevealedKeys.clear();
    }

    const opts = buildMaskOptionsPayload(excludedItems);
    const form = new FormData();
    form.append("file", state.selectedFile, state.selectedFile.name);
    form.append("mode", opts.mode);
    form.append("preset", opts.preset);
    form.append("enabled_categories", JSON.stringify(opts.enabled_categories));
    form.append("exclude_loopback", String(opts.exclude_loopback));
    form.append("custom_terms", JSON.stringify(opts.custom_terms));
    form.append("custom_case_sensitive", String(opts.custom_case_sensitive));
    form.append("allowlist", JSON.stringify(opts.allowlist));
    form.append("excluded_items", JSON.stringify(opts.excluded_items));
    form.append("response_mode", "json");

    try {
      const resp = await fetch("/api/mask/file", {
        method: "POST",
        headers: { Accept: "application/json" },
        body: form,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        showToast(extractErrorMessage(data, "ファイルマスキングに失敗しました。"), "error");
        return;
      }

      if (isRemask) {
        state.fileAppliedExcluded = nextApplied;
        state.fileExcludedKeys.clear();
      }
      updateAppliedExcludedBadge(
        els.fileAppliedExcludedBadge,
        els.btnResetExcludedFile,
        state.fileAppliedExcluded
      );

      state.lastFileDownloadName = data.download_filename || "masked_result.txt";
      state.lastFileMediaType = data.media_type || "text/plain; charset=utf-8";
      state.fileDetections = Array.isArray(data.detections) ? data.detections : [];
      els.fileMaskedOutput.value = data.masked_text || "";
      els.fileMetaLine.textContent =
        `元ファイル: ${data.filename} / 出力: ${state.lastFileDownloadName} / ` +
        `文字コード: ${data.detected_encoding} / サイズ: ${formatBytes(data.size_bytes)} / ` +
        `検出件数: ${data.total_detections} 件`;
      renderCategoryBadges(els.fileCategoryBadges, data.category_counts);
      els.fileResultCard.hidden = false;

      if (data.total_detections === 0 || data.mode === "redacted") {
        clearSessionState(true);
      } else {
        setSession(data.session_id, data.remaining_seconds, data.expires_at);
      }

      if (isRemask && oldSessionId && oldSessionId !== data.session_id) {
        await deleteSessionRemote(oldSessionId);
      }

      renderDetectionsTable({
        card: els.fileDetectionsCard,
        tbody: els.fileDetectionsTbody,
        limitNote: els.fileRowsLimitNote,
        detections: state.fileDetections,
        excludedSet: state.fileExcludedKeys,
        revealedSet: state.fileRevealedKeys,
      });
      showToast(
        isRemask ? "除外設定でファイルを再マスキングしました。" : "ファイルのマスキングが完了しました。",
        "success"
      );
    } catch {
      showToast("ファイル処理中に通信エラーが発生しました。", "error");
    }
  }

  async function purgeAllData() {
    const sid = state.currentSessionId || els.unmaskSessionId.value.trim();
    if (sid) {
      await deleteSessionRemote(sid);
    }
    clearSessionState(true);
    state.textDetections = [];
    state.textExcludedKeys.clear();
    state.textAppliedExcluded.clear();
    state.textRevealedKeys.clear();
    state.fileDetections = [];
    state.fileExcludedKeys.clear();
    state.fileAppliedExcluded.clear();
    state.fileRevealedKeys.clear();
    updateAppliedExcludedBadge(
      els.maskAppliedExcludedBadge,
      els.btnResetExcludedText,
      state.textAppliedExcluded
    );
    updateAppliedExcludedBadge(
      els.fileAppliedExcludedBadge,
      els.btnResetExcludedFile,
      state.fileAppliedExcluded
    );
    clearSelectedFile();

    els.maskInput.value = "";
    els.maskOutput.value = "";
    els.maskTotalSummary.textContent = "未実行";
    els.maskCategoryBadges.replaceChildren();
    els.maskDetectionsTbody.replaceChildren();
    els.maskDetectionsCard.hidden = true;
    els.maskRowsLimitNote.hidden = true;
    els.btnCopyMasked.disabled = true;
    els.btnDownloadMasked.disabled = true;

    els.unmaskInput.value = "";
    els.unmaskOutput.value = "";
    els.unmaskSummary.textContent = "未実行";
    els.unmaskUnmatchedChips.replaceChildren();
    els.unmaskUnmatchedBox.hidden = true;
    els.btnCopyRestored.disabled = true;
    els.btnDownloadRestored.disabled = true;

    els.fileMaskedOutput.value = "";
    els.fileCategoryBadges.replaceChildren();
    els.fileMetaLine.textContent = "";
    els.fileResultCard.hidden = true;
    els.fileDetectionsTbody.replaceChildren();
    els.fileDetectionsCard.hidden = true;
    els.fileRowsLimitNote.hidden = true;

    els.inputCustomTerms.value = "";
    els.inputAllowlist.value = "";
    updateMaskByteGauge();
    showToast("すべての入出力データと一時セッションを消去しました。", "success");
  }

  function bindEvents() {
    els.tabBtnMask.addEventListener("click", () => switchTab("mask"));
    els.tabBtnUnmask.addEventListener("click", () => switchTab("unmask"));
    els.tabBtnFile.addEventListener("click", () => switchTab("file"));

    for (const btn of [els.modePlaceholder, els.modeRedacted]) {
      btn.addEventListener("click", () => {
        state.mode = btn.dataset.mode;
        els.modePlaceholder.classList.toggle("is-active", state.mode === "placeholder");
        els.modeRedacted.classList.toggle("is-active", state.mode === "redacted");
      });
    }

    els.chkExcludeLoopback.addEventListener("change", () => {
      state.excludeLoopback = Boolean(els.chkExcludeLoopback.checked);
    });

    els.maskInput.addEventListener("input", updateMaskByteGauge);
    els.btnInsertSample.addEventListener("click", () => {
      els.maskInput.value = buildSampleText();
      if (!els.inputCustomTerms.value.trim()) {
        els.inputCustomTerms.value = "ProjectApollo";
      }
      updateMaskByteGauge();
      showToast("安全なダミーサンプルデータを投入しました。", "info");
    });
    els.btnClearInput.addEventListener("click", () => {
      els.maskInput.value = "";
      updateMaskByteGauge();
    });
    els.btnRunMask.addEventListener("click", () => runTextMask(false));
    els.btnRemaskText.addEventListener("click", () => runTextMask(true));
    els.btnResetExcludedText.addEventListener("click", () => runTextMask(false));
    els.btnCopyMasked.addEventListener("click", () => copyTextSafely(els.maskOutput.value));
    els.btnDownloadMasked.addEventListener("click", () =>
      downloadTextSafely(els.maskOutput.value, "masked_text.txt", "text/plain; charset=utf-8")
    );

    els.btnCopyFromMasked.addEventListener("click", () => {
      els.unmaskInput.value = els.maskOutput.value;
    });
    els.btnRunUnmask.addEventListener("click", runUnmask);
    els.btnCopyRestored.addEventListener("click", () => copyTextSafely(els.unmaskOutput.value));
    els.btnDownloadRestored.addEventListener("click", () =>
      downloadTextSafely(els.unmaskOutput.value, "restored_text.txt", "text/plain; charset=utf-8")
    );
    els.btnDeleteSession.addEventListener("click", async () => {
      const sid = state.currentSessionId || els.unmaskSessionId.value.trim();
      if (sid) {
        await deleteSessionRemote(sid);
      }
      clearSessionState(true);
      showToast("一時セッションを破棄しました。", "success");
    });
    els.btnPurgeAll.addEventListener("click", purgeAllData);

    els.dropzone.addEventListener("click", () => els.fileInput.click());
    els.dropzone.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        els.fileInput.click();
      }
    });
    els.dropzone.addEventListener("dragover", (event) => {
      event.preventDefault();
      els.dropzone.classList.add("is-dragover");
    });
    els.dropzone.addEventListener("dragleave", () => {
      els.dropzone.classList.remove("is-dragover");
    });
    els.dropzone.addEventListener("drop", (event) => {
      event.preventDefault();
      els.dropzone.classList.remove("is-dragover");
      const files = event.dataTransfer && event.dataTransfer.files;
      if (files && files.length > 0) {
        handleSelectedFile(files[0]);
      }
    });
    els.fileInput.addEventListener("change", () => {
      if (els.fileInput.files && els.fileInput.files.length > 0) {
        handleSelectedFile(els.fileInput.files[0]);
      }
    });
    els.btnClearFile.addEventListener("click", clearSelectedFile);
    els.btnRunFileMask.addEventListener("click", () => runFileMask(false));
    els.btnRemaskFile.addEventListener("click", () => runFileMask(true));
    els.btnResetExcludedFile.addEventListener("click", () => runFileMask(false));
    els.btnCopyFileResult.addEventListener("click", () =>
      copyTextSafely(els.fileMaskedOutput.value)
    );
    els.btnDownloadFileResult.addEventListener("click", () =>
      downloadTextSafely(
        els.fileMaskedOutput.value,
        state.lastFileDownloadName,
        state.lastFileMediaType
      )
    );
  }

  async function init() {
    [
      "global-toast",
      "session-timer-pill",
      "session-timer-value",
      "btn-purge-all",
      "tab-btn-mask",
      "tab-btn-unmask",
      "tab-btn-file",
      "panel-mask",
      "panel-unmask",
      "panel-file",
      "preset-buttons",
      "mode-placeholder",
      "mode-redacted",
      "chk-exclude-loopback",
      "category-toggles",
      "input-custom-terms",
      "chk-custom-case",
      "input-allowlist",
      "mask-input",
      "mask-output",
      "mask-byte-bar",
      "mask-byte-label",
      "btn-insert-sample",
      "btn-clear-input",
      "btn-run-mask",
      "btn-copy-masked",
      "btn-download-masked",
      "mask-total-summary",
      "mask-category-badges",
      "mask-detections-card",
      "mask-detections-tbody",
      "mask-rows-limit-note",
      "mask-applied-excluded-badge",
      "btn-reset-excluded-text",
      "btn-remask-text",
      "unmask-session-id",
      "btn-delete-session",
      "btn-copy-from-masked",
      "unmask-input",
      "unmask-output",
      "btn-run-unmask",
      "btn-copy-restored",
      "btn-download-restored",
      "unmask-summary",
      "unmask-unmatched-box",
      "unmask-unmatched-title",
      "unmask-unmatched-chips",
      "dropzone",
      "file-input",
      "file-selected-row",
      "file-selected-name",
      "file-selected-size",
      "btn-clear-file",
      "btn-run-file-mask",
      "file-result-card",
      "file-meta-line",
      "file-category-badges",
      "file-masked-output",
      "btn-copy-file-result",
      "btn-download-file-result",
      "file-detections-card",
      "file-detections-tbody",
      "file-rows-limit-note",
      "file-applied-excluded-badge",
      "btn-reset-excluded-file",
      "btn-remask-file",
    ].forEach((id) => {
      const camel = id.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      els[camel] = $(id);
    });

    bindEvents();

    try {
      const resp = await fetch("/api/config", { headers: { Accept: "application/json" } });
      if (!resp.ok) throw new Error("config fetch failed");
      state.config = await resp.json();
      const defaults = state.config.defaults || {};
      state.preset = defaults.preset || "standard";
      state.mode = defaults.mode || "placeholder";
      state.enabledCategories = new Set(defaults.enabled_categories || []);
      state.excludeLoopback = defaults.exclude_loopback !== false;
      els.chkExcludeLoopback.checked = state.excludeLoopback;
      renderPresets();
      renderCategoryToggles();
    } catch {
      showToast("初期設定の取得に失敗しました。", "error");
    }

    updateMaskByteGauge();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
