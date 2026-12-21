const $ = id => document.getElementById(id);
let currentUser = null;
let _authSessionSeq = 0;
let mode = "image", useRef = false, selectedRef = null, refNaturalDims = null;
let pollTimer = null, elapsedTimer = null, elapsedSeconds = 0;
let currentHeroJob = null;
let lastGpuTelemetryText = "⚡ 显卡就绪";

// 异步 FIFO 生成队列全局状态
let currentRunningJobId = null;
let currentTrackedJobId = null;
let isQueueDrawerOpen = false;
let queuePollTimer = null;
let isSubmitting = false;

// ---------- API 封装 ----------
async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function esc(s) {
  return String(s || "").replace(/[&<>'"]/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
  }[c]));
}

// 统一轻量 Toast 通知
function showToast(msg, type = "success") {
  const container = $("toast-container");
  if (!container) return;
  const t = document.createElement("div");
  t.className = `toast ${type}`;
  const icon = type === "error" ? "❌" : (type === "warn" ? "⚠️" : "🎉");
  t.innerHTML = `<span>${icon}</span><span>${esc(msg)}</span>`;
  container.appendChild(t);
  setTimeout(() => {
    t.style.opacity = "0";
    t.style.transition = "opacity 0.3s";
    setTimeout(() => t.remove(), 300);
  }, 3200);
}

// ---------- 实时硬件监控 (CPU / 内存 / 显卡显存 / 功耗) ----------
async function pollHardwareMonitor() {
  if (!currentUser) return;
  try {
    const data = await api("/api/monitor");

    // 1. CPU
    if (data.cpu) {
      const cpuP = data.cpu.percent || 0;
      $("mon-cpu").textContent = `${cpuP.toFixed(0)}%`;
      $("mon-cpu-bar").style.width = `${Math.min(100, cpuP)}%`;
      $("mon-cpu-bar").className = "pill-fill" + (cpuP > 85 ? " danger" : cpuP > 70 ? " warn" : "");
    }

    // 2. RAM
    if (data.ram) {
      const ramP = data.ram.percent || 0;
      $("mon-ram").textContent = `${data.ram.used_gb}/${data.ram.total_gb}G`;
      $("mon-ram-bar").style.width = `${Math.min(100, ramP)}%`;
      $("mon-ram-bar").className = "pill-fill" + (ramP > 85 ? " danger" : ramP > 75 ? " warn" : "");
    }

    // 3. GPU VRAM & Power
    if (data.gpu && data.gpu.available) {
      const g = data.gpu;
      // 显存
      $("mon-vram").textContent = `${g.vram_used_gb}/${g.vram_total_gb}G`;
      $("mon-vram-bar").style.width = `${Math.min(100, g.vram_percent)}%`;
      $("mon-vram-bar").className = "pill-fill" + (g.vram_percent > 85 ? " danger" : g.vram_percent > 70 ? " warn" : "");

      // 功耗与负载
      $("mon-gpu-name").textContent = g.name || "GPU";
      $("mon-gpu-val").textContent = `${g.power_watts > 0 ? g.power_watts.toFixed(0) + 'W · ' : ''}${g.util.toFixed(0)}%`;
      $("mon-temp").textContent = `${g.temp.toFixed(0)}°C`;

      lastGpuTelemetryText = `🎮 ${g.name} · 负载 ${g.util.toFixed(0)}% · 功耗 ${g.power_watts.toFixed(0)}W · 显存 ${g.vram_used_gb}/${g.vram_total_gb}G`;
      if ($("progress-telemetry")) {
        $("progress-telemetry").textContent = lastGpuTelemetryText;
      }
    } else {
      $("mon-vram").textContent = "-- / --G";
      $("mon-gpu-val").textContent = "--W · --%";
      $("mon-temp").textContent = "--°C";
    }

    // ComfyUI 状态 (精简显示，鼠标悬浮显示详情)
    if (data.comfy) {
      $("comfy-dot").className = "status-dot green";
      $("comfy-text").textContent = "ComfyUI";
      $("comfy-status-pill").title = "ComfyUI 引擎在线";
    } else {
      $("comfy-dot").className = "status-dot red";
      $("comfy-text").textContent = "ComfyUI 离线";
      $("comfy-status-pill").title = "ComfyUI 未连接，请确认 127.0.0.1:8188 是否启动";
    }
  } catch (err) {
    // 忽略静默网络错误
  }
}
setInterval(pollHardwareMonitor, 1800);
pollHardwareMonitor();

// ---------- 模式切换 ----------
const MODE_HINTS = {
  "image0": { title: "文生图", hint: "SDXL 1024 极速出图", note: "" },
  "image1": { title: "图 + 文生图", hint: "基于参考图构图重绘", note: "底图经 VAE 编码保留色彩与构图，按 Denoise 重绘。" },
  "video0": { title: "文生视频", hint: "SDXL 出图 + LTX-Video 动起来", note: "两步级联：先由 SDXL 生成首帧，再由 LTX-Video 生成动态视频。" },
  "video1": { title: "图生视频", hint: "指定首帧由 LTX-Video 驱动", note: "选中的图片将作为视频起始帧，模型顺延渲染动态演化。" },
};

document.querySelectorAll(".mode-grid .mode-btn").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll(".mode-grid .mode-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    mode = btn.dataset.mode;
    useRef = btn.dataset.ref === "1";

    const key = mode + (useRef ? "1" : "0");
    $("mode-badge").textContent = MODE_HINTS[key].hint;
    $("ref-note").textContent = MODE_HINTS[key].note;

    // 显示/隐藏条件面板
    $("ref-card").hidden = !useRef;
    if ($("std-checkpoint-box")) $("std-checkpoint-box").hidden = mode !== "image";
    $("p-image-size").hidden = mode !== "image" || useRef;
    $("p-video-size").hidden = mode !== "video";
    $("p-denoise-box").hidden = !(mode === "image" && useRef);
    $("p-strength-box").hidden = !(mode === "video");

    if (useRef && !$("ref-grid").dataset.loaded) {
      loadPresets("ours");
    }
    updateEstimate();
  };
});

// ---------- 写实人像预置秘诀（人物气质 × 场景氛围） ----------
const REALISTIC_PERSONAS = {
  gentle: {
    name: "温柔治愈系",
    zh: "温柔甜美的亚洲女生半身人像，自然柔和光线，清澈微笑，放松自然姿态，细腻真实肤质",
    en: "1girl, solo, upper body portrait, gentle sweet East Asian young woman, soft natural lighting, warm gentle smile, natural relaxed pose, natural skin texture, shallow depth of field, photorealistic, masterpiece, best quality",
  },
  cool: {
    name: "清冷高级氛围感",
    zh: "清冷高级感的年轻女生半身人像，克制安静的眼神，极简柔和侧逆光，杂志写真质感",
    en: "1girl, solo, upper body portrait, cool serene East Asian young woman, calm understated gaze, editorial fashion photography, soft diffused side lighting, minimalist aesthetic, natural skin texture, photorealistic, masterpiece, best quality",
  },
  jp_film: {
    name: "日系胶片元气少女",
    zh: "日系胶片感元气少女，自然抓拍灿烂微笑，温暖阳光与胶片颗粒，35mm镜头",
    en: "1girl, solo, upper body portrait, cheerful youthful East Asian girl, candid radiant smile, Japanese 35mm film photography, Kodak Portra 400, warm natural sunlight, subtle film grain, shallow bokeh, photorealistic, masterpiece, best quality",
  },
  elegant: {
    name: "都市轻熟知性",
    zh: "都市知性优雅女性半身人像，从容自信神态，简约质感穿搭，柔和轮廓光",
    en: "1girl, solo, upper body portrait, elegant sophisticated East Asian woman, calm confident expression, refined modern minimalist outfit, soft rim lighting, 85mm lens f/1.8, natural skin texture, photorealistic, masterpiece, best quality",
  },
  french: {
    name: "慵懒法式复古",
    zh: "微卷长发法式慵懒复古女生，温暖金色夕阳光线，柔美虚化背景，胶片色调",
    en: "1girl, solo, upper body portrait, charming young woman with soft wavy hair, effortless French vintage chic style, warm golden hour light, dreamy creamy bokeh, soft film tones, photorealistic, masterpiece, best quality",
  },
  luminous: {
    name: "清透微光纯欲感",
    zh: "清透微光感少女近景肖像，通透自然肤质，柔焦清晨窗光，灵动双眸",
    en: "1girl, solo, close-up portrait, delicate young East Asian woman, translucent glowing natural skin, soft dreamy eyes, sheer morning window light, gentle bokeh, 50mm lens f/1.4, photorealistic, masterpiece, best quality",
  },
};

const REALISTIC_SCENES = {
  cafe: {
    name: "午后窗边咖啡馆",
    zh: "坐在阳光洒入的温暖窗边咖啡馆里，木桌与拿铁，柔和午后光影虚化",
    en: "by a sunlit cafe window, cozy warm wooden interior, soft afternoon sunbeams, coffee cup on table, creamy background bokeh",
  },
  seaside: {
    name: "黄昏海边微风",
    zh: "黄昏海边沙滩，微风轻拂发丝，暖金色落日余晖与柔和海面反光",
    en: "golden hour seaside beach, gentle sea breeze blowing hair, warm sunset rim light, shimmering ocean horizon in soft bokeh",
  },
  sakura: {
    name: "春日樱花林荫道",
    zh: "春日盛开的樱花树下，斑驳暖阳穿过花瓣，淡粉柔和散景",
    en: "under blooming cherry blossom trees in spring, dappled warm sunlight, falling petals, soft pastel floral bokeh",
  },
  bookstore: {
    name: "静谧暖灯书店",
    zh: "静谧木质书店书架旁，暖黄色台灯氛围光，文艺安静气息",
    en: "in a quiet cozy wooden bookstore, warm ambient tungsten lamp light, softly blurred bookshelves, serene literary atmosphere",
  },
  rain_night: {
    name: "城市雨夜霓虹",
    zh: "细雨微湿的城市夜晚街头，温暖柔焦城市灯火散景与柔和光晕",
    en: "rainy city street at night, soft colorful bokeh city lights, wet street reflections, cinematic gentle rim light",
  },
  bedroom: {
    name: "清晨阳光窗边卧室",
    zh: "清晨明亮简约卧室窗边，白纱窗帘透入柔和日光，温暖居家松弛感",
    en: "in a bright minimalist bedroom by the window, sheer white curtains, soft morning sunlight, cozy relaxed atmosphere",
  },
  autumn: {
    name: "秋日银杏林漫步",
    zh: "秋日金黄银杏大道，清透午后斜阳，温暖秋色浅景深",
    en: "walking along an autumn park path with golden ginkgo leaves, crisp afternoon sunlight, warm autumn bokeh",
  },
  studio: {
    name: "极简暖调棚拍",
    zh: "极简暖米色纯色背景棚拍，柔光箱人像布光，干净高级质感",
    en: "minimalist warm beige studio backdrop, professional softbox portrait lighting, clean editorial composition",
  },
};

const REALISTIC_NEG_SECRET = "lowres, bad anatomy, (bad hands:1.3), (mutated hands and fingers:1.3), (extra fingers:1.3), (fused fingers:1.2), (too many fingers:1.2), (missing fingers:1.2), malformed hands, poorly drawn hands, blurry, ugly, cartoon, illustration, 3d render, anime, painting, deformed, extra limbs, plastic skin, watermark, text";
let _lastStdPresetZh = "";

function buildStdPresetTexts() {
  const pKey = $("std-preset-persona") ? $("std-preset-persona").value : "";
  const sKey = $("std-preset-scene") ? $("std-preset-scene").value : "";
  const p = REALISTIC_PERSONAS[pKey] || null;
  const s = REALISTIC_SCENES[sKey] || null;
  if (!p && !s) return null;

  const zhParts = [];
  const enParts = [];
  if (p) {
    zhParts.push(p.zh);
    enParts.push(p.en);
  } else {
    enParts.push("1girl, solo, portrait, soft natural lighting, natural skin texture, photorealistic, masterpiece, best quality");
  }
  if (s) {
    zhParts.push(s.zh);
    enParts.push(s.en);
  }
  return {
    p, s,
    zh: zhParts.join("，"),
    en: enParts.join(", "),
  };
}

function applyStdRealisticPreset(forceOverwritePrompt = true) {
  const built = buildStdPresetTexts();
  const hintEl = $("std-preset-hint");
  if (!built) {
    if (hintEl) hintEl.textContent = "选好预置后，可在下方直接补充服装、动作或道具细节";
    return;
  }

  // 1. 自动切至写实默认底模 (majicmixRealistic_v7)
  const stdCkpt = $("std-checkpoint-select");
  if (stdCkpt) {
    const realOpt = Array.from(stdCkpt.options).find(o => /majicmix|realistic/i.test(o.value));
    if (realOpt) {
      stdCkpt.value = realOpt.value;
      if (typeof updateStdCkptHint === "function") updateStdCkptHint(false);
    }
  }

  // 2. 自动切至竖屏人像推荐比例 (2:3 512x768，若当前已选 9:16 则保留)
  const curSize = $("size") ? $("size").value : "512x512";
  const targetSize = curSize === "432x768" ? "432x768" : "512x768";
  if ($("size")) $("size").value = targetSize;
  document.querySelectorAll("#p-image-size .ratio-btn").forEach(b => b.classList.toggle("active", b.dataset.wh === targetSize));

  // 3. 切至写实摄影润色风格与干净的写实反向提示词
  if ($("prompt-style")) $("prompt-style").value = "photorealistic";
  if ($("negative-prompt")) $("negative-prompt").value = REALISTIC_NEG_SECRET;

  // 4. 填入中文与秘诀英文底座（若用户正在手动补充自定义细节且非强制覆盖，保留其输入并提示点击润色合并）
  const curPrompt = ($("prompt").value || "").trim();
  const isDefaultOrPreset = !curPrompt || curPrompt.startsWith("一只毛茸茸的红色小狐狸") || curPrompt === _lastStdPresetZh;
  if (forceOverwritePrompt || isDefaultOrPreset) {
    $("prompt").value = built.zh;
    _lastStdPresetZh = built.zh;
  }
  $("prompt-en").value = built.en;

  const label = [built.p ? built.p.name : "", built.s ? built.s.name : ""].filter(Boolean).join(" × ");
  if (hintEl) {
    hintEl.textContent = `已套用「${label}」秘诀（${targetSize === "432x768" ? "9:16" : "2:3"} 竖屏）· 可直接生图或在下方补充细节后点「润色 / 翻译」`;
  }
  showToast(`已套用写实秘诀：${label}`, "success");
}

if ($("std-preset-persona")) $("std-preset-persona").onchange = () => applyStdRealisticPreset(true);
if ($("std-preset-scene")) $("std-preset-scene").onchange = () => applyStdRealisticPreset(true);
if ($("btn-apply-std-preset")) {
  $("btn-apply-std-preset").onclick = () => {
    if (!$("std-preset-persona").value && !$("std-preset-scene").value) {
      $("std-preset-persona").value = "gentle";
    }
    applyStdRealisticPreset(true);
  };
}

// ---------- 提示词增强与灵感标签 ----------
function getAspectHint(whStr) {
  const [w, h] = String(whStr || "").split("x").map(Number);
  if (!w || !h) return null;
  if (w / h >= 1.6) return "16:9";
  if (h / w >= 1.6) return "9:16";
  return null;
}

$("btn-optimize-prompt").onclick = async () => {
  const prompt = $("prompt").value.trim();
  if (!prompt) {
    alert("请先输入自然语言描述！");
    return;
  }
  const btn = $("btn-optimize-prompt");
  const txt = $("opt-btn-text");
  btn.disabled = true;
  txt.textContent = "润色翻译中…";

  try {
    const res = await api("/api/prompt/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: prompt,
        style: $("prompt-style").value,
        mode: mode,
        aspect: mode === "image" ? getAspectHint($("size").value) : null
      })
    });

    let finalEn = (res.ok && res.used) ? res.prompt_en : (res.prompt_en || prompt);
    if (!res.ok && res.error) {
      alert("LLM 转写提示：" + res.error);
    }

    // 若用户选中了写实人像气质预置，保留核心写实秘诀标签避免被稀释
    const pKey = $("std-preset-persona") ? $("std-preset-persona").value : "";
    if (mode === "image" && pKey && REALISTIC_PERSONAS[pKey]) {
      const anchor = "1girl, solo, portrait";
      const quality = "soft natural lighting, natural skin texture, photorealistic, masterpiece, best quality";
      const lower = finalEn.toLowerCase();
      if (!lower.includes("photorealistic")) finalEn = `${finalEn}, ${quality}`;
      if (!lower.includes("1girl")) finalEn = `${anchor}, ${finalEn}`;
    }

    $("prompt-en").value = finalEn;
    $("prompt-en").style.borderColor = "var(--primary)";
    if (res.ok && res.used) {
      showToast("提示词润色翻译完成，已填入英文框", "success");
    } else if (!res.error) {
      showToast("未启用 LLM，已保留原文", "warn");
    }
  } catch (err) {
    showToast("润色翻译失败：" + err.message, "error");
    alert("润色请求失败：" + err.message);
  } finally {
    btn.disabled = false;
    txt.textContent = "润色 / 翻译";
  }
};

document.querySelectorAll(".tag-chip[data-tag]").forEach(chip => {
  chip.onclick = () => {
    const cur = $("prompt").value.trim();
    const tag = chip.dataset.tag;
    $("prompt").value = cur ? `${cur}，${tag}` : tag;
    chip.style.borderColor = "var(--accent)";
    setTimeout(() => chip.style.borderColor = "var(--border)", 600);
  };
});

$("btn-copy-prompt").onclick = () => {
  const text = $("prompt-en").value || $("prompt").value;
  if (!text) return;
  navigator.clipboard.writeText(text);
  $("btn-copy-prompt").textContent = "已复制!";
  setTimeout(() => $("btn-copy-prompt").textContent = "复制", 1500);
};

$("btn-clear-en").onclick = () => {
  $("prompt-en").value = "";
  $("prompt-en").placeholder = "已清空。留空时系统将在生图前自动调用 LLM 翻译。";
};

// 反向提示词折叠与预设
$("neg-toggle").onclick = () => {
  const box = $("neg-content");
  box.hidden = !box.hidden;
  $("neg-toggle-arrow").textContent = box.hidden ? "展开 ▼" : "收起 ▲";
};

const NEG_PRESETS = {
  std: "watermark, text, blurry, low quality, worst quality, jpeg artifacts, deformed, extra limbs, bad anatomy, (bad hands:1.3), (mutated hands and fingers:1.3), (extra fingers:1.3), (fused fingers:1.2), (missing fingers:1.2), malformed hands, poorly drawn face",
  real: "cartoon, illustration, 3d render, anime, painting, deformed, bad skin, blurry, watermark, (bad hands:1.3), (mutated hands and fingers:1.3), (extra fingers:1.3), (fused fingers:1.2), (missing fingers:1.2), malformed hands, plastic skin",
  anime: "photorealistic, real life, low quality, worst quality, ugly, deformed, blurry, bad anatomy, extra limbs, (bad hands:1.3), (extra fingers:1.3), (fused fingers:1.2), (missing fingers:1.2), watermark",
  vid: "low quality, worst quality, deformed, distorted, disfigured, motion smear, motion artifacts, fused fingers, bad anatomy, weird hand, ugly, jerky motion, flickering"
};
$("neg-preset-std").onclick = () => $("negative-prompt").value = NEG_PRESETS.std;
$("neg-preset-real").onclick = () => $("negative-prompt").value = NEG_PRESETS.real;
$("neg-preset-anime").onclick = () => $("negative-prompt").value = NEG_PRESETS.anime;
$("neg-preset-vid").onclick = () => $("negative-prompt").value = NEG_PRESETS.vid;

// 比例快捷切换 (常规工坊)
document.querySelectorAll("#p-image-size .ratio-btn").forEach(rb => {
  rb.onclick = () => {
    document.querySelectorAll("#p-image-size .ratio-btn").forEach(b => b.classList.remove("active"));
    rb.classList.add("active");
    $("size").value = rb.dataset.wh;
    updateEstimate();
  };
});

// 比例快捷切换 (二次元角色工坊)
document.querySelectorAll(".anime-ratio-btn").forEach(arb => {
  arb.onclick = () => {
    document.querySelectorAll(".anime-ratio-btn").forEach(b => b.classList.remove("active"));
    arb.classList.add("active");
    if ($("anime-size-select")) $("anime-size-select").value = arb.dataset.wh;
  };
});
if ($("anime-size-select")) {
  $("anime-size-select").onchange = () => {
    const wh = $("anime-size-select").value;
    document.querySelectorAll(".anime-ratio-btn").forEach(b => b.classList.toggle("active", b.dataset.wh === wh));
  };
}

// 滑块监听
$("denoise").oninput = () => {
  const v = +$("denoise").value;
  $("denoise-val").textContent = v.toFixed(2);
  const desc = $("denoise-desc");
  if (desc) {
    if (v < 0.4) desc.textContent = "微调保持原图细节";
    else if (v <= 0.6) desc.textContent = "平衡原图与创意 (推荐)";
    else desc.textContent = "强发散重绘 (原图弱保留)";
  }
};
$("strength").oninput = () => $("strength-val").textContent = (+$("strength").value).toFixed(2);

// 种子按钮
$("btn-rand-seed").onclick = () => $("seed").value = Math.floor(Math.random() * 2147483647);
$("btn-zero-seed").onclick = () => $("seed").value = 0;

function updateEstimate() {
  const isUpscale = $("toggle-upscale-1080p") ? $("toggle-upscale-1080p").checked : false;
  if (mode === "image") {
    if (isUpscale && !useRef) {
      $("est-time").textContent = "预计耗时：~18-25 秒 (SD 1.5 出图 + 4x 超分)";
    } else {
      $("est-time").textContent = useRef
        ? "预计耗时：~10 秒 (图生图重绘)"
        : "预计耗时：~10 秒 (SD 1.5 标准出图)";
    }
  } else {
    const frames = +$("length").value;
    const base = frames <= 49 ? 48 : frames <= 81 ? 85 : 110;
    $("est-time").textContent = useRef
      ? `预计耗时：~${base} 秒 (LTX-Video 视频生成)`
      : `预计耗时：~${12 + base} 秒 (首帧生图 + LTX-Video 视频合成)`;
  }
}
$("length").onchange = updateEstimate;
$("steps").onchange = updateEstimate;
if ($("toggle-upscale-1080p")) $("toggle-upscale-1080p").onchange = updateEstimate;

// 自动导出 GIF 开关偏好持久化 (默认开启)
const autoGifEl = $("auto-gif");
if (autoGifEl) {
  const saved = localStorage.getItem("comfy_auto_gif");
  if (saved !== null) {
    autoGifEl.checked = saved === "true";
  } else {
    autoGifEl.checked = true;
  }
  autoGifEl.onchange = () => {
    localStorage.setItem("comfy_auto_gif", autoGifEl.checked);
  };
}

// ---------- 参考图管理 ----------
document.querySelectorAll(".ref-tabs .ref-tab").forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll(".ref-tabs .ref-tab").forEach(t => t.classList.remove("active"));
    tab.classList.add("active");
    loadPresets(tab.dataset.src);
  };
});

async function loadPresets(source) {
  $("ref-grid").dataset.loaded = "1";
  $("ref-grid").innerHTML = '<p class="hint">加载中…</p>';
  try {
    const items = await api("/api/presets?source=" + source);
    if (!items.length) {
      $("ref-grid").innerHTML = '<p class="hint">该目录下暂无图片，请在上方上传或先文生图生成一张。</p>';
      return;
    }
    $("ref-grid").innerHTML = items.map((it, idx) => {
      const q = `/api/preview?source=${encodeURIComponent(it.source)}&name=${encodeURIComponent(it.name)}&subfolder=${encodeURIComponent(it.subfolder || "")}`;
      return `<img data-idx="${idx}" loading="lazy" draggable="true" src="${q}" alt="${esc(it.name)}" title="${esc(it.name)}" />`;
    }).join("");

    $("ref-grid")._items = items;
    document.querySelectorAll("#ref-grid img").forEach(el => {
      el.onclick = () => {
        const item = items[+el.dataset.idx];
        selectReference(item, el);
      };
      el.ondragstart = (e) => {
        const item = items[+el.dataset.idx];
        e.dataTransfer.setData("application/json", JSON.stringify(item));
        e.dataTransfer.setData("text/plain", item.name);
      };
    });
  } catch (err) {
    $("ref-grid").innerHTML = `<p class="hint warn">加载失败：${esc(err.message)}</p>`;
  }
}

function selectReference(item, imgEl) {
  selectedRef = item;
  refNaturalDims = null;
  document.querySelectorAll("#ref-grid img").forEach(img => img.classList.toggle("selected", img === imgEl));

  const url = `/api/preview?source=${encodeURIComponent(item.source)}&name=${encodeURIComponent(item.name)}&subfolder=${encodeURIComponent(item.subfolder || "")}`;
  $("ref-selected-img").src = url;
  $("ref-selected-name").textContent = item.name;
  $("ref-preview-bar").hidden = false;

  const probe = new Image();
  probe.onload = () => {
    refNaturalDims = { w: probe.naturalWidth, h: probe.naturalHeight };
    $("ref-selected-dim").textContent = `${probe.naturalWidth} × ${probe.naturalHeight} px (自动适配为 SDXL 黄金分辨率)`;
  };
  probe.src = url;
}

// 拖拽与点击上传
$("dropzone").onclick = () => $("file-input").click();
$("dropzone").ondragover = e => { e.preventDefault(); $("dropzone").style.borderColor = "var(--accent)"; };
$("dropzone").ondragleave = () => { $("dropzone").style.borderColor = "var(--border-light)"; };
$("dropzone").ondrop = e => {
  e.preventDefault();
  $("dropzone").style.borderColor = "var(--border-light)";

  // 1) 优先判断是否从「最近产物」或「画廊」拖过来的站内图片，直接选定不重复上传
  const jsonStr = e.dataTransfer.getData("application/json");
  if (jsonStr) {
    try {
      const item = JSON.parse(jsonStr);
      if (item && item.name && item.source) {
        selectReference(item, null);
        return;
      }
    } catch (_) {}
  }

  const uri = e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain");
  if (uri && (uri.includes("/outputs/") || uri.includes("/uploads/") || uri.includes("/api/preview"))) {
    let source = "ours", name = "", subfolder = "";
    if (uri.includes("/api/preview")) {
      try {
        const urlObj = new URL(uri, window.location.origin);
        source = urlObj.searchParams.get("source") || "ours";
        name = urlObj.searchParams.get("name") || "";
        subfolder = urlObj.searchParams.get("subfolder") || "";
      } catch (_) {}
    } else if (uri.includes("/outputs/")) {
      source = "ours";
      name = uri.split("/outputs/")[1].split("?")[0].split("#")[0];
    } else if (uri.includes("/uploads/")) {
      source = "upload";
      name = uri.split("/uploads/")[1].split("?")[0].split("#")[0];
    }
    if (name) {
      selectReference({ source, name, subfolder }, null);
      return;
    }
  }

  // 2) 只有从本地磁盘拖入的文件，才调用上传接口
  if (e.dataTransfer.files.length) uploadFile(e.dataTransfer.files[0]);
};
$("file-input").onchange = () => {
  if ($("file-input").files.length) uploadFile($("file-input").files[0]);
};

async function uploadFile(file) {
  const fd = new FormData();
  fd.append("file", file);
  $("ref-grid").innerHTML = '<p class="hint">正在上传图片并注册进工作台…</p>';
  try {
    const it = await api("/api/upload", { method: "POST", body: fd });
    document.querySelectorAll(".ref-tabs .ref-tab").forEach(t => t.classList.toggle("active", t.dataset.src === "uploads"));
    await loadPresets("uploads");
    const idx = ($("ref-grid")._items || []).findIndex(x => x.name === it.name);
    if (idx >= 0) {
      selectReference($("ref-grid")._items[idx], document.querySelectorAll("#ref-grid img")[idx]);
    } else {
      selectReference(it, null);
    }
  } catch (err) {
    alert("上传失败: " + err.message);
    loadPresets("uploads");
  }
  $("file-input").value = "";
}

// ---------- 任务生成主链路 ----------
$("go-btn").onclick = () => triggerGeneration();
$("anime-go-btn").onclick = () => triggerAnimeGeneration();

document.addEventListener("keydown", e => {
  if (e.ctrlKey && e.key === "Enter") {
    e.preventDefault();
    if (currentWorkshopTab === "anime") {
      triggerAnimeGeneration();
    } else {
      triggerGeneration();
    }
  }
});

// ---------- 异步 FIFO 生成队列与自恢复驱动引擎 ----------

async function checkQueueStatus() {
  try {
    const data = await api("/api/queue");
    if (!data) return null;
    const running = data.running;
    const queued = data.queued || [];
    const queuedCount = data.queued_count || 0;

    // 1. 顶部指示灯与卡片外观状态
    const isBusy = !!running || queuedCount > 0;
    $("queue-card").classList.toggle("active", isBusy);
    $("queue-pulse-dot").className = "queue-pulse-dot " + (running ? "running" : "idle");

    if (running) {
      $("queue-status-title").textContent = `正在生成 · 队列共 ${queuedCount + 1} 个任务`;
    } else {
      $("queue-status-title").textContent = "生成队列空闲 · 随时可添加新任务";
    }

    // 2. 排队徽章与折叠按钮
    if (queuedCount > 0) {
      $("queue-count-badge").hidden = false;
      $("queue-count-badge").textContent = `${queuedCount} 排队中`;
    } else {
      $("queue-count-badge").hidden = true;
    }
    $("queue-toggle-text").textContent = `排队详情 (${queuedCount})`;

    // 3. 正在运行任务条
    if (running) {
      $("queue-running-bar").hidden = false;
      currentRunningJobId = running.id;
      const desc = running.prompt_raw || running.prompt_en || "任务计算中…";
      const modeText = running.mode === "video" ? "🎬 视频" : (running.style === "danbooru" ? "🌸 二创" : "🎨 文生图");
      $("queue-running-title").textContent = `[${modeText}] ${desc}`;
      const started = running.started_at || running.created_at || (Date.now() / 1000);
      const elSec = Math.max(0, Math.floor(Date.now() / 1000 - started));
      $("queue-running-time").textContent = `⏱️ ${elSec}s`;
    } else {
      $("queue-running-bar").hidden = true;
      currentRunningJobId = null;
    }

    // 4. 排队任务抽屉列表
    if (queued.length === 0) {
      $("queue-list").innerHTML = '<div style="font-size:.73rem;color:var(--fg-muted);text-align:center;padding:.5rem">队列暂无排队任务，点击生成将立即开始</div>';
    } else {
      $("queue-list").innerHTML = queued.map(it => {
        const modeTag = it.mode === 'video' ? '🎬 视频' : (it.style === 'danbooru' ? '🌸 二次元' : '🎨 文生图');
        const modeClass = it.mode === 'video' ? 'video' : (it.style === 'danbooru' ? 'anime' : '');
        const desc = it.prompt_raw || it.prompt_en || '未命名任务';
        return `<div class="queue-item" id="qitem-${it.id}">
          <div class="queue-item-left">
            <span class="queue-pos-badge">#${it.queue_position}</span>
            <span class="queue-mode-tag ${modeClass}">${modeTag}</span>
            <span class="queue-item-desc" title="${esc(desc)}">${esc(desc)}</span>
          </div>
          <button class="queue-item-del" onclick="cancelQueuedJob('${it.id}')" title="从队列中取消此任务">✖ 取消</button>
        </div>`;
      }).join("");
    }

    // 5. 动态响应生成按钮文案 (显卡运算时允许无缝继续排队)
    if (running) {
      $("go-icon").textContent = "➕";
      $("go-text").textContent = queuedCount > 0 ? `加入生成队列 (${queuedCount} 排队中)` : "加入生成队列";
      $("anime-go-icon").textContent = "➕";
      $("anime-go-text").textContent = queuedCount > 0 ? `加入二次元队列 (${queuedCount} 排队中)` : "加入二次元队列";
    } else {
      $("go-icon").textContent = "🚀";
      $("go-text").textContent = "开始生成";
      $("anime-go-icon").textContent = "🌸";
      $("anime-go-text").textContent = "开始生成二次元二创作品";
    }

    return data;
  } catch (err) {
    return null;
  }
}

// 追踪特定任务在主舞台展现实时进度
function startTrackingJob(jobId) {
  if (!jobId) return;
  currentTrackedJobId = jobId;

  if (pollTimer) clearInterval(pollTimer);
  if (elapsedTimer) clearInterval(elapsedTimer);

  $("hero-placeholder").style.display = "none";
  $("hero-placeholder").hidden = true;
  $("hero-result-view").hidden = true;
  $("hero-result-view").innerHTML = "";
  $("hero-info").hidden = true;
  $("hero-generating-view").hidden = false;
  $("progress-status-text").textContent = "任务准备中，等待调度…";
  $("progress-telemetry").textContent = lastGpuTelemetryText;
  setStepProgress(1);

  elapsedSeconds = 0;
  $("progress-elapsed").textContent = "⏱️ 已耗时 0s";
  elapsedTimer = setInterval(() => {
    elapsedSeconds++;
    $("progress-elapsed").textContent = `⏱️ 已耗时 ${elapsedSeconds}s`;
  }, 1000);

  pollTimer = setInterval(async () => {
    try {
      const job = await api("/api/jobs/" + jobId);
      if (job.state === "queued") {
        $("progress-status-text").textContent = `正在排队中 (第 ${job.queue_position || 1} 位)，等待前序任务完成…`;
        setStepProgress(1);
      } else if (job.state === "running") {
        updateJobProgress(job);
      } else if (job.state === "done") {
        clearInterval(pollTimer);
        clearInterval(elapsedTimer);
        currentTrackedJobId = null;
        $("hero-generating-view").hidden = true;

        renderHeroStage(job);
        refreshGallery();
        showToast("✅ 任务已渲染完成！");
        if (useRef) loadPresets("ours");
        checkQueueStatus();

        // 检查是否有下一个排队任务
        setTimeout(async () => {
          const nextQ = await api("/api/queue");
          if (nextQ && nextQ.running) {
            startTrackingJob(nextQ.running.id);
          }
        }, 2200);
      } else if (job.state === "cancelled") {
        clearInterval(pollTimer);
        clearInterval(elapsedTimer);
        currentTrackedJobId = null;
        $("hero-generating-view").hidden = true;
        $("hero-placeholder").style.display = "flex";
        showToast("ℹ️ 任务已取消", "warn");
        checkQueueStatus();
      } else if (job.state === "error") {
        clearInterval(pollTimer);
        clearInterval(elapsedTimer);
        currentTrackedJobId = null;
        renderHeroStage(job);
        showToast("❌ 任务出错: " + (job.error || "未知异常"), "error");
        checkQueueStatus();
      }
    } catch (err) {
      // 容忍网络轻微波动
    }
  }, 1600);
}

// 提交作业到队列
async function executeJob(body, activeBtn, btnTextEl, btnIconEl, defaultText, defaultIcon) {
  if (isSubmitting) return;
  isSubmitting = true;

  if (btnTextEl) btnTextEl.textContent = "正在提交排队…";

  try {
    const res = await api("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });

    const newJobId = res.id;
    showToast("🎉 任务已成功加入生成队列！");

    await checkQueueStatus();

    // 若主舞台处于空闲等待状态，或者当前没有正在追踪的任务，立刻呈现新任务
    if (!currentTrackedJobId) {
      startTrackingJob(newJobId);
    }
  } catch (err) {
    alert("提交任务失败：" + err.message);
    showToast("提交失败: " + err.message, "error");
  } finally {
    isSubmitting = false;
    checkQueueStatus();
  }
}

// 中断正在运行的任务
async function cancelCurrentRunningJob() {
  if (!currentRunningJobId) return;
  if (!confirm("确定要中断当前正在生成的任务吗？(将通知 ComfyUI 立即停机)")) return;
  try {
    await api("/api/jobs/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: currentRunningJobId })
    });
    showToast("⏹️ 已向 ComfyUI 发送中断请求", "warn");
    setTimeout(checkQueueStatus, 600);
  } catch (err) {
    alert("中断任务失败: " + err.message);
  }
}

// 取消排队中的任务
async function cancelQueuedJob(jid) {
  try {
    await api("/api/jobs/" + jid + "/cancel", { method: "POST" });
    showToast("✖ 已从排队队列移出", "warn");
    setTimeout(checkQueueStatus, 400);
  } catch (err) {
    alert("取消失败: " + err.message);
  }
}
window.cancelQueuedJob = cancelQueuedJob;

// 清空排队列表
async function clearQueueJobs() {
  if (!confirm("确定要清空全部排队等待的任务吗？")) return;
  try {
    await api("/api/queue/clear", { method: "POST" });
    showToast("🗑️ 已清空排队任务", "warn");
    setTimeout(checkQueueStatus, 400);
  } catch (err) {
    alert("清空队列失败: " + err.message);
  }
}

// 刷新与页面重载自恢复机制 (Page Refresh Reconnect)
async function initQueueSystem() {
  const reqSeq = _authSessionSeq;
  try {
    const q = await api(`/api/queue?_t=${Date.now()}`, { cache: "no-store" });
    if (reqSeq !== _authSessionSeq || !currentUser) return;
    await checkQueueStatus();
    if (reqSeq !== _authSessionSeq || !currentUser) return;

    // 1. 如果有任务正在运行，立刻无缝接管并呈现
    if (q && q.running) {
      startTrackingJob(q.running.id);
      const started = q.running.started_at || q.running.created_at;
      if (started) {
        elapsedSeconds = Math.max(0, Math.floor(Date.now() / 1000 - started));
        $("progress-elapsed").textContent = `已耗时 ${elapsedSeconds}s`;
      }
    } else if (q && q.recent && q.recent.length > 0 && q.recent[0].state === "done") {
      // 2. 如果当前空闲但最近刚生成完任务，在主展示台平滑还原上一张成片
      renderHeroStage(q.recent[0]);
    }
  } catch (err) {
    console.warn("初始化队列失败:", err);
  }

  // 绑定抽屉与操作按钮
  $("btn-toggle-queue").onclick = () => {
    isQueueDrawerOpen = !isQueueDrawerOpen;
    $("queue-drawer").hidden = !isQueueDrawerOpen;
    $("queue-arrow").textContent = isQueueDrawerOpen ? "▲" : "▼";
  };
  $("btn-cancel-running").onclick = cancelCurrentRunningJob;
  $("btn-clear-queue").onclick = clearQueueJobs;

  if (queuePollTimer) clearInterval(queuePollTimer);
  queuePollTimer = setInterval(checkQueueStatus, 2000);
}

async function triggerGeneration() {
  if (isSubmitting) return;
  if (useRef && !selectedRef) {
    alert("请先选择或上传一张参考图！");
    return;
  }
  const prompt = $("prompt").value.trim();
  const prompt_en = $("prompt-en").value.trim();
  if (!prompt && !prompt_en) {
    alert("请输入画面描述提示词！");
    return;
  }

  const [w, h] = $("size").value.split("x").map(Number);
  const [vw, vh] = $("vsize").value.split("x").map(Number);
  const stdCkpt = $("std-checkpoint-select") ? $("std-checkpoint-select").value : "";

  const body = {
    mode,
    prompt: prompt,
    prompt_en: prompt_en,
    style: $("prompt-style").value,
    negative_prompt: $("negative-prompt").value.trim(),
    cfg: +$("cfg").value || 7.0,
    width: w, height: h,
    steps: +$("steps").value || 20,
    sampler: "dpmpp_2m_sde",
    scheduler: "karras",
    lightning: false,
    checkpoint: mode === "image" && stdCkpt ? stdCkpt : null,
    upscale_1080p: $("toggle-upscale-1080p") ? $("toggle-upscale-1080p").checked : false,
    seed: +$("seed").value || 0,
    v_width: vw, v_height: vh,
    length: +$("length").value || 49,
    video_segments: $("vsegments") ? (+$("vsegments").value || 1) : 1,
    v_steps: +$("vsteps").value || 20,
    auto_gif: $("auto-gif") ? $("auto-gif").checked : false,
    denoise: +$("denoise").value || 0.50,
    strength: +$("strength").value || 1.0,
    ref: useRef ? selectedRef : null,
    ref_width: useRef && refNaturalDims ? refNaturalDims.w : 0,
    ref_height: useRef && refNaturalDims ? refNaturalDims.h : 0,
  };

  executeJob(body, $("go-btn"), $("go-text"), $("go-icon"), "开始生成", "🚀");
}

function setStepProgress(stepNum) {
  for (let i = 1; i <= 3; i++) {
    const el = $("step-" + i);
    el.classList.toggle("active", i === stepNum);
    el.classList.toggle("done", i < stepNum);
  }
}

function updateJobProgress(job) {
  const logs = job.logs || [];
  const lastLog = logs[logs.length - 1] || "";
  $("progress-status-text").textContent = lastLog || "ComfyUI 正在运算采样…";

  if (lastLog.includes("LLM") || lastLog.includes("提示词") || lastLog.includes("起始帧") || lastLog.includes("排队") || lastLog.includes("准备中")) {
    setStepProgress(1);
  } else if (lastLog.includes("已提交") || lastLog.includes("采样") || lastLog.includes("LTX-Video") || lastLog.includes("运算")) {
    setStepProgress(2);
  } else if (lastLog.includes("完成") || lastLog.includes("合成") || lastLog.includes("vid.mp4")) {
    setStepProgress(3);
  }

  // 同步日志窗口
  $("logs-terminal").textContent = logs.join("\n");
  $("logs-terminal").scrollTop = $("logs-terminal").scrollHeight;
}

function isFilename(str) {
  return !str || /\.(png|jpg|jpeg|webp|mp4|gif)$/i.test(String(str).trim());
}

// ---------- 结果主展示台渲染 ----------
function renderHeroStage(job) {
  currentHeroJob = job;
  $("hero-placeholder").style.display = "none";
  $("hero-placeholder").hidden = true;
  $("hero-generating-view").hidden = true;
  $("hero-result-view").hidden = false;
  $("hero-info").hidden = false;

  const isVideo = (job.mode === "video") || Boolean(job.video);
  const isGif = (job.mode === "gif") || Boolean(job.gif) || (job.image && job.image.file && job.image.file.toLowerCase().endsWith(".gif"));
  const output = isVideo ? job.video : (isGif ? (job.gif || job.image) : job.image);

  if (job.error) {
    $("hero-result-view").innerHTML = `
      <div style="padding:2.5rem;text-align:center;color:var(--danger)">
        <div style="font-size:2.5rem;margin-bottom:.5rem">⚠️</div>
        <div style="font-size:1rem;font-weight:700">生成出错</div>
        <div class="hint warn" style="max-width:500px;margin:.6rem auto">${esc(job.error)}</div>
      </div>
    `;
    return;
  }

  if (!output) return;

  const fileUrl = `/outputs/${output.file}`;
  if (isVideo) {
    $("hero-result-view").innerHTML = `
      <video src="${fileUrl}" controls autoplay loop muted playsinline style="max-width:100%;max-height:600px;border-radius:8px;box-shadow:0 8px 30px rgba(0,0,0,0.5);display:block;margin:auto;"></video>
    `;
  } else {
    // 主展示台使用 800w WebP 缩略大图秒显（画质足够 600px 舞台清晰展示），下载与灯箱查看仍走原始无损 PNG
    const heroPreviewUrl = isGif ? fileUrl : `/api/thumb/${encodeURIComponent(output.file)}?w=800`;
    $("hero-result-view").innerHTML = `
      <img src="${heroPreviewUrl}" alt="生成产物" id="hero-img-el" decoding="async" title="点击查看大图原图" style="cursor:zoom-in" />
    `;
    const heroImg = $("hero-img-el");
    if (heroImg) {
      heroImg.onerror = () => {
        if (heroImg.src !== fileUrl) heroImg.src = fileUrl;
      };
      heroImg.onclick = () => {
        const idx = galleryData.findIndex(g => g.file === output.file);
        if (idx >= 0) openGalleryLightbox(idx);
      };
    }
  }

  $("hero-type-badge").textContent = isVideo ? "🎬 视频" : (isGif ? "🎞️ 动图" : "🎨 图片");
  $("hero-type-badge").className = `meta-pill ${isVideo ? "" : "highlight"}`;
  $("hero-dim-badge").textContent = output.width ? `${output.width} × ${output.height}` : (isVideo ? "768 × 512" : (isGif ? "480 × 480" : "HD"));
  const secs = output.seconds || job.seconds || (job.image && job.image.seconds) || (job.video && job.video.seconds);
  $("hero-time-badge").textContent = secs ? `耗时 ${secs}s` : "已就绪";
  $("hero-seed-badge").textContent = `种子: ${job.seed}`;

  $("hero-to-video-btn").style.display = isVideo ? "none" : "inline-flex";
  $("hero-to-i2i-btn").style.display = isVideo ? "none" : "inline-flex";
  $("hero-to-gif-btn").style.display = isVideo ? "inline-flex" : "none";

  const rawClean = !isFilename(job.prompt_raw) ? job.prompt_raw : (!isFilename(job.prompt_en) ? job.prompt_en : "");
  const enClean = !isFilename(job.prompt_en) ? job.prompt_en : (!isFilename(job.prompt_raw) ? job.prompt_raw : "");

  $("hero-prompt-box").innerHTML = `
    <div style="font-size:.72rem;color:var(--accent);margin-bottom:.2rem;font-weight:600">原始需求：${esc(rawClean || "（未记录）")}</div>
    <div style="font-size:.75rem;color:var(--fg)">模型提示词：${esc(enClean || "（未记录）")}</div>
  `;

  $("hero-download-btn").href = fileUrl;
  $("hero-download-btn").download = output.file;
}

// 视频导出为轻量循环 GIF 动图
async function exportVideoToGif(videoFile, btnElement) {
  if (!videoFile) return;
  const originalText = btnElement ? btnElement.textContent : "🎞️ 导出 GIF";
  if (btnElement) {
    btnElement.disabled = true;
    btnElement.textContent = "⏳ 导出中...";
  }
  try {
    const res = await api("/api/video/to-gif", { file: videoFile });
    if (res && res.gif) {
      showToast("🎉 GIF 动图导出成功！已同步收入产物画廊");
      await refreshGallery();
      loadGalleryItemToStage({
        file: res.gif,
        type: "gif",
        url: res.url,
        params: { width: 480, height: 480 },
        prompt_raw: currentHeroJob?.prompt_raw || "",
        prompt_en: currentHeroJob?.prompt_en || "",
        seed: currentHeroJob?.seed || 0,
      });
    } else {
      alert("GIF 导出失败：" + (res.error || "未知错误"));
    }
  } catch (err) {
    alert("GIF 导出失败：" + err.message);
  } finally {
    if (btnElement) {
      btnElement.disabled = false;
      btnElement.textContent = originalText;
    }
  }
}

$("hero-to-gif-btn").onclick = async () => {
  if (!currentHeroJob || !currentHeroJob.video || !currentHeroJob.video.file) return;
  await exportVideoToGif(currentHeroJob.video.file, $("hero-to-gif-btn"));
};

// 一键流转动作
$("hero-to-video-btn").onclick = () => {
  const imgTarget = currentHeroJob && (currentHeroJob.image || currentHeroJob.gif);
  if (!imgTarget) return;
  if (currentWorkshopTab !== "standard") $("tab-standard").click();
  document.querySelector('.mode-btn[data-mode="video"][data-ref="1"]').click();
  const item = { source: "ours", name: imgTarget.file, subfolder: "" };
  selectReference(item, null);
  const raw = currentHeroJob.prompt_raw && !isFilename(currentHeroJob.prompt_raw)
    ? currentHeroJob.prompt_raw
    : (!isFilename(currentHeroJob.prompt_en) ? currentHeroJob.prompt_en : "");
  if (raw) $("prompt").value = raw;
  if (currentHeroJob.prompt_en && !isFilename(currentHeroJob.prompt_en)) {
    $("prompt-en").value = currentHeroJob.prompt_en;
  }
  $("panel-standard").scrollTo({ top: 0, behavior: "smooth" });
  showToast("🎬 已切换至常规工坊「图生视频」并载入首帧参考图", "success");
};

$("hero-to-i2i-btn").onclick = () => {
  const imgTarget = currentHeroJob && (currentHeroJob.image || currentHeroJob.gif);
  if (!imgTarget) return;
  if (currentWorkshopTab !== "standard") $("tab-standard").click();
  document.querySelector('.mode-btn[data-mode="image"][data-ref="1"]').click();
  const item = { source: "ours", name: imgTarget.file, subfolder: "" };
  selectReference(item, null);
  const raw = currentHeroJob.prompt_raw && !isFilename(currentHeroJob.prompt_raw)
    ? currentHeroJob.prompt_raw
    : (!isFilename(currentHeroJob.prompt_en) ? currentHeroJob.prompt_en : "");
  if (raw) $("prompt").value = raw;
  if (currentHeroJob.prompt_en && !isFilename(currentHeroJob.prompt_en)) {
    $("prompt-en").value = currentHeroJob.prompt_en;
  }
  $("panel-standard").scrollTo({ top: 0, behavior: "smooth" });
  showToast("🖼️ 已切换至常规工坊「图生图」并载入参考图", "success");
};

function applyReuseFromJob(job) {
  if (!job) return;
  const p = job.params || {};
  const raw = job.prompt_raw && !isFilename(job.prompt_raw)
    ? job.prompt_raw
    : (!isFilename(job.prompt_en) ? job.prompt_en : "");
  const en = (job.prompt_en && !isFilename(job.prompt_en)) ? job.prompt_en : "";
  const s = (job.seed !== undefined && job.seed !== null && job.seed !== "—")
    ? job.seed
    : p.seed;

  if (job.style === "danbooru") {
    if (currentWorkshopTab !== "anime") $("tab-anime").click();
    if (raw) $("anime-prompt-zh").value = raw;
    if (en) $("anime-prompt-en").value = en;
    if (s !== undefined && s !== null) $("anime-seed").value = s;
    if (p.negative_prompt !== undefined) {
      $("anime-negative-prompt").value = p.negative_prompt;
      if ($("anime-nsfw-filter")) {
        const hasNsfwNeg = /\bnsfw\b/i.test(p.negative_prompt || "");
        $("anime-nsfw-filter").checked = hasNsfwNeg;
        try { localStorage.setItem("comfyweb_anime_nsfw_filter", hasNsfwNeg ? "1" : "0"); } catch (_) {}
      }
    }
    // 尝试从 prompt_en 中匹配并还原二次元角色卡片
    if (en && typeof ANIME_CHARACTERS !== "undefined" && Array.isArray(ANIME_CHARACTERS)) {
      const lowEn = en.toLowerCase();
      const matched = ANIME_CHARACTERS.find(c => {
        const firstTag = (c.tags || "").split(",")[0].trim().toLowerCase();
        if (!firstTag) return false;
        if (lowEn.includes(firstTag)) return true;
        const baseTag = firstTag.replace(/\s*\([^)]*\)$/, "").trim();
        return baseTag.length >= 4 && new RegExp(`\\b${baseTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lowEn);
      });
      if (matched && typeof selectAnimeCharacter === "function") {
        selectAnimeCharacter(matched);
      } else if ($("anime-btn-clear-char")) {
        $("anime-btn-clear-char").click();
      }
    }
    if (p.checkpoint && $("anime-checkpoint-select")) {
      $("anime-checkpoint-select").value = p.checkpoint;
      if (typeof updateAnimeCkptHint === "function") updateAnimeCkptHint();
    }
    if (p.lora_name !== undefined && $("anime-lora-select")) {
      $("anime-lora-select").value = p.lora_name || "";
    }
    if (p.steps !== undefined) $("anime-steps").value = p.steps;
    if (p.cfg !== undefined) $("anime-cfg").value = p.cfg;
    if (p.sampler && $("anime-sampler")) $("anime-sampler").value = p.sampler;
    if (p.scheduler && $("anime-scheduler")) $("anime-scheduler").value = p.scheduler;
    if (p.width && p.height) {
      const wh = `${p.width}x${p.height}`;
      document.querySelectorAll(".anime-ratio-btn").forEach(b => b.classList.toggle("active", b.dataset.wh === wh));
      if ($("anime-size-select")) $("anime-size-select").value = wh;
    }
    if ($("anime-toggle-upscale-1080p") && p.upscale_1080p !== undefined) {
      $("anime-toggle-upscale-1080p").checked = !!p.upscale_1080p;
    }
    $("panel-anime").scrollTo({ top: 0, behavior: "smooth" });
    showToast("🎲 已将参数、角色与提示词完整复用至「二次元角色工坊」", "success");
    return;
  }

  if (currentWorkshopTab !== "standard") $("tab-standard").click();
  const targetMode = job.mode === "video" ? "video" : "image";
  const hasRef = !!(job.ref || p.ref_width);
  const modeBtn = document.querySelector(`.mode-btn[data-mode="${targetMode}"][data-ref="${hasRef ? "1" : "0"}"]`);
  if (modeBtn) modeBtn.click();

  if (raw) $("prompt").value = raw;
  if (en) $("prompt-en").value = en;
  if (s !== undefined && s !== null) $("seed").value = s;
  if (job.style && $("prompt-style")) $("prompt-style").value = job.style;
  if (p.negative_prompt !== undefined) $("negative-prompt").value = p.negative_prompt;
  if (p.checkpoint && $("std-checkpoint-select")) {
    $("std-checkpoint-select").value = p.checkpoint;
    if (typeof updateStdCkptHint === "function") updateStdCkptHint(false);
  }
  if (p.cfg !== undefined) {
    $("cfg").value = p.cfg;
    if ($("cfg-val")) $("cfg-val").textContent = p.cfg;
  }
  if (p.steps !== undefined) {
    $("steps").value = p.steps;
    if ($("steps-val")) $("steps-val").textContent = p.steps;
  }
  if (p.denoise !== undefined) {
    $("denoise").value = p.denoise;
    if ($("denoise-val")) $("denoise-val").textContent = (+p.denoise).toFixed(2);
  }
  if (p.strength !== undefined) {
    $("strength").value = p.strength;
    if ($("strength-val")) $("strength-val").textContent = (+p.strength).toFixed(2);
  }
  if (p.length !== undefined) $("length").value = p.length;
  if ($("toggle-upscale-1080p") && p.upscale_1080p !== undefined) {
    $("toggle-upscale-1080p").checked = !!p.upscale_1080p;
  }
  if (p.width && p.height) {
    const wh = `${p.width}x${p.height}`;
    const rb = document.querySelector(`#p-image-size .ratio-btn[data-wh="${wh}"]`);
    if (rb) {
      document.querySelectorAll("#p-image-size .ratio-btn").forEach(b => b.classList.remove("active"));
      rb.classList.add("active");
      $("size").value = wh;
    }
  }
  updateEstimate();
  $("panel-standard").scrollTo({ top: 0, behavior: "smooth" });
  showToast("🎲 已将参数与提示词完整复用至「常规工坊」", "success");
}

$("hero-reuse-btn").onclick = () => applyReuseFromJob(currentHeroJob);

$("hero-del-btn").onclick = async () => {
  if (!currentHeroJob) return;
  const file = currentHeroJob.image?.file || currentHeroJob.video?.file;
  if (!file) return;
  if (!confirm(`确定要从磁盘彻底删除产物「${file}」吗？\n删除后无法恢复。`)) return;
  await deleteGalleryFile(file);
};

// ---------- 画廊与产物资产 ----------
let currentGalleryFilter = "all";
document.querySelectorAll("#dock-gallery-controls .filter-pill[data-filter]").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll("#dock-gallery-controls .filter-pill[data-filter]").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    currentGalleryFilter = btn.dataset.filter;
    renderGalleryItems();
  };
});
$("btn-refresh-gallery").onclick = () => refreshGallery();

function isLocalHostClient() {
  const h = window.location.hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

async function openLocalOutputsFolder(btnEl, fileName = "") {
  if ((btnEl && btnEl.disabled) || !isLocalHostClient()) {
    alert("该功能仅支持在部署本服务的电脑本机打开文件夹。\n当前为远程或网络映射访问，为了系统安全禁止触发打开本地文件夹。");
    return;
  }
  try {
    const res = await api("/api/gallery/open-folder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fileName ? { file: fileName } : {}),
    });
    if (!res.ok) {
      alert("打开文件夹失败: " + (res.error || "未知错误"));
    } else {
      showToast("📂 已打开本地输出目录", "success");
    }
  } catch (err) {
    alert("打开文件夹失败: " + err.message);
  }
}

$("btn-open-folder").onclick = () => openLocalOutputsFolder($("btn-open-folder"));
if ($("hero-open-folder-btn")) {
  $("hero-open-folder-btn").onclick = () => {
    const f = currentHeroJob ? (currentHeroJob.image?.file || currentHeroJob.video?.file || currentHeroJob.gif?.file || "") : "";
    openLocalOutputsFolder($("hero-open-folder-btn"), f);
  };
}

let galleryData = [];
async function refreshGallery() {
  if (!currentUser) return;
  const reqSeq = _authSessionSeq;
  const reqUser = currentUser.username;
  try {
    const ownerSel = $("admin-owner-filter");
    const ownerParam = (currentUser.role === "admin" && ownerSel && ownerSel.value)
      ? `&owner=${encodeURIComponent(ownerSel.value)}`
      : "";
    const data = await api(`/api/gallery?_t=${Date.now()}${ownerParam}`, { cache: "no-store" });
    if (reqSeq !== _authSessionSeq || !currentUser || currentUser.username !== reqUser) return;
    galleryData = data;
    renderGalleryItems();
  } catch (err) {
    if (reqSeq !== _authSessionSeq || !currentUser) return;
    $("gallery-grid").innerHTML = `<p class="hint">读取画廊失败: ${esc(err.message)}</p>`;
  }
}

function renderGalleryItems() {
  const filtered = galleryData.filter(item => {
    if (currentGalleryFilter === "image") return item.type === "image";
    if (currentGalleryFilter === "video") return item.type === "video";
    if (currentGalleryFilter === "gif") return item.type === "gif";
    return true;
  });

  if (!filtered.length) {
    $("gallery-grid").innerHTML = '<p class="hint">当前分类暂无产物</p>';
    return;
  }

  $("gallery-grid").innerHTML = filtered.map((it, idx) => {
    const isV = it.type === "video";
    const isG = it.type === "gif" || (it.file && it.file.toLowerCase().endsWith(".gif"));
    const badgeText = isV ? "视频" : (isG ? "动图" : "图片");
    const badgeClass = isG ? "badge badge-gif" : "badge";
    const media = isV
      ? `<div class="gallery-video-poster">
           <video data-src="${it.url}" muted loop playsinline preload="none"></video>
           <span class="gallery-play-icon">▶</span>
         </div><span class="${badgeClass}">${badgeText}</span>`
      : `<img src="${it.thumb_url || it.url}" alt="${esc(it.file)}" loading="lazy" decoding="async" /><span class="${badgeClass}">${badgeText}</span>`;
    const ownerTag = (currentUser && currentUser.role === "admin" && it.owner)
      ? `<span class="badge" style="top:6px;left:6px;right:auto;background:rgba(15,23,42,0.82);color:#93c5fd">👤 ${esc(it.owner)}</span>`
      : "";
    return `
      <div class="gallery-item" data-idx="${idx}" draggable="true" title="${esc(it.prompt_raw || it.prompt_en || it.file)}${it.seconds ? ` (耗时 ${it.seconds}s)` : ''}">
        ${media}
        ${ownerTag}
        <button class="gallery-del-btn" data-file="${esc(it.file)}" title="从磁盘彻底删除此产物">✕</button>
      </div>
    `;
  }).join("");

  document.querySelectorAll(".gallery-item").forEach(el => {
    const it = filtered[+el.dataset.idx];
    const vid = el.querySelector("video[data-src]");
    if (vid) {
      el.addEventListener("mouseenter", () => {
        if (!vid.src) {
          vid.src = vid.dataset.src;
          vid.preload = "metadata";
        }
        vid.play().catch(() => {});
      });
      el.addEventListener("mouseleave", () => {
        vid.pause();
      });
    }
    el.onclick = (e) => {
      if (e.target.closest(".gallery-del-btn")) return;
      openLightbox(+el.dataset.idx);
    };
    el.ondragstart = (e) => {
      e.dataTransfer.setData("application/json", JSON.stringify({ source: "ours", name: it.file, subfolder: "" }));
      e.dataTransfer.setData("text/plain", it.file);
    };
  });

  document.querySelectorAll(".gallery-del-btn").forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const file = btn.dataset.file;
      if (!confirm(`确定要从磁盘彻底删除产物「${file}」吗？\n删除后不可恢复。`)) return;
      await deleteGalleryFile(file);
    };
  });
}

async function deleteGalleryFile(file) {
  // 释放页面中所有正在缓冲/播放该文件的 video 元素，断开连接避免 Windows 占用
  document.querySelectorAll("video").forEach(v => {
    if (v.src && (v.src.endsWith(file) || v.src.includes(file))) {
      v.pause();
      v.removeAttribute("src");
      v.load();
    }
  });

  try {
    await api("/api/gallery/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file })
    });
    galleryData = galleryData.filter(x => x.file !== file);
    renderGalleryItems();
    try { localStorage.setItem("comfyweb_gallery_sync", String(Date.now())); } catch (_) {}

    if ($("gallery-lightbox-modal").classList.contains("open")) {
      const list = getFilteredGallery();
      if (!list.length) {
        closeLightbox();
      } else {
        if (currentLightboxIdx >= list.length) currentLightboxIdx = list.length - 1;
        renderLightboxItem();
      }
    }

    if (currentHeroJob) {
      const curFile = currentHeroJob.image?.file || currentHeroJob.video?.file || currentHeroJob.gif?.file;
      if (curFile === file) {
        currentHeroJob = null;
        $("hero-placeholder").style.display = "flex";
        $("hero-result-view").hidden = true;
        $("hero-info").hidden = true;
      }
    }
    if (useRef) {
      loadPresets("ours");
    }
  } catch (err) {
    alert("删除失败: " + err.message);
  }
}

function loadGalleryItemToStage(item) {
  const isVideo = item.type === "video";
  const isGif = item.type === "gif" || (item.file && item.file.toLowerCase().endsWith(".gif"));
  const secs = item.seconds || (item.image && item.image.seconds) || (item.video && item.video.seconds) || 0;
  const fakeJob = {
    mode: isVideo ? "video" : (isGif ? "gif" : "image"),
    seed: (item.seed !== undefined && item.seed !== null && item.seed !== 0) ? item.seed : (item.params?.seed || "—"),
    prompt_raw: item.prompt_raw || item.prompt_en || "",
    prompt_en: item.prompt_en || "",
    style: item.style || "photorealistic",
    params: item.params || {},
    logs: [`从画廊载入产物 ${item.file}`],
    seconds: secs,
    image: (!isVideo && !isGif) ? { file: item.file, seconds: secs, width: item.width, height: item.height } : null,
    video: isVideo ? { file: item.file, seconds: secs, width: item.width, height: item.height } : null,
    gif: isGif ? { file: item.file, seconds: secs, width: item.width, height: item.height } : null,
  };
  renderHeroStage(fakeJob);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------- 画廊全屏大图灯箱 (Lightbox) 驱动逻辑 ----------
let currentLightboxIdx = -1;
let isLightboxZoomed = false;

function getFilteredGallery() {
  return galleryData.filter(item => {
    if (currentGalleryFilter === "image") return item.type === "image";
    if (currentGalleryFilter === "video") return item.type === "video";
    if (currentGalleryFilter === "gif") return item.type === "gif";
    return true;
  });
}

function getCurrentLightboxItem() {
  const list = getFilteredGallery();
  if (currentLightboxIdx < 0 || currentLightboxIdx >= list.length) return null;
  return list[currentLightboxIdx];
}

function openLightbox(idx) {
  const list = getFilteredGallery();
  if (!list.length) return;
  currentLightboxIdx = Math.max(0, Math.min(idx, list.length - 1));
  setLightboxZoom(false);
  $("gallery-lightbox-modal").classList.add("open");
  document.body.style.overflow = "hidden";
  renderLightboxItem();
}

function closeLightbox() {
  $("gallery-lightbox-modal").classList.remove("open");
  document.body.style.overflow = "";
  setLightboxZoom(false);
  const vid = $("lightbox-media-wrap").querySelector("video");
  if (vid) vid.pause();
}

function setLightboxZoom(zoomed) {
  isLightboxZoomed = zoomed;
  const wrap = $("lightbox-media-wrap");
  const btn = $("lightbox-btn-zoom");
  if (isLightboxZoomed) {
    wrap.classList.add("zoomed");
    btn.textContent = "🔍 适应屏幕";
    btn.classList.add("active");
  } else {
    wrap.classList.remove("zoomed");
    btn.textContent = "🔍 1:1 细节";
    btn.classList.remove("active");
    wrap.scrollTop = 0;
    wrap.scrollLeft = 0;
  }
}

function navigateLightbox(dir) {
  const list = getFilteredGallery();
  if (!list.length) return;
  currentLightboxIdx = (currentLightboxIdx + dir + list.length) % list.length;
  setLightboxZoom(false);
  renderLightboxItem();
}

function renderLightboxItem() {
  const list = getFilteredGallery();
  const item = getCurrentLightboxItem();
  if (!item) {
    closeLightbox();
    return;
  }

  $("lightbox-counter").textContent = `${currentLightboxIdx + 1} / ${list.length}`;

  const isVideo = item.type === "video";
  const isGif = item.type === "gif" || (item.file && item.file.toLowerCase().endsWith(".gif"));
  const fileUrl = item.url || `/outputs/${item.file}`;

  $("lightbox-badge-type").textContent = isVideo ? "🎬 视频" : (isGif ? "🎞️ 动图" : "🎨 图片");
  $("lightbox-badge-type").className = `meta-pill ${isVideo ? "" : "highlight"}`;

  const w = item.width || item.params?.width || (item.image && item.image.width) || (item.video && item.video.width);
  const h = item.height || item.params?.height || (item.image && item.image.height) || (item.video && item.video.height);
  $("lightbox-badge-dim").textContent = (w && h) ? `${w} × ${h}` : (item.size ? `${(item.size / 1024 / 1024).toFixed(1)} MB` : "HD");

  const secs = item.seconds ?? (item.image && item.image.seconds) ?? (item.video && item.video.seconds);
  if (secs !== undefined && secs !== null && secs !== "" && Number(secs) > 0) {
    $("lightbox-badge-time").textContent = `耗时 ${secs}s`;
    $("lightbox-badge-time").style.display = "inline-flex";
  } else {
    $("lightbox-badge-time").style.display = "none";
  }

  const seed = (item.seed !== undefined && item.seed !== null && item.seed !== 0) ? item.seed : (item.params?.seed || "—");
  $("lightbox-badge-seed").textContent = `种子: ${seed}`;

  if (isVideo) {
    $("lightbox-btn-zoom").style.display = "none";
    $("lightbox-btn-to-i2i").style.display = "none";
    $("lightbox-btn-to-video").style.display = "none";
    $("lightbox-btn-to-gif").style.display = "inline-flex";
    $("lightbox-media-wrap").innerHTML = `
      <video src="${fileUrl}" controls autoplay loop playsinline></video>
    `;
  } else {
    const thumbUrl = (!isGif && item.thumb_url) ? item.thumb_url : fileUrl;
    $("lightbox-btn-zoom").style.display = "inline-flex";
    $("lightbox-btn-to-i2i").style.display = "inline-flex";
    $("lightbox-btn-to-video").style.display = "inline-flex";
    $("lightbox-btn-to-gif").style.display = "none";
    $("lightbox-media-wrap").innerHTML = `
      <img src="${thumbUrl}" alt="${esc(item.file)}" id="lightbox-img-el" class="can-zoom" />
    `;
    const imgEl = $("lightbox-img-el");
    if (imgEl) {
      imgEl.onclick = () => {
        setLightboxZoom(!isLightboxZoomed);
      };
      if (thumbUrl !== fileUrl) {
        const expectedIdx = currentLightboxIdx;
        const hi = new Image();
        hi.onload = () => {
          if (currentLightboxIdx === expectedIdx && $("lightbox-img-el") === imgEl) {
            imgEl.src = fileUrl;
          }
        };
        hi.src = fileUrl;
      }
    }
  }

  const rawClean = !isFilename(item.prompt_raw) ? item.prompt_raw : (!isFilename(item.prompt_en) ? item.prompt_en : "");
  const enClean = !isFilename(item.prompt_en) ? item.prompt_en : (!isFilename(item.prompt_raw) ? item.prompt_raw : "");
  $("lightbox-prompt-box").innerHTML = `
    <div style="font-size:.72rem;color:var(--accent);margin-bottom:.2rem">【原始需求】: ${esc(rawClean || "（画廊产物未记录原始中文）")}</div>
    <div style="font-size:.75rem;color:#e2e8f0">【模型提示词】: ${esc(enClean || "（画廊产物未记录英文提示词）")}</div>
  `;

  $("lightbox-btn-download").href = fileUrl;
  $("lightbox-btn-download").download = item.file;
}

// 导航按钮
$("lightbox-btn-prev").onclick = (e) => { e.stopPropagation(); navigateLightbox(-1); };
$("lightbox-btn-next").onclick = (e) => { e.stopPropagation(); navigateLightbox(1); };
$("lightbox-btn-close").onclick = (e) => { e.stopPropagation(); closeLightbox(); };
$("lightbox-btn-zoom").onclick = (e) => { e.stopPropagation(); setLightboxZoom(!isLightboxZoomed); };

// 点击遮罩空白区域关闭
$("gallery-lightbox-modal").onclick = (e) => {
  if (e.target === $("gallery-lightbox-modal") || e.target === $("lightbox-media-wrap")) {
    if (isLightboxZoomed) {
      setLightboxZoom(false);
    } else {
      closeLightbox();
    }
  }
};

// 鼠标滚轮上下滚动切换图片 (在 1:1 放大状态下则允许正常滚动查看局部)
let lightboxWheelTimer = null;
$("gallery-lightbox-modal").addEventListener("wheel", (e) => {
  if (isLightboxZoomed) {
    return;
  }
  e.preventDefault();
  if (lightboxWheelTimer) return;
  if (Math.abs(e.deltaY) < 12) return;

  lightboxWheelTimer = setTimeout(() => { lightboxWheelTimer = null; }, 180);
  if (e.deltaY > 0) {
    navigateLightbox(1); // 滚轮向下滚动 -> 下一张
  } else {
    navigateLightbox(-1); // 滚轮向上滚动 -> 上一张
  }
}, { passive: false });

// 触摸滑动手势支持 (移动端/触摸板)
let touchStartY = 0;
let touchStartX = 0;
$("gallery-lightbox-modal").addEventListener("touchstart", (e) => {
  if (e.touches.length === 1) {
    touchStartY = e.touches[0].clientY;
    touchStartX = e.touches[0].clientX;
  }
}, { passive: true });

$("gallery-lightbox-modal").addEventListener("touchend", (e) => {
  if (isLightboxZoomed) return;
  if (e.changedTouches.length === 1) {
    const diffY = e.changedTouches[0].clientY - touchStartY;
    const diffX = e.changedTouches[0].clientX - touchStartX;
    if (Math.abs(diffY) > 50 && Math.abs(diffY) > Math.abs(diffX)) {
      if (diffY < 0) navigateLightbox(1);
      else navigateLightbox(-1);
    } else if (Math.abs(diffX) > 50 && Math.abs(diffX) > Math.abs(diffY)) {
      if (diffX < 0) navigateLightbox(1);
      else navigateLightbox(-1);
    }
  }
}, { passive: true });

// 快捷键支持
document.addEventListener("keydown", (e) => {
  const modal = $("gallery-lightbox-modal");
  if (!modal || !modal.classList.contains("open")) return;

  if (e.key === "Escape") {
    e.preventDefault();
    if (isLightboxZoomed) {
      setLightboxZoom(false);
    } else {
      closeLightbox();
    }
  } else if (e.key === "ArrowDown" || e.key === "ArrowRight" || e.key === "PageDown" || (e.key === " " && !isLightboxZoomed)) {
    e.preventDefault();
    navigateLightbox(1);
  } else if (e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "PageUp") {
    e.preventDefault();
    navigateLightbox(-1);
  }
});

// 灯箱动作栏绑定
$("lightbox-btn-copy-prompt").onclick = async () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  const text = item.prompt_raw || item.prompt_en || "";
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const btn = $("lightbox-btn-copy-prompt");
    const old = btn.textContent;
    btn.textContent = "✅ 已复制提示词";
    setTimeout(() => { btn.textContent = old; }, 1500);
  } catch (err) {
    prompt("按 Ctrl+C 复制提示词:", text);
  }
};

$("lightbox-btn-reuse").onclick = () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  loadGalleryItemToStage(item);
  $("hero-reuse-btn").click();
  closeLightbox();
};

$("lightbox-btn-to-i2i").onclick = () => {
  const item = getCurrentLightboxItem();
  if (!item || item.type === "video") return;
  loadGalleryItemToStage(item);
  $("hero-to-i2i-btn").click();
  closeLightbox();
};

$("lightbox-btn-to-video").onclick = () => {
  const item = getCurrentLightboxItem();
  if (!item || item.type === "video") return;
  loadGalleryItemToStage(item);
  $("hero-to-video-btn").click();
  closeLightbox();
};

$("lightbox-btn-to-gif").onclick = async () => {
  const item = getCurrentLightboxItem();
  if (!item || item.type !== "video") return;
  await exportVideoToGif(item.file, $("lightbox-btn-to-gif"));
  closeLightbox();
};

$("lightbox-btn-to-stage").onclick = () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  loadGalleryItemToStage(item);
  closeLightbox();
};

$("lightbox-btn-del").onclick = async () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  if (!confirm(`确定要从磁盘彻底删除产物「${item.file}」吗？\n删除后不可恢复。`)) return;
  await deleteGalleryFile(item.file);
};

// 底部一体化工作区坞切换 (产物画廊 / 执行日志 / 高度调节)
function switchBottomDockTab(tab) {
  const isGal = tab === "gallery";
  $("dock-tab-gallery").classList.toggle("active", isGal);
  $("dock-tab-logs").classList.toggle("active", !isGal);
  $("dock-body-gallery").hidden = !isGal;
  $("dock-body-logs").hidden = isGal;
  $("dock-gallery-controls").style.display = isGal ? "flex" : "none";
  const dock = $("workbench-bottom-dock");
  if (dock.classList.contains("collapsed")) {
    dock.classList.remove("collapsed");
    $("dock-toggle-size").textContent = "⤢ 展开";
  }
}

$("dock-tab-gallery").onclick = () => switchBottomDockTab("gallery");
$("dock-tab-logs").onclick = () => switchBottomDockTab("logs");

$("dock-toggle-size").onclick = () => {
  const dock = $("workbench-bottom-dock");
  const btn = $("dock-toggle-size");
  if (dock.classList.contains("expanded")) {
    dock.classList.remove("expanded");
    btn.textContent = "⤢ 展开";
  } else if (dock.classList.contains("collapsed")) {
    dock.classList.remove("collapsed");
    btn.textContent = "⤢ 展开";
  } else {
    dock.classList.add("expanded");
    btn.textContent = "⤡ 还原";
  }
};

// ---------- 系统设置模态框 ----------
async function checkSystemStatus() {
  try {
    const st = await api("/api/status");
    const llm = st.llm || {};
    if (llm.ready) {
      $("llm-dot").className = "status-dot green";
      $("llm-text").textContent = "LLM 就绪";
      $("llm-status-pill").title = `LLM 已就绪 (${llm.model || "Active"}) · 点击配置`;
    } else if (llm.enabled && !llm.has_key) {
      $("llm-dot").className = "status-dot red";
      $("llm-text").textContent = "LLM 待配置";
      $("llm-status-pill").title = "LLM 待填 Key · 点击配置";
    } else {
      $("llm-dot").className = "status-dot red";
      $("llm-text").textContent = "LLM 未就绪";
      $("llm-status-pill").title = "LLM 未启用或未就绪 · 点击配置";
    }

    // 本地文件夹打开权限控制 (仅本机管理员访问时显示，公网/FRP 域名访问直接隐藏)
    const isLocal = (st && st.is_local !== undefined) ? st.is_local : isLocalHostClient();
    const isAdminUser = Boolean(currentUser && currentUser.role === "admin");
    [$("btn-open-folder"), $("hero-open-folder-btn")].forEach(btn => {
      if (!btn) return;
      btn.hidden = !(isAdminUser && isLocal);
      btn.disabled = !isLocal;
      btn.style.opacity = "1";
      btn.style.cursor = "pointer";
      btn.title = "在本地文件管理器中打开 outputs 文件夹";
    });

    fillSettingsForm(llm);
  } catch (err) {
    $("comfy-dot").className = "status-dot red";
    $("comfy-text").textContent = "后端未连接";
  }
}

let fetchedModels = [];
let modelHealthMap = {};
let batchTesting = false;
let batchTestAborted = false;

function renderModelDropdown() {
  const sel = $("llm-model-select");
  const cur = $("llm-model").value.trim();
  const list = [...fetchedModels];
  if (cur && !list.includes(cur)) list.unshift(cur);

  if (!list.length) {
    sel.innerHTML = '<option value="">-- 点击「获取模型列表」加载，或在下方直接输入 --</option>';
    return;
  }

  sel.innerHTML = '<option value="">-- 选择模型快速切换 --</option>' + list.map(m => {
    const st = modelHealthMap[m];
    let suffix = "";
    if (st) {
      suffix = st.ok ? ` ✅ (${st.latency_ms}ms)` : " ❌ (不可用)";
    }
    return `<option value="${esc(m)}">${esc(m + suffix)}</option>`;
  }).join("");
  if (cur && list.includes(cur)) {
    sel.value = cur;
  }
}

function fillSettingsForm(llm) {
  $("llm-enabled").checked = !!llm.enabled;
  $("llm-base").value = llm.base_url || "";
  $("llm-model").value = llm.model || "";
  $("llm-key").value = "";
  $("llm-key").placeholder = llm.has_key ? `已保存 (${llm.api_key_masked})，留空表示不改` : "粘贴你的 API Key";
  renderModelDropdown();
}

async function fetchModelsList(silent = false) {
  const btn = $("btn-fetch-models");
  btn.disabled = true;
  btn.textContent = "获取中…";
  try {
    const res = await api("/api/settings/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        base_url: $("llm-base").value.trim(),
        api_key: $("llm-key").value.trim()
      })
    });
    if (res.ok && res.models && res.models.length) {
      fetchedModels = res.models;
      renderModelDropdown();
      if (!silent) {
        $("llm-test-result").textContent = `✅ 已获取 ${res.models.length} 个模型，可在上方下拉框直接切换。`;
        $("llm-test-result").className = "hint ok";
      }
      return res.models;
    } else {
      if (!silent) {
        $("llm-test-result").textContent = "❌ 获取模型失败：" + (res.error || "未返回模型列表，请确认 Base URL 与 Key");
        $("llm-test-result").className = "hint warn";
      }
      return [];
    }
  } catch (err) {
    if (!silent) {
      $("llm-test-result").textContent = "❌ 请求出错：" + err.message;
      $("llm-test-result").className = "hint warn";
    }
    return [];
  } finally {
    btn.disabled = false;
    btn.textContent = "🔄 获取模型列表";
  }
}

function openSettingsModal() {
  $("settings-modal").classList.add("open");
  if (!fetchedModels.length && $("llm-base").value.trim()) {
    fetchModelsList(true);
  }
}

// 设置模态框交互
$("open-settings-btn").onclick = openSettingsModal;
$("llm-status-pill").onclick = openSettingsModal;
$("close-settings-btn").onclick = () => $("settings-modal").classList.remove("open");
$("settings-modal").onclick = e => { if (e.target === $("settings-modal")) $("settings-modal").classList.remove("open"); };

$("llm-model-select").onchange = () => {
  const v = $("llm-model-select").value;
  if (v) $("llm-model").value = v;
};

$("llm-model").oninput = () => {
  const v = $("llm-model").value.trim();
  const sel = $("llm-model-select");
  if ([...sel.options].some(o => o.value === v)) {
    sel.value = v;
  } else {
    sel.value = "";
  }
};

$("provider-select").onchange = () => {
  const opt = $("provider-select").selectedOptions[0];
  if (!opt || !opt.dataset.base) return;
  $("llm-base").value = opt.dataset.base;
  $("llm-model").value = opt.dataset.model;
  fetchedModels = [];
  modelHealthMap = {};
  renderModelDropdown();
};

// 获取可用模型列表
$("btn-fetch-models").onclick = () => fetchModelsList(false);

function renderBatchResults(results, total, doneCount) {
  const box = $("llm-batch-box");
  const list = $("llm-batch-list");
  const summary = $("llm-batch-summary");
  box.hidden = false;

  const okCount = results.filter(r => r.ok).length;
  const failCount = results.length - okCount;
  const curModel = $("llm-model").value.trim();
  summary.innerHTML = doneCount < total
    ? `⏳ 正在测活 (${doneCount}/${total}) · 可用 <b style="color:#34d399">${okCount}</b> · 失败 <b style="color:#f87171">${failCount}</b>`
    : `✅ 测活完成 (${total}/${total}) · 可用 <b style="color:#34d399">${okCount}</b> · 不可用 <b style="color:#f87171">${failCount}</b>`;

  // 可用模型排在前面，按延迟升序
  const sorted = [...results].sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    return (a.latency_ms || 99999) - (b.latency_ms || 99999);
  });

  list.innerHTML = sorted.map(r => {
    const isAct = r.model === curModel ? " active" : "";
    const statusHtml = r.ok
      ? `<span class="batch-item-status ok">✅ 可用 · ${r.latency_ms}ms</span>`
      : `<span class="batch-item-status fail" title="${esc(r.error)}">❌ ${esc(r.error || "不可用")}</span>`;
    return `<div class="batch-item${isAct}" data-model="${esc(r.model)}" title="点击切换到 ${esc(r.model)}">
      <span class="batch-item-name">${esc(r.model)}</span>
      ${statusHtml}
    </div>`;
  }).join("");

  list.querySelectorAll(".batch-item").forEach(el => {
    el.onclick = () => {
      const m = el.dataset.model;
      $("llm-model").value = m;
      renderModelDropdown();
      renderBatchResults(results, total, doneCount);
      $("llm-test-result").textContent = `已切换选中模型：${m}（记得点击「保存配置」生效）`;
      $("llm-test-result").className = "hint ok";
    };
  });
}

// 批量测活
$("btn-batch-test-models").onclick = async () => {
  const btn = $("btn-batch-test-models");
  if (batchTesting) {
    batchTestAborted = true;
    btn.textContent = "停止中…";
    btn.disabled = true;
    return;
  }

  let models = [...fetchedModels];
  if (!models.length) {
    models = await fetchModelsList(true);
  }
  if (!models.length) {
    $("llm-test-result").textContent = "❌ 无法批量测活：请先填写有效 Base URL 与 API Key，或先获取模型列表。";
    $("llm-test-result").className = "hint warn";
    return;
  }

  batchTesting = true;
  batchTestAborted = false;
  btn.textContent = "⏹ 停止测活";
  modelHealthMap = {};
  const allResults = [];
  const chunkSize = 6;

  try {
    for (let i = 0; i < models.length; i += chunkSize) {
      if (batchTestAborted) break;
      const chunk = models.slice(i, i + chunkSize);
      renderBatchResults(allResults, models.length, i);
      const res = await api("/api/settings/models/test_batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          base_url: $("llm-base").value.trim(),
          api_key: $("llm-key").value.trim(),
          models: chunk
        })
      });
      if (!res.ok) {
        $("llm-test-result").textContent = "❌ 批量测活出错：" + (res.error || "未知错误");
        $("llm-test-result").className = "hint warn";
        break;
      }
      for (const item of (res.results || [])) {
        modelHealthMap[item.model] = item;
        allResults.push(item);
      }
      renderModelDropdown();
      renderBatchResults(allResults, models.length, Math.min(models.length, i + chunk.length));
    }
  } catch (err) {
    $("llm-test-result").textContent = "❌ 批量测活请求失败：" + err.message;
    $("llm-test-result").className = "hint warn";
  } finally {
    batchTesting = false;
    batchTestAborted = false;
    btn.disabled = false;
    btn.textContent = "🧪 批量测活";
  }
};

// 保存设置
$("btn-save-settings").onclick = async () => {
  const body = {
    enabled: $("llm-enabled").checked,
    base_url: $("llm-base").value.trim(),
    model: $("llm-model").value.trim(),
    api_key: $("llm-key").value.trim(),
  };
  try {
    const l = await api("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    fillSettingsForm(l);
    checkSystemStatus();
    $("llm-test-result").textContent = "✅ 配置已成功保存至本机 config.json！";
    $("llm-test-result").className = "hint ok";
  } catch (err) {
    alert("保存失败: " + err.message);
  }
};

// 清除 Key
$("btn-clear-key").onclick = async () => {
  if (!confirm("确定清除已保存的 API Key 吗？")) return;
  try {
    const l = await api("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear_key: true, api_key: "" })
    });
    fillSettingsForm(l);
    checkSystemStatus();
    $("llm-test-result").textContent = "已清除 Key。";
  } catch (err) {
    alert("清除失败: " + err.message);
  }
};

// 测试设置连接
$("btn-test-settings").onclick = async () => {
  const btn = $("btn-test-settings");
  btn.disabled = true;
  btn.textContent = "测试中…";
  $("llm-test-result").textContent = "";

  try {
    const res = await api("/api/settings/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: $("prompt").value.trim() || "一只坐在雪地里的红色狐狸",
        style: $("prompt-style").value,
        base_url: $("llm-base").value.trim(),
        model: $("llm-model").value.trim(),
        api_key: $("llm-key").value.trim()
      })
    });

    if (res.ok && res.used) {
      $("llm-test-result").textContent = `🎉 测试成功！英文改写：${res.out}`;
      $("llm-test-result").className = "hint ok";
    } else {
      $("llm-test-result").textContent = `❌ 测试未通过：${res.error || "未返回结果"}`;
      $("llm-test-result").className = "hint warn";
    }
  } catch (err) {
    $("llm-test-result").textContent = "请求失败: " + err.message;
    $("llm-test-result").className = "hint warn";
  } finally {
    btn.disabled = false;
    btn.textContent = "⚡ 测试连接";
  }
};

// ==================== 二次元角色工坊 (Danbooru & LoRA Studio) ====================
let currentWorkshopTab = "standard";
let animeCharSubmode = "danbooru";
let selectedAnimeChar = null;
let selectedAnimeStyle = null;

// 1. Danbooru 人气角色库
const ANIME_CHARACTERS = [
  // 崩坏：星穹铁道
  {
    id: "firefly",
    name: "流萤 (Firefly)",
    franchise: "崩坏：星穹铁道",
    avatar: "萤",
    color: "#10b981",
    tags: "firefly (honkai: star rail), black hairband, hair ornament, gradient hair, green eyes, long hair, white dress",
    body_tags: "firefly (honkai: star rail), black hairband, hair ornament, gradient hair, green eyes, long hair",
    neg_outfit: "white dress",
    desc: "格拉默铁骑 / 萨姆操纵者",
  },
  {
    id: "acheron",
    name: "黄泉 (Acheron)",
    franchise: "崩坏：星穹铁道",
    avatar: "泉",
    color: "#a855f7",
    tags: "acheron (honkai: star rail), purple hair, red eyes, ponytail, katana, single earring, tattoo",
    body_tags: "acheron (honkai: star rail), purple hair, red eyes, ponytail, single earring",
    desc: "巡海游侠 / 自灭者",
  },
  {
    id: "march7th",
    name: "三月七 (March 7th)",
    franchise: "崩坏：星穹铁道",
    avatar: "三",
    color: "#f472b6",
    tags: "march 7th (honkai: star rail), short hair, pink hair, blue eyes, camera, hairclip, choker",
    body_tags: "march 7th (honkai: star rail), short hair, pink hair, blue eyes, hairclip",
    desc: "星穹列车活力少女",
  },
  {
    id: "kafka",
    name: "卡芙卡 (Kafka)",
    franchise: "崩坏：星穹铁道",
    avatar: "卡",
    color: "#d946ef",
    tags: "kafka (honkai: star rail), purple hair, sunglasses on head, red eyes, ponytail, coat",
    body_tags: "kafka (honkai: star rail), purple hair, red eyes, ponytail",
    neg_outfit: "coat",
    desc: "星核猎手核心",
  },
  {
    id: "sparkle",
    name: "花火 (Sparkle)",
    franchise: "崩坏：星穹铁道",
    avatar: "火",
    color: "#ef4444",
    tags: "sparkle (honkai: star rail), twintails, black hair, red eyes, fox mask on head, hair ornament",
    body_tags: "sparkle (honkai: star rail), twintails, black hair, red eyes",
    desc: "假面愚者 / 欢愉信徒",
  },
  {
    id: "robin",
    name: "知更鸟 (Robin)",
    franchise: "崩坏：星穹铁道",
    avatar: "鸟",
    color: "#60a5fa",
    tags: "robin (honkai: star rail), white hair, halo, wing hair ornament, blue eyes, dress",
    body_tags: "robin (honkai: star rail), white hair, halo, wing hair ornament, blue eyes",
    neg_outfit: "white dress, dress, feather",
    desc: "匹诺康尼天籁巨星",
  },
  {
    id: "silverwolf",
    name: "银狼 (Silver Wolf)",
    franchise: "崩坏：星穹铁道",
    avatar: "狼",
    color: "#6366f1",
    tags: "silver wolf (honkai: star rail), grey hair, drill hair, side ponytail, sunglasses on head, jacket, shorts",
    body_tags: "silver wolf (honkai: star rail), grey hair, drill hair, side ponytail, grey eyes",
    desc: "星核猎手 / 超级骇客",
  },
  {
    id: "blackswan",
    name: "黑天鹅 (Black Swan)",
    franchise: "崩坏：星穹铁道",
    avatar: "鹅",
    color: "#8b5cf6",
    tags: "black swan (honkai: star rail), purple hair, veil, tarot, purple eyes, black dress, bare shoulders",
    body_tags: "black swan (honkai: star rail), purple hair, long hair, purple eyes",
    desc: "流光忆庭忆者",
  },
  {
    id: "feixiao",
    name: "飞霄 (Feixiao)",
    franchise: "崩坏：星穹铁道",
    avatar: "霄",
    color: "#14b8a6",
    tags: "feixiao (honkai: star rail), fox ears, white hair, ponytail, green eyes, military uniform, coat",
    body_tags: "feixiao (honkai: star rail), fox ears, white hair, ponytail, green eyes",
    desc: "仙舟曜青天击将军",
  },

  // 原神
  {
    id: "raiden",
    name: "雷电将军 (Raiden Shogun)",
    franchise: "原神",
    avatar: "雷",
    color: "#9333ea",
    tags: "raiden shogun (genshin impact), purple hair, braid, purple eyes, hairpin, kimono, single glove",
    body_tags: "raiden shogun (genshin impact), purple hair, braid, purple eyes, hairpin",
    neg_outfit: "kimono",
    desc: "稻妻鸣神 / 永恒之神",
  },
  {
    id: "furina",
    name: "芙宁娜 (Furina)",
    franchise: "原神",
    avatar: "芙",
    color: "#0284c7",
    tags: "furina (genshin impact), top hat, white hair, ahoge, blue vest, multicolored hair, mismatched eyes",
    body_tags: "furina (genshin impact), white hair, ahoge, multicolored hair, mismatched eyes",
    neg_outfit: "top hat, blue vest",
    desc: "枫丹大明星 / 水神眷属",
  },
  {
    id: "nahida",
    name: "纳西妲 (Nahida)",
    franchise: "原神",
    avatar: "草",
    color: "#22c55e",
    tags: "nahida (genshin impact), white hair, side ponytail, pointed ears, green eyes, clover pupils, dress",
    body_tags: "nahida (genshin impact), white hair, side ponytail, pointed ears, green eyes, clover pupils",
    neg_outfit: "white dress, cape, green cape",
    desc: "须弥小吉祥草王",
  },
  {
    id: "shenhe",
    name: "申鹤 (Shenhe)",
    franchise: "原神",
    avatar: "鹤",
    color: "#94a3b8",
    tags: "shenhe (genshin impact), white hair, braid, blue eyes, hair ornament, bodysuit, red ropes",
    body_tags: "shenhe (genshin impact), white hair, braid, blue eyes, hair ornament",
    neg_outfit: "bodysuit, red ropes",
    desc: "留云借风真君弟子",
  },
  {
    id: "hutao",
    name: "胡桃 (Hu Tao)",
    franchise: "原神",
    avatar: "桃",
    color: "#f97316",
    tags: "hu tao (genshin impact), porkpie hat, twin tails, brown hair, red eyes, flower pupils, coat",
    body_tags: "hu tao (genshin impact), twin tails, brown hair, red eyes, flower pupils",
    neg_outfit: "porkpie hat, coat",
    desc: "往生堂第七十七代堂主",
  },
  {
    id: "yaemiko",
    name: "八重神子 (Yae Miko)",
    franchise: "原神",
    avatar: "巫",
    color: "#e11d48",
    tags: "yae miko (genshin impact), fox ears, pink hair, purple eyes, miko attire, earrings",
    body_tags: "yae miko (genshin impact), fox ears, pink hair, purple eyes, earrings",
    neg_outfit: "miko attire",
    desc: "鸣神大社宫司",
  },
  {
    id: "ganyu",
    name: "甘雨 (Ganyu)",
    franchise: "原神",
    avatar: "甘",
    color: "#38bdf8",
    tags: "ganyu (genshin impact), blue hair, horns, purple eyes, ahoge, bell, bodysuit",
    body_tags: "ganyu (genshin impact), blue hair, horns, purple eyes, ahoge",
    desc: "璃月七星秘书 / 循循守月",
  },
  {
    id: "keqing",
    name: "刻晴 (Keqing)",
    franchise: "原神",
    avatar: "晴",
    color: "#a855f7",
    tags: "keqing (genshin impact), purple hair, twin drills, cat ear hair, purple eyes, dress, black pantyhose",
    body_tags: "keqing (genshin impact), purple hair, twin drills, cat ear hair, purple eyes",
    desc: "璃月七星 / 玉衡星",
  },
  {
    id: "ayaka",
    name: "神里绫华 (Ayaka)",
    franchise: "原神",
    avatar: "绫",
    color: "#60a5fa",
    tags: "kamisato ayaka, grey-blue hair, ponytail, hime cut, blue eyes, mole under eye, armor, skirt",
    body_tags: "kamisato ayaka, grey-blue hair, ponytail, hime cut, blue eyes, mole under eye",
    desc: "社奉行神里家大小姐",
  },
  {
    id: "mavuika",
    name: "玛薇卡 (Mavuika)",
    franchise: "原神",
    avatar: "火",
    color: "#ea580c",
    tags: "mavuika (genshin impact), red hair, fiery hair, sunglasses, bodysuit, leather jacket",
    body_tags: "mavuika (genshin impact), red hair, long hair, yellow eyes",
    desc: "纳塔火神 / 圣火传承者",
  },

  // 绝区零
  {
    id: "ellen",
    name: "艾莲·乔 (Ellen Joe)",
    franchise: "绝区零",
    avatar: "鲨",
    color: "#e11d48",
    tags: "ellen joe (zenless zone zero), shark tail, shark fin, maid, maid apron, black hair, red eyes, lollipop",
    body_tags: "ellen joe (zenless zone zero), shark tail, shark fin, black hair, red eyes",
    neg_outfit: "maid, maid apron",
    desc: "维多利亚家政 / 鲨鱼女仆",
  },
  {
    id: "zhuyuan",
    name: "朱鸢 (Zhu Yuan)",
    franchise: "绝区零",
    avatar: "鸢",
    color: "#3b82f6",
    tags: "zhu yuan (zenless zone zero), blue hair, ponytail, police uniform, brown eyes, gloves",
    body_tags: "zhu yuan (zenless zone zero), blue hair, ponytail, brown eyes",
    neg_outfit: "police uniform",
    desc: "刑侦特勤组队长",
  },
  {
    id: "janedoe",
    name: "简·杜 (Jane Doe)",
    franchise: "绝区零",
    avatar: "鼠",
    color: "#eab308",
    tags: "jane doe (zenless zone zero), rat ears, rat tail, grey hair, side ponytail, choker, red eyes",
    desc: "犯罪资源顾问",
  },
  {
    id: "miyabi",
    name: "星见雅 (Miyabi)",
    franchise: "绝区零",
    avatar: "雅",
    color: "#0ea5e9",
    tags: "hoshimi miyabi, fox ears, black hair, hime cut, red eyes, hairpin, katana, coat",
    body_tags: "hoshimi miyabi, fox ears, black hair, hime cut, red eyes",
    desc: "对空洞特别行动部第六课课长",
  },
  {
    id: "burnice",
    name: "柏妮思 (Burnice)",
    franchise: "绝区零",
    avatar: "柏",
    color: "#f97316",
    tags: "burnice white, blonde hair, twintails, red eyes, sunglasses on head, leather jacket, choker",
    body_tags: "burnice white, blonde hair, twintails, red eyes",
    desc: "卡吕冬之子调饮师",
  },

  // 鸣潮
  {
    id: "jinhsi",
    name: "今汐 (Jinhsi)",
    franchise: "鸣潮",
    avatar: "汐",
    color: "#7dd3fc",
    tags: "jinhsi (wuthering waves), white hair, blue eyes, chinese clothes, hairpin, bare shoulders",
    body_tags: "jinhsi (wuthering waves), white hair, blue eyes, hairpin",
    desc: "乘霄令尹 / 岁主同契者",
  },
  {
    id: "changli",
    name: "长离 (Changli)",
    franchise: "鸣潮",
    avatar: "离",
    color: "#dc2626",
    tags: "changli (wuthering waves), red hair, gradient hair, feather hair ornament, red eyes, hanfu",
    body_tags: "changli (wuthering waves), red hair, gradient hair, feather hair ornament, red eyes",
    neg_outfit: "hanfu",
    desc: "今州令尹参事 / 离火照物",
  },
  {
    id: "shorekeeper",
    name: "守岸人 (The Shorekeeper)",
    franchise: "鸣潮",
    avatar: "岸",
    color: "#6366f1",
    tags: "the shorekeeper (wuthering waves), silver hair, butterfly wings, hair ornament, blue dress, glowing ribbons",
    body_tags: "the shorekeeper (wuthering waves), silver hair, hair ornament, blue eyes",
    neg_outfit: "blue dress",
    desc: "黑海岸核心守护者",
  },
  {
    id: "camellya",
    name: "椿 (Camellya)",
    franchise: "鸣潮",
    avatar: "椿",
    color: "#e11d48",
    tags: "camellya (wuthering waves), white hair, red hair, twintails, red eyes, flower, choker, dress",
    body_tags: "camellya (wuthering waves), multicolored hair, white hair, red hair, twintails, red eyes",
    desc: "黑海岸执花 / 危险而迷人",
  },
  {
    id: "carlotta",
    name: "珂莱塔 (Carlotta)",
    franchise: "鸣潮",
    avatar: "珂",
    color: "#be123c",
    tags: "carlotta (wuthering waves), silver hair, twintails, blue eyes, red dress, white coat, earrings",
    body_tags: "carlotta (wuthering waves), silver hair, twintails, blue eyes",
    desc: "黎那汐塔莫塔里家族千金",
  },

  // 蔚蓝档案
  {
    id: "shiroko",
    name: "砂狼白子 (Shiroko)",
    franchise: "蔚蓝档案",
    avatar: "白",
    color: "#38bdf8",
    tags: "sunaookami shiroko, wolf ears, grey hair, short hair, blue eyes, halo, scarf, school uniform",
    body_tags: "sunaookami shiroko, wolf ears, grey hair, short hair, blue eyes, halo",
    desc: "阿拜多斯对策委员会",
  },
  {
    id: "hoshino",
    name: "小鸟游星野 (Hoshino)",
    franchise: "蔚蓝档案",
    avatar: "星",
    color: "#f472b6",
    tags: "takanashi hoshino, pink hair, long hair, ahoge, heterochromia, halo, school uniform",
    body_tags: "takanashi hoshino, pink hair, long hair, ahoge, heterochromia, halo",
    desc: "阿拜多斯副会长 / 慵懒大叔心",
  },
  {
    id: "aris",
    name: "天童爱丽丝 (Aris)",
    franchise: "蔚蓝档案",
    avatar: "爱",
    color: "#2563eb",
    tags: "tendou aris (blue archive), black hair, very long hair, blue eyes, halo, hairband, school uniform",
    body_tags: "tendou aris (blue archive), black hair, very long hair, blue eyes, halo",
    desc: "千年科学学园游戏开发部",
  },
  {
    id: "hina",
    name: "空崎日奈 (Hina)",
    franchise: "蔚蓝档案",
    avatar: "奈",
    color: "#6d28d9",
    tags: "sorasaki hina, white hair, very long hair, horns, purple eyes, halo, military uniform, wings",
    body_tags: "sorasaki hina, white hair, very long hair, horns, purple eyes, halo",
    desc: "格黑娜风纪委员会委员长",
  },

  // 热门动画
  {
    id: "frieren",
    name: "芙莉莲 (Frieren)",
    franchise: "热门动画",
    avatar: "莲",
    color: "#cbd5e1",
    tags: "frieren, elf, white hair, twintails, green eyes, elf ears, earrings, capelet, wand",
    body_tags: "frieren, elf, white hair, twintails, green eyes, elf ears, earrings",
    outfit_tags: "capelet, wand, striped shirt",
    neg_outfit: "capelet, wand, staff, robe, adventuring clothes",
    desc: "葬送的芙莉莲 / 千年魔法使",
  },
  {
    id: "bocchi",
    name: "后藤一里 (Gotou Hitori)",
    franchise: "热门动画",
    avatar: "波",
    color: "#ec4899",
    tags: "gotou hitori, pink hair, blue hair ornament, cube hair ornament, track jacket, pink track jacket, blue eyes",
    desc: "孤独摇滚！ / 波奇酱",
  },
  {
    id: "marin",
    name: "喜多川海梦 (Marin)",
    franchise: "热门动画",
    avatar: "海",
    color: "#f59e0b",
    tags: "kitagawa marin, blonde hair, orange highlights, pink eyes, choker, multiple earrings, pierced ears, school uniform",
    desc: "更衣人偶坠入爱河",
  },
  {
    id: "lucy",
    name: "露西 (Lucy)",
    franchise: "热门动画",
    avatar: "露",
    color: "#06b6d4",
    tags: "lucy (cyberpunk), multi-colored hair, short hair, eyeliner, cropped jacket, crop top",
    desc: "赛博朋克：边缘行者",
  },
  {
    id: "rebecca",
    name: "丽贝卡 (Rebecca)",
    franchise: "热门动画",
    avatar: "丽",
    color: "#10b981",
    tags: "rebecca (cyberpunk), green hair, twintails, neck tattoo, oversized coat, red eyes",
    desc: "赛博朋克：边缘行者 / 双枪狂徒",
  },
  {
    id: "reimu",
    name: "博丽灵梦 (Reimu)",
    franchise: "Fate / 经典",
    avatar: "灵",
    color: "#e11d48",
    tags: "hakurei reimu, shrine maiden, red hair bow, hair tubes, miko, detached sleeves, brown hair",
    desc: "东方Project / 博丽神社巫女",
  },
  {
    id: "miku",
    name: "初音未来 (Hatsune Miku)",
    franchise: "Fate / 经典",
    avatar: "初",
    color: "#06b6d4",
    tags: "hatsune miku, aqua hair, twintails, aqua eyes, headphones, necktie, sleeveless shirt, pleated skirt",
    body_tags: "hatsune miku, aqua hair, very long hair, twintails, aqua eyes",
    desc: "VOCALOID / 世界第一公主殿下",
  },
  {
    id: "saber",
    name: "阿尔托莉雅 (Saber)",
    franchise: "Fate / 经典",
    avatar: "剑",
    color: "#2563eb",
    tags: "artoria pendragon (fate), blonde hair, ahoge, hair bun, green eyes, armor, blue dress",
    body_tags: "artoria pendragon (fate), blonde hair, ahoge, hair bun, green eyes",
    desc: "Fate / 骑士王",
  },
  {
    id: "rin",
    name: "远坂凛 (Tohsaka Rin)",
    franchise: "Fate / 经典",
    avatar: "凛",
    color: "#dc2626",
    tags: "tohsaka rin, black hair, twintails, blue eyes, black ribbon, red sweater, black skirt, thighhighs",
    body_tags: "tohsaka rin, black hair, twintails, blue eyes",
    desc: "Fate / 宝石魔术师",
  },
  {
    id: "rem",
    name: "雷姆 (Rem)",
    franchise: "Fate / 经典",
    avatar: "雷",
    color: "#3b82f6",
    tags: "rem (re:zero), blue hair, short hair, hair over one eye, blue eyes, maid, maid headdress",
    body_tags: "rem (re:zero), blue hair, short hair, hair over one eye, blue eyes",
    desc: "Re:从零开始的异世界生活",
  },
  // ===== 鬼灭之刃 (Demon Slayer) =====
  {
    id: "nezuko",
    name: "灶门祢豆子 (Nezuko)",
    franchise: "鬼灭之刃",
    avatar: "祢",
    color: "#f43f5e",
    tags: "kamado nezuko, black hair, long hair, orange hair, pink eyes, bamboo gag, pink kimono, haori",
    body_tags: "kamado nezuko, black hair, long hair, orange hair, pink eyes",
    neg_outfit: "kimono, haori, obi, bamboo gag",
    desc: "鬼灭之刃 / 鬼化少女",
  },
  {
    id: "shinobu",
    name: "蝴蝶忍 (Shinobu)",
    franchise: "鬼灭之刃",
    avatar: "忍",
    color: "#8b5cf6",
    tags: "kochou shinobu, short hair, hair bun, black hair, purple hair, purple eyes, butterfly hair ornament, haori, demon slayer uniform",
    body_tags: "kochou shinobu, short hair, hair bun, black hair, purple hair, purple eyes, butterfly hair ornament",
    neg_outfit: "haori, demon slayer uniform",
    desc: "鬼灭之刃 / 虫柱",
  },
  {
    id: "mitsuri",
    name: "甘露寺蜜璃 (Mitsuri)",
    franchise: "鬼灭之刃",
    avatar: "蜜",
    color: "#ec4899",
    tags: "kanroji mitsuri, pink hair, green hair, braided hair, green eyes, haori, demon slayer uniform, large breasts",
    body_tags: "kanroji mitsuri, pink hair, green hair, braided hair, green eyes, large breasts",
    neg_outfit: "haori, demon slayer uniform, white socks",
    desc: "鬼灭之刃 / 恋柱",
  },
  {
    id: "kanao",
    name: "栗花落香奈乎 (Kanao)",
    franchise: "鬼灭之刃",
    avatar: "香",
    color: "#a855f7",
    tags: "tsuyuri kanao, black hair, side ponytail, purple eyes, butterfly hair ornament, cape, demon slayer uniform",
    body_tags: "tsuyuri kanao, black hair, side ponytail, purple eyes",
    neg_outfit: "cape, demon slayer uniform",
    desc: "鬼灭之刃 / 终选同期少女",
  },
  {
    id: "daki",
    name: "堕姬 (Daki)",
    franchise: "鬼灭之刃",
    avatar: "堕",
    color: "#14b8a6",
    tags: "daki (kimetsu no yaiba), white hair, green eyes, hairpin, obi, tattoo",
    body_tags: "daki (kimetsu no yaiba), white hair, green eyes",
    neg_outfit: "obi, kimono",
    desc: "鬼灭之刃 / 上弦之陆",
  },
  // ===== 更多热门动画 =====
  {
    id: "makima",
    name: "玛奇玛 (Makima)",
    franchise: "热门动画",
    avatar: "玛",
    color: "#dc2626",
    tags: "makima (chainsaw man), red hair, braided hair, yellow eyes, ringed eyes, white shirt, necktie, black pants",
    body_tags: "makima (chainsaw man), red hair, braided hair, yellow eyes, ringed eyes",
    neg_outfit: "white shirt, necktie, suit, trench coat",
    desc: "电锯人 / 支配恶魔",
  },
  {
    id: "power",
    name: "帕瓦 (Power)",
    franchise: "热门动画",
    avatar: "帕",
    color: "#f97316",
    tags: "power (chainsaw man), blonde hair, long hair, red horns, yellow eyes, hoodie, necktie",
    body_tags: "power (chainsaw man), blonde hair, long hair, red horns, yellow eyes",
    neg_outfit: "hoodie, jacket, necktie",
    desc: "电锯人 / 血之魔人",
  },
  {
    id: "yor",
    name: "约尔·福杰 (Yor)",
    franchise: "热门动画",
    avatar: "约",
    color: "#be123c",
    tags: "yor forger, black hair, long hair, red eyes, gold hairband, black dress, bare shoulders",
    body_tags: "yor forger, black hair, long hair, red eyes",
    neg_outfit: "black dress, gold hairband, thighhighs",
    desc: "间谍过家家 / 荆棘公主",
  },
  {
    id: "ai_hoshino",
    name: "星野爱 (Ai Hoshino)",
    franchise: "热门动画",
    avatar: "爱",
    color: "#9333ea",
    tags: "hoshino ai, purple hair, long hair, star-shaped pupils, purple eyes, rabbit hair ornament, idol",
    body_tags: "hoshino ai, purple hair, long hair, star-shaped pupils, purple eyes",
    neg_outfit: "idol clothes, dress, rabbit hair ornament",
    desc: "我推的孩子 / 传奇偶像",
  },
  {
    id: "asuna",
    name: "亚丝娜 (Asuna)",
    franchise: "热门动画",
    avatar: "亚",
    color: "#ea580c",
    tags: "yuuki asuna, orange hair, long hair, brown eyes, knights of the blood oath, armor, skirt",
    body_tags: "yuuki asuna, orange hair, long hair, brown eyes",
    neg_outfit: "armor, skirt, thighhighs",
    desc: "刀剑神域 / 闪光",
  },
  {
    id: "asuka",
    name: "明日香 (Asuka)",
    franchise: "热门动画",
    avatar: "明",
    color: "#ef4444",
    tags: "souryuu asuka langley, orange hair, long hair, blue eyes, plugsuit, red plugsuit",
    body_tags: "souryuu asuka langley, orange hair, long hair, blue eyes",
    neg_outfit: "plugsuit, bodysuit",
    desc: "新世纪福音战士 / 二号机驾驶员",
  },
  {
    id: "makima",
    name: "玛奇玛 (Makima)",
    franchise: "热门动画",
    avatar: "玛",
    color: "#b91c1c",
    tags: "makima (chainsaw man), red hair, braided ponytail, yellow eyes, ringed eyes, suit, necktie",
    body_tags: "makima (chainsaw man), red hair, braided ponytail, yellow eyes, ringed eyes",
    desc: "电锯人 / 公安对魔特异4课",
  },
  {
    id: "chisato",
    name: "锦木千束 (Chisato)",
    franchise: "热门动画",
    avatar: "千",
    color: "#ef4444",
    tags: "nishikigi chisato, blonde hair, bob cut, red ribbon, red eyes, lycoris uniform, red dress",
    body_tags: "nishikigi chisato, blonde hair, bob cut, red ribbon, red eyes",
    desc: "莉可丽丝 / 历代最强莉可丽丝",
  },
];

// 2. 二次元画风与画师质感注入
const ANIME_STYLES = [
  {
    id: "none",
    name: "纯净动漫",
    sub: "2D 赛璐璐动漫",
    tags: "anime, 2d, anime coloring, cel shading, clean lineart",
  },
  {
    id: "makoto_shinkai",
    name: "新海诚光影",
    sub: "丁达尔光 · 炫目通透 · 景深光斑",
    tags: "by makoto shinkai, volumetric lighting, Tyndall effect, vibrant colors, glowing particles, depth of field",
  },
  {
    id: "kyoto_animation",
    name: "京阿尼清透",
    sub: "温润光感 · 细腻眼神 · 柔和赛璐珞",
    tags: "kyoto animation style, soft lighting, expressive eyes, delicate shading, clean lineart",
  },
  {
    id: "semi_impasto",
    name: "2.5D 半厚涂",
    sub: "立体光影 · 真实肤质 · 细腻高光",
    tags: "impasto, soft skin shading, subsurface scattering, detailed eyes, volumetric lighting, rich shading",
  },
  {
    id: "glossy_skin",
    name: "韩系油润柔光",
    sub: "水光肌理 · 柔和渐变 · 通透肤色",
    tags: "glossy skin, oil highlights, soft shading, delicate eyelashes, luminous skin, warm lighting",
  },
  {
    id: "ufotable",
    name: "飞碟社燃向特效",
    sub: "鬼灭同款 · 锐利线条 · 强烈光影",
    tags: "ufotable style, dynamic lighting, glowing particles, sharp lineart, dramatic shadows, high contrast",
  },
  {
    id: "retro_90s",
    name: "90年代复古动画",
    sub: "怀旧赛璐珞 · 胶片颗粒 · 柔和色调",
    tags: "1990s (style), retro artstyle, cel shading, film grain, nostalgic, soft shadows",
  },
  {
    id: "soft_pastel",
    name: "极简粉彩柔光",
    sub: "干净低噪点 · 奶油色调 · 柔和氛围",
    tags: "pastel colors, soft focus, warm lighting, smooth skin, clean lineart, gentle shading",
  },
  {
    id: "watercolor",
    name: "水彩插画",
    sub: "手绘纸张纹理 · 水渍飞溅",
    tags: "watercolor, traditional media, ink splashes, delicate lineart, textured paper",
  },
  {
    id: "light_novel",
    name: "轻小说封面",
    sub: "高饱和色彩 · 精细厚涂 · 商业插画",
    tags: "light novel cover, vibrant colors, dynamic composition, dramatic lighting, detailed shading",
  },
  {
    id: "cyber_neon",
    name: "赛博霓虹",
    sub: "霓虹轮廓光 · 赛博色调 · 高对比",
    tags: "cyberpunk aesthetic, neon lights, rim lighting, high contrast, chromatic aberration",
  },
  {
    id: "dark_gothic",
    name: "暗夜月光",
    sub: "暗黑童话 · 月光玫瑰 · 悬疑氛围",
    tags: "dark fantasy, rose petals, moonlight, moody lighting, dramatic shadows",
  },
];

// 3. 常见二创灵感短语
const ANIME_INSPIRATIONS = [
  "在冬日漫天飘雪的咖啡馆窗边，捧着热可可，回眸温柔微笑",
  "夏日祭的璀璨夜空下，穿着可爱金鱼浴衣，拿着捞鱼袋与苹果糖",
  "黄昏放学后的空无一人走廊，微风轻抚窗帘，发丝随风飘散",
  "东京深夜的雨中霓虹街头，穿着黑色机车风衣，撑着透明雨伞",
  "海边夕阳西下的落日余晖，赤足走在浪花泡沫间，裙角微湿",
  "午后阳光洒落的寂静图书馆，靠着书架专心翻阅古老书本",
  "居家慵懒周末，穿着宽松大号连帽衫，抱膝坐在地毯上打游戏",
  "清晨森林薄雾与阳光晨曦，周围环绕着发光的自然灵蝶",
  "凌空跃起拔刀劈砍，衣袂狂舞，动态模糊与飞溅火星",
  "雨夜霓虹天台对峙，风衣猎猎作响，回眸眼神犀利",
  "在深夜灯火微弱的电车车厢里，靠窗闭目小憩，窗外流光掠过",
  "身材丰满妖娆，穿着黑色蕾丝吊带睡裙斜倚在丝绒沙发上，眼神迷离微醺",
  "身着高开叉露背丝绸晚礼服与吊带黑丝，回眸轻咬指尖，曲线曼妙",
  "温泉水雾缭绕，香肩半露，湿漉漉的发丝贴在锁骨与丰盈肌肤上",
  "白衬衫微湿贴身半透明，解开领口纽扣坐在床沿，挑逗地望向镜头",
  "身着极简高叉竞泳连体泳衣或绑带比基尼，勾勒出傲人胸型与修长美腿",
  "仅披半透明黑色薄纱睡袍，隐约透出蕾丝内衣与丰满曲线，姿态慵懒撩人",
];

// 4. 精选具体二创场景库 (服装 / 动作 / 剧情 / 心境)
const ANIME_SCENARIOS = [
  // 现代都市与私服漫步 (daily)
  {
    id: "daily_winter_coffee",
    cat: "daily",
    title: "☕ 冬日暖阳街角",
    desc: "厚实毛衣与大衣，在街角咖啡店木椅捧着热拿铁微笑",
    text: "穿着厚实的米白色毛衣和驼色大衣，围着红色格纹围巾，在街角露天咖啡店户外木椅上双手捧着热拿铁，嘴角含笑看向镜头，背景是金黄银杏落叶与复古街灯"
  },
  {
    id: "daily_rainy_neon",
    cat: "daily",
    title: "🌧️ 雨夜霓虹便利店",
    desc: "黑色机能连帽衫，撑着透明雨伞，雨滴滑落与霓虹倒影",
    text: "穿着oversized黑色机能连帽衫与工装裤，在东京雨夜的便利店玻璃橱窗前，撑着透明雨伞，雨滴在伞面滑落，霓虹灯倒映在潮湿积水地面，神情清冷孤傲"
  },
  {
    id: "daily_sunset_bridge",
    cat: "daily",
    title: "🌆 傍晚天桥晚风",
    desc: "简约秋季风衣插兜，倚靠过街天桥栏杆，晚霞与微风",
    text: "身穿简约优雅的秋季风衣，双手插兜倚靠在城市过街天桥的栏杆上，晚霞将城市楼宇染成紫红色，微风轻拂发丝，眼神若有所思"
  },
  {
    id: "daily_library_book",
    cat: "daily",
    title: "📚 温暖书店探寻",
    desc: "格纹衬衫与针织背心，金丝眼镜，在木质书架前专心取书",
    text: "身着复古格纹衬衫与针织背心，戴着圆框金丝眼镜，站在温暖木质书架前微微踮脚取下一本厚重古籍，神情专注认真"
  },
  {
    id: "daily_cafe_work",
    cat: "daily",
    title: "🍰 假日咖啡馆日常",
    desc: "白衬衫浅棕围裙，扎马尾端托盘，穿行在绿植咖啡厅",
    text: "身穿干净的白衬衫与浅棕色围裙，绑着利落的高马尾，双手端着拉花精致的咖啡托盘，微笑着穿行在洒满阳光的绿植咖啡厅内"
  },

  // 青春校园与黄昏漫步 (school)
  {
    id: "school_sunset_classroom",
    cat: "school",
    title: "🌇 黄昏放学教室",
    desc: "日系水手服百褶裙，独自在窗边课桌单手托腮望向窗外",
    text: "穿着整洁的日系水手服与百褶裙，独自坐在黄昏放学的窗边课桌前，橙红色的夕阳斜斜洒在课本与脸颊上，单手托腮望向窗外发呆"
  },
  {
    id: "school_cherry_path",
    cat: "school",
    title: "🌸 樱花季林荫道",
    desc: "深蓝西装校服短裙，怀抱画夹，漫步在随风飘落的樱花下",
    text: "身穿深蓝色西装校服短裙配黑色长袜，在春日盛开的樱花树下漫步，怀中抱着厚厚的画夹，粉色花瓣随风飞舞落在发梢，回头露出甜美治愈的微笑"
  },
  {
    id: "school_rooftop_breeze",
    cat: "school",
    title: "☁️ 校园天台微风",
    desc: "夏日短袖校服衬衫微解领扣，站在天台铁丝网前迎着蓝天",
    text: "身着夏日短袖校服衬衫微解领扣，站在学校天台铁丝网前，蔚蓝辽阔的晴空与大团白云，风吹乱裙角与长发，手扶着栏杆俯瞰校园"
  },
  {
    id: "school_gym_drink",
    cat: "school",
    title: "🥤 雨后体育馆回廊",
    desc: "运动外套坐在长椅，冰镇汽水贴在微红脸颊，清澈眼神",
    text: "穿着学校运动服外套，坐在体育馆木质走廊的长椅上，手拿一罐冰镇汽水贴在微红的脸颊上，细小的汗珠在锁骨闪烁，眼神清澈而充满朝气"
  },
  {
    id: "school_graduation_steps",
    cat: "school",
    title: "🎓 毕业礼石阶希冀",
    desc: "学士制服向日葵花束，向天空抛出纸飞机，不舍与期待",
    text: "身穿学士制服配黑丝长筒袜，怀抱向日葵花束，站在长长的校园石阶上，向天空抛出纸飞机，眼中闪烁着对未来的希冀与淡淡不舍"
  },

  // 海滨夏日与假日漫步 (holiday)
  {
    id: "holiday_sunset_beach",
    cat: "holiday",
    title: "🏖️ 夏日落日沙滩",
    desc: "白色轻纱吊带连衣裙，赤足提凉鞋漫步在浪花边缘",
    text: "身穿飘逸的白色轻纱吊带连衣裙，赤着双足提着凉鞋漫步在浪花边缘，落日将大海染成金红色，海风吹起裙摆与长发，神情温柔惬意"
  },
  {
    id: "holiday_train_station",
    cat: "holiday",
    title: "🚃 海边电车站台",
    desc: "蓝白条纹露肩衫与草帽，站在面朝大海的无边电车站台",
    text: "身穿蓝白条纹露肩防晒衫与牛仔短裤，头戴宽檐草帽，站在面朝大海的无边电车站台边，身后是碧蓝如洗的无际晴空与夏日积雨云"
  },
  {
    id: "holiday_poolside_drink",
    cat: "holiday",
    title: "🍹 泳池畔夏日冷饮",
    desc: "清凉比基尼与薄开衫，手握薄荷柠檬冷饮，水面波光粼粼",
    text: "穿着清凉时尚的泳衣与轻薄防晒开衫，坐在湛蓝露天泳池畔的躺椅上，手握装有薄荷柠檬片的冷饮杯，阳光在水面波光粼粼"
  },
  {
    id: "holiday_seawall_twilight",
    cat: "holiday",
    title: "🎆 烟火大会前夕海堤",
    desc: "浅色浴衣提小布袋，坐在防波堤晃荡脚踝吹晚风",
    text: "身着浅色花卉浴衣手提小布袋，坐在海堤防波堤上吹着晚风，脚踝轻轻晃荡，远处夕阳沉入海平线，静静等待夏日夜空花火升起"
  },
  {
    id: "holiday_lighthouse_view",
    cat: "holiday",
    title: "⚓ 码头灯塔远眺",
    desc: "海军领连衣裙，扶白色灯塔栏杆，海鸥盘旋与薄雾海风",
    text: "身穿航海风海军领连衣裙，迎着清晨泛起薄雾的海风，手扶着白色灯塔栏杆眺望远方驶来的轮船，海鸥盘旋在头顶"
  },

  // 宅家惬意与日常心绪 (home)
  {
    id: "home_lazy_gamer",
    cat: "home",
    title: "🎮 慵懒周末游戏时光",
    desc: "宽松大号连帽衫抱膝打游戏，地毯零食与抱枕",
    text: "居家慵懒周末，穿着宽松大号连帽衫与及膝棉袜，抱膝坐在柔软的地毯上，手握游戏手柄专心打游戏，身旁散落着零食与抱枕"
  },
  {
    id: "home_rainy_bay_window",
    cat: "home",
    title: "📖 雨天飘窗读诗",
    desc: "灰粉针织毛衣蜷缩飘窗，膝上诗集与窗外雨珠",
    text: "穿着柔软宽松的灰粉色针织毛衣，抱膝蜷缩在窗台飘窗软垫上，膝上放着一本翻开的诗集，玻璃窗外挂满雨珠，眼神安静而朦胧"
  },
  {
    id: "home_morning_kitchen",
    cat: "home",
    title: "🍳 晨光厨房初醒",
    desc: "大号条纹衬衫松散挽发，赤脚在厨房煎蛋，晨光初醒",
    text: "穿着宽松男友风大号条纹衬衫微露单肩，长发松散挽起，光着脚踩在木地板上，在晨光熹微的厨房煎锅前煎鸡蛋，嘴角带着初醒的慵懒微笑"
  },
  {
    id: "home_midnight_phone",
    cat: "home",
    title: "🌙 深夜被窝手机幽光",
    desc: "毛茸卡通睡衣趴羽绒被，手机柔光映照清亮双眸与偷笑",
    text: "趴在蓬松柔软的羽绒被里，裹着毛茸茸的卡通睡衣，下巴垫在枕头上，手机屏幕的柔和微光映照着清亮纯净的双眸，嘴角挂着偷笑"
  },
  {
    id: "home_art_studio",
    cat: "home",
    title: "🎨 画室画布沉思",
    desc: "水彩围裙赤脚长裤，画笔轻抵下巴，对半成品画布凝神",
    text: "穿着沾有点点水彩颜料的白色围裙与宽松长裤，赤脚踩在画室地板上，右手握着画笔轻抵下巴，对着画架上的半成品画布陷入沉思"
  },

  // 和风古韵与传统节庆 (traditional)
  {
    id: "trad_matsuri_fireworks",
    cat: "traditional",
    title: "🎆 夏日祭典花火",
    desc: "金鱼浴衣金鱼水球与苹果糖，漫天炸裂花火下回眸微笑",
    text: "身穿印有华美金鱼与紫阳花图案的传统和服浴衣，腰系朱红宽腰带，手提金鱼水球与苹果糖，在漫天炸裂的璀璨花火下回眸微笑"
  },
  {
    id: "trad_shrine_maple",
    cat: "traditional",
    title: "🍁 枫叶古寺红叶雨",
    desc: "典雅红白巫女服或振袖和服，站在京都回廊，漫天红叶如雨",
    text: "身着典雅华丽的红白巫女服，站在红叶漫天的京都神社木质回廊上，枫叶如雨般飘落，神情庄重而空灵"
  },
  {
    id: "trad_courtyard_tea",
    cat: "traditional",
    title: "🍵 庭院廊下品茗",
    desc: "素雅浅青汉服和服，榻榻米长廊轻捧青瓷茶盏，锦鲤池塘",
    text: "穿着素雅的浅青色传统服饰，端坐在铺着榻榻米的庭院木质长廊边，手中轻捧青瓷茶盏，面前是水波荡漾的锦鲤池塘与假山竹林"
  },
  {
    id: "trad_lantern_festival",
    cat: "traditional",
    title: "🏮 灯火阑珊元宵上元",
    desc: "银线云纹汉服大袖襦裙，手提发光兔子花灯，千树琉璃灯火",
    text: "身着绣有银线云纹的华美汉服大袖襦裙，手提一盏精致发光的兔子花灯，伫立在古风街市千树琉璃灯火之中，回眸顾盼生姿"
  },
  {
    id: "trad_shrine_prayer",
    cat: "traditional",
    title: "⛩️ 晨雾鸟居虔诚祈愿",
    desc: "双手合十在绘马架前祈福，山间晨雾缭绕，朱红鸟居隐现",
    text: "双手合十闭上双眼在神社绘马架前虔诚祈福，清晨山间薄雾缭绕，朱红色鸟居在雾气中若隐若现，发丝上挂着晶莹露珠"
  },

  // 奇幻史诗与战斗高光 (epic)
  {
    id: "epic_ruin_throne",
    cat: "epic",
    title: "👑 废墟王座觉醒",
    desc: "银黑战甲残破披风，握幽蓝断剑端坐巨石王座，冰冷孤傲",
    text: "身披破碎但华丽的银黑战甲与残破披风，单手握着散发幽蓝光芒的断剑，端坐在被战争摧毁的巨石王座之上，眼神冰冷孤傲俯瞰战场"
  },
  {
    id: "epic_forbidden_spell",
    cat: "epic",
    title: "✨ 禁断魔法阵吟唱",
    desc: "狂暴夜空漩涡中央，层层金色符文与魔法阵，法杖能量柱",
    text: "漂浮在狂暴夜空漩涡中央，周身环绕着层层旋转的金色卢恩符文与耀眼魔法阵，法杖顶端爆发毁灭性的能量光柱，长发肆意飞舞"
  },
  {
    id: "epic_wasteland_guns",
    cat: "epic",
    title: "💥 废土双枪突围",
    desc: "战术机能紧身战斗服，双持冒烟重型手枪滑铲避弹，眼神决绝",
    text: "身穿战术机能紧身战斗服与皮质防弹背心，双手持冒着硝烟的重型手枪，在火光冲天的机械残骸废墟中疾速滑铲避开弹雨，眼神锐利决绝"
  },
  {
    id: "epic_dragon_cliff",
    cat: "epic",
    title: "🐉 龙之谷破晓之誓",
    desc: "龙鳞轻甲万丈悬崖边缘，破晓金光，庞大威严巨龙相伴",
    text: "身穿精致龙鳞轻甲，迎着初升破晓的第一缕金光，站在万丈悬崖边缘，身侧庞大威严的巨龙俯首相伴，巨翼遮天蔽日"
  },
  {
    id: "epic_dimension_slash",
    cat: "epic",
    title: "⚔️ 结界碎裂次元斩击",
    desc: "利落刺客劲装超高速拔刀，结界如玻璃碎裂，绚烂流光轨迹",
    text: "身着利落刺客劲装，以超高速拔刀斩断眼前泛着紫光的次元结界，空间如玻璃般碎裂飞溅，刀刃划破长空留下一道绚烂的流光轨迹"
  },

  // 动作张力与动态瞬间 (action)
  {
    id: "action_rooftop_leap",
    cat: "action",
    title: "🏃 都市楼顶飞跃疾驰",
    desc: "广角俯拍视角，角色纵身跃过城市高楼间隙，风衣翻飞",
    text: "高动态广角俯拍视角，身穿黑色风衣在摩天大楼楼顶边缘纵身飞跃，衣摆与长发在强风中剧烈翻飞，脚下是霓虹闪烁的城市深渊，动态速度线感极强"
  },
  {
    id: "action_katana_iaido",
    cat: "action",
    title: "⚡ 暴雨居合拔刀瞬间",
    desc: "低机位仰拍，暴雨夜压低重心蓄势拔刀，水花被剑气震散",
    text: "低机位强透视仰拍，在倾盆暴雨的古寺石阶上压低重心单手按住刀鞘准备居合拔刀，雨水在周身剑气震荡下悬浮四溅，眼神锐利如刃"
  },
  {
    id: "action_high_kick",
    cat: "action",
    title: "🥋 凌厉回旋踢击特写",
    desc: "格斗动作张力，回旋踢腿瞬间带起气流与飞扬发丝",
    text: "极具张力的格斗动作定格，身穿轻便运动战斗服施展凌空回旋踢，腿风带起白色气流漩涡与飞扬尘土，构图倾斜充满力量感"
  },
  {
    id: "action_freefall_sky",
    cat: "action",
    title: "🪽 高空失重自由落体",
    desc: "高空云海穿行，失重仰面坠落，发丝与丝带向上飘浮",
    text: "高空失重自由落体瞬间，仰面从破碎的云层中急速坠落，长发与服饰丝带向天空上方飘浮展开，伸手试图抓住一束穿透云层的金光"
  },
  {
    id: "action_skateboard_drift",
    cat: "action",
    title: "🛹 街头滑板急转漂移",
    desc: "鱼眼镜头抓拍，踩滑板在落日下坡路面压弯急转",
    text: "夸张鱼眼镜头抓拍，身穿街头潮牌卫衣脚踩滑板在夕阳斜坡马路压低身位急转漂移，轮胎擦出轻微烟尘，表情自信张扬"
  },
  {
    id: "action_sniper_rooftop",
    cat: "action",
    title: "🎯 钟楼天台狙击瞄准",
    desc: "单膝跪地架枪瞄准，瞄准镜微光映照瞳孔",
    text: "身穿战术风衣单膝跪在复古钟楼天台边缘架起狙击步枪，夜风吹动碎发，瞄准镜的红色微光映照在专注冰冷的眼瞳中"
  },

  // 剧情二创与名场面 (story)
  {
    id: "story_umbrella_station",
    cat: "story",
    title: "🚉 雨夜车站撑伞重逢",
    desc: "电影感双人对望氛围，手持黑伞站在空旷雨夜站台回头",
    text: "电影叙事感构图，撑着一把黑色长柄伞独自站在雨夜空旷的乡村电车站台，列车尾灯在远方模糊，听到脚步声后猛然回头，眼中闪过惊讶与动容"
  },
  {
    id: "story_hospital_window",
    cat: "story",
    title: "🕊️ 晨光窗畔病后初醒",
    desc: "白色病号服靠在窗边，风吹动白色纱帘，劫后余生的温柔",
    text: "故事感叙事画面，身穿宽松白色衬衫靠在安静病房的窗边，清晨微风吹起半透明白纱窗帘，手中轻轻捧着一束刚送来的白百合，露出一丝疲惫却释然的微笑"
  },
  {
    id: "story_trial_spotlight",
    cat: "story",
    title: "⚖️ 聚光灯下法庭对峙",
    desc: "歌剧院式审判大厅，顶光束打在角色身上，戏剧张力拉满",
    text: "强戏剧冲突场景，站在宏伟欧式歌剧院风格的审判大厅中央，一束刺眼的顶部聚光灯穿透昏暗环境打在身上，微微抬起下巴直视前方，嘴角带着神秘从容的笑意"
  },
  {
    id: "story_train_sleep",
    cat: "story",
    title: "🚃 深夜末班电车小憩",
    desc: "橘色暖光与窗外飞逝夜景，戴着耳机靠窗闭目浅睡",
    text: "日系剧场版电影质感，独自坐在深夜空荡的末班电车靠窗座位，戴着头戴式耳机闭目小憩，车厢暖黄灯光与窗外掠过的城市霓虹交织在脸庞"
  },
  {
    id: "story_secret_cafe",
    cat: "story",
    title: "🕵️ 暗角咖啡馆秘密会面",
    desc: "私服风衣墨镜，坐在复古卡座翻看机密档案袋，警觉一瞥",
    text: "谍战剧情二创画面，身穿驼色长风衣坐在昏暗复古咖啡厅角落卡座，指尖轻压桌面上的牛皮纸机密档案袋，抬眼透过镜片警觉地望向门口方向"
  },
  {
    id: "story_ruin_embrace",
    cat: "story",
    title: "🌅 战后废墟破晓守望",
    desc: "脸颊微带灰尘擦痕，摘下护目镜望向远方升起的朝阳",
    text: "终章剧情名场面，刚经历激战后的城市废墟之上，服饰略微破损沾染灰尘，脸颊带着一道细小擦痕，抬手摘下护目镜望着远方地平线缓缓升起的黎明朝阳"
  },

  // 魅惑韵味与丰满妖娆 (glamour)
  {
    id: "glamour_velvet_boudoir",
    cat: "glamour",
    title: "💋 暗红丝绒私房慵懒",
    desc: "丰满妖娆曲线，黑色蕾丝吊带睡裙配吊带黑丝，斜倚沙发眼神迷离",
    text: "身材丰满妖娆、腰细臀宽曲线曼妙，穿着贴身半透明黑色蕾丝吊带睡裙与光泽感吊带黑丝，慵懒地斜倚在暗红色丝绒沙发上，单手轻抚锁骨，微张双唇眼神迷离望向镜头，暖色台灯勾勒出柔和的肌肤轮廓光"
  },
  {
    id: "glamour_cheongsam_lounge",
    cat: "glamour",
    title: "🍷 高开叉旗袍微醺时刻",
    desc: "高开叉刺绣真丝旗袍勾勒丰腴身段，交叠双腿坐在吧台高脚椅",
    text: "身穿紧身包臀的高开叉暗纹真丝旗袍，完美勾勒出丰满傲人的胸型与纤细腰臀曲线，修长双腿穿着超薄黑丝交叠坐在昏暗爵士酒吧高脚椅上，指尖轻晃红酒杯，微醺回眸露出妩媚撩人的微笑"
  },
  {
    id: "glamour_onsen_steam",
    cat: "glamour",
    title: "♨️ 秘境温泉雾气氤氲",
    desc: "湿润水珠滑落香肩锁骨，围裹白色浴巾半遮半掩，水光潋滟",
    text: "置身于灯笼暖光映照的露天温泉池畔，水雾缭绕氤氲，湿漉漉的发丝贴在白皙泛红的香肩与饱满锁骨上，松垮裹着半湿的白色浴巾露出一侧圆润肩头与修长美腿，肌肤透出晶莹水珠与红晕，神情娇羞而妩媚"
  },
  {
    id: "glamour_wet_shirt_morning",
    cat: "glamour",
    title: "🛏️ 晨光白衬衫半透诱惑",
    desc: "宽松湿润白衬衫微露香肩与蕾丝内搭，跪坐凌乱床单回眸浅笑",
    text: "清晨阳光透过百叶窗洒下光影条纹，仅穿着一件解开数颗纽扣的宽松半透明白衬衫，隐约透出精致蕾丝内搭与丰满曼妙的身材曲线，跪坐在凌乱柔软的白色床单上，双手撑床微微前倾，仰头以迷离撩人的眼神望向镜头"
  },
  {
    id: "glamour_bunny_vip",
    cat: "glamour",
    title: "🐰 午夜霓虹兔女郎侍应",
    desc: "漆皮亮面兔女郎紧身衣配网袜高跟鞋，弯腰端托盘尽显丰盈",
    text: "身穿高光泽黑色漆皮紧身兔女郎连体衣，搭配头顶兔耳发箍、黑色渔网长筒袜与细高跟鞋，傲人的沙漏型丰满身材一览无余，微微弯腰前倾俯视镜头，嘴角勾起坏笑，霓虹紫色氛围灯光打在光滑漆皮与肌肤上"
  },
  {
    id: "glamour_silk_nightgown",
    cat: "glamour",
    title: "🌙 月夜真丝吊带窗边小酌",
    desc: "香槟色露背真丝长睡裙贴合躯体，倚靠落地窗帘轻撩长发",
    text: "深夜落地窗前月色如水，身着一袭极度贴合身体曲线的香槟色大露背真丝吊带长睡裙，面料如流水般垂坠贴附在丰满曲线之上，赤足踩在柔软地毯上，单手轻撩耳畔长发回头顾盼，风情万种"
  },
  {
    id: "glamour_office_afterhours",
    cat: "glamour",
    title: "👠 深夜办公室摘眼镜瞬间",
    desc: "紧身包臀职业套裙配黑丝高跟，松开衬衫领口倚坐办公桌沿",
    text: "城市夜景玻璃幕墙前，身穿剪裁修身的白色紧身衬衫与高腰黑色包臀一步裙，搭配性感黑丝与细跟高跟鞋，加班后慵懒地斜倚在红木办公桌边缘，单手摘下黑框眼镜微微解开领口，释放出成熟御姐的妖娆魅力"
  },
  {
    id: "glamour_rain_soaked_alley",
    cat: "glamour",
    title: "☔ 暴雨湿身薄纱贴肤",
    desc: "雨水浸透薄纱连衣裙紧贴丰满曲线，霓虹街角仰头喘息",
    text: "夏夜暴雨倾盆的霓虹小巷，雨水彻底打湿了轻薄的浅色连衣裙，湿透的布料紧贴着丰满起伏的傲人身材曲线，晶莹水珠顺着锁骨与修长双腿滑落，双手抱臂微颤仰头望向镜头，神情破碎感与性感张力并存"
  },
  {
    id: "glamour_micro_bikini_pool",
    cat: "glamour",
    title: "👙 极简绑带比基尼泳池湿身",
    desc: "布料极少的细带比基尼配湿润肌肤，傲人胸型与纤细腰臀",
    text: "午后私人露天泳池边，身穿布料极简的细绳绑带比基尼，傲人丰满的上围与纤细腰肢、圆润翘臀曲线毕露，全身沾满晶莹水珠在阳光下泛着诱人光泽，跪坐在池边双手拨弄湿发，微张双唇媚眼如丝望向镜头"
  },
  {
    id: "glamour_highleg_swimsuit",
    cat: "glamour",
    title: "🌊 高叉竞泳死库水湿透紧绷",
    desc: "深蓝高叉紧身连体泳衣，勒出饱满曲线与修长美腿",
    text: "室内恒温泳池微光中，身穿剪裁大胆的高叉露背深蓝色紧身竞泳连体泳衣，湿润后紧绷贴合躯体勾勒出极致的丰满腰臀比例，斜倚在池边扶梯上侧身回眸，水滴顺着光滑大腿滑落"
  },
  {
    id: "glamour_sheer_open_robe",
    cat: "glamour",
    title: "🖤 极薄透视黑纱睡袍私语",
    desc: "大敞开前襟的透视黑纱长袍，内搭极简蕾丝文胸与丁字系带",
    text: "昏暗浪漫的卧室暖光下，身披一件几乎完全透明、前襟敞开的极薄黑色真丝薄纱睡袍，内搭超清凉黑色镂空蕾丝文胸与细带内裤，搭配吊带过膝黑丝，侧卧在柔软大床上单手撑腮，眼神迷离勾人"
  },
  {
    id: "glamour_virgin_killer_sweater",
    cat: "glamour",
    title: "🧶 露背毛衣无下装慵懒",
    desc: "大露背高领针织毛衣配过膝白丝，仅遮住臀部边缘",
    text: "暖色调柔和室内光影，仅穿着一件极其清凉的露背露侧乳米白色针织毛衣（无下装，下摆仅勉强遮住圆润臀线），搭配纯白过膝长筒袜，跪坐在地毯上转身回头，露出光滑美背与诱人曲线"
  },
  {
    id: "glamour_strappy_lingerie_mirror",
    cat: "glamour",
    title: "🪞 试衣镜前交叉绑带内衣",
    desc: "黑色交叉绑带镂空情趣内衣，紧勒腰肢展现极致曼妙身姿",
    text: "柔和粉紫氛围灯的私密更衣室全身镜前，身穿设计大胆的黑色交叉绑带镂空内衣套装与蕾丝吊袜带，细带勒出丰满柔嫩的肌肤质感，单手轻扶镜框微微翘臀回眸，眼神充满魅惑与挑逗"
  },
  {
    id: "glamour_postbath_slip_towel",
    cat: "glamour",
    title: "🛁 浴后丝绸浴袍香肩滑落",
    desc: "松散系带的酒红色丝绸浴袍滑落半边，锁骨与深沟若隐若现",
    text: "沐浴后的暖黄浴室柔光中，披着一件松垮系带的酒红色真丝浴袍，衣领滑落露出圆润香肩、大片雪白肌肤与迷人深沟，湿润长发披散在胸前，坐在浴缸边缘赤足轻点地面，娇艳欲滴地望向镜头"
  },

  // 梦幻星空与浪漫夜色 (dream)
  {
    id: "dream_galaxy_float",
    cat: "dream",
    title: "🌌 银河星海漫游",
    desc: "半透明星光薄纱长裙，漂浮浩瀚星云之间，群星与发光水母",
    text: "身穿半透明的梦幻星光薄纱长裙，漂浮在浩瀚无垠的璀璨银河与星云之间，四周环绕着发光的群星与轻盈水母，眼眸倒映着整片宇宙"
  },
  {
    id: "dream_water_mirror",
    cat: "dream",
    title: "🌕 水中月影倒悬",
    desc: "天空之镜平静水面，悬挂梦幻满月，脚下水波反射星辉",
    text: "身处宛如天空之镜的平静水面中央，夜晚夜空中悬挂着巨大梦幻的满月，脚下水波荡漾反射着月色与星辉，裙摆如花瓣在水中散开"
  },
  {
    id: "dream_biolum_forest",
    cat: "dream",
    title: "✨ 萤火菌菇秘境",
    desc: "薄荷绿轻纱裙漫步巨型发光菌菇森林，万千萤火虫环绕仙境",
    text: "穿着森系薄荷绿轻纱裙，漫步在生长着巨大发光菌菇的梦幻原始森林中，成千上万只浅绿色发光萤火虫环绕周身，犹如身处童话仙境"
  },
  {
    id: "dream_crystal_hall",
    cat: "dream",
    title: "💎 水晶镜厅独舞",
    desc: "流光溢彩水晶芭蕾舞裙，古典镜厅大理石地面轻盈旋转起舞",
    text: "身着流光溢彩的水晶芭蕾舞裙，在月光洒落的欧式古典镜厅大理石地面上轻盈旋转起舞，脚尖点地激起淡淡的光斑涟漪"
  },
  {
    id: "dream_sky_whale",
    cat: "dream",
    title: "🐋 云海之巅鲸歌",
    desc: "坐在发光云鲸脊背翱翔粉紫晚霞云海，手提发光灯笼长发飞扬",
    text: "坐在巨大如岛屿般的发光云鲸脊背上，翱翔在粉紫色晚霞与翻滚的云海之上，手里拿着发光的提灯，长发与丝带在天风中飞舞"
  }
];

const ANIME_QUALITY_POS = "masterpiece, best quality, newest, absurdres, highres";
const ANIME_DEFAULT_NEG = "text, watermark, worst quality, old, early, low quality, lowres, signature, username, logo, bad anatomy, extra limbs, extra legs, deformed legs, fused legs, bad feet, missing limbs, disfigured, bad hands, mutated hands, mammal, anthro, furry, ambiguous form, feral, semi-anthro, realistic, photorealistic, 3d, cgi, live action, futanari";

// 工坊顶栏切换
$("tab-standard").onclick = () => {
  currentWorkshopTab = "standard";
  $("tab-standard").className = "nav-page-btn active standard-tab";
  $("tab-anime").className = "nav-page-btn anime-tab";
  $("panel-standard").hidden = false;
  $("panel-anime").hidden = true;
};

$("tab-anime").onclick = () => {
  currentWorkshopTab = "anime";
  $("tab-anime").className = "nav-page-btn active anime-tab";
  $("tab-standard").className = "nav-page-btn standard-tab";
  $("panel-anime").hidden = false;
  $("panel-standard").hidden = true;
  loadLocalModels();
};

// 角色模式切换
const subtabDan = $("btn-subtab-danbooru");
const subtabLora = $("btn-subtab-lora");
const subtabCust = $("btn-subtab-custom");

function setCharSubmode(mode) {
  animeCharSubmode = mode;
  subtabDan.classList.toggle("active", mode === "danbooru");
  subtabLora.classList.toggle("active", mode === "lora");
  subtabCust.classList.toggle("active", mode === "custom");

  $("anime-box-danbooru").hidden = mode !== "danbooru";
  $("anime-box-lora").hidden = mode !== "lora";
  $("anime-box-custom").hidden = mode !== "custom";

  $("anime-char-status").textContent = mode === "danbooru" ? "Danbooru 免LoRA" : mode === "lora" ? "外挂 LoRA 模式" : "自定义 Tag 模式";
}
subtabDan.onclick = () => setCharSubmode("danbooru");
subtabLora.onclick = () => setCharSubmode("lora");
subtabCust.onclick = () => setCharSubmode("custom");

// 渲染角色列表
function renderAnimeCharacters(filter = "all", keyword = "") {
  const container = $("anime-char-grid");
  const kw = keyword.trim().toLowerCase();
  const list = ANIME_CHARACTERS.filter(c => {
    const matchFilter = filter === "all" || c.franchise === filter;
    const matchKw = !kw || c.name.toLowerCase().includes(kw) || c.franchise.toLowerCase().includes(kw) || c.tags.toLowerCase().includes(kw);
    return matchFilter && matchKw;
  });

  if (!list.length) {
    container.innerHTML = '<p class="hint" style="grid-column:1/-1;text-align:center;padding:1.5rem">未找到匹配的角色，请尝试搜索其他关键字或切换分类。</p>';
    return;
  }

  container.innerHTML = list.map(c => {
    const isSel = selectedAnimeChar && selectedAnimeChar.id === c.id;
    const avatarUrl = `/assets/avatars/${c.id}.jpg`;
    return `
      <div class="char-card ${isSel ? 'selected' : ''}" data-id="${c.id}" title="${esc(c.desc)}&#10;${esc(c.tags)}">
        <div class="char-avatar" style="background:${c.color}">
          <img class="char-thumb-img" src="${avatarUrl}" alt="${esc(c.name)}" loading="lazy"
               onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
          <span class="char-avatar-fallback">${c.avatar}</span>
        </div>
        <div class="char-name">${esc(c.name)}</div>
        <div class="char-franchise">${esc(c.franchise)}</div>
      </div>
    `;
  }).join("");

  container.querySelectorAll(".char-card").forEach(el => {
    el.onclick = () => {
      const id = el.dataset.id;
      const char = ANIME_CHARACTERS.find(x => x.id === id);
      selectAnimeCharacter(char);
    };
  });
}

function selectAnimeCharacter(char) {
  selectedAnimeChar = char;
  document.querySelectorAll("#anime-char-grid .char-card").forEach(c => {
    c.classList.toggle("selected", c.dataset.id === char.id);
  });
  $("anime-selected-banner").hidden = false;
  $("anime-selected-name").textContent = `已锁定角色：${char.name} (${char.franchise})`;
  $("anime-selected-tags").textContent = char.tags;
}

$("anime-btn-clear-char").onclick = () => {
  selectedAnimeChar = null;
  document.querySelectorAll("#anime-char-grid .char-card").forEach(c => c.classList.remove("selected"));
  $("anime-selected-banner").hidden = true;
};

// 角色筛选与搜索监听
document.querySelectorAll("#anime-char-filters .char-filter-pill").forEach(pill => {
  pill.onclick = () => {
    document.querySelectorAll("#anime-char-filters .char-filter-pill").forEach(p => p.classList.remove("active"));
    pill.classList.add("active");
    renderAnimeCharacters(pill.dataset.franchise, $("anime-char-search").value);
  };
});

$("anime-char-search").oninput = (e) => {
  const curPill = document.querySelector("#anime-char-filters .char-filter-pill.active");
  const f = curPill ? curPill.dataset.franchise : "all";
  renderAnimeCharacters(f, e.target.value);
};

// 渲染画风卡片
function renderAnimeStyles() {
  const container = $("anime-style-grid");
  container.innerHTML = ANIME_STYLES.map((st, idx) => `
    <div class="style-card-btn ${idx === 0 ? 'active' : ''}" data-id="${st.id}">
      <div class="style-card-title">${esc(st.name)}</div>
      <div class="style-card-sub">${esc(st.sub)}</div>
    </div>
  `).join("");

  selectedAnimeStyle = ANIME_STYLES[0];
  container.querySelectorAll(".style-card-btn").forEach(el => {
    el.onclick = () => {
      container.querySelectorAll(".style-card-btn").forEach(b => b.classList.remove("active"));
      el.classList.add("active");
      selectedAnimeStyle = ANIME_STYLES.find(s => s.id === el.dataset.id);
    };
  });
}

// 渲染二创灵感气泡
function renderAnimeInspirations() {
  const pool = $("anime-inspiration-tags");
  pool.innerHTML = ANIME_INSPIRATIONS.map(text => `
    <span class="tag-chip anime-insp-chip" data-text="${esc(text)}">${esc(text.split("，")[0])}</span>
  `).join("");

  pool.querySelectorAll(".anime-insp-chip").forEach(chip => {
    chip.onclick = () => {
      const cur = $("anime-prompt-zh").value.trim();
      const txt = chip.dataset.text;
      $("anime-prompt-zh").value = cur ? `${cur}，${txt}` : txt;
      chip.style.borderColor = "#ec4899";
      setTimeout(() => chip.style.borderColor = "var(--border)", 600);
    };
  });
}

// 编译为 Danbooru Tags 逻辑
$("anime-btn-compile").onclick = async () => {
  const zh = $("anime-prompt-zh").value.trim();
  const btn = $("anime-btn-compile");
  const txt = $("anime-compile-text");
  const st = $("anime-compile-status");

  btn.disabled = true;
  txt.textContent = "AI 正在编译 Danbooru Tags…";
  st.textContent = "正在调用 LLM 编译…";
  st.className = "hint";

  try {
    const isFreeOutfit = $("anime-custom-outfit-toggle") ? $("anime-custom-outfit-toggle").checked : true;
    let charTags = "";
    if (animeCharSubmode === "danbooru" && selectedAnimeChar) {
      charTags = (isFreeOutfit && selectedAnimeChar.body_tags) ? selectedAnimeChar.body_tags : selectedAnimeChar.tags;
      if (isFreeOutfit && selectedAnimeChar.neg_outfit) {
        let neg = $("anime-negative-prompt").value.trim();
        if (!neg.includes(selectedAnimeChar.neg_outfit)) {
          $("anime-negative-prompt").value = neg ? `${neg}, ${selectedAnimeChar.neg_outfit}` : selectedAnimeChar.neg_outfit;
        }
      }
    } else if (animeCharSubmode === "lora") {
      const trigger = $("anime-lora-trigger").value.trim();
      if (trigger) charTags = trigger;
    } else if (animeCharSubmode === "custom") {
      charTags = $("anime-custom-tags").value.trim();
    }

    const styleTags = selectedAnimeStyle ? selectedAnimeStyle.tags : "";

    let compiledConcept = "";
    if (zh) {
      const res = await api("/api/prompt/optimize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: zh,
          style: "danbooru",
          mode: "image",
          aspect: getAspectHint($("anime-size-select") ? $("anime-size-select").value : "")
        })
      });
      if (res.ok && res.prompt_en && !/[\u3400-\u9fff]/.test(res.prompt_en)) {
        compiledConcept = res.prompt_en;
      } else {
        st.textContent = "❌ 编译失败：" + (res.error || "未能转写为英文");
        st.className = "hint warn";
        alert("⚠️ 提示词翻译/编译未成功：" + (res.error || "未能获取英文标签") +
              "\n\n请先在右上角【⚙️ 设置】中测试 LLM 连接，或直接在英文框中填写英文标签。");
        return;
      }
    }

    const pieces = [ANIME_QUALITY_POS];
    if (styleTags) pieces.push(styleTags);
    if (charTags) pieces.push(charTags);
    if (compiledConcept) pieces.push(compiledConcept);

    const finalTags = pieces.filter(Boolean).join(", ");
    $("anime-prompt-en").value = finalTags;
    st.textContent = "✅ 编译完成！已转为精准 Danbooru 标签。";
    st.className = "hint ok";
    showToast("Danbooru 提示词编译完成，可直接生成", "success");
  } catch (err) {
    st.textContent = "❌ 编译失败：" + err.message;
    st.className = "hint warn";
    showToast("编译失败：" + err.message, "error");
  } finally {
    btn.disabled = false;
    txt.textContent = "编译为 Danbooru 提示词";
  }
};

$("anime-btn-clear-en").onclick = () => {
  $("anime-prompt-en").value = "";
};

// 触发二次元生成
async function triggerAnimeGeneration() {
  if (isSubmitting) return;

  const promptZh = $("anime-prompt-zh").value.trim();
  let promptEn = $("anime-prompt-en").value.trim();

  const isFreeOutfit = $("anime-custom-outfit-toggle") ? $("anime-custom-outfit-toggle").checked : true;

  let charTags = "";
  if (animeCharSubmode === "danbooru" && selectedAnimeChar) {
    charTags = (isFreeOutfit && selectedAnimeChar.body_tags) ? selectedAnimeChar.body_tags : selectedAnimeChar.tags;
  } else if (animeCharSubmode === "lora") {
    const trigger = $("anime-lora-trigger").value.trim();
    if (trigger) charTags = trigger;
  } else if (animeCharSubmode === "custom") {
    charTags = $("anime-custom-tags").value.trim();
  }

  if (!promptZh && !promptEn && !charTags) {
    alert("请先选择角色或输入二创场景描述！");
    return;
  }

  // 核心改进：若用户未手动点击编译，但输入了中文二创脑洞，在提交前自动调用 AI 编译为 Danbooru 标签
  const hasChinese = /[\u3400-\u9fff]/.test(promptZh) || /[\u3400-\u9fff]/.test(promptEn);
  if (hasChinese && !promptEn) {
    $("anime-compile-status").textContent = "正在调用 AI 自动编译 Danbooru 提示词…";
    $("anime-compile-status").className = "hint";
    try {
      const res = await api("/api/prompt/optimize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: promptZh,
          style: "danbooru",
          mode: "image",
          aspect: getAspectHint($("anime-size-select") ? $("anime-size-select").value : "")
        })
      });
      if (res.ok && res.prompt_en && !/[\u3400-\u9fff]/.test(res.prompt_en)) {
        const styleTags = selectedAnimeStyle ? selectedAnimeStyle.tags : "";
        const pieces = [ANIME_QUALITY_POS];
        if (styleTags) pieces.push(styleTags);
        if (charTags) pieces.push(charTags);
        pieces.push(res.prompt_en);
        promptEn = pieces.filter(Boolean).join(", ");
        $("anime-prompt-en").value = promptEn;
        $("anime-compile-status").textContent = "✅ 已自动编译为精准 Danbooru 标签！";
        $("anime-compile-status").className = "hint ok";
      } else {
        alert("⚠️ 提示词翻译/编译未成功：" + (res.error || "LLM 服务未响应") +
              "\n\n原因：二次元与 SDXL 模型无法识别中文，生搬中文会导致衣服与动作丢失、画面崩坏。\n建议在右上角【⚙️ 设置】中测试 LLM 连接，或直接在英文框中填写英文标签。");
        return;
      }
    } catch (err) {
      alert("⚠️ 提示词编译请求异常：" + err.message + "\n请检查网络或 LLM 配置。");
      return;
    }
  } else if (!promptEn) {
    const styleTags = selectedAnimeStyle ? selectedAnimeStyle.tags : "";
    const pieces = [ANIME_QUALITY_POS];
    if (styleTags) pieces.push(styleTags);
    if (charTags) pieces.push(charTags);
    if (promptZh) pieces.push(promptZh);
    promptEn = pieces.filter(Boolean).join(", ");
  }

  // 如果开启了自由换装模式，自动向负面词中追加角色的原版服饰/道具（如 capelet, wand, staff）
  let negPrompt = $("anime-negative-prompt").value.trim();
  if (isFreeOutfit && selectedAnimeChar && selectedAnimeChar.neg_outfit) {
    if (!negPrompt.includes(selectedAnimeChar.neg_outfit)) {
      negPrompt = negPrompt ? `${negPrompt}, ${selectedAnimeChar.neg_outfit}` : selectedAnimeChar.neg_outfit;
    }
  }

  const [w, h] = $("anime-size-select").value.split("x").map(Number);
  const ckpt = $("anime-checkpoint-select").value;
  const lora = animeCharSubmode === "lora" ? $("anime-lora-select").value : null;
  const loraStrength = +$("anime-lora-strength").value || 0.85;

  const body = {
    mode: "image",
    prompt: promptZh || promptEn,
    prompt_en: promptEn,
    style: "danbooru",
    negative_prompt: negPrompt,
    width: w,
    height: h,
    steps: +$("anime-steps").value || 20,
    cfg: +$("anime-cfg").value || 7.0,
    sampler: $("anime-sampler").value || "dpmpp_2m_sde",
    scheduler: $("anime-scheduler").value || "karras",
    lightning: false,
    upscale_1080p: $("anime-toggle-upscale-1080p") ? $("anime-toggle-upscale-1080p").checked : false,
    checkpoint: ckpt || null,
    lora_name: lora || null,
    lora_strength: loraStrength,
    seed: +$("anime-seed").value || 0,
    denoise: 1.0,
    strength: 1.0,
    ref: null,
  };

  executeJob(body, $("anime-go-btn"), $("anime-go-text"), $("anime-go-icon"), "开始生成二次元二创作品", "🌸");
}

// 负面提示词初始化与 NSFW 开关（持久化记住用户的开关状态）
(function initAnimeNsfwFilter() {
  const el = $("anime-nsfw-filter");
  if (!el) return;
  try {
    const saved = localStorage.getItem("comfyweb_anime_nsfw_filter");
    if (saved !== null) el.checked = saved === "1";
  } catch (_) {}
})();

function updateAnimeNegativePrompt() {
  const el = $("anime-nsfw-filter");
  const isFilter = el ? el.checked : false;
  try { localStorage.setItem("comfyweb_anime_nsfw_filter", isFilter ? "1" : "0"); } catch (_) {}
  const neg = isFilter
    ? `${ANIME_DEFAULT_NEG}, nsfw`
    : `${ANIME_DEFAULT_NEG}, censored, bar censor, mosaic censoring`;
  $("anime-negative-prompt").value = neg;
}
$("anime-nsfw-filter").onchange = updateAnimeNegativePrompt;

// 种子与滑块监听
$("anime-btn-rand-seed").onclick = () => $("anime-seed").value = Math.floor(Math.random() * 2147483647);
$("anime-btn-zero-seed").onclick = () => $("anime-seed").value = 0;
$("anime-lora-strength").oninput = () => {
  $("anime-lora-strength-val").textContent = (+ $("anime-lora-strength").value).toFixed(2);
};

// 场景库下拉选择初始化
function initAnimeScenarios() {
  const catSelect = $("anime-scenario-cat");
  const sceneSelect = $("anime-scenario-select");
  if (!catSelect || !sceneSelect) return;

  function populateScenarios(cat = "all") {
    const filtered = cat === "all" ? ANIME_SCENARIOS : ANIME_SCENARIOS.filter(s => s.cat === cat);
    sceneSelect.innerHTML = `<option value="">-- 点击选择精选场景 (${filtered.length}款) --</option>` +
      filtered.map(s => `<option value="${s.id}">${s.title} · ${esc(s.desc)}</option>`).join("");
  }

  catSelect.onchange = () => {
    populateScenarios(catSelect.value);
  };

  sceneSelect.onchange = () => {
    const id = sceneSelect.value;
    if (!id) return;
    const item = ANIME_SCENARIOS.find(s => s.id === id);
    if (!item) return;

    $("anime-prompt-zh").value = item.text;
    showToast(`已应用场景：${item.title}`);
  };

  populateScenarios("all");
}

// Checkpoint 底模指南折叠卡片
function initAnimeCkptGuide() {
  const toggle = $("anime-ckpt-guide-toggle");
  const content = $("anime-ckpt-guide-content");
  const arrow = $("anime-ckpt-guide-arrow");
  if (!toggle || !content) return;

  toggle.onclick = () => {
    const isHidden = content.hidden;
    content.hidden = !isHidden;
    if (arrow) arrow.textContent = isHidden ? "收起说明 ▲" : "展开解析 ▼";
  };
}

let selectedAnimeLora = null;

// 渲染 LoRA 视觉卡片网格
function renderAnimeLoraCards(loraDetails) {
  const container = $("anime-lora-grid");
  const countEl = $("anime-lora-count");
  if (!container) return;

  if (!loraDetails || !loraDetails.length) {
    container.innerHTML = `
      <div style="grid-column:1/-1;text-align:center;padding:1.5rem;color:var(--fg-muted);font-size:.78rem">
        未检测到本地 LoRA 模型。<br>请将 <code>.safetensors</code> 放入 <code>ComfyUI/models/loras/</code> 目录。
      </div>
    `;
    if (countEl) countEl.textContent = "未安装 LoRA";
    $("anime-lora-hint").innerHTML = `💡 检测到本地暂无 LoRA 文件。可直接使用「Danbooru 角色库」免 LoRA 模式。`;
    return;
  }

  if (countEl) countEl.textContent = `已检测到 ${loraDetails.length} 个模型`;
  $("anime-lora-hint").innerHTML = `✅ 已从本地检测到 <b>${loraDetails.length}</b> 个 LoRA 模型，点击下方卡片即可快速选用。`;

  container.innerHTML = loraDetails.map(item => {
    const isSel = selectedAnimeLora === item.name;
    const baseName = item.name.replace(/\.[^/.]+$/, "");
    const previewHtml = item.preview
      ? `<img src="${item.preview}" alt="${esc(item.name)}" loading="lazy" onerror="this.parentElement.innerHTML='<span style=\\'font-size:2rem;color:#f472b6\\'>🧩</span>';" />`
      : `<span style="font-size:1.8rem;color:var(--anime)">🧩</span>`;

    const lightningBadge = item.is_lightning
      ? `<span class="lora-card-badge" style="background:rgba(234,179,8,0.85);color:#000;font-weight:700">⚡ 4步极速</span>`
      : `<span class="lora-card-badge">${item.size_mb} MB</span>`;

    return `
      <div class="lora-card ${isSel ? 'active' : ''}" data-name="${esc(item.name)}" title="${esc(item.name)} (${item.size_mb} MB)">
        <div class="lora-card-preview">
          ${previewHtml}
          ${lightningBadge}
        </div>
        <div class="lora-card-title">${esc(baseName)}</div>
        <div class="lora-card-meta">
          <span>${item.is_lightning ? 'Lightning' : '二次元LoRA'}</span>
          <span style="color:var(--anime);font-weight:600">${isSel ? '已选用' : '点击选用'}</span>
        </div>
      </div>
    `;
  }).join("");

  container.querySelectorAll(".lora-card").forEach(card => {
    card.onclick = () => {
      const name = card.dataset.name;
      if (selectedAnimeLora === name) {
        selectedAnimeLora = null;
        $("anime-lora-select").value = "";
        showToast("已取消选用 LoRA", "warn");
      } else {
        selectedAnimeLora = name;
        $("anime-lora-select").value = name;

        // 针对不同 LoRA 智能配置最佳权重与触发词
        const nameLower = name.toLowerCase();
        if (nameLower.includes("frieren")) {
          $("anime-lora-strength").value = 0.85;
          $("anime-lora-strength-val").textContent = "0.85";
          if (!$("anime-lora-trigger").value.trim()) {
            $("anime-lora-trigger").value = "frieren, elf, white hair, twintails";
          }
          showToast(`已选用芙莉莲 LoRA，推荐权重 0.85`);
        } else if (nameLower.includes("style") || nameLower.includes("enhancer")) {
          $("anime-lora-strength").value = 0.60;
          $("anime-lora-strength-val").textContent = "0.60";
          showToast(`已选用风格增强 LoRA，推荐权重 0.60`);
        } else if (nameLower.includes("lightning")) {
          $("anime-lora-strength").value = 1.0;
          $("anime-lora-strength-val").textContent = "1.00";
          showToast(`已选用 4 步极速 Lightning LoRA`);
        } else {
          showToast(`已选用 LoRA：${name}`);
        }
      }

      // 同步卡片高亮样式
      container.querySelectorAll(".lora-card").forEach(c => {
        const isMatch = c.dataset.name === selectedAnimeLora;
        c.classList.toggle("active", isMatch);
        const metaSpan = c.querySelector(".lora-card-meta span:last-child");
        if (metaSpan) metaSpan.textContent = isMatch ? "已选用" : "点击选用";
      });
    };
  });
}

// 根据底模文件名推断架构与最适分辨率
function getCheckpointMeta(name) {
  const n = (name || "").toLowerCase();
  if (/ltx-video|svd|wan|hunyuan.*video/i.test(n)) {
    return {
      tag: "视频模型",
      hint: "该文件为视频底模，仅用于视频生成。",
      isAnime: false,
      isVideo: true,
    };
  }
  if (/xl|pony|illustrious|noob|wai|animagine/i.test(n)) {
    const isAnime = /wai|illustrious|noob|anime|pony|animagine/i.test(n);
    return {
      tag: `SDXL${isAnime ? " 二次元" : ""} · 推荐 832×1216`,
      hint: "推荐分辨率：832×1216（竖屏）/ 1024×1024（方图）",
      isAnime,
      isVideo: false,
    };
  }
  const isAnime = /meina|hassaku|anything|counterfeit|abyss|pastel/i.test(n);
  return {
    tag: `SD1.5${isAnime ? " 二次元" : " 写实"} · 推荐 512×768 / 512×512`,
    hint: "推荐分辨率：512×768（竖屏）/ 512×512（方图）/ 768×512（横屏）· 20 步 + DPM++ 2M SDE",
    isAnime,
    isVideo: false,
  };
}

function updateStdCkptHint(applyBestSize = true) {
  const sel = $("std-checkpoint-select");
  const hintEl = $("std-ckpt-res-hint");
  if (!sel || !hintEl) return;
  const val = sel.value;
  if (!val) {
    hintEl.textContent = "";
    return;
  }
  const meta = getCheckpointMeta(val);
  hintEl.textContent = meta.hint;
  if (applyBestSize) {
    const bestSize = "512x512";
    if ($("size")) $("size").value = bestSize;
    document.querySelectorAll("#p-image-size .ratio-btn").forEach(b => b.classList.toggle("active", b.dataset.wh === bestSize));
  }
}

function updateAnimeCkptHint(applyBestSize = true) {
  const sel = $("anime-checkpoint-select");
  const hintEl = $("anime-ckpt-res-hint");
  if (!sel || !hintEl) return;
  const val = sel.value;
  if (!val) {
    hintEl.textContent = "";
    return;
  }
  const meta = getCheckpointMeta(val);
  hintEl.textContent = meta.hint;
  if (applyBestSize) {
    const bestSize = /xl|pony|illustrious|noob|wai|animagine/i.test(val) ? "832x1216" : "512x768";
    const sizeSel = $("anime-size-select");
    if (sizeSel) {
      sizeSel.value = bestSize;
      document.querySelectorAll(".anime-ratio-btn").forEach(b => b.classList.toggle("active", b.dataset.wh === bestSize));
    }
  }
}

// 动态获取本地 Checkpoints 和 LoRAs
async function loadLocalModels() {
  try {
    const res = await api("/api/models");
    const allCkpts = res.checkpoints || [];
    const imageCkpts = allCkpts.filter(c => !getCheckpointMeta(c).isVideo);
    const ckpts = imageCkpts.length ? imageCkpts : allCkpts;
    const loras = res.loras || [];
    const loraDetails = res.lora_details || [];
    const current = res.current_checkpoint || "";

    // 1. 常规工坊默认模型与推荐分辨率
    const stdCkptSelect = $("std-checkpoint-select");
    if (stdCkptSelect) {
      if (ckpts.length) {
        const defaultStd = ckpts.find(c => c === current) || ckpts.find(c => !getCheckpointMeta(c).isAnime) || ckpts[0];
        stdCkptSelect.innerHTML = ckpts.map(c => {
          const meta = getCheckpointMeta(c);
          const label = `${c} [${meta.tag}]`;
          return `<option value="${esc(c)}" ${c === defaultStd ? 'selected' : ''}>${esc(label)}</option>`;
        }).join("");
        stdCkptSelect.value = defaultStd;
        stdCkptSelect.onchange = () => updateStdCkptHint(false);
        updateStdCkptHint(true);
      } else {
        stdCkptSelect.innerHTML = `<option value="">未找到 Checkpoint 模型</option>`;
      }
    }

    // 2. 二次元工坊默认模型与推荐分辨率
    const ckptSelect = $("anime-checkpoint-select");
    if (ckptSelect) {
      if (ckpts.length) {
        const defaultAnime = ckpts.find(c => /meina/i.test(c)) || ckpts.find(c => /hassaku/i.test(c)) || ckpts.find(c => getCheckpointMeta(c).isAnime) || current || ckpts[0];
        ckptSelect.innerHTML = ckpts.map(c => {
          const meta = getCheckpointMeta(c);
          const label = `${c} [${meta.tag}]`;
          return `<option value="${esc(c)}" ${c === defaultAnime ? 'selected' : ''}>${esc(label)}</option>`;
        }).join("");
        ckptSelect.value = defaultAnime;
        ckptSelect.onchange = () => updateAnimeCkptHint(true);
        updateAnimeCkptHint(true);
      } else {
        ckptSelect.innerHTML = `<option value="">未找到 Checkpoint 模型</option>`;
      }
    }

    const loraSelect = $("anime-lora-select");
    if (loras.length) {
      loraSelect.innerHTML = `<option value="">-- 请选择 LoRA 模型 --</option>` +
        loras.map(l => `<option value="${esc(l)}">${esc(l)}</option>`).join("");
    } else {
      loraSelect.innerHTML = `<option value="">(本地 models/loras 目录下暂无模型)</option>`;
    }

    // 渲染 LoRA 视觉卡片网格
    renderAnimeLoraCards(loraDetails);
  } catch (err) {
    console.warn("加载本地模型失败:", err);
  }
}

// 页面初始化
renderAnimeCharacters();
renderAnimeStyles();
renderAnimeInspirations();
function consumePendingGalleryReuse() {
  try {
    const raw = localStorage.getItem("comfyweb_pending_reuse");
    if (!raw) return;
    localStorage.removeItem("comfyweb_pending_reuse");
    const job = JSON.parse(raw);
    if (job && typeof job === "object") {
      applyReuseFromJob(job);
    }
  } catch (_) {}
}

initAnimeScenarios();
initAnimeCkptGuide();
updateAnimeNegativePrompt();
loadLocalModels().then(consumePendingGalleryReuse);

// 本地 LM Studio 无限制翻译小模型启停与状态刷新
let _lmsBusy = false;
async function refreshLmsStatus() {
  const pill = $("lms-status-pill");
  const dot = $("lms-dot");
  const txt = $("lms-text");
  const modalSt = $("lms-modal-status");
  if (!pill && !modalSt) return;
  try {
    const st = await api("/api/lmstudio/status");
    const loaded = Boolean(st.target_loaded);
    const srv = Boolean(st.server_running);
    if (pill && dot && txt) {
      dot.className = "status-dot " + (loaded ? "green" : (srv ? "yellow" : "red"));
      txt.textContent = loaded ? "本地翻译: 运行中" : (srv ? "本地翻译: 未加载" : "本地翻译: 已停止");
      pill.dataset.loaded = loaded ? "1" : "0";
    }
    if (modalSt) {
      if (!st.installed) {
        modalSt.textContent = "未检测到 LM Studio CLI (lms.exe)";
      } else if (loaded) {
        modalSt.textContent = `✅ 运行中 · ${st.target_model} (纯CPU · 0显存占用)`;
        modalSt.style.color = "#34d399";
      } else if (srv) {
        modalSt.textContent = `⏸️ 服务端口 1234 在线，但模型未加载`;
        modalSt.style.color = "#fbbf24";
      } else {
        modalSt.textContent = `⏹️ 已停止 (点击「启动加载」可一键拉起)`;
        modalSt.style.color = "#94a3b8";
      }
    }
  } catch (e) {
    if (dot) dot.className = "status-dot red";
    if (txt) txt.textContent = "本地翻译: 离线";
  }
}

async function startLmsService() {
  if (_lmsBusy) return;
  _lmsBusy = true;
  const dot = $("lms-dot");
  const txt = $("lms-text");
  const modalSt = $("lms-modal-status");
  if (dot) dot.className = "status-dot yellow";
  if (txt) txt.textContent = "本地翻译: 启动中…";
  if (modalSt) modalSt.textContent = "⏳ 正在启动 LM Studio 并以纯 CPU 加载 3B 模型…";
  try {
    const res = await api("/api/lmstudio/start", { method: "POST", body: JSON.stringify({}) });
    if (!res.ok) {
      alert("启动本地翻译模型失败: " + (res.error || "未知错误"));
    }
  } catch (e) {
    alert("启动请求失败: " + e.message);
  } finally {
    _lmsBusy = false;
    await refreshLmsStatus();
  }
}

async function stopLmsService() {
  if (_lmsBusy) return;
  _lmsBusy = true;
  const dot = $("lms-dot");
  const txt = $("lms-text");
  const modalSt = $("lms-modal-status");
  if (dot) dot.className = "status-dot yellow";
  if (txt) txt.textContent = "本地翻译: 卸载中…";
  if (modalSt) modalSt.textContent = "⏳ 正在卸载模型释放内存…";
  try {
    const res = await api("/api/lmstudio/stop", { method: "POST", body: JSON.stringify({}) });
    if (!res.ok) {
      alert("卸载本地翻译模型失败: " + (res.error || "未知错误"));
    }
  } catch (e) {
    alert("卸载请求失败: " + e.message);
  } finally {
    _lmsBusy = false;
    await refreshLmsStatus();
  }
}

function initLmsControls() {
  const pill = $("lms-status-pill");
  if (pill) {
    pill.onclick = () => {
      if (pill.dataset.loaded === "1") {
        stopLmsService();
      } else {
        startLmsService();
      }
    };
  }
  const btnStart = $("btn-lms-start");
  const btnStop = $("btn-lms-stop");
  if (btnStart) btnStart.onclick = startLmsService;
  if (btnStop) btnStop.onclick = stopLmsService;
  refreshLmsStatus();
  setInterval(refreshLmsStatus, 10000);
}

// 多账户认证、首页公开画廊与权限控制
let _authMode = "login";
let _workspaceInitialized = false;

let _showcaseTimer = null;
let _showcaseIdx = 0;
let _showcaseKeyHandler = null;
let _showcaseRevealObserver = null;

function initShowcaseReveal() {
  const targets = document.querySelectorAll("#public-showcase-page .reveal-on-scroll");
  if (!targets.length) return;
  if (_showcaseRevealObserver) _showcaseRevealObserver.disconnect();
  if (!("IntersectionObserver" in window)) {
    targets.forEach(el => el.classList.add("is-visible"));
    return;
  }
  _showcaseRevealObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add("is-visible");
        _showcaseRevealObserver.unobserve(entry.target);
      }
    });
  }, { threshold: 0.12, rootMargin: "0px 0px -40px 0px" });
  targets.forEach(el => _showcaseRevealObserver.observe(el));
}

async function loadPublicShowcase() {
  const grid = $("showcase-grid");
  const deck = $("showcase-deck");
  const dotsEl = $("showcase-dots");
  if (!grid) return;
  initShowcaseReveal();
  try {
    const items = await api("/api/showcase");
    if (!items.length) {
      grid.innerHTML = '<p class="hint">暂无公开示例图片</p>';
      return;
    }

    grid.innerHTML = items.map((it, i) => `
      <div class="deck-card" data-idx="${i}">
        <img src="${esc(it.url)}" alt="${esc(it.title)}" decoding="async" />
        <div class="deck-card-info">
          <div class="deck-card-title">${esc(it.title)}</div>
          <div class="deck-card-model">${esc(it.model)}</div>
          <div class="deck-card-meta">${esc(it.style)} · ${esc(it.size)}</div>
        </div>
      </div>
    `).join("");

    if (dotsEl) {
      dotsEl.innerHTML = items.map((_, i) => `<button class="showcase-dot ${i === 0 ? "active" : ""}" type="button" aria-label="切换到第 ${i + 1} 张" data-idx="${i}"></button>`).join("");
    }

    const cards = Array.from(grid.querySelectorAll(".deck-card"));
    const updateDeck = (idx) => {
      const n = items.length;
      _showcaseIdx = ((idx % n) + n) % n;
      const prevIdx = (_showcaseIdx - 1 + n) % n;
      const nextIdx = (_showcaseIdx + 1) % n;
      cards.forEach((c, i) => {
        c.classList.remove("is-center", "is-prev", "is-next", "is-back");
        if (i === _showcaseIdx) c.classList.add("is-center");
        else if (i === prevIdx) c.classList.add("is-prev");
        else if (i === nextIdx) c.classList.add("is-next");
        else c.classList.add("is-back");
      });
      if (dotsEl) {
        dotsEl.querySelectorAll(".showcase-dot").forEach((d, i) => d.classList.toggle("active", i === _showcaseIdx));
      }
    };

    updateDeck(0);

    let isDeckHovered = false;
    const startAuto = () => {
      if (_showcaseTimer) clearInterval(_showcaseTimer);
      _showcaseTimer = setInterval(() => updateDeck(_showcaseIdx + 1), 3800);
    };
    const stopAuto = () => {
      if (_showcaseTimer) { clearInterval(_showcaseTimer); _showcaseTimer = null; }
    };
    const goTo = (idx) => {
      updateDeck(idx);
      if (!isDeckHovered) startAuto();
    };
    startAuto();

    if (deck) {
      deck.onmouseenter = () => { isDeckHovered = true; stopAuto(); };
      deck.onmouseleave = () => { isDeckHovered = false; startAuto(); };

      // 移动端 / 触控板左右滑动切牌
      let touchStartX = 0;
      deck.ontouchstart = (e) => {
        if (e.touches && e.touches.length === 1) {
          touchStartX = e.touches[0].clientX;
          stopAuto();
        }
      };
      deck.ontouchend = (e) => {
        if (!touchStartX || !e.changedTouches || !e.changedTouches.length) return;
        const dx = e.changedTouches[0].clientX - touchStartX;
        touchStartX = 0;
        if (Math.abs(dx) > 40) {
          goTo(dx > 0 ? _showcaseIdx - 1 : _showcaseIdx + 1);
        } else {
          startAuto();
        }
      };
    }

    cards.forEach(c => {
      c.onclick = () => {
        const targetIdx = +c.dataset.idx;
        if (targetIdx !== _showcaseIdx) goTo(targetIdx);
      };
    });
    if (dotsEl) {
      dotsEl.querySelectorAll(".showcase-dot").forEach(d => {
        d.onclick = () => goTo(+d.dataset.idx);
      });
    }
    if ($("showcase-prev")) $("showcase-prev").onclick = () => goTo(_showcaseIdx - 1);
    if ($("showcase-next")) $("showcase-next").onclick = () => goTo(_showcaseIdx + 1);

    if (_showcaseKeyHandler) window.removeEventListener("keydown", _showcaseKeyHandler);
    _showcaseKeyHandler = (e) => {
      if (currentUser) return;
      if ($("auth-modal") && $("auth-modal").classList.contains("open")) return;
      if (e.key === "ArrowLeft") goTo(_showcaseIdx - 1);
      else if (e.key === "ArrowRight") goTo(_showcaseIdx + 1);
    };
    window.addEventListener("keydown", _showcaseKeyHandler);
  } catch (e) {
    grid.innerHTML = `<p class="hint">示例画廊加载失败: ${esc(e.message)}</p>`;
  }
}

async function loadAdminUsersFilter() {
  const sel = $("admin-owner-filter");
  if (!sel || !currentUser || currentUser.role !== "admin") return;
  const reqSeq = _authSessionSeq;
  try {
    const users = await api(`/api/auth/users?_t=${Date.now()}`, { cache: "no-store" });
    if (reqSeq !== _authSessionSeq || !currentUser || currentUser.role !== "admin") return;
    sel.innerHTML = `<option value="">我的工作台</option><option value="__all__">全部用户作品</option>` +
      users.map(u => `<option value="${esc(u.username)}">${esc(u.username)}${u.role === "admin" ? " (管理员)" : ""}</option>`).join("");
    sel.value = "";
    sel.onchange = refreshGallery;
  } catch (_) {}
}

function resetUserWorkspaceState(isAuth) {
  _authSessionSeq += 1;

  // 1. 停止上一账号的轮询与计时器
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
  if (queuePollTimer) { clearInterval(queuePollTimer); queuePollTimer = null; }
  currentRunningJobId = null;
  currentTrackedJobId = null;

  // 2. 清空主展示台与任务队列视图
  currentHeroJob = null;
  if ($("hero-result-view")) { $("hero-result-view").hidden = true; $("hero-result-view").innerHTML = ""; }
  if ($("hero-generating-view")) $("hero-generating-view").hidden = true;
  if ($("hero-info")) $("hero-info").hidden = true;
  if ($("hero-placeholder")) { $("hero-placeholder").hidden = false; $("hero-placeholder").style.display = "flex"; }
  if ($("queue-running-bar")) $("queue-running-bar").hidden = true;
  if ($("queue-count-badge")) $("queue-count-badge").hidden = true;
  if ($("queue-list")) $("queue-list").innerHTML = "";
  if ($("queue-status-title")) $("queue-status-title").textContent = "生成队列空闲 · 随时可添加任务";
  if ($("queue-pulse-dot")) $("queue-pulse-dot").className = "queue-pulse-dot idle";

  // 3. 彻底清空画廊数据、灯箱、管理员筛选与参考图缓存
  galleryData = [];
  if (typeof lightboxItems !== "undefined") lightboxItems = [];
  if ($("gallery-lightbox-modal")) $("gallery-lightbox-modal").classList.remove("open");
  if ($("gallery-grid")) $("gallery-grid").innerHTML = isAuth ? '<p class="hint">正在加载我的画廊…</p>' : "";
  if ($("admin-owner-filter")) $("admin-owner-filter").value = "";

  selectedRef = null;
  refNaturalDims = null;
  if ($("ref-grid")) {
    delete $("ref-grid").dataset.loaded;
    $("ref-grid")._items = [];
    $("ref-grid").innerHTML = '<p class="hint">加载中…</p>';
  }
  if ($("ref-preview-bar")) $("ref-preview-bar").hidden = true;
  if ($("logs-terminal")) $("logs-terminal").textContent = "等待启动…";

  try { localStorage.setItem("comfyweb_gallery_sync", String(Date.now())); } catch (_) {}
}

function applyAuthUI(user) {
  currentUser = user || null;
  const isAuth = Boolean(currentUser);
  const isAdmin = Boolean(currentUser && currentUser.role === "admin");

  resetUserWorkspaceState(isAuth);

  document.body.classList.toggle("public-landing", !isAuth);
  if (isAuth && _showcaseTimer) {
    clearInterval(_showcaseTimer);
    _showcaseTimer = null;
  }

  if ($("public-showcase-page")) $("public-showcase-page").hidden = isAuth;
  if ($("main-workspace")) $("main-workspace").hidden = !isAuth;
  if ($("auth-open-btn")) $("auth-open-btn").hidden = isAuth;
  if ($("header-auth-tip")) $("header-auth-tip").hidden = isAuth;
  if ($("auth-user-pill")) $("auth-user-pill").hidden = !isAuth;
  if ($("auth-user-label") && currentUser) {
    $("auth-user-label").textContent = `${isAdmin ? "👑" : "👤"} ${currentUser.nickname || currentUser.username}`;
  }

  // 非管理员隐藏系统配置、LM Studio 启停与打开目录按钮
  if ($("open-settings-btn")) $("open-settings-btn").hidden = !isAdmin;
  if ($("lms-status-pill")) $("lms-status-pill").hidden = !isAdmin;
  if ($("llm-status-pill")) $("llm-status-pill").hidden = !isAdmin;
  if ($("btn-open-folder")) $("btn-open-folder").hidden = !(isAdmin && isLocalHostClient());
  if ($("hero-open-folder-btn")) $("hero-open-folder-btn").hidden = !(isAdmin && isLocalHostClient());
  if ($("admin-owner-filter")) $("admin-owner-filter").hidden = !isAdmin;

  if (isAuth) {
    if (!_workspaceInitialized) {
      _workspaceInitialized = true;
      checkSystemStatus();
      initQueueSystem();
      if (isAdmin) initLmsControls();
    } else {
      initQueueSystem();
      if (isAdmin) initLmsControls();
    }
    if (isAdmin) loadAdminUsersFilter();
    if (useRef) loadPresets("ours");
    pollHardwareMonitor();
    refreshGallery();
  } else {
    loadPublicShowcase();
  }
}

function openAuthModal(mode = "login") {
  _authMode = mode;
  const isReg = mode === "register";
  if ($("auth-modal-title")) $("auth-modal-title").textContent = isReg ? "📝 注册私人工作台账号" : "🔐 登录私人工作台";
  if ($("auth-submit-btn")) $("auth-submit-btn").textContent = isReg ? "注册并进入工作台" : "立即登录";
  if ($("auth-tab-login")) $("auth-tab-login").className = isReg ? "btn-ghost" : "btn-magic";
  if ($("auth-tab-register")) $("auth-tab-register").className = isReg ? "btn-magic" : "btn-ghost";
  if ($("auth-error-msg")) $("auth-error-msg").textContent = "";
  if ($("auth-modal")) $("auth-modal").classList.add("open");
}

async function initAuth() {
  if ($("auth-open-btn")) $("auth-open-btn").onclick = () => openAuthModal("login");
  if ($("showcase-login-btn")) $("showcase-login-btn").onclick = () => openAuthModal("login");
  if ($("showcase-register-btn")) $("showcase-register-btn").onclick = () => openAuthModal("register");
  if ($("showcase-bottom-login-btn")) $("showcase-bottom-login-btn").onclick = () => openAuthModal("login");
  if ($("close-auth-btn")) $("close-auth-btn").onclick = () => $("auth-modal").classList.remove("open");
  if ($("auth-tab-login")) $("auth-tab-login").onclick = () => openAuthModal("login");
  if ($("auth-tab-register")) $("auth-tab-register").onclick = () => openAuthModal("register");

  if ($("auth-submit-btn")) {
    $("auth-submit-btn").onclick = async () => {
      const username = ($("auth-username").value || "").trim();
      const password = $("auth-password").value || "";
      const errEl = $("auth-error-msg");
      errEl.textContent = "";
      try {
        const endpoint = _authMode === "register" ? "/api/auth/register" : "/api/auth/login";
        const res = await api(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password }),
        });
        $("auth-modal").classList.remove("open");
        $("auth-password").value = "";
        applyAuthUI(res.user);
        showToast(`欢迎回来，${res.user.username}！`, "success");
      } catch (e) {
        errEl.textContent = e.message || "操作失败";
      }
    };
  }

  if ($("auth-logout-btn")) {
    $("auth-logout-btn").onclick = async () => {
      try { await api("/api/auth/logout", { method: "POST", body: "{}" }); } catch (_) {}
      applyAuthUI(null);
      showToast("已退出登录", "success");
    };
  }

  if ($("auth-profile-btn")) {
    $("auth-profile-btn").onclick = () => {
      if (!currentUser) return;
      if ($("profile-username")) $("profile-username").value = currentUser.username || "";
      if ($("profile-role")) $("profile-role").value = currentUser.role === "admin" ? "管理员" : "普通用户";
      if ($("profile-nickname")) $("profile-nickname").value = currentUser.nickname || "";
      if ($("profile-old-password")) $("profile-old-password").value = "";
      if ($("profile-new-password")) $("profile-new-password").value = "";
      if ($("profile-confirm-password")) $("profile-confirm-password").value = "";
      if ($("profile-error-msg")) $("profile-error-msg").textContent = "";
      $("profile-modal")?.classList.add("open");
    };
  }
  if ($("close-profile-btn")) {
    $("close-profile-btn").onclick = () => $("profile-modal")?.classList.remove("open");
  }
  if ($("profile-modal")) {
    $("profile-modal").addEventListener("click", (e) => {
      if (e.target === $("profile-modal")) $("profile-modal").classList.remove("open");
    });
  }
  if ($("profile-save-btn")) {
    $("profile-save-btn").onclick = async () => {
      const nickname = ($("profile-nickname")?.value || "").trim();
      const oldPassword = $("profile-old-password")?.value || "";
      const newPassword = $("profile-new-password")?.value || "";
      const confirmPassword = $("profile-confirm-password")?.value || "";
      const errEl = $("profile-error-msg");
      if (errEl) errEl.textContent = "";
      if (newPassword || oldPassword || confirmPassword) {
        if (!oldPassword) {
          if (errEl) errEl.textContent = "请输入当前密码";
          return;
        }
        if (newPassword.length < 4) {
          if (errEl) errEl.textContent = "新密码长度至少 4 位";
          return;
        }
        if (newPassword !== confirmPassword) {
          if (errEl) errEl.textContent = "两次输入的新密码不一致";
          return;
        }
      }
      try {
        const res = await api("/api/auth/profile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            nickname,
            old_password: oldPassword,
            new_password: newPassword,
          }),
        });
        $("profile-modal")?.classList.remove("open");
        applyAuthUI(res.user);
        showToast(newPassword ? "个人信息与密码已更新" : "个人信息已更新", "success");
      } catch (e) {
        if (errEl) errEl.textContent = e.message || "保存失败";
      }
    };
  }

  try {
    const me = await api("/api/auth/me");
    applyAuthUI(me.authenticated ? me.user : null);
  } catch (_) {
    applyAuthUI(null);
  }
}

initAuth();

// 跨标签页同步画廊删除状态
window.addEventListener("storage", (e) => {
  if (e.key === "comfyweb_gallery_sync") refreshGallery();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshGallery();
});
