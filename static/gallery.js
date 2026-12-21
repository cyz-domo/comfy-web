(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const state = {
    allItems: [],
    filtered: [],
    filterType: "all",
    search: "",
    sort: "newest",
    layout: "masonry",
    batchMode: false,
    selectedFiles: new Set(),
    lastClickedIdx: -1,
    viewerIdx: -1,
    infoOpen: false,
    // 缩放与平移状态 (以 viewer-stage 左上角为原点)
    scale: 1,
    fitScale: 1,
    tx: 0,
    ty: 0,
    natW: 0,
    natH: 0,
    dragging: false,
    dragStartX: 0,
    dragStartY: 0,
    dragOriginTx: 0,
    dragOriginTy: 0,
    minimapDragging: false,
  };

  function showToast(msg) {
    const t = $("gal-toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove("show"), 2000);
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normalizeItems(rawList) {
    const items = [];
    for (const meta of rawList || []) {
      const params = meta.params || {};
      const secs = meta.seconds ?? meta.image?.seconds ?? meta.video?.seconds ?? null;
      const derivedId = meta.id || (meta.file ? String(meta.file).split("_")[0] : "");
      const base = {
        id: derivedId,
        prompt_raw: meta.prompt_raw || "",
        prompt_en: meta.prompt_en || "",
        negative_prompt: params.negative_prompt || "",
        checkpoint: params.checkpoint || meta.checkpoint || "",
        steps: params.steps ?? "-",
        cfg: params.cfg ?? "-",
        sampler: params.sampler || "-",
        scheduler: params.scheduler || "-",
        seed: meta.seed ?? params.seed ?? "-",
        style: meta.style || "-",
        mode: meta.mode || "",
        ref: meta.ref || "",
        params: params,
        finished_at: meta.finished_at || meta.mtime || 0,
        seconds: secs,
      };
      // /api/gallery 返回扁平结构 { file, type, url, width, height, mtime, ... }
      if (meta.file) {
        const mType = meta.type === "video" || meta.type === "gif" ? meta.type : "image";
        items.push({
          ...base,
          mediaType: mType,
          file: meta.file,
          url: meta.url || `/outputs/${encodeURIComponent(meta.file)}`,
          thumb_url: meta.thumb_url || (mType === "image" ? `/api/thumb/${encodeURIComponent(meta.file)}?w=480` : null),
          width: meta.width || (mType === "video" ? params.v_width : params.width) || 0,
          height: meta.height || (mType === "video" ? params.v_height : params.height) || 0,
        });
        continue;
      }
      if (meta.image?.file) {
        items.push({
          ...base,
          mediaType: "image",
          file: meta.image.file,
          url: `/outputs/${encodeURIComponent(meta.image.file)}`,
          thumb_url: `/api/thumb/${encodeURIComponent(meta.image.file)}?w=480`,
          width: meta.image.width || params.width || 0,
          height: meta.image.height || params.height || 0,
        });
      }
      if (meta.video?.file) {
        items.push({
          ...base,
          mediaType: "video",
          file: meta.video.file,
          url: `/outputs/${encodeURIComponent(meta.video.file)}`,
          width: meta.video.width || params.v_width || 0,
          height: meta.video.height || params.v_height || 0,
        });
      }
      if (meta.gif?.file) {
        items.push({
          ...base,
          mediaType: "gif",
          file: meta.gif.file,
          url: `/outputs/${encodeURIComponent(meta.gif.file)}`,
          width: meta.gif.width || 0,
          height: meta.gif.height || 0,
        });
      }
    }
    return items;
  }

  async function loadGallery() {
    try {
      const res = await fetch(`/api/gallery?_t=${Date.now()}`, { cache: "no-store" });
      const data = await res.json();
      const rawList = Array.isArray(data) ? data : data.items || [];
      state.allItems = normalizeItems(rawList);
      applyFilterAndRender();
      // 支持 URL 参数 ?id=xxx 直接打开大图
      const targetId = new URLSearchParams(location.search).get("id");
      if (targetId && state.viewerIdx === -1) {
        const idx = state.filtered.findIndex((it) => it.id === targetId);
        if (idx >= 0) openViewer(idx);
      }
    } catch (e) {
      showToast("加载画廊失败: " + e.message);
    }
  }

  function applyFilterAndRender() {
    const q = state.search.trim().toLowerCase();
    let list = state.allItems.filter((it) => {
      if (state.filterType !== "all" && it.mediaType !== state.filterType) return false;
      if (!q) return true;
      const hay = `${it.id} ${it.prompt_raw} ${it.prompt_en} ${it.checkpoint} ${it.seed}`.toLowerCase();
      return hay.includes(q);
    });

    if (state.sort === "resolution") {
      list.sort((a, b) => (b.width * b.height) - (a.width * a.height) || b.finished_at - a.finished_at);
    } else if (state.sort === "fastest") {
      list.sort((a, b) => (a.seconds ?? 9999) - (b.seconds ?? 9999));
    } else {
      list.sort((a, b) => (b.finished_at || 0) - (a.finished_at || 0));
    }

    state.filtered = list;
    $("gal-count").textContent = `${list.length} 件作品`;
    renderShowcase();
  }

  function getMasonryColCount() {
    const w = window.innerWidth;
    if (w >= 1560) return 5;
    if (w >= 1180) return 4;
    if (w >= 840) return 3;
    if (w >= 520) return 2;
    return 1;
  }

  function createCard(item, idx) {
    const card = document.createElement("article");
    const isSelected = state.selectedFiles.has(item.file);
    card.className = `gal-card${isSelected ? " selected" : ""}`;
    card.dataset.idx = String(idx);
    card.dataset.file = item.file;

    const resText = item.width && item.height ? `${item.width}×${item.height}` : "";
    const secText = item.seconds != null ? `${Number(item.seconds).toFixed(1)}s` : "";
    const typeLabel = item.mediaType === "video" ? "VIDEO" : item.mediaType === "gif" ? "GIF" : "";
    const typeCls = item.mediaType === "video" ? "type-video" : item.mediaType === "gif" ? "type-gif" : "";
    const ckptShort = (item.checkpoint || "").replace(/\.safetensors$/i, "");
    const ratioStyle = item.width && item.height ? `aspect-ratio:${item.width} / ${item.height};` : "aspect-ratio:3 / 4;";

    const mediaHtml =
      item.mediaType === "video"
        ? `<video src="${item.url}" muted loop playsinline preload="none"></video>`
        : `<img class="is-loading" src="${item.thumb_url || item.url}" alt="${escapeHtml(item.prompt_raw || item.id)}" loading="lazy" decoding="async">`;

    card.innerHTML = `
      <div class="gal-card-media" style="${ratioStyle}">
        <div class="gal-card-check">${isSelected ? "✓" : ""}</div>
        ${mediaHtml}
        <div class="gal-card-badges">
          <div>${typeLabel ? `<span class="gal-badge ${typeCls}">${typeLabel}</span>` : ""}</div>
          <div class="gal-card-badges-right">
            ${resText ? `<span class="gal-badge">${resText}</span>` : ""}
            ${secText ? `<span class="gal-badge">${secText}</span>` : ""}
          </div>
        </div>
        <div class="gal-card-overlay">
          <p class="gal-card-prompt">${escapeHtml(item.prompt_raw || item.prompt_en || item.id)}</p>
          <div class="gal-card-foot">
            <span>${escapeHtml(ckptShort || "-")}</span>
          </div>
        </div>
      </div>
    `;

    const mediaWrap = card.querySelector(".gal-card-media");
    const imgEl = card.querySelector("img");
    if (imgEl) {
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        imgEl.classList.remove("is-loading");
        imgEl.classList.add("is-loaded");
      } else {
        imgEl.addEventListener("load", () => {
          imgEl.classList.remove("is-loading");
          imgEl.classList.add("is-loaded");
        });
        imgEl.addEventListener("error", () => {
          imgEl.classList.remove("is-loading");
          mediaWrap?.classList.add("is-error");
        });
      }
    }

    if (item.mediaType === "video") {
      const vid = card.querySelector("video");
      card.addEventListener("mouseenter", () => vid?.play().catch(() => {}));
      card.addEventListener("mouseleave", () => {
        if (vid) {
          vid.pause();
          vid.currentTime = 0;
        }
      });
    }

    card.addEventListener("click", (e) => {
      if (state.batchMode) {
        toggleCardSelection(idx, e.shiftKey);
      } else {
        openViewer(idx);
      }
    });
    return card;
  }

  function renderShowcase() {
    const box = $("gal-showcase");
    const empty = $("gal-empty");
    box.innerHTML = "";

    if (!state.filtered.length) {
      empty.hidden = false;
      return;
    }
    empty.hidden = true;

    box.className = `gal-showcase layout-${state.layout}`;

    if (state.layout === "masonry") {
      const colCount = getMasonryColCount();
      const cols = [];
      const colHeights = new Array(colCount).fill(0);
      for (let c = 0; c < colCount; c++) {
        const colEl = document.createElement("div");
        colEl.className = "masonry-col";
        cols.push(colEl);
        box.appendChild(colEl);
      }
      state.filtered.forEach((item, idx) => {
        // 尽量按预估高宽比均衡分配到最短列，兼顾从左到右最新排序
        let minIdx = 0;
        for (let c = 1; c < colCount; c++) {
          if (colHeights[c] < colHeights[minIdx]) minIdx = c;
        }
        cols[minIdx].appendChild(createCard(item, idx));
        const ratio = item.width && item.height ? item.height / item.width : 1.33;
        colHeights[minIdx] += ratio;
      });
    } else {
      state.filtered.forEach((item, idx) => {
        box.appendChild(createCard(item, idx));
      });
    }
  }

  /* ================= 沉浸式大图无极缩放与拖拽查看器 ================= */
  function applyTransform() {
    const canvas = $("viewer-canvas");
    canvas.style.transform = `translate3d(${state.tx}px, ${state.ty}px, 0) scale(${state.scale})`;
    $("v-zoom-label").textContent = `${Math.round(state.scale * 100)}%`;
    updateMinimap();
  }

  function fitToStage() {
    const stage = $("viewer-stage");
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh || !state.natW || !state.natH) return;
    const pad = 6;
    const fit = Math.min((sw - pad * 2) / state.natW, (sh - pad * 2) / state.natH, 2.8);
    state.fitScale = Math.max(fit, 0.1);
    state.scale = state.fitScale;
    state.tx = (sw - state.natW * state.scale) / 2;
    state.ty = (sh - state.natH * state.scale) / 2;
    applyTransform();
  }

  function zoomAt(targetScale, cx, cy) {
    const clamped = Math.min(16, Math.max(0.12, targetScale));
    const ratio = clamped / state.scale;
    state.tx = cx - (cx - state.tx) * ratio;
    state.ty = cy - (cy - state.ty) * ratio;
    state.scale = clamped;
    applyTransform();
  }

  function zoomToCenter(targetScale) {
    const stage = $("viewer-stage");
    zoomAt(targetScale, stage.clientWidth / 2, stage.clientHeight / 2);
  }

  function updateMinimap() {
    const minimap = $("viewer-minimap");
    const item = state.filtered[state.viewerIdx];
    if (!item || item.mediaType === "video" || !state.natW || !state.natH || state.scale <= state.fitScale * 1.08) {
      minimap.hidden = true;
      return;
    }
    minimap.hidden = false;
    const mmImg = $("minimap-img");
    const mmW = minimap.clientWidth || 150;
    const mmH = mmImg.clientHeight || (mmW * state.natH) / state.natW;
    if (!mmH) return;

    const stage = $("viewer-stage");
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;

    // 当前视口在原图坐标系中的范围
    const visLeft = Math.max(0, -state.tx / state.scale);
    const visTop = Math.max(0, -state.ty / state.scale);
    const visRight = Math.min(state.natW, (sw - state.tx) / state.scale);
    const visBottom = Math.min(state.natH, (sh - state.ty) / state.scale);

    const rect = $("minimap-rect");
    const sx = mmW / state.natW;
    const sy = mmH / state.natH;
    rect.style.left = `${Math.max(0, visLeft * sx)}px`;
    rect.style.top = `${Math.max(0, visTop * sy)}px`;
    rect.style.width = `${Math.max(10, (visRight - visLeft) * sx)}px`;
    rect.style.height = `${Math.max(10, (visBottom - visTop) * sy)}px`;
  }

  function renderFilmstrip() {
    const strip = $("viewer-filmstrip");
    strip.innerHTML = "";
    state.filtered.forEach((it, idx) => {
      const thumb = document.createElement("div");
      thumb.className = `film-thumb${idx === state.viewerIdx ? " active" : ""}`;
      thumb.innerHTML =
        it.mediaType === "video"
          ? `<video src="${it.url}" muted preload="none"></video>`
          : `<img src="${it.thumb_url || it.url}" alt="" loading="lazy" decoding="async">`;
      thumb.addEventListener("click", () => showViewerItem(idx));
      strip.appendChild(thumb);
    });
    const activeEl = strip.children[state.viewerIdx];
    activeEl?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
  }

  function showViewerItem(idx) {
    if (!state.filtered.length) return;
    const wrapped = (idx + state.filtered.length) % state.filtered.length;
    state.viewerIdx = wrapped;
    const item = state.filtered[wrapped];

    $("viewer-index").textContent = `${wrapped + 1} / ${state.filtered.length}`;
    $("viewer-res-pill").textContent = item.width && item.height ? `${item.width}×${item.height}` : "--";
    $("viewer-time-pill").textContent = item.seconds != null ? `${Number(item.seconds).toFixed(1)}s` : "--";
    $("viewer-model-pill").textContent = (item.checkpoint || "-").replace(/\.safetensors$/i, "");

    const dl = $("v-download");
    dl.href = item.url;
    dl.download = item.file || `comfyweb_${item.id}`;

    const imgEl = $("viewer-img");
    const vidEl = $("viewer-video");
    const zoomBar = $("viewer-zoom-bar");

    if (item.mediaType === "video") {
      imgEl.hidden = true;
      vidEl.hidden = false;
      vidEl.src = item.url;
      vidEl.play().catch(() => {});
      zoomBar.style.opacity = "0.35";
      zoomBar.style.pointerEvents = "none";
      $("viewer-minimap").hidden = true;
      const stage = $("viewer-stage");
      state.scale = 1;
      state.fitScale = 1;
      vidEl.onloadedmetadata = () => {
        state.natW = vidEl.clientWidth || 768;
        state.natH = vidEl.clientHeight || 512;
        state.tx = Math.max(0, (stage.clientWidth - state.natW) / 2);
        state.ty = Math.max(0, (stage.clientHeight - state.natH) / 2);
        applyTransform();
      };
    } else {
      vidEl.pause();
      vidEl.hidden = true;
      imgEl.hidden = false;
      zoomBar.style.opacity = "1";
      zoomBar.style.pointerEvents = "auto";
      const thumbSrc = (item.mediaType === "image" && item.thumb_url) ? item.thumb_url : item.url;
      $("minimap-img").src = thumbSrc;
      let fittedOnce = false;
      imgEl.onload = () => {
        state.natW = imgEl.naturalWidth || item.width || 1024;
        state.natH = imgEl.naturalHeight || item.height || 1024;
        if (!fittedOnce) {
          fittedOnce = true;
          fitToStage();
        } else {
          applyTransform();
        }
      };
      imgEl.src = thumbSrc;

      // 点开后先秒显缩略图，再后台静默拉取高清原图并无缝替换
      if (thumbSrc !== item.url) {
        const expectedIdx = state.viewerIdx;
        const hi = new Image();
        hi.onload = () => {
          if (state.viewerIdx === expectedIdx && !imgEl.hidden) {
            const prevScale = state.scale;
            const prevNatW = state.natW || 1;
            imgEl.onload = () => {
              const newW = imgEl.naturalWidth || item.width || prevNatW;
              const newH = imgEl.naturalHeight || item.height || state.natH;
              const ratio = prevNatW / newW;
              state.natW = newW;
              state.natH = newH;
              if (Math.abs(prevScale - state.fitScale) < 0.02) {
                fitToStage();
              } else {
                state.scale = prevScale * ratio;
                applyTransform();
              }
            };
            imgEl.src = item.url;
          }
        };
        hi.src = item.url;
      }
    }

    // 填充右侧参数面板
    $("v-info-kv").innerHTML = [
      ["分辨率", item.width && item.height ? `${item.width}×${item.height}` : "-"],
      ["耗时", item.seconds != null ? `${Number(item.seconds).toFixed(1)}s` : "-"],
      ["采样步数", item.steps],
      ["CFG", item.cfg],
      ["采样器", item.sampler],
      ["Seed", item.seed],
      ["风格", item.style],
      ["ID", item.id],
    ]
      .map(([k, v]) => `<div class="info-kv"><div class="info-kv-k">${k}</div><div class="info-kv-v">${escapeHtml(v)}</div></div>`)
      .join("");

    $("v-info-raw").textContent = item.prompt_raw || "（无）";
    $("v-info-en").textContent = item.prompt_en || "（无）";
    $("v-info-neg").textContent = item.negative_prompt || "（无）";
    $("v-info-neg-wrap").hidden = !item.negative_prompt;

    renderFilmstrip();
  }

  function openViewer(idx) {
    $("viewer-overlay").hidden = false;
    document.body.style.overflow = "hidden";
    if (window.innerWidth <= 900 && state.infoOpen) {
      state.infoOpen = false;
      $("viewer-info-panel").classList.add("collapsed");
      $("v-toggle-info").classList.remove("active");
    }
    showViewerItem(idx);
    $("viewer-overlay").focus();
  }

  function closeViewer() {
    $("viewer-overlay").hidden = true;
    $("viewer-video").pause();
    document.body.style.overflow = "";
    state.viewerIdx = -1;
  }

  function bindViewerEvents() {
    const stage = $("viewer-stage");

    // 鼠标滚轮无极缩放（以指针为中心）
    stage.addEventListener(
      "wheel",
      (e) => {
        const item = state.filtered[state.viewerIdx];
        if (!item || item.mediaType === "video") return;
        e.preventDefault();
        const rect = stage.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
        zoomAt(state.scale * factor, cx, cy);
      },
      { passive: false }
    );

    // 左键拖拽平移
    stage.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest(".viewer-nav") || e.target.closest(".viewer-minimap")) return;
      const item = state.filtered[state.viewerIdx];
      if (!item || item.mediaType === "video") return;
      state.dragging = true;
      state.dragStartX = e.clientX;
      state.dragStartY = e.clientY;
      state.dragOriginTx = state.tx;
      state.dragOriginTy = state.ty;
      stage.classList.add("is-dragging");
    });

    window.addEventListener("mousemove", (e) => {
      if (!state.dragging) return;
      state.tx = state.dragOriginTx + (e.clientX - state.dragStartX);
      state.ty = state.dragOriginTy + (e.clientY - state.dragStartY);
      applyTransform();
    });

    window.addEventListener("mouseup", () => {
      if (state.dragging) {
        state.dragging = false;
        stage.classList.remove("is-dragging");
      }
      state.minimapDragging = false;
    });

    // 双击在「适应屏幕」和「2.5x / 1:1」之间切换
    stage.addEventListener("dblclick", (e) => {
      if (e.target.closest(".viewer-nav") || e.target.closest(".viewer-minimap")) return;
      const item = state.filtered[state.viewerIdx];
      if (!item || item.mediaType === "video") return;
      const rect = stage.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      if (Math.abs(state.scale - state.fitScale) < 0.05) {
        zoomAt(Math.max(state.fitScale * 2.4, 1.0), cx, cy);
      } else {
        fitToStage();
      }
    });

    // 鹰眼缩略图点击/拖拽定位
    const mm = $("viewer-minimap");
    const jumpFromMinimap = (e) => {
      const rect = mm.getBoundingClientRect();
      const rx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const ry = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
      const sw = stage.clientWidth;
      const sh = stage.clientHeight;
      state.tx = sw / 2 - rx * state.natW * state.scale;
      state.ty = sh / 2 - ry * state.natH * state.scale;
      applyTransform();
    };
    mm.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      state.minimapDragging = true;
      jumpFromMinimap(e);
    });
    window.addEventListener("mousemove", (e) => {
      if (state.minimapDragging) jumpFromMinimap(e);
    });

    $("v-zoom-in").addEventListener("click", () => zoomToCenter(state.scale * 1.28));
    $("v-zoom-out").addEventListener("click", () => zoomToCenter(state.scale / 1.28));
    $("v-zoom-fit").addEventListener("click", fitToStage);
    $("v-zoom-1to1").addEventListener("click", () => zoomToCenter(1));
    $("v-prev").addEventListener("click", () => showViewerItem(state.viewerIdx - 1));
    $("v-next").addEventListener("click", () => showViewerItem(state.viewerIdx + 1));
    $("v-close").addEventListener("click", closeViewer);

    $("v-toggle-info").addEventListener("click", () => {
      state.infoOpen = !state.infoOpen;
      $("viewer-info-panel").classList.toggle("collapsed", !state.infoOpen);
      $("v-toggle-info").classList.toggle("active", state.infoOpen);
      setTimeout(fitToStage, 40);
    });

    const reuseCurrentItem = () => {
      const item = state.filtered[state.viewerIdx];
      if (!item) return;
      const payload = {
        id: item.id,
        file: item.file,
        url: item.url,
        mode: item.mode || (item.mediaType === "video" ? "video" : "image"),
        style: item.style && item.style !== "-" ? item.style : "",
        prompt_raw: item.prompt_raw || "",
        prompt_en: item.prompt_en || "",
        seed: item.seed !== "-" ? item.seed : undefined,
        ref: item.ref || "",
        params: item.params || {},
      };
      try {
        localStorage.setItem("comfyweb_pending_reuse", JSON.stringify(payload));
      } catch (_) {}
      window.location.href = "/";
    };
    $("v-reuse-btn")?.addEventListener("click", reuseCurrentItem);
    $("v-info-reuse-btn")?.addEventListener("click", reuseCurrentItem);

    $("v-fullscreen").addEventListener("click", () => {
      const el = $("viewer-overlay");
      if (!document.fullscreenElement) {
        el.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    });

    // 复制提示词
    document.querySelectorAll(".info-copy-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const item = state.filtered[state.viewerIdx];
        if (!item) return;
        const kind = btn.dataset.copy;
        const text = kind === "raw" ? item.prompt_raw : kind === "en" ? item.prompt_en : item.negative_prompt;
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          showToast("已复制到剪贴板");
        } catch {
          showToast("复制失败，请手动选中复制");
        }
      });
    });

    // 删除作品
    $("v-delete-btn").addEventListener("click", async () => {
      const item = state.filtered[state.viewerIdx];
      if (!item) return;
      if (!confirm(`确定删除作品 ${item.id} 吗？删除后不可恢复。`)) return;
      if (item.mediaType === "video") {
        const v = $("viewer-video");
        v.pause();
        v.removeAttribute("src");
        v.load();
      }
      try {
        const res = await fetch("/api/gallery/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ file: item.file }),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "删除失败");
        state.allItems = state.allItems.filter((x) => x.file !== item.file);
        try { localStorage.setItem("comfyweb_gallery_sync", String(Date.now())); } catch (_) {}
        showToast("已删除作品");
        const curIdx = state.viewerIdx;
        await loadGallery();
        if (!state.filtered.length) {
          closeViewer();
        } else {
          showViewerItem(Math.min(curIdx, state.filtered.length - 1));
        }
      } catch (e) {
        showToast("删除失败: " + e.message);
      }
    });

    // 键盘快捷键
    window.addEventListener("keydown", (e) => {
      if ($("viewer-overlay").hidden) return;
      if (e.key === "Escape") closeViewer();
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") showViewerItem(state.viewerIdx - 1);
      else if (e.key === "ArrowRight" || e.key === "ArrowDown") showViewerItem(state.viewerIdx + 1);
      else if (e.key === "+" || e.key === "=") zoomToCenter(state.scale * 1.25);
      else if (e.key === "-") zoomToCenter(state.scale / 1.25);
      else if (e.key === "0") fitToStage();
      else if (e.key === "1") zoomToCenter(1);
      else if (e.key.toLowerCase() === "i") $("v-toggle-info").click();
      else if (e.key.toLowerCase() === "f") $("v-fullscreen").click();
      else if (e.key.toLowerCase() === "r") $("v-reuse-btn")?.click();
    });

    window.addEventListener("resize", () => {
      if (!$("viewer-overlay").hidden && state.viewerIdx >= 0) {
        fitToStage();
      }
    });
  }

  function bindToolbarEvents() {
    const searchInput = $("gal-search");
    const clearBtn = $("gal-search-clear");
    searchInput.addEventListener("input", () => {
      state.search = searchInput.value;
      clearBtn.hidden = !state.search;
      applyFilterAndRender();
    });
    clearBtn.addEventListener("click", () => {
      searchInput.value = "";
      state.search = "";
      clearBtn.hidden = true;
      applyFilterAndRender();
    });

    $("gal-type-filters").addEventListener("click", (e) => {
      const btn = e.target.closest(".gal-pill");
      if (!btn) return;
      $("gal-type-filters").querySelectorAll(".gal-pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.filterType = btn.dataset.type;
      applyFilterAndRender();
    });

    $("gal-layout-toggle").addEventListener("click", (e) => {
      const btn = e.target.closest(".gal-pill");
      if (!btn) return;
      $("gal-layout-toggle").querySelectorAll(".gal-pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.layout = btn.dataset.layout;
      renderShowcase();
    });

    $("gal-sort").addEventListener("change", (e) => {
      state.sort = e.target.value;
      applyFilterAndRender();
    });

    $("gal-refresh").addEventListener("click", () => {
      loadGallery();
      showToast("已刷新图库");
    });

    $("gal-open-folder")?.addEventListener("click", async () => {
      const h = window.location.hostname.toLowerCase();
      const isLocal = h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
      if (!isLocal) {
        showToast("仅支持在部署本服务的电脑本机打开本地目录");
        return;
      }
      try {
        const res = await fetch("/api/gallery/open-folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          showToast(data.error || "打开目录失败");
        } else {
          showToast("已打开本地输出目录");
        }
      } catch (err) {
        showToast("打开目录失败: " + err.message);
      }
    });

    // 批量管理交互
    $("gal-batch-toggle").addEventListener("click", () => setBatchMode(!state.batchMode));
    $("batch-done").addEventListener("click", () => setBatchMode(false));
    $("batch-select-all").addEventListener("click", () => {
      state.filtered.forEach((it) => state.selectedFiles.add(it.file));
      syncCardSelectionUI();
    });
    $("batch-invert").addEventListener("click", () => {
      state.filtered.forEach((it) => {
        if (state.selectedFiles.has(it.file)) state.selectedFiles.delete(it.file);
        else state.selectedFiles.add(it.file);
      });
      syncCardSelectionUI();
    });
    $("batch-clear").addEventListener("click", () => {
      state.selectedFiles.clear();
      syncCardSelectionUI();
    });
    $("batch-download").addEventListener("click", handleBatchDownload);
    $("batch-delete").addEventListener("click", handleBatchDelete);

    let resizeTimer;
    window.addEventListener("resize", () => {
      if (state.layout !== "masonry") return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(renderShowcase, 160);
    });
  }

  function setBatchMode(on) {
    state.batchMode = !!on;
    state.lastClickedIdx = -1;
    if (!on) state.selectedFiles.clear();
    document.body.classList.toggle("batch-mode", state.batchMode);
    $("gal-batch-toggle").classList.toggle("active", state.batchMode);
    $("gal-batch-bar").hidden = !state.batchMode;
    syncCardSelectionUI();
  }

  function toggleCardSelection(idx, shiftKey) {
    const item = state.filtered[idx];
    if (!item) return;
    if (shiftKey && state.lastClickedIdx >= 0 && state.lastClickedIdx < state.filtered.length) {
      const start = Math.min(state.lastClickedIdx, idx);
      const end = Math.max(state.lastClickedIdx, idx);
      const shouldSelect = !state.selectedFiles.has(item.file);
      for (let i = start; i <= end; i++) {
        const f = state.filtered[i]?.file;
        if (!f) continue;
        if (shouldSelect) state.selectedFiles.add(f);
        else state.selectedFiles.delete(f);
      }
    } else {
      if (state.selectedFiles.has(item.file)) state.selectedFiles.delete(item.file);
      else state.selectedFiles.add(item.file);
    }
    state.lastClickedIdx = idx;
    syncCardSelectionUI();
  }

  function syncCardSelectionUI() {
    document.querySelectorAll("#gal-showcase .gal-card").forEach((card) => {
      const f = card.dataset.file;
      const sel = state.selectedFiles.has(f);
      card.classList.toggle("selected", sel);
      const chk = card.querySelector(".gal-card-check");
      if (chk) chk.textContent = sel ? "✓" : "";
    });
    const count = state.selectedFiles.size;
    $("gal-batch-count").textContent = `已选 ${count} / ${state.filtered.length} 项`;
    $("batch-download").disabled = count === 0;
    $("batch-delete").disabled = count === 0;
  }

  async function handleBatchDownload() {
    const files = Array.from(state.selectedFiles);
    if (!files.length) return;
    if (files.length === 1) {
      const a = document.createElement("a");
      a.href = `/outputs/${encodeURIComponent(files[0])}`;
      a.download = files[0];
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    const btn = $("batch-download");
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = "⏳ 打包中...";
    try {
      const res = await fetch("/api/gallery/batch_download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "打包失败");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `comfyweb_gallery_${files.length}items.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`已打包下载 ${files.length} 项作品`);
    } catch (e) {
      showToast("打包下载失败: " + e.message);
    } finally {
      btn.textContent = orig;
      btn.disabled = state.selectedFiles.size === 0;
    }
  }

  async function handleBatchDelete() {
    const files = Array.from(state.selectedFiles);
    if (!files.length) return;
    if (!confirm(`确定永久删除选中的 ${files.length} 项作品吗？删除后不可恢复。`)) return;
    const btn = $("batch-delete");
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = "⏳ 删除中...";
    try {
      const res = await fetch("/api/gallery/batch_delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "批量删除失败");
      const deletedSet = new Set(data.deleted || []);
      deletedSet.forEach((f) => state.selectedFiles.delete(f));
      state.allItems = state.allItems.filter((x) => !deletedSet.has(x.file));
      try { localStorage.setItem("comfyweb_gallery_sync", String(Date.now())); } catch (_) {}
      await loadGallery();
      syncCardSelectionUI();
      const failCount = (data.failed || []).length;
      showToast(failCount ? `已删除 ${data.deleted.length} 项，${failCount} 项失败` : `已批量删除 ${data.deleted.length} 项作品`);
    } catch (e) {
      showToast("批量删除失败: " + e.message);
    } finally {
      btn.textContent = orig;
      btn.disabled = state.selectedFiles.size === 0;
    }
  }

  bindToolbarEvents();
  bindViewerEvents();
  loadGallery();

  // 跨标签页与切回页面自动同步，避免控制台与画廊之间出现旧缓存
  window.addEventListener("storage", (e) => {
    if (e.key === "comfyweb_gallery_sync") loadGallery();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && $("viewer-overlay").hidden) {
      loadGallery();
    }
  });
})();
