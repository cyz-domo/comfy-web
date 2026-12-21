"""comfy-web: 自然语言 -> ComfyUI 文生图 / 文生视频 的本地后端。

只依赖 Python 标准库。前端页面在 index.html，产物落在 ./outputs。
配置优先级：环境变量 > config.json > 内置默认值。
"""

import concurrent.futures
import hashlib
import hmac
import http.cookies
import json
import mimetypes
import os
import queue
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import psutil
except ImportError:
    psutil = None

HERE = os.path.dirname(os.path.abspath(__file__))
OUTPUT_DIR = os.path.join(HERE, "outputs")
UPLOAD_DIR = os.path.join(HERE, "uploads")
CONFIG_PATH = os.path.join(HERE, "config.json")
os.makedirs(OUTPUT_DIR, exist_ok=True)
os.makedirs(UPLOAD_DIR, exist_ok=True)

# 自动将历史误保存在 outputs 目录中的参考图移入 uploads 目录
for _fn in os.listdir(OUTPUT_DIR):
    if "_up." in _fn or _fn.endswith("_up"):
        try:
            os.replace(os.path.join(OUTPUT_DIR, _fn), os.path.join(UPLOAD_DIR, _fn))
        except Exception:
            pass


def resolve_comfy_dir(raw_dir=None):
    """支持相对路径与自动探测，将 comfy_dir 转换为存在的绝对路径。"""
    # 1. 优先使用环境变量 COMFY_DIR
    env_dir = os.environ.get("COMFY_DIR", "").strip()
    if env_dir and os.path.isdir(env_dir):
        return os.path.abspath(env_dir)

    # 2. 如果提供了配置值（支持绝对路径或以项目根目录为基准的相对路径）
    if raw_dir and str(raw_dir).strip():
        val = str(raw_dir).strip().replace("\\", "/")
        target = val if os.path.isabs(val) else os.path.abspath(os.path.join(HERE, val))
        if os.path.isdir(target):
            return target

    # 3. 常见目录结构自动嗅探 (便携规范平级 ../ComfyUI, 子级 ./ComfyUI, 驱动器根目录等)
    candidates = [
        os.path.abspath(os.path.join(HERE, "..", "ComfyUI")),
        os.path.abspath(os.path.join(HERE, "ComfyUI")),
        "E:/ComfyUI",
        "D:/ComfyUI",
        "C:/ComfyUI",
    ]
    for c in candidates:
        if os.path.isdir(c):
            return os.path.abspath(c)

    # 兜底返回推荐的标准平级相对路径绝对化结果
    return os.path.abspath(os.path.join(HERE, "..", "ComfyUI"))


def load_config():
    cfg = {
        "comfy_url": "http://127.0.0.1:8188",
        "comfy_dir": "../ComfyUI",
        "image_checkpoint": "sd_xl_base_1.0.safetensors",
        "video_checkpoint": "ltx-video-2b-v0.9.5.safetensors",
        "video_text_encoder": "t5xxl_fp8_e4m3fn_scaled.safetensors",
        "llm": {"enabled": True, "base_url": "", "api_key": "", "model": ""},
    }
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, encoding="utf-8") as f:
                user = json.load(f)
            for k, v in user.items():
                if isinstance(v, dict) and isinstance(cfg.get(k), dict):
                    cfg[k].update(v)
                else:
                    cfg[k] = v
        except Exception as e:
            print(f"[WARN] 读取 config.json 失败: {e}")
    cfg["comfy_url"] = os.environ.get("COMFY_URL", cfg["comfy_url"]).rstrip("/")
    cfg["comfy_dir"] = resolve_comfy_dir(cfg.get("comfy_dir"))
    llm = cfg["llm"]
    llm["base_url"] = os.environ.get("LLM_BASE_URL", llm.get("base_url", "")).rstrip("/")
    llm["api_key"] = os.environ.get("LLM_API_KEY", llm.get("api_key", ""))
    llm["model"] = os.environ.get("LLM_MODEL", llm.get("model", ""))
    return cfg


def save_config():
    """把当前配置写回 config.json（含 api_key）。该文件已在 .gitignore 中。"""
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(CONFIG, f, ensure_ascii=False, indent=2)


def llm_ready():
    llm = CONFIG["llm"]
    return bool(llm.get("enabled") and llm.get("api_key") and llm.get("base_url") and llm.get("model"))


def mask_key(key):
    if not key:
        return ""
    return "****" + key[-4:] if len(key) > 8 else "****"


def llm_view():
    llm = CONFIG["llm"]
    return {
        "enabled": bool(llm.get("enabled")),
        "base_url": llm.get("base_url", ""),
        "model": llm.get("model", ""),
        "api_key_masked": mask_key(llm.get("api_key", "")),
        "has_key": bool(llm.get("api_key")),
        "ready": llm_ready(),
    }


CONFIG = load_config()
INPUT_DIR = os.path.join(CONFIG["comfy_dir"].replace("\\", "/"), "input")
JOBS = {}
JOB_QUEUE = queue.Queue()
CURRENT_JOB_ID = None
LOCK = threading.Lock()

SYSTEM_METRICS = {
    "cpu": {"percent": 0.0, "count": os.cpu_count() or 1},
    "ram": {"used_gb": 0.0, "total_gb": 0.0, "percent": 0.0},
    "gpu": {
        "available": False,
        "name": "NVIDIA GPU",
        "full_name": "NVIDIA GPU",
        "util": 0.0,
        "vram_used_mb": 0,
        "vram_total_mb": 0,
        "vram_used_gb": 0.0,
        "vram_total_gb": 0.0,
        "vram_percent": 0.0,
        "power_watts": 0.0,
        "temp": 0.0,
    },
    "comfy": False,
    "timestamp": 0,
}


def monitor_loop():
    """后台采集 CPU、内存、GPU 显存/功耗/负载/温度，每 1.5 秒更新一次缓存。"""
    if psutil:
        try:
            psutil.cpu_percent(interval=None)
        except Exception:
            pass
    while True:
        try:
            time.sleep(1.5)
            cpu_p = psutil.cpu_percent(interval=None) if psutil else 0.0
            mem = psutil.virtual_memory() if psutil else None

            gpu = {"available": False}
            try:
                res = subprocess.check_output(
                    [
                        "nvidia-smi",
                        "--query-gpu=name,utilization.gpu,memory.used,memory.total,power.draw,temperature.gpu",
                        "--format=csv,noheader,nounits",
                    ],
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                    timeout=2,
                ).decode("utf-8", "ignore").strip()
                if res:
                    parts = [p.strip() for p in res.split(",")]
                    raw_name = parts[0]
                    short_name = raw_name.replace("NVIDIA GeForce ", "").replace("Laptop GPU", "").strip()
                    util = float(parts[1]) if parts[1] != "[N/A]" else 0.0
                    used = float(parts[2]) if parts[2] != "[N/A]" else 0.0
                    total = float(parts[3]) if parts[3] != "[N/A]" else 4096.0
                    power = float(parts[4]) if parts[4] != "[N/A]" else 0.0
                    temp = float(parts[5]) if parts[5] != "[N/A]" else 0.0
                    gpu = {
                        "available": True,
                        "name": short_name,
                        "full_name": raw_name,
                        "util": round(util, 1),
                        "vram_used_mb": round(used),
                        "vram_total_mb": round(total),
                        "vram_used_gb": round(used / 1024, 1),
                        "vram_total_gb": round(total / 1024, 1),
                        "vram_percent": round(used / max(1.0, total) * 100, 1),
                        "power_watts": round(power, 1),
                        "temp": round(temp, 1),
                    }
            except Exception:
                pass

            comfy_ok = False
            try:
                st = comfy_get("/system_stats", timeout=1.5)
                comfy_ok = True
                if not gpu.get("available") and st.get("devices"):
                    dev = st["devices"][0]
                    v_tot = dev.get("vram_total", 0) / (1024**2)
                    v_free = dev.get("vram_free", 0) / (1024**2)
                    v_used = max(0, v_tot - v_free)
                    gpu = {
                        "available": True,
                        "name": dev.get("name", "GPU").split(":")[-1].strip(),
                        "full_name": dev.get("name", "GPU"),
                        "util": 0.0,
                        "vram_used_mb": round(v_used),
                        "vram_total_mb": round(v_tot),
                        "vram_used_gb": round(v_used / 1024, 1),
                        "vram_total_gb": round(v_tot / 1024, 1),
                        "vram_percent": round(v_used / max(1.0, v_tot) * 100, 1),
                        "power_watts": 0.0,
                        "temp": 0.0,
                    }
            except Exception:
                comfy_ok = False

            global SYSTEM_METRICS
            SYSTEM_METRICS = {
                "cpu": {
                    "percent": round(cpu_p, 1),
                    "count": os.cpu_count() or 1,
                },
                "ram": {
                    "used_gb": round(mem.used / 1024**3, 1) if mem else 0.0,
                    "total_gb": round(mem.total / 1024**3, 1) if mem else 0.0,
                    "percent": round(mem.percent, 1) if mem else 0.0,
                },
                "gpu": gpu,
                "comfy": comfy_ok,
                "timestamp": time.time(),
            }
        except Exception:
            pass


CJK = re.compile(r"[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]")

DEFAULT_NEG_IMAGE = (
    "watermark, text, blurry, low quality, worst quality, jpeg artifacts, deformed, extra limbs, "
    "bad anatomy, (bad hands:1.3), (mutated hands and fingers:1.3), (extra fingers:1.3), "
    "(fused fingers:1.2), (too many fingers:1.2), (missing fingers:1.2), malformed hands, "
    "poorly drawn hands, poorly drawn face, disfigured, mutated"
)
HAND_FIX_NEG_TAGS = (
    "(bad hands:1.3), (mutated hands and fingers:1.3), (extra fingers:1.3), "
    "(fused fingers:1.2), (too many fingers:1.2), (missing fingers:1.2), malformed hands"
)
HAND_EMBEDDING_CANDIDATES = (
    "ng_deepnegative_v1_75t",
    "easynegative",
    "fastnegativev2",
    "bad_prompt_version2",
)


def detect_hand_negative_embeddings(ckpt_name=""):
    """扫描 ComfyUI/models/embeddings/，自动发现已安装的 SD 1.5 手部与通用负面 Embedding"""
    if re.search(r"xl|pony|illustrious|noob|wai|animagine", ckpt_name or "", re.I):
        return []
    comfy_dir = (CONFIG.get("comfy_dir") or resolve_comfy_dir()).replace("\\", "/")
    emb_dir = os.path.join(comfy_dir, "models", "embeddings")
    if not os.path.isdir(emb_dir):
        return []
    found = []
    valid_exts = (".pt", ".safetensors", ".bin")
    try:
        files = os.listdir(emb_dir)
    except OSError:
        return []
    stem_map = {}
    for f in files:
        base, ext = os.path.splitext(f)
        if ext.lower() in valid_exts:
            stem_map[base.lower()] = base
    for cand in HAND_EMBEDDING_CANDIDATES:
        if cand in stem_map:
            found.append(f"embedding:{stem_map[cand]}")
    return found


def enhance_negative_for_hands(negative, ckpt_name=""):
    """为生图负面提示词补充加权防崩手约束，并自动挂载已安装的本地手部 Embedding"""
    neg = (negative or "").strip() or DEFAULT_NEG_IMAGE
    neg_low = neg.lower()
    extras = []
    for emb in detect_hand_negative_embeddings(ckpt_name):
        if emb.lower() not in neg_low:
            extras.append(emb)
    if "mutated hands" not in neg_low and "extra fingers" not in neg_low:
        extras.append(HAND_FIX_NEG_TAGS)
    if extras:
        neg = f"{', '.join(extras)}, {neg}"
    return neg
DEFAULT_NEG_VIDEO = (
    "low quality, worst quality, deformed, distorted, disfigured, motion smear, "
    "motion artifacts, fused fingers, bad anatomy, weird hand, ugly, jerky motion, flickering"
)

# 多风格 AI 提示词工程模板（针对 SDXL & LTX-Video 专业调优）
PROMPT_STYLES = {
    "photorealistic": {
        "name": "写实摄影 (Photorealistic)",
        "desc": "强化单反镜头感、皮肤材质、核心权重与视觉具象化",
        "system": (
            "You are an expert SDXL photorealistic prompt engineer. "
            "Convert the user's Chinese concept into a highly concrete, detailed English prompt ordered by CLIP priority: "
            "1) Camera framing & angle (e.g. medium shot, low angle, 85mm f/1.4); "
            "2) Core subject, physique/silhouette, exact pose & expression (translate vague moods into concrete body language, gaze, parted lips, posture); "
            "3) Detailed outfit/attire ONLY if the user mentions clothing (if the user asks for no clothes/nude, use 'nude, completely nude' and NEVER invent clothes); "
            "4) Environment, volumetric/rim lighting, skin subsurface scattering, 8k raw photo. "
            "Use subtle SDXL attention weights like (key_detail:1.15) on the 2-3 most important user-specified traits. "
            "Output ONLY comma-separated English descriptive phrases. No explanations, quotes, or markdown."
        ),
    },
    "cinematic": {
        "name": "电影质感 (Cinematic)",
        "desc": "强化电影构图、胶片颗粒、戏剧光影与叙事张力",
        "system": (
            "You are an expert AI prompt engineer for cinematic film stills on SDXL. "
            "Convert the user's Chinese concept into a vivid English prompt ordered by CLIP priority: "
            "1) Shot type & anamorphic lens framing; "
            "2) Subject, physique, exact body posture, facial expression & gaze; "
            "3) Clothing textures & props ONLY if requested (if unclothed/nude, use 'nude, completely nude' and NEVER invent clothes); "
            "4) Dramatic rim lighting, color grading, shallow depth of field, film grain, 8k. "
            "Apply (key_visual:1.15) weights to the 2-3 most crucial user details so they are never ignored. "
            "Output ONLY comma-separated English phrases. No explanations, quotes, or markdown."
        ),
    },
    "anime": {
        "name": "二次元动漫 (Anime)",
        "desc": "强化日系动漫笔触、赛璐珞光影与角色细节表现",
        "system": (
            "You are an expert anime AI prompt engineer for SDXL anime models. "
            "Convert the user's Chinese concept into a rich English prompt ordered by CLIP priority: "
            "1) Camera framing & composition; "
            "2) Character pose, physique, facial expression & gaze; "
            "3) Detailed outfit ONLY if requested (if unclothed/nude, use 'nude, completely nude' and NEVER invent clothes); "
            "4) Vibrant anime colors, clean linework, dramatic lighting, detailed background. "
            "Use (key_detail:1.15) weights on the 2-3 most important user traits. "
            "Output ONLY comma-separated English tags/phrases. No explanations, quotes, or markdown."
        ),
    },
    "fantasy": {
        "name": "奇幻概念艺术 (Concept Art)",
        "desc": "强化幻想艺术、宏大场景、魔法微粒与画师质感",
        "system": (
            "You are an expert AI prompt engineer for fantasy digital concept art. "
            "Convert the user's Chinese concept into an imaginative, concrete English prompt: "
            "epic composition, subject pose & attire details, glowing magical particles, intricate textures, volumetric light, rich brushwork. "
            "Apply (key_detail:1.15) weights to the main subject/action. "
            "Output ONLY comma-separated English phrases. No explanations, quotes, or markdown."
        ),
    },
    "video_motion": {
        "name": "视频动态运镜 (LTX-Video 专向)",
        "desc": "专为 T5-XXL 视频模型定制，输出连贯自然语言长句描述动作、物理与运镜",
        "system": (
            "You are an expert AI prompt engineer for LTX-Video (which uses a T5-XXL natural language encoder). "
            "Convert the user's Chinese concept into a vivid, continuous English prose paragraph (2-4 flowing sentences, NOT comma-separated tags). "
            "Explicitly describe: the subject's appearance and continuous motion, natural secondary physics (hair swaying, fabric rippling, water/light shifting), "
            "and smooth camera movement (e.g., slow dolly-in, gentle tracking shot, low-angle pan), with cinematic 24fps lighting. "
            "Output ONLY the English prose paragraph. No explanations, quotes, or markdown."
        ),
    },
    "danbooru": {
        "name": "Danbooru 动漫二创 (Anime Tags)",
        "desc": "专为二次元动漫与角色二创优化，词库主编译 + 残差补全 + 标准标签归一化",
        "system": (
            "You are a strict Danbooru tag compiler for SD 1.5 anime models. "
            "Given a Chinese scene description and 'Already extracted tags', output ONLY 5 to 12 ADDITIONAL standard lowercase Danbooru tags (1-3 words each, space-separated, comma-delimited) for details NOT yet covered. "
            "RULES: "
            "1) Output ONLY standard Danbooru tags (e.g. 'wind, floating hair, blush, warm lighting, holding flower'). Never write sentences, Chinglish, or phrases over 3 words. "
            "2) NEVER repeat 'Already extracted tags' or output 'masterpiece, best quality, 1girl, solo'. "
            "3) NEVER invent glasses, sunglasses, masks, nose tags, nudity, exposed chest, underwear, or poses not explicitly stated in the Chinese input. "
            "Output ONLY comma-separated tags."
        ),
    },
    "direct": {
        "name": "精准直译 (Direct Tagging)",
        "desc": "忠实直译，不额外添加过度发散的描述",
        "system": (
            "You are an accurate translator and tagger for AI image generation. "
            "Translate the user's Chinese description faithfully into concise English comma-separated tags and phrases. "
            "Preserve original subject, actions, lighting, and style without inventing unrelated elements. "
            "Output ONLY the English tags. Do NOT explain. No quotes, no markdown."
        ),
    },
}


def clean_llm_output(text):
    """清洗 LLM 输出，剔除思考过程、Markdown 标记、多余前缀与空白。"""
    if not text:
        return ""
    # 过滤 reasoning 模型的 <think>...</think>
    text = re.sub(r"<think>[\s\S]*?</think>", "", text)
    # 过滤 Markdown 代码块标记 ```markdown ... ```
    text = re.sub(r"```(?:markdown|prompt|text)?([\s\S]*?)```", r"\1", text)
    # 过滤常见前缀
    text = re.sub(r"^(?:Prompt|English Prompt|Translation|Output|Here is[^:]*|改写结果|优化提示词|提示词)[:：]\s*", "", text, flags=re.IGNORECASE)
    # 剔除首尾双引号或单引号
    text = text.strip().strip('"`')
    # 拆分行，以逗号连接
    lines = [line.strip().strip(",") for line in text.split("\n") if line.strip()]
    cleaned = ", ".join(lines)
    # 规范化多重逗号与空格
    cleaned = re.sub(r",\s*,+", ", ", cleaned)
    return cleaned.strip(" ,")


# ---------- ComfyUI 工作流 ----------

LMS_TARGET_ID = "qwen2.5-3b-abliterated"
LMS_TARGET_MODEL = "qwen2.5-3b-instruct-abliterated.gguf"


def get_lms_exe():
    candidates = [
        os.path.join(os.path.expanduser("~"), ".lmstudio", "bin", "lms.exe"),
        "lms",
    ]
    for p in candidates:
        if p == "lms" or os.path.isfile(p):
            return p
    return None



def lmstudio_status():
    lms = get_lms_exe()
    installed = bool(lms)
    server_running = False
    loaded_models = []
    # 1) 检查 OpenAI 端口 1234 是否在线（不走系统代理）
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req = urllib.request.Request("http://127.0.0.1:1234/v1/models")
        with opener.open(req, timeout=2) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            server_running = True
            loaded_models = [m.get("id") for m in (data.get("data") or []) if m.get("id")]
    except Exception:
        pass

    # 2) 用 lms ps 获取当前真正加载到内存中的模型
    active_ids = []
    if installed and server_running:
        try:
            res = subprocess.run(
                [lms, "ps", "--json"],
                capture_output=True,
                text=True,
                timeout=5,
                encoding="utf-8",
                errors="ignore",
            )
            if res.returncode == 0 and res.stdout.strip():
                ps_data = json.loads(res.stdout)
                if isinstance(ps_data, list):
                    active_ids = [
                        item.get("identifier") or item.get("modelKey") or ""
                        for item in ps_data
                        if isinstance(item, dict)
                    ]
        except Exception:
            pass

    target_loaded = any(LMS_TARGET_ID in x or "abliterated" in x.lower() for x in active_ids)
    return {
        "installed": installed,
        "server_running": server_running,
        "target_model": LMS_TARGET_ID,
        "target_loaded": target_loaded,
        "active_models": active_ids,
        "available_models": loaded_models,
    }


def lmstudio_start():
    lms = get_lms_exe()
    if not lms:
        return {"ok": False, "error": "未找到 LM Studio CLI (lms.exe)"}
    try:
        subprocess.run([lms, "server", "start"], capture_output=True, text=True, timeout=20, encoding="utf-8", errors="ignore")
        st = lmstudio_status()
        if not st.get("target_loaded"):
            res = subprocess.run(
                [lms, "load", LMS_TARGET_MODEL, "--gpu", "off", "-c", "2048", "--identifier", LMS_TARGET_ID, "-y"],
                capture_output=True,
                text=True,
                timeout=60,
                encoding="utf-8",
                errors="ignore",
            )
            if res.returncode != 0:
                return {"ok": False, "error": (res.stderr or res.stdout or "加载模型失败").strip(), "status": lmstudio_status()}
        return {"ok": True, "message": f"已启动并加载 {LMS_TARGET_ID} (纯CPU)", "status": lmstudio_status()}
    except Exception as e:
        return {"ok": False, "error": str(e), "status": lmstudio_status()}


def lmstudio_stop():
    lms = get_lms_exe()
    if not lms:
        return {"ok": False, "error": "未找到 LM Studio CLI (lms.exe)"}
    try:
        subprocess.run([lms, "unload", LMS_TARGET_ID], capture_output=True, text=True, timeout=20, encoding="utf-8", errors="ignore")
        return {"ok": True, "message": f"已卸载 {LMS_TARGET_ID} 并释放内存", "status": lmstudio_status()}
    except Exception as e:
        return {"ok": False, "error": str(e), "status": lmstudio_status()}


def find_lightning_lora():
    """查找本地是否存有 SDXL-Lightning 4-step / 8-step LoRA 文件"""
    comfy_dir = CONFIG.get("comfy_dir") or resolve_comfy_dir()
    loras_dir = os.path.join(comfy_dir.replace("\\", "/"), "models", "loras")
    candidates = []
    if os.path.isdir(loras_dir):
        for root, _, files in os.walk(loras_dir):
            for f in files:
                if f.lower().endswith((".safetensors", ".pt", ".ckpt")):
                    rel = os.path.relpath(os.path.join(root, f), loras_dir).replace("\\", "/")
                    candidates.append(rel)
    # 优先匹配 4step
    for c in candidates:
        low = c.lower()
        if "lightning" in low and "4step" in low:
            return c
    # 次优先匹配包含 lightning 的其他 LoRA
    for c in candidates:
        if "lightning" in c.lower():
            return c
    return None


def find_upscale_model():
    """查找本地 ComfyUI/models/upscale_models 下的 AI 超分模型"""
    comfy_dir = CONFIG.get("comfy_dir") or resolve_comfy_dir()
    up_dir = os.path.join(comfy_dir.replace("\\", "/"), "models", "upscale_models")
    candidates = []
    if os.path.isdir(up_dir):
        for root, _, files in os.walk(up_dir):
            for f in files:
                if f.lower().endswith((".pth", ".safetensors", ".pt")):
                    rel = os.path.relpath(os.path.join(root, f), up_dir).replace("\\", "/")
                    candidates.append(rel)
    for c in candidates:
        if "ultrasharp" in c.lower():
            return c
    return candidates[0] if candidates else None


def wf_image(
    prompt,
    width,
    height,
    steps,
    seed,
    init=None,
    denoise=1.0,
    neg=None,
    cfg=6.0,
    sampler="dpmpp_2m_sde",
    scheduler="karras",
    checkpoint=None,
    lora_name=None,
    lora_strength=1.0,
    lightning=False,
    upscale_1080p=False,
):
    """init=None 走纯文生图；init 给了 ComfyUI input 目录里的文件名则走以图生图。支持自定义底模、采样器、SDXL-Lightning 蒸馏加速及可选角色 LoRA。"""
    ckpt = (checkpoint or "").strip() or CONFIG["image_checkpoint"]
    negative = enhance_negative_for_hands(neg, ckpt)

    nodes = {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": ckpt}},
    }
    model_src = ["1", 0]
    clip_src = ["1", 1]

    # 检查是否开启 SDXL-Lightning 极速蒸馏模式
    is_lightning = bool(lightning)
    lightning_lora = None
    if is_lightning and "lightning" not in ckpt.lower():
        lightning_lora = find_lightning_lora() or "sdxl_lightning_4step_lora.safetensors"

    if lightning_lora:
        nodes["10"] = {
            "class_type": "LoraLoader",
            "inputs": {
                "model": model_src,
                "clip": clip_src,
                "lora_name": lightning_lora,
                "strength_model": 1.0,
                "strength_clip": 1.0,
            },
        }
        model_src = ["10", 0]
        clip_src = ["10", 1]

    if lora_name and str(lora_name).strip():
        char_node_id = "11" if lightning_lora else "10"
        nodes[char_node_id] = {
            "class_type": "LoraLoader",
            "inputs": {
                "model": model_src,
                "clip": clip_src,
                "lora_name": str(lora_name).strip(),
                "strength_model": float(lora_strength),
                "strength_clip": float(lora_strength),
            },
        }
        model_src = [char_node_id, 0]
        clip_src = [char_node_id, 1]

    nodes["2"] = {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": clip_src}}
    nodes["3"] = {"class_type": "CLIPTextEncode", "inputs": {"text": negative, "clip": clip_src}}

    if init:
        nodes["4"] = {"class_type": "LoadImage", "inputs": {"image": init}}
        nodes["8"] = {
            "class_type": "ImageScale",
            "inputs": {
                "image": ["4", 0],
                "upscale_method": "bicubic",
                "width": width,
                "height": height,
                "crop": "disabled",
            },
        }
        nodes["9"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["8", 0], "vae": ["1", 2]}}
        latent_src = ["9", 0]
    else:
        nodes["4"] = {
            "class_type": "EmptyLatentImage",
            "inputs": {"width": width, "height": height, "batch_size": 1, "seed": seed},
        }
        latent_src = ["4", 0]

    actual_sampler = sampler or ("euler" if is_lightning else "dpmpp_2m_sde")
    actual_scheduler = scheduler or ("sgm_uniform" if is_lightning else "karras")

    nodes["5"] = {
        "class_type": "KSampler",
        "inputs": {
            "model": model_src,
            "positive": ["2", 0],
            "negative": ["3", 0],
            "latent_image": latent_src,
            "seed": seed,
            "steps": int(steps),
            "cfg": float(cfg),
            "sampler_name": actual_sampler,
            "scheduler": actual_scheduler,
            "denoise": denoise,
        },
    }
    nodes["6"] = {"class_type": "VAEDecode", "inputs": {"samples": ["5", 0], "vae": ["1", 2]}}
    final_img_src = ["6", 0]
    if upscale_1080p:
        if width > height:
            up_w = 1920
            up_h = 1080 if (width / max(height, 1)) >= 1.65 else max(64, round(1920 * height / width / 8) * 8)
        elif height > width:
            up_h = 1920
            up_w = 1080 if (height / max(width, 1)) >= 1.65 else max(64, round(1920 * width / height / 8) * 8)
        else:
            up_w, up_h = 1440, 1440
        up_src = ["6", 0]
        up_model = find_upscale_model()
        if up_model:
            nodes["13"] = {"class_type": "UpscaleModelLoader", "inputs": {"model_name": up_model}}
            nodes["14"] = {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["13", 0], "image": ["6", 0]}}
            up_src = ["14", 0]
        nodes["12"] = {
            "class_type": "ImageScale",
            "inputs": {
                "image": up_src,
                "upscale_method": "lanczos",
                "width": up_w,
                "height": up_h,
                "crop": "center",
            },
        }
        final_img_src = ["12", 0]
    nodes["7"] = {"class_type": "SaveImage", "inputs": {"images": final_img_src, "filename_prefix": "comfyweb/img"}}
    return nodes


def wf_video(prompt, image_name, width, height, length, steps, seed, strength=1.0, neg=None, cfg=3.0):
    negative = neg.strip() if neg and neg.strip() else DEFAULT_NEG_VIDEO
    return {
        "10": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": CONFIG["video_checkpoint"]}},
        "11": {"class_type": "CLIPLoader", "inputs": {"clip_name": CONFIG["video_text_encoder"], "type": "ltxv"}},
        "12": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["11", 0]}},
        "13": {"class_type": "CLIPTextEncode", "inputs": {"text": negative, "clip": ["11", 0]}},
        "14": {"class_type": "LoadImage", "inputs": {"image": image_name}},
        "15": {
            "class_type": "LTXVImgToVideo",
            "inputs": {
                "positive": ["12", 0],
                "negative": ["13", 0],
                "vae": ["10", 2],
                "image": ["14", 0],
                "width": width,
                "height": height,
                "length": length,
                "batch_size": 1,
                "strength": strength,
            },
        },
        "16": {"class_type": "LTXVConditioning", "inputs": {"positive": ["15", 0], "negative": ["15", 1], "frame_rate": 25}},
        "17": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler"}},
        "18": {
            "class_type": "LTXVScheduler",
            "inputs": {
                "steps": steps,
                "max_shift": 2.05,
                "base_shift": 0.95,
                "stretch": True,
                "terminal": 0.1,
                "latent": ["15", 2],
            },
        },
        "19": {
            "class_type": "SamplerCustom",
            "inputs": {
                "model": ["10", 0],
                "add_noise": True,
                "noise_seed": seed,
                "cfg": float(cfg),
                "positive": ["16", 0],
                "negative": ["16", 1],
                "sampler": ["17", 0],
                "sigmas": ["18", 0],
                "latent_image": ["15", 2],
            },
        },
        "20": {"class_type": "VAEDecode", "inputs": {"samples": ["19", 0], "vae": ["10", 2]}},
        "21": {"class_type": "CreateVideo", "inputs": {"images": ["20", 0], "fps": 24}},
        "22": {
            "class_type": "SaveVideo",
            "inputs": {"video": ["21", 0], "filename_prefix": "comfyweb/vid", "format": "auto", "codec": "auto"},
        },
    }


def ensure_av_available():
    """保证 PyAV 与 Pillow 可正常加载（自动挂载 ComfyUI venv 中的 site-packages）"""
    comfy_dir = CONFIG.get("comfy_dir") or resolve_comfy_dir()
    site_pkg = os.path.join(comfy_dir.replace("\\", "/"), "venv", "Lib", "site-packages")
    if os.path.isdir(site_pkg) and site_pkg not in sys.path:
        sys.path.insert(0, site_pkg)


def extract_last_frame_png(mp4_path, dst_png_path):
    """使用 PyAV 提取视频最后一帧保存为 PNG，用于下一段视频首帧续写"""
    ensure_av_available()
    import av
    container = av.open(mp4_path)
    try:
        stream = container.streams.video[0]
        last_img = None
        for frame in container.decode(stream):
            last_img = frame.to_image()
        if last_img is None:
            raise RuntimeError("未能从视频中解码出任何帧")
        last_img.save(dst_png_path, format="PNG")
    finally:
        container.close()


def concat_mp4_segments(segment_paths, out_mp4_path, fps=24):
    """使用 PyAV 无缝拼接多段 MP4（自动跳过后续段落的首帧以消除接缝停顿）"""
    ensure_av_available()
    import av
    out_container = av.open(out_mp4_path, mode="w")
    out_stream = None
    total_frames = 0
    w, h = 0, 0
    try:
        for seg_idx, seg_path in enumerate(segment_paths):
            in_container = av.open(seg_path)
            try:
                in_stream = in_container.streams.video[0]
                for f_idx, frame in enumerate(in_container.decode(in_stream)):
                    if seg_idx > 0 and f_idx == 0:
                        continue  # 跳过重复的首帧（即上一段的尾帧）
                    img = frame.to_image()
                    if out_stream is None:
                        w, h = img.size
                        out_stream = out_container.add_stream("h264", rate=int(fps))
                        out_stream.width = w
                        out_stream.height = h
                        out_stream.pix_fmt = "yuv420p"
                    vf = av.VideoFrame.from_image(img)
                    for pkt in out_stream.encode(vf):
                        out_container.mux(pkt)
                    total_frames += 1
            finally:
                in_container.close()
        if out_stream is not None:
            for pkt in out_stream.encode():
                out_container.mux(pkt)
    finally:
        out_container.close()
    dur = round(total_frames / float(fps), 2) if fps else 0
    return {"width": w, "height": h, "frame_count": total_frames, "duration": dur, "fps": float(fps)}


def convert_mp4_to_gif(video_filename, job_meta=None, max_dim=480, target_fps=12):
    """将生成的 MP4 视频快速转为高品质轻量自适应调色板循环 GIF 动图"""
    ensure_av_available()
    try:
        import av
        from PIL import Image
    except Exception as e:
        logger.error(f"无法加载 av / PIL 动图组件: {e}")
        return None


    src_path = os.path.join(OUTPUT_DIR, video_filename)
    if not os.path.isfile(src_path):
        return None


    base_name = os.path.splitext(video_filename)[0]
    gif_filename = (base_name[:-4] + "_anim.gif") if base_name.endswith("_vid") else (base_name + ".gif")
    dst_path = os.path.join(OUTPUT_DIR, gif_filename)

    container = None
    try:
        container = av.open(src_path)
        stream = container.streams.video[0]
        src_fps = float(stream.average_rate or 24.0)
        step = max(1, round(src_fps / float(target_fps)))
        real_fps = src_fps / step
        frame_dur_ms = max(30, int(1000.0 / real_fps))

        frames = []
        for idx, frame in enumerate(container.decode(stream)):
            if idx % step == 0:
                im = frame.to_image()
                im.thumbnail((max_dim, max_dim), Image.Resampling.BILINEAR)
                frames.append(im.convert("P", palette=Image.Palette.ADAPTIVE, colors=256))

        # 解码完成后立即显式关闭容器，彻底释放底层文件句柄锁
        try:
            container.close()
        except Exception:
            pass
        container = None

        if not frames:
            return None


        frames[0].save(
            dst_path,
            save_all=True,
            append_images=frames[1:],
            duration=frame_dur_ms,
            loop=0,
            optimize=False
        )

        # 同步写入元数据，以便画廊完整读取提示词、种子和参数
        src_meta = get_file_metadata(video_filename)
        if not src_meta and job_meta:
            src_meta = {
                "prompt_raw": job_meta.get("prompt_raw", ""),
                "prompt_en": job_meta.get("prompt_en", ""),
                "style": job_meta.get("style", "photorealistic"),
                "seed": job_meta.get("seed", 0),
                "params": job_meta.get("params", {}),
            }
        if src_meta:
            gif_meta_path = os.path.join(OUTPUT_DIR, f"{gif_filename}.meta.json")
            src_secs = src_meta.get("seconds") or (src_meta.get("video") or {}).get("seconds")
            with open(gif_meta_path, "w", encoding="utf-8") as f:
                json.dump({
                    "id": job_meta.get("id") if job_meta else base_name.split("_")[0],
                    "mode": "gif",
                    "file": gif_filename,
                    "seconds": src_secs,
                    "prompt_raw": src_meta.get("prompt_raw", ""),
                    "prompt_en": src_meta.get("prompt_en", ""),
                    "style": src_meta.get("style", "photorealistic"),
                    "seed": src_meta.get("seed", 0),
                    "params": src_meta.get("params", {}),
                }, f, ensure_ascii=False, indent=2)

        return gif_filename
    except Exception as e:
        logger.error(f"转换 GIF 异常: {e}")
        return None

    finally:
        if container is not None:
            try:
                container.close()
            except Exception:
                pass


STANDARD_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

# ---------- HTTP 基础 ----------

def http_json(url, payload=None, headers=None, timeout=30):
    data = json.dumps(payload).encode() if payload is not None else None
    hdrs = {
        "User-Agent": STANDARD_UA,
    }
    if data is not None:
        hdrs["Content-Type"] = "application/json"
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=data, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        err_msg = ""
        try:
            err_body = e.read().decode()
            err_json = json.loads(err_body)
            if "error" in err_json:
                if isinstance(err_json["error"], dict):
                    err_msg = err_json["error"].get("message") or str(err_json["error"])
                else:
                    err_msg = str(err_json["error"])
            else:
                err_msg = err_body[:200]
        except Exception:
            err_msg = f"HTTP {e.code}: {e.reason}"
        raise RuntimeError(f"API请求失败 ({e.code}): {err_msg}")


def comfy_get(path, timeout=30):
    return http_json(CONFIG["comfy_url"] + path, timeout=timeout)


def comfy_post(path, payload, timeout=60):
    return http_json(CONFIG["comfy_url"] + path, payload, timeout=timeout)


def comfy_interrupt():
    """向 ComfyUI 发送 /interrupt 中断当前正在执行的采样运算"""
    try:
        req = urllib.request.Request(
            CONFIG["comfy_url"] + "/interrupt",
            data=b"{}",
            headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ComfyWeb/1.0"},
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            pass
    except Exception as e:
        print(f"[WARN] ComfyUI interrupt error: {e}")


IMG_EXT = (".png", ".jpg", ".jpeg", ".webp")


def walk_images(root, limit=60):
    """本地目录里的图片，按修改时间从新到旧；subfolder 用相对路径表示。"""
    found = []
    if not os.path.exists(root):
        return []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in (".cache", "__pycache__")]
        for fn in filenames:
            if not fn.lower().endswith(IMG_EXT):
                continue
            full = os.path.join(dirpath, fn)
            try:
                st = os.stat(full)
            except OSError:
                continue
            rel = os.path.relpath(dirpath, root).replace("\\", "/")
            found.append((st.st_mtime, full, fn, "" if rel == "." else rel))
    found.sort(reverse=True)
    return [{"abs": f, "name": n, "subfolder": s} for _, f, n, s in found[:limit]]


def list_presets(source, viewer=None):
    """列出能直接选来当参考图/首帧的现成图片，ours 目录按当前登录用户隔离。"""
    root_map = {
        "ours": OUTPUT_DIR,
        "uploads": UPLOAD_DIR,
        "input": INPUT_DIR,
        "output": os.path.join(CONFIG["comfy_dir"].replace("\\", "/"), "output"),
    }
    root = root_map.get(source, OUTPUT_DIR)
    items = walk_images(root)
    if source == "ours" and viewer:
        vname = viewer.get("username")
        items = [it for it in items if get_file_owner(os.path.basename(it["name"])) == vname]
    return [{"source": source, "name": it["name"], "subfolder": it["subfolder"]} for it in items]


def save_job_meta(job):
    """持久化保存任务的完整元数据到 outputs/{jid}.meta.json，保证重启/画廊检索时保留提示词与参数"""
    try:
        jid = job.get("id")
        if not jid:
            return
        img_info = job.get("image") or {}
        vid_info = job.get("video") or {}
        secs = img_info.get("seconds") or vid_info.get("seconds")
        if secs is None and job.get("started_at") and job.get("finished_at"):
            secs = round(job["finished_at"] - job["started_at"], 1)

        meta_data = {
            "id": jid,
            "owner": job.get("owner") or "admin",
            "mode": job.get("mode"),
            "prompt_raw": job.get("prompt_raw", ""),
            "prompt_en": job.get("prompt_en", ""),
            "style": job.get("style", "photorealistic"),
            "seed": job.get("seed", 0),
            "params": dict(job.get("params") or {}),
            "image": job.get("image"),
            "video": job.get("video"),
            "gif": job.get("gif"),
            "seconds": secs,
            "finished_at": job.get("finished_at") or time.time(),
        }
        meta_file = os.path.join(OUTPUT_DIR, f"{jid}.meta.json")
        with open(meta_file, "w", encoding="utf-8") as f:
            json.dump(meta_data, f, ensure_ascii=False, indent=2)
    except Exception as e:
        print(f"[WARN] Failed to save job meta for {job.get('id')}: {e}")


def get_file_metadata(fn):
    """获取产物的元数据 (prompt, seed, params)，优先从 {fn}.meta.json 或 {jid}.meta.json 读取，兜底从 PNG chunk 解析"""
    # 优先检查文件专属的 meta.json (如 GIF 专属元数据)
    specific_meta = os.path.join(OUTPUT_DIR, f"{fn}.meta.json")
    if os.path.isfile(specific_meta):
        try:
            with open(specific_meta, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass

    jid = fn.split("_")[0]
    meta_path = os.path.join(OUTPUT_DIR, f"{jid}.meta.json")
    if os.path.isfile(meta_path):
        try:
            with open(meta_path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass

    # 检查内存中的 JOBS
    with LOCK:
        if jid in JOBS:
            j = JOBS[jid]
            img = j.get("image") or {}
            vid = j.get("video") or {}
            secs = img.get("seconds") or vid.get("seconds")
            if secs is None and j.get("started_at") and j.get("finished_at"):
                secs = round(j["finished_at"] - j["started_at"], 1)
            return {
                "id": jid,
                "mode": j.get("mode"),
                "prompt_raw": j.get("prompt_raw", ""),
                "prompt_en": j.get("prompt_en", ""),
                "style": j.get("style", "photorealistic"),
                "seed": j.get("seed", 0),
                "params": j.get("params", {}),
                "image": j.get("image"),
                "video": j.get("video"),
                "seconds": secs,
            }

    # 兜底：如果是 PNG 图片，尝试用 PIL 从 ComfyUI 内嵌的 prompt chunk 中恢复
    ext = os.path.splitext(fn)[1].lower()
    full_path = os.path.join(OUTPUT_DIR, fn)
    if ext == ".png" and os.path.isfile(full_path):
        try:
            from PIL import Image
            with Image.open(full_path) as im:
                raw_prompt_json = im.info.get("prompt")
            if raw_prompt_json:
                p = json.loads(raw_prompt_json)
                pos_prompt = ""
                neg_prompt = ""
                seed = 0
                steps = 20
                cfg = 6.0
                denoise = 1.0
                width = 1024
                height = 1024

                ksampler = None
                for nid, node in p.items():
                    if node.get("class_type") == "KSampler":
                        ksampler = node
                        break
                if ksampler:
                    inputs = ksampler.get("inputs", {})
                    seed = inputs.get("seed", 0)
                    steps = inputs.get("steps", 20)
                    cfg = inputs.get("cfg", 6.0)
                    denoise = inputs.get("denoise", 1.0)
                    pos_link = inputs.get("positive", [])
                    neg_link = inputs.get("negative", [])
                    if pos_link and str(pos_link[0]) in p:
                        pos_prompt = p[str(pos_link[0])].get("inputs", {}).get("text", "")
                    if neg_link and str(neg_link[0]) in p:
                        neg_prompt = p[str(neg_link[0])].get("inputs", {}).get("text", "")

                for nid, node in p.items():
                    ct = node.get("class_type")
                    if ct in ("EmptyLatentImage", "ImageScale"):
                        width = node.get("inputs", {}).get("width", width)
                        height = node.get("inputs", {}).get("height", height)

                meta = {
                    "id": jid,
                    "mode": "image",
                    "prompt_raw": pos_prompt,
                    "prompt_en": pos_prompt,
                    "style": "photorealistic",
                    "seed": seed,
                    "params": {
                        "steps": steps,
                        "cfg": cfg,
                        "denoise": denoise,
                        "negative_prompt": neg_prompt,
                        "width": width,
                        "height": height,
                        "seed": seed,
                    },
                }
                # 写入缓存以加速后续访问
                try:
                    with open(meta_path, "w", encoding="utf-8") as f:
                        json.dump(meta, f, ensure_ascii=False, indent=2)
                except Exception:
                    pass
                return meta
        except Exception:
            pass

    return {}


def get_file_owner(fn):
    meta = get_file_metadata(fn)
    return meta.get("owner") or "admin"


def list_gallery(limit=100, viewer=None, filter_owner=None):
    """列出 outputs/ 目录下的生成产物，按当前登录用户做数据隔离，按修改时间倒序。"""
    if not viewer:
        return []
    found = []
    if not os.path.exists(OUTPUT_DIR):
        return []
    is_admin = viewer.get("role") == "admin"
    viewer_name = viewer.get("username")
    for fn in os.listdir(OUTPUT_DIR):
        ext = os.path.splitext(fn)[1].lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp", ".mp4", ".gif"):
            continue
        # 严格过滤用户上传的临时参考图与元数据文件，绝不混入生成作品画廊
        if "_up." in fn or fn.endswith("_up") or fn.endswith(".meta.json"):
            continue
        full = os.path.join(OUTPUT_DIR, fn)
        try:
            st = os.stat(full)
        except OSError:
            continue
        item_type = "video" if ext == ".mp4" else ("gif" if ext == ".gif" else "image")
        meta = get_file_metadata(fn)
        owner = meta.get("owner") or "admin"
        if is_admin:
            if filter_owner == "__all__":
                pass
            elif filter_owner:
                if owner != filter_owner:
                    continue
            elif owner != viewer_name:
                continue
        else:
            if owner != viewer_name:
                continue
        img_info = meta.get("image") if isinstance(meta.get("image"), dict) else {}
        vid_info = meta.get("video") if isinstance(meta.get("video"), dict) else {}
        secs = meta.get("seconds")
        if secs is None or secs == 0:
            if item_type == "video":
                secs = vid_info.get("seconds")
            elif item_type == "image":
                secs = img_info.get("seconds")
            else:
                secs = vid_info.get("seconds") or img_info.get("seconds")
                if secs is None:
                    base_jid = fn.split("_")[0]
                    j_meta_file = os.path.join(OUTPUT_DIR, f"{base_jid}.meta.json")
                    if os.path.isfile(j_meta_file):
                        try:
                            with open(j_meta_file, "r", encoding="utf-8") as jf:
                                j_data = json.load(jf)
                                secs = j_data.get("seconds") or (j_data.get("video") or {}).get("seconds") or (j_data.get("image") or {}).get("seconds")
                        except Exception:
                            pass
        w = meta.get("width") or img_info.get("width") or vid_info.get("width") or (meta.get("params") or {}).get("width") or (meta.get("params") or {}).get("v_width")
        h = meta.get("height") or img_info.get("height") or vid_info.get("height") or (meta.get("params") or {}).get("height") or (meta.get("params") or {}).get("v_height")

        found.append({
            "file": fn,
            "owner": owner,
            "type": item_type,
            "size": st.st_size,
            "mtime": st.st_mtime,
            "url": f"/outputs/{fn}",
            "thumb_url": f"/api/thumb/{urllib.parse.quote(fn)}?w=480" if item_type == "image" else None,
            "seconds": secs,
            "width": w,
            "height": h,
            "prompt_raw": meta.get("prompt_raw", ""),
            "prompt_en": meta.get("prompt_en", ""),
            "style": meta.get("style", "photorealistic"),
            "seed": meta.get("seed", 0),
            "params": meta.get("params", {}),
        })
    found.sort(key=lambda x: x["mtime"], reverse=True)
    return found[:limit]


def get_styles():
    return [{"id": k, "name": v["name"], "desc": v["desc"]} for k, v in PROMPT_STYLES.items()]


def list_local_models():
    """扫描 ComfyUI 目录下的 checkpoints 与 loras"""
    comfy_dir = CONFIG.get("comfy_dir") or resolve_comfy_dir()
    comfy_dir = comfy_dir.replace("\\", "/")
    ckpts_dir = os.path.join(comfy_dir, "models", "checkpoints")
    loras_dir = os.path.join(comfy_dir, "models", "loras")

    valid_exts = (".safetensors", ".ckpt", ".pt", ".bin", ".gguf")
    checkpoints = []
    if os.path.isdir(ckpts_dir):
        for root, _, files in os.walk(ckpts_dir):
            for f in files:
                if f.lower().endswith(valid_exts):
                    rel = os.path.relpath(os.path.join(root, f), ckpts_dir).replace("\\", "/")
                    checkpoints.append(rel)
    checkpoints.sort()

    loras = []
    lora_details = []
    if os.path.isdir(loras_dir):
        for root, _, files in os.walk(loras_dir):
            for f in files:
                if f.lower().endswith(valid_exts):
                    rel = os.path.relpath(os.path.join(root, f), loras_dir).replace("\\", "/")
                    loras.append(rel)
                    full_p = os.path.join(root, f)
                    base, _ = os.path.splitext(full_p)
                    preview = None
                    for p_ext in (".preview.png", ".preview.jpg", ".preview.jpeg", ".preview.webp", ".png", ".jpg", ".jpeg", ".webp"):
                        cand = base + p_ext
                        if os.path.isfile(cand):
                            preview = f"/api/loras/preview?name={urllib.parse.quote(rel)}"
                            break
                    sz = 0.0
                    try:
                        sz = round(os.path.getsize(full_p) / (1024 * 1024), 1)
                    except OSError:
                        pass
                    lora_details.append({
                        "name": rel,
                        "size_mb": sz,
                        "preview": preview,
                        "is_lightning": "lightning" in rel.lower(),
                    })
    loras.sort()
    lora_details.sort(key=lambda x: x["name"])

    return {
        "comfy_dir": comfy_dir,
        "loras_dir": loras_dir,
        "checkpoints": checkpoints,
        "loras": loras,
        "lora_details": lora_details,
        "current_checkpoint": CONFIG.get("image_checkpoint", "sd_xl_base_1.0.safetensors"),
    }


def fetch_llm_models(base_url, api_key):
    """从 OpenAI 兼容接口获取模型列表"""
    if not base_url or not api_key:
        return []
    req = urllib.request.Request(
        base_url.rstrip("/") + "/models",
        headers={
            "Authorization": f"Bearer {api_key}",
            "User-Agent": STANDARD_UA,
        },
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        data = json.loads(r.read().decode())
        models = [m.get("id") for m in data.get("data", []) if m.get("id")]
        return models


def test_single_llm_model(base_url, api_key, model_id, timeout=12):
    """对单个模型发起轻量对话探活，返回可用性、延迟与简要错误信息。"""
    t0 = time.time()
    url = base_url.rstrip("/") + "/chat/completions"
    body = {
        "model": model_id,
        "messages": [{"role": "user", "content": "Hi"}],
        "max_tokens": 5,
        "temperature": 0,
    }
    try:
        data = http_json(
            url,
            body,
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=timeout,
        )
        latency_ms = int((time.time() - t0) * 1000)
        if isinstance(data, dict) and data.get("choices"):
            return {"model": model_id, "ok": True, "latency_ms": latency_ms, "error": ""}
        return {"model": model_id, "ok": False, "latency_ms": latency_ms, "error": "响应缺少 choices"}
    except Exception as e:
        latency_ms = int((time.time() - t0) * 1000)
        return {"model": model_id, "ok": False, "latency_ms": latency_ms, "error": str(e)[:160]}


def ref_blob(ref):
    """按 {source,name,subfolder} 把图片字节取回来。"""
    src = ref.get("source")
    name = os.path.basename(ref.get("name", ""))
    if src in ("upload", "uploads"):
        full = os.path.join(UPLOAD_DIR, name)
        if not os.path.isfile(full):
            full = os.path.join(OUTPUT_DIR, name)
        if not os.path.isfile(full):
            raise FileNotFoundError(name)
        with open(full, "rb") as f:
            return f.read()
    if src == "ours":
        full = os.path.join(OUTPUT_DIR, name)
        if not os.path.isfile(full):
            full = os.path.join(UPLOAD_DIR, name)
        if not os.path.isfile(full):
            raise FileNotFoundError(name)
        with open(full, "rb") as f:
            return f.read()
    q = urllib.parse.urlencode({"filename": ref["name"], "subfolder": ref.get("subfolder", ""), "type": src})
    return fetch_binary(CONFIG["comfy_url"] + "/view?" + q, timeout=30)


def stage_ref(ref, job):
    """把选中的参考图落到 ComfyUI 的 input 目录。"""
    if ref["source"] == "input" and not ref.get("subfolder"):
        return ref["name"], False
    name = f"{job['id']}_ref{os.path.splitext(ref['name'])[1].lower() or '.png'}"
    with open(os.path.join(INPUT_DIR, name), "wb") as f:
        f.write(ref_blob(ref))
    return name, True


def unstage(name, temp):
    if temp:
        try:
            os.remove(os.path.join(INPUT_DIR, name))
        except OSError:
            pass


def fetch_binary(url, timeout=120):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.read()


def parse_multipart(blob, boundary):
    """multipart/form-data 解析，返回 [(字段名, (文件名, 字节)), ...]。"""
    out = []
    for part in blob.split(b"--" + boundary):
        part = part.lstrip(b"\r\n")
        if not part or part.startswith(b"--"):
            continue
        head, sep, body = part.partition(b"\r\n\r\n")
        if not sep:
            continue
        if body.endswith(b"\r\n"):
            body = body[:-2]
        name = filename = ""
        for line in head.decode("utf-8", "replace").split("\r\n"):
            hit = re.search(r'name="([^"]*)"', line)
            if hit:
                name = hit.group(1)
            hit = re.search(r'filename="([^"]*)"', line)
            if hit:
                filename = os.path.basename(hit.group(1).replace("\\", "/"))
        if name:
            out.append((name, (filename, body)))
    return out


# ---------- 中文 -> 英文提示词工程 ----------

# 中文成人/姿势/场景/服饰 -> 标准 Danbooru 确定性词表（按匹配优先级分组）
DANBOORU_GLOSSARY = [
    # 互动与主体（最优先，确保不与 solo 冲突）
    (("后入", "从身后", "半跪", "跪趴", "趴着"), "1girl, 1boy, hetero, doggystyle, from behind, all fours, kneeling"),
    (("女上位", "骑乘"), "1girl, 1boy, hetero, cowgirl position, straddling, sitting on top"),
    (("口交", "口活", "含住"), "1girl, 1boy, hetero, fellatio, oral, penis"),
    (("乳交", "夹住"), "1girl, 1boy, hetero, paizuri, breasts, penis"),
    (("插入", "挺入", "阴茎", "肉棒", "做爱", "性交", "抽插", "撞击"), "1girl, 1boy, hetero, pov, (vaginal:1.2), (penetration:1.2), (penis:1.15), sex"),
    # 姿势与视角
    (("仰卧", "平躺", "躺在"), "lying, on back"),
    (("侧躺",), "lying, on side"),
    (("双腿并拢", "并拢"), "legs together"),
    (("张开双腿", "双腿张开", "开腿"), "spread legs"),
    (("抬起双腿", "抬腿"), "legs up"),
    (("M字", "m字"), "m legs"),
    (("正面朝向镜头", "正面", "看着镜头"), "looking at viewer, facing viewer"),
    (("侧面", "侧视角", "侧身"), "from side, side view"),
    (("回头", "回眸"), "looking back"),
    (("全身",), "full body"),
    # 场景与环境
    (("游艇", "甲板"), "yacht, boat deck, ocean, sunlight"),
    (("白沙发", "白色大沙发", "白色沙发"), "white sofa, living room"),
    (("沙发",), "sofa"),
    (("床",), "bed, bedroom, white sheets"),
    (("车", "后座"), "car interior, backseat"),
    (("浴室", "淋浴"), "bathroom, shower, steam, wet"),
    (("温泉",), "onsen, hot spring, steam"),
    (("办公室",), "office"),
    (("教室",), "classroom"),
    (("跪坐",), "kneeling, seiza"),
    (("前倾", "微微前倾"), "leaning forward"),
    (("坐在", "坐着"), "sitting"),
    (("赤足", "光脚"), "barefoot"),
    (("望向镜头", "看着镜头", "看向镜头"), "looking at viewer"),
    (("深夜", "夜晚", "月色", "月光"), "night, moonlight"),
    (("白衬衫", "衬衫"), "white shirt, collared shirt"),
    (("解开", "纽扣"), "unbuttoned, open shirt"),
    (("半透明", "隐约透出"), "see-through, translucent"),
    (("蕾丝",), "lace, lace bra"),
    (("百叶窗",), "venetian blinds, window shadow"),
    (("清晨", "阳光"), "morning, sunlight"),
    (("浴缸",), "bathtub"),
    (("浴衣",), "yukata, japanese clothes, floral print"),
    (("振袖", "和服"), "kimono, japanese clothes"),
    (("巫女服",), "miko, hakama"),
    (("汉服", "襦裙"), "hanfu, chinese clothes"),
    (("学士服", "学士制服"), "graduation gown"),
    (("水手服",), "serafuku, school uniform"),
    (("校服", "制服"), "school uniform"),
    (("花火", "烟花"), "fireworks, night sky"),
    (("夕阳", "晚霞", "落日"), "sunset, warm light"),
    (("浴袍", "睡袍"), "bathrobe, loose robe, off shoulder, cleavage"),
    (("睡裙",), "nightgown, slip dress"),
    (("连衣裙",), "dress"),
    (("吊带",), "spaghetti straps, camisole"),
    (("长裙",), "long skirt"),
    (("短裙",), "miniskirt"),
    (("牛仔短裤", "短裤"), "denim shorts, shorts"),
    (("长裤",), "pants"),
    (("连帽衫", "卫衣"), "hoodie"),
    (("开衫",), "cardigan"),
    (("围裙",), "apron"),
    (("睡衣",), "pajamas"),
    (("草帽",), "straw hat"),
    (("圆框眼镜", "眼镜"), "glasses, round eyewear"),
    (("墨镜",), "sunglasses"),
    (("凉鞋",), "sandals"),
    (("长筒袜", "过膝袜", "及膝袜"), "thighhighs"),
    (("耳环",), "earrings"),
    (("露背",), "backless, bare back"),
    (("露肩", "单肩"), "bare shoulders, off shoulder"),
    (("酒红色",), "burgundy"),
    (("香槟色",), "champagne color, beige"),
    (("米白", "米白色", "杏色", "暖色", "暖色调"), "beige, cream"),
    (("驼色", "棕色", "咖啡色"), "brown"),
    (("浅色",), "light colored, pastel"),
    (("白色", "纯白"), "white"),
    (("黑色",), "black"),
    (("红色", "朱红"), "red"),
    (("蓝色", "碧蓝", "天蓝"), "blue"),
    (("粉色", "粉红"), "pink"),
    (("灰粉", "灰粉色"), "pale pink, dusty pink"),
    (("金黄", "黄色"), "yellow, golden"),
    (("浅青", "青色"), "light blue, cyan"),
    (("接地毯", "地毯"), "carpet"),
    (("落地窗",), "floor-to-ceiling window"),
    (("飘窗", "窗台"), "bay window, window seat, sitting on windowsill"),
    (("软垫", "坐垫"), "cushion"),
    (("玻璃窗",), "window"),
    (("海堤", "防波堤"), "seawall, ocean, horizon"),
    (("沙滩", "海滩", "海边", "大海", "浪花"), "beach, ocean, waves"),
    (("电车站台", "站台"), "train station, platform"),
    (("泳池",), "swimming pool, poolside"),
    (("灯塔",), "lighthouse"),
    (("樱花",), "cherry blossoms, sakura"),
    (("天台", "屋顶"), "rooftop, fence"),
    (("图书馆", "书架"), "library, bookshelf"),
    (("透明雨伞", "雨伞"), "umbrella, transparent umbrella"),
    (("雨珠", "雨滴"), "raindrops, water drop"),
    (("雨天", "雨夜"), "rain, raining"),
    (("霓虹",), "neon lights, night"),
    (("桥", "天桥"), "bridge, city"),
    (("厨房",), "kitchen"),
    (("画室", "画架", "画布"), "art studio, easel, canvas"),
    (("神社", "古寺", "回廊"), "shrine, torii, wooden corridor"),
    (("庭院", "池塘", "锦鲤"), "japanese garden, pond, koi"),
    (("枫叶", "红叶"), "autumn leaves, maple leaf"),
    (("花灯", "灯笼"), "lantern, glowing"),
    (("小布袋", "手提袋", "布袋"), "handbag, drawstring bag"),
    (("大衣", "风衣", "外套"), "coat, trench coat"),
    (("围巾",), "scarf"),
    (("格纹", "格子"), "plaid"),
    (("咖啡店", "咖啡馆"), "cafe, outdoor"),
    (("捧着", "端着", "手握"), "holding, holding cup"),
    (("拿铁", "热咖啡", "咖啡杯", "热饮"), "coffee, mug, steam"),
    (("木椅", "长椅", "座椅", "躺椅"), "chair, sitting"),
    (("微笑", "含笑", "浅笑", "偷笑"), "smile"),
    (("银杏", "落叶"), "autumn leaves, falling leaves"),
    (("街灯", "路灯"), "street lamp, lamppost"),
    (("翻开",), "open book"),
    (("膝上",), "on lap"),
    (("诗集", "书本"), "book"),
    (("游戏手柄", "手柄"), "game controller, holding"),
    (("纸飞机",), "paper airplane"),
    (("向日葵",), "sunflower, bouquet"),
    (("苹果糖",), "candy apple"),
    (("海鸥",), "seagull"),
    (("晴空", "蓝天", "积雨云"), "blue sky, clouds"),
    (("薄雾",), "mist"),
    (("抱膝", "蜷缩"), "hugging own legs, knees up, curled up"),
    (("宽松", "大号"), "oversized, loose"),
    (("赤脚", "光着脚", "赤足", "光脚"), "barefoot"),
    (("漫步",), "walking"),
    (("伫立", "站在"), "standing"),
    (("托腮", "轻抵下巴"), "hand on chin"),
    (("长发",), "long hair"),
    (("短发",), "short hair"),
    (("挽起",), "updo, hair bun"),
    (("手机",), "smartphone, holding phone"),
    (("羽绒被", "被窝"), "bed, blanket, pillow"),
    (("晚风", "海风", "微风", "风吹"), "wind, hair blowing"),
    # 服饰与裸露
    (("毛衣", "针织", "针织衫"), "sweater, ribbed sweater, knitwear"),
    (("暖色", "暖色调", "米白", "杏色"), "beige, cream"),
    (("抹胸",), "tube top, strapless, cleavage"),
    (("掀起", "掀开"), "skirt lift"),
    (("JK", "jk", "百褶裙"), "pleated skirt, serafuku"),
    (("白丝", "白色丝袜"), "white thighhighs"),
    (("黑丝", "黑色丝袜"), "black pantyhose"),
    (("渔网袜",), "fishnets"),
    (("蕾丝内衣", "情趣内衣"), "lace lingerie"),
    (("比基尼",), "bikini"),
    (("兔女郎",), "playboy bunny, leotard"),
    (("女仆",), "maid, maid headdress"),
    (("湿身", "湿透"), "wet, see-through"),
    (("上身裸", "裸露上身"), "topless, bare breasts, nipples"),
    (("下身裸", "不穿内裤"), "bottomless"),
    # 身体与细节
    (("D罩杯", "d罩杯", "巨乳", "大胸", "丰满"), "large breasts, perky breasts, cleavage"),
    (("C罩杯", "c罩杯", "中等"), "medium breasts, perky breasts"),
    (("坚挺", "没有下垂", "挺立"), "perky breasts, firm breasts, erect nipples, nipples"),
    (("小腹", "马甲线", "纤细"), "flat stomach, narrow waist, curvy"),
    (("翘臀", "丰臀", "身体曲线"), "wide hips, curvy, hourglass figure"),
    # 成人细节与表情
    (("阴道", "私处", "下体", "小穴"), "pussy"),
    (("内射", "填满"), "creampie, cum in pussy"),
    (("溢出", "喷涌", "精液", "射精"), "cum, cum overflow, dripping"),
    (("颜射",), "facial, cum on face"),
    (("潮吹", "喷水"), "squirting, female ejaculation"),
    (("浪叫", "呻吟", "娇喘"), "open mouth, moaning, blush"),
    (("高潮", "阿黑颜"), "ahegao, orgasm, rolling eyes"),
    (("汗水", "香汗", "潮红"), "sweat, blush, flushed"),
]


def extract_danbooru_tags(text):
    """从中文提示词中确定性提取标准 Danbooru 标签，并处理互斥冲突"""
    matched = []
    for keywords, tags_str in DANBOORU_GLOSSARY:
        if any(k in text for k in keywords):
            for t in tags_str.split(","):
                t = t.strip()
                if t and t not in matched:
                    matched.append(t)

    has_garment = any(g in text for g in ("抹胸", "裙", "丝", "袜", "jk", "JK", "比基尼", "女仆", "兔女郎", "内衣"))
    has_nude_words = any(k in text for k in ("不穿", "没穿", "全裸", "裸体", "赤裸"))
    if has_nude_words and not has_garment:
        matched = ["(nude:1.25)", "(completely nude:1.25)", "naked"] + matched
    elif has_nude_words and has_garment:
        # 既有“不穿”又有特定服饰（如白丝/JK裙/抹胸），按半裸/下身裸露处理，避免完全全裸覆盖服饰
        if "抹胸" in text and "bottomless" not in matched:
            matched.append("bottomless")
        elif "topless" not in matched and "抹胸" not in text:
            matched = ["topless", "bare breasts", "nipples"] + matched

    if any(k in text for k in ("后入", "从身后", "半跪", "跪趴", "趴着")):
        matched = [t for t in matched if t not in ("lying", "on back", "spread legs")]

    if any(k in text for k in ("插入", "阴茎", "肉棒", "做爱", "性交", "抽插", "撞击", "后入", "女上位", "口交", "乳交")):
        matched = [t for t in matched if t != "solo"]

    if any(k in text for k in ("侧面", "侧视角", "侧身")):
        # 侧面视角时移除正后方/第一人称视角词，避免把镜头锁死在正后方看不到侧面与胸部
        matched = [t for t in matched if t not in ("pov", "from behind")]

    if any(k in text for k in ("不穿", "没穿", "全裸", "裸体", "插入", "阴道", "精液", "溢出", "后入", "潮吹")):
        if "uncensored" not in matched:
            matched.append("uncensored")

    # 通用颜色-服饰/物品自动绑定：防止任意“颜色+服饰”在 CLIP 中发生颜色串台（如红围巾变灰、白裙子变发色）
    color_cn_patterns = [
        (r"(?:米白|奶白|乳白|卡其|杏|香槟)色?", "beige", ("beige", "cream")),
        (r"(?:灰粉)色?", "pale pink", ("pink", "pale pink", "dusty pink")),
        (r"(?:浅蓝|天蓝|浅青)色?", "light blue", ("blue", "light blue", "cyan")),
        (r"(?:深蓝|藏蓝|海军蓝)色?", "dark blue", ("blue",)),
        (r"(?:酒红|暗红)色?", "burgundy", ("burgundy", "red")),
        (r"(?:朱红|正红|鲜红|红)色?", "red", ("red",)),
        (r"(?:粉红|粉)色?", "pink", ("pink",)),
        (r"(?:纯白|雪白|白)色?", "white", ("white",)),
        (r"(?:纯黑|深黑|黑)色?", "black", ("black",)),
        (r"(?:驼|棕|咖啡|褐)色?", "brown", ("brown",)),
        (r"(?:金黄|金)色?", "golden", ("yellow", "golden")),
        (r"(?:黄)色?", "yellow", ("yellow", "golden")),
        (r"(?:淡紫|浅紫|紫)色?", "purple", ("purple",)),
        (r"(?:墨绿|浅绿|绿)色?", "green", ("green",)),
        (r"(?:灰)色?", "grey", ("grey", "gray")),
    ]
    garment_cn_patterns = [
        (r"(?:长筒袜|过膝袜|及膝袜|丝袜|长袜)", "thighhighs"),
        (r"(?:连衣裙|长裙|纱裙)", "dress"),
        (r"(?:百褶裙|短裙|半身裙|裙子)", "skirt"),
        (r"(?:大衣|风衣|外套)", "coat"),
        (r"(?:毛衣|针织衫)", "sweater"),
        (r"(?:衬衫|衬衣)", "shirt"),
        (r"(?:开衫)", "cardigan"),
        (r"(?:卫衣|连帽衫)", "hoodie"),
        (r"(?:比基尼|泳衣)", "bikini"),
        (r"(?:围巾)", "scarf"),
        (r"(?:浴衣)", "yukata"),
        (r"(?:和服|振袖)", "kimono"),
        (r"(?:汉服|襦裙)", "hanfu"),
        (r"(?:短裤|热裤)", "shorts"),
        (r"(?:长裤|裤子)", "pants"),
        (r"(?:蝴蝶结|领结|发带|丝带)", "ribbon"),
        (r"(?:草帽|贝雷帽|帽子)", "hat"),
        (r"(?:高跟鞋|凉鞋|靴子|鞋子)", "shoes"),
    ]
    color_union = "|".join(f"(?P<c{i}>{p})" for i, (p, _, _) in enumerate(color_cn_patterns))
    garment_union = "|".join(f"(?P<g{j}>{p})" for j, (p, _) in enumerate(garment_cn_patterns))
    cg_pat = re.compile(rf"({color_union})(?:的)?(?:(?![和配与及加、，。])[\u4e00-\u9fff]){{0,5}}?({garment_union})")
    bound_tags = []
    loose_colors_to_remove = set()
    for m_cg in cg_pat.finditer(text):
        phrase = m_cg.group(0)
        en_color, loose_set = None, ()
        for i, (_, ec, ls) in enumerate(color_cn_patterns):
            if m_cg.group(f"c{i}"):
                en_color, loose_set = ec, ls
                break
        en_garment = None
        for j, (_, eg) in enumerate(garment_cn_patterns):
            if m_cg.group(f"g{j}"):
                en_garment = eg
                break
        if en_color and en_garment:
            tag = f"({en_color} {en_garment}:1.2)"
            if tag not in bound_tags:
                bound_tags.append(tag)
            if en_garment == "scarf" and any(k in phrase for k in ("格纹", "格子")):
                if "(plaid scarf:1.2)" not in bound_tags:
                    bound_tags.append("(plaid scarf:1.2)")
                    bound_tags.append("tartan")
                matched = [t for t in matched if t not in ("scarf", "plaid")]
            for lc in loose_set:
                loose_colors_to_remove.add(lc)
    if loose_colors_to_remove:
        matched = [t for t in matched if t not in loose_colors_to_remove]
    if bound_tags:
        matched = bound_tags + [t for t in matched if t not in bound_tags]

    if any(k in text for k in ("金黄", "黄色")) and any(k in text for k in ("银杏", "落叶", "枫叶")):
        matched = [t for t in matched if t not in ("yellow", "golden", "autumn leaves")]
        matched = matched + ["golden autumn leaves"]
    if "软垫" in text or "飘窗" in text:
        matched = [t for t in matched if t != "sofa"]

    return matched


def translate(text, style="photorealistic", mode="image", job=None, llm_override=None, aspect=None):
    """返回 (英文提示词, 是否经过 LLM 改写, 错误信息)。不可用时原样透传。"""
    llm = llm_override or CONFIG["llm"]
    if not llm_override and not llm_ready():
        return text, False, ""
    if not (llm.get("base_url") and llm.get("api_key") and llm.get("model")):
        return text, False, ""
    
    has_cjk = bool(CJK.search(text))
    # 纯英文且选用 direct 模式时直接透传，其余模式仍可通过 LLM 进行风格扩写
    if not has_cjk and style == "direct":
        return text, False, ""

    # 若是视频模式且未显式指定风格，默认采用视频运镜
    if mode == "video" and style == "photorealistic":
        style = "video_motion"

    style_info = PROMPT_STYLES.get(style, PROMPT_STYLES["photorealistic"])
    system_prompt = style_info["system"]

    aspect_hint = ""
    if aspect == "16:9":
        aspect_hint = "\nComposition requirement: Widescreen 16:9 desktop wallpaper framing (wide shot, scenic environment, atmospheric depth, balanced horizontal composition, no cropped head/limbs)."
    elif aspect == "9:16":
        aspect_hint = "\nComposition requirement: Vertical 9:16 mobile wallpaper framing (tall composition, full figure or vertical environment depth, balanced headroom)."

    body = {
        "model": llm["model"],
        "temperature": 0.1 if style in ("danbooru", "direct") else 0.3,
        "max_tokens": 75 if style == "danbooru" else (110 if mode == "image" else 220),
        "frequency_penalty": 0.1,
        "presence_penalty": 0.05,
        "messages": [
            {"role": "system", "content": system_prompt},
            {
                "role": "user",
                "content": (
                    f"User Concept:\n{text}\nAlready extracted tags (do NOT repeat): {', '.join(extract_danbooru_tags(text))}{aspect_hint}"
                    if style == "danbooru" and mode == "image"
                    else f"User Concept:\n{text}{aspect_hint}"
                ),
            },
        ],
    }
    hdrs = {
        "Authorization": f"Bearer {llm['api_key']}",
    }
    try:
        try:
            data = http_json(llm["base_url"] + "/chat/completions", body, headers=hdrs, timeout=60)
        except Exception as conn_err:
            # 若配置为本地 LM Studio (127.0.0.1:1234) 且未启动/已休眠，自动拉起后重试一次
            if "127.0.0.1:1234" in llm.get("base_url", "") and ("10061" in str(conn_err) or "refused" in str(conn_err).lower()):
                if job is not None:
                    job["logs"].append("检测到本地 LM Studio 未运行，正在自动拉起翻译模型 (纯CPU)...")
                st_res = lmstudio_start()
                if st_res.get("ok"):
                    data = http_json(llm["base_url"] + "/chat/completions", body, headers=hdrs, timeout=60)
                else:
                    raise conn_err
            else:
                raise conn_err
        out = data["choices"][0]["message"]["content"].strip()
        cleaned = clean_llm_output(out)
        if not cleaned:
            return text, False, "LLM 返回空内容"
        if mode == "image":
            cleaned = cleaned.replace("_", " ")
            # 清理残留中文字符，避免混入 CLIP 编码
            cleaned = re.sub(r"[\u4e00-\u9fff]+", "", cleaned)
            cleaned = re.sub(r"\b(no clothes|without clothes|no clothing)\b", "nude, completely nude, naked", cleaned, flags=re.I)
            if not any(k in text for k in ("纹身", "刺青", "tattoo")):
                cleaned = re.sub(r",?\s*\b(tattoo light|tattoo)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("眼镜", "墨镜", "glasses")):
                cleaned = re.sub(r",?\s*\b(sunglasses|glasses)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("嘴", "唇", "口", "舌")):
                cleaned = re.sub(r",?\s*\b(lip stretching|exquisite lips|split lips|thick lips|lip \w+)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("长鼻", "大鼻", "鸟嘴", "鼻")):
                cleaned = re.sub(r",?\s*[^,]*\bnose\b[^,]*", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("毛皮", "狐", "兽", "毛茸茸", "兽耳")):
                cleaned = re.sub(r",?\s*[^,]*\bfur\b[^,]*", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("内衣", "内裤", "胸罩", "文胸", "走光", "掀起", "蕾丝")):
                cleaned = re.sub(r",?\s*[^,]*\b(underwear|bra|panties)\b[^,]*", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("客厅", "沙发", "室内", "房间", "居家", "宅家")):
                cleaned = re.sub(r",?\s*\bliving room\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("口红", "唇膏")):
                cleaned = re.sub(r",?\s*[^,]*\blipstick\b[^,]*", "", cleaned, flags=re.I).strip(" ,")
            cleaned = re.sub(r",?\s*\b(little head|small head|long neck|shallow beauty|half closing eye|lit up brightly)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("露", "裸", "乳", "胸", "抹胸", "比基尼", "性感", "走光")):
                cleaned = re.sub(r",?\s*[^,]*\b(chest exposed|half clothed|undressing|cleavage|topless)\b[^,]*", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("口罩", "面具", "面罩", "蒙面", "口球", "胶带")):
                cleaned = re.sub(r",?\s*\b(face mask|mouth mask|surgical mask|gas mask|ball gag|tape gag|covered mouth|mask|gag)\b", "", cleaned, flags=re.I).strip(" ,")
            if any(w in text for w in ("和服", "浴衣", "yukata", "kimono")):
                cleaned = re.sub(r",?\s*\b(fabric flower )?bathrobe\b", "", cleaned, flags=re.I).strip(" ,")
            if "抹胸" not in text:
                cleaned = re.sub(r",?\s*\btube top\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(w in text for w in ("和服", "浴衣", "kimono")):
                cleaned = re.sub(r",?\s*\b(?:green\s+)?j[qk]\s*(?:skirt|kimono)\b", "", cleaned, flags=re.I).strip(" ,")
                cleaned = re.sub(r",?\s*\bkimono\b", "", cleaned, flags=re.I).strip(" ,")
            if any(k in text for k in ("并拢",)) and "交叉" not in text:
                cleaned = re.sub(r",?\s*\bcrossed legs\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("躺", "卧", "趴")):
                cleaned = re.sub(r",?\s*\b(lying pose|lying on back|lying|lieing)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("特写", "近景")):
                cleaned = re.sub(r",?\s*\b(eye closeup|close-up|closeup)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("后入", "从身后", "半跪", "跪趴", "趴着")):
                cleaned = re.sub(r",?\s*\b(doggystyle|all fours|rear entry)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("不穿", "没穿", "全裸", "裸体", "赤裸", "裸露")):
                cleaned = re.sub(r",?\s*\b(completely nudet?|completely naked|naked|nude)\b", "", cleaned, flags=re.I).strip(" ,")
            if not any(k in text for k in ("浪叫", "呻吟", "娇喘")):
                cleaned = re.sub(r",?\s*\bmoaning\b", "", cleaned, flags=re.I).strip(" ,")
            if any(k in text for k in ("深夜", "夜晚", "月色", "月光")):
                cleaned = re.sub(r",?\s*\bsunlight\b", "", cleaned, flags=re.I).strip(" ,")
            if any(k in text for k in ("后入", "从身后", "半跪", "跪趴", "趴着")):
                cleaned = re.sub(r",?\s*\b(lying on back|lying|on back|spread legs)\b", "", cleaned, flags=re.I).strip(" ,")
            if "沙发" in text and not any(k in text for k in ("车", "后座")):
                cleaned = re.sub(r",?\s*\b(car interior|backseat)\b", "", cleaned, flags=re.I).strip(" ,")
            if any(k in text for k in ("车", "后座")) and "沙发" not in text:
                cleaned = re.sub(r",?\s*\b(living room|white sofa|sofa)\b", "", cleaned, flags=re.I).strip(" ,")

            # 仅 Danbooru 动漫模式走确定性词表前置与 3 词标签归一化；写实/直译模式保留自然语言句式
            if style == "danbooru":
                core_tags = extract_danbooru_tags(text)
            else:
                core_tags = []
                # 修复写实模式下偶发的裸权重语法 word:1.20 -> (word:1.20)
                cleaned = re.sub(r"(?<![(\w])([a-zA-Z][a-zA-Z\s-]{2,35}:\d+\.\d+)(?!\))", r"(\1)", cleaned)
            has_garment = any(g in text for g in ("抹胸", "裙", "丝", "袜", "jk", "JK", "比基尼", "女仆", "兔女郎", "内衣"))
            if any(k in text for k in ("不穿", "没穿", "全裸", "裸体", "赤裸")) and not has_garment:
                clothing_re = re.compile(r"\b(skirt|dress|shirt|blouse|panties|underwear|bra|bikini|swimsuit|thighhighs|stockings|pantyhose|collar|jacket|coat|robe|clothes|clothing|outfit)\b", re.I)
                llm_tags = [t.strip() for t in cleaned.split(",") if t.strip() and not clothing_re.search(t)]
            else:
                llm_tags = [t.strip() for t in cleaned.split(",") if t.strip()]

            if "抹胸" in text:
                llm_tags = [t for t in llm_tags if not re.match(r"^(completely )?(naked|nude)$", t, re.I)]
            if any(k in text for k in ("插入", "阴茎", "肉棒", "做爱", "性交", "抽插", "撞击", "后入", "女上位", "口交", "乳交")):
                llm_tags = [t for t in llm_tags if t.lower() != "solo"]

            # 过滤 3B 模型生成的超长乱码短语并归一化常见中式/非标标签
            norm_map = {
                "viewing camera": "looking at viewer",
                "looking towards camera": "looking at viewer",
                "camel coat": "brown coat",
                "retro street lamps": "street lamp",
                "street lamps": "street lamp",
                "golden leaves in back": "autumn leaves",
                "evening sunset": "sunset",
                "orange sunset": "sunset",
                "nitelight": "night, glowing",
                "eyeglass": "glasses",
                "eyeglasses": "glasses",
                "black silk long stocking": "black thighhighs",
                "black long stockings": "black thighhighs",
                "black long socks": "black thighhighs",
                "underware": "underwear",
            }
            normalized_llm = []
            for t in llm_tags:
                tl = t.lower().strip()
                if re.search(r"\b(sunny side up|one point five|r heart|red grain|niaggets|hyakuyuki|liedown|floatin|lookingatviewer)\b", tl):
                    continue
                if tl == "robe" and not any(k in text for k in ("袍", "浴袍", "睡袍")):
                    continue
                if tl == "watering" and not any(k in text for k in ("浇水", "浇花")):
                    continue
                if tl in norm_map:
                    for nt in norm_map[tl].split(","):
                        nt = nt.strip()
                        if nt:
                            normalized_llm.append(nt)
                    continue
                if len(tl.split()) <= 3 or style != "danbooru":
                    normalized_llm.append(t)
            if not any(k in text for k in ("裤", "牛仔")):
                normalized_llm = [t for t in normalized_llm if not re.search(r"\b(white pants|pants|shorts)\b", t, re.I)]
            llm_tags = normalized_llm

            # 合并：确定性标准标签在前 + LLM 补充的细节在后（去重并限制总长度防稀释）
            seen_tags = set()
            merged = []
            for t in core_tags + llm_tags:
                low = t.lower()
                if t and low not in seen_tags:
                    seen_tags.add(low)
                    merged.append(t)
                if len(merged) >= 30:
                    break
            cleaned = ", ".join(merged)
        return cleaned, True, ""
    except Exception as e:
        err = f"{e}"
        if job is not None:
            job["logs"].append(f"LLM 改写失败，按原文继续：{err}")
        return text, False, err


# ---------- 任务执行 ----------

def wait_for_output(prompt_id, node_id, job=None, timeout=1800):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if job and job.get("state") == "cancelled":
            comfy_interrupt()
            raise InterruptedError("任务已被用户取消")
        hist = comfy_get(f"/history/{prompt_id}", timeout=30)
        entry = hist.get(prompt_id)
        if entry:
            status = entry.get("status", {})
            if status.get("status_str") == "error":
                msgs = [m for m in status.get("messages", []) if m[0] == "execution_error"]
                raise RuntimeError(f"ComfyUI 执行出错: {json.dumps(msgs, ensure_ascii=False)[:800]}")
            out = entry.get("outputs", {}).get(node_id)
            if out:
                item = (out.get("images") or out.get("videos") or [None])[0]
                if item:
                    return item, time.time() - t0
        time.sleep(2)
    raise TimeoutError("等待 ComfyUI 结果超时")


def pull(item, prefix):
    """把 ComfyUI 产物拉到本地 outputs 目录，返回 (文件名, 元信息)。"""
    q = urllib.parse.urlencode({"filename": item["filename"], "subfolder": item.get("subfolder", ""), "type": item.get("type", "output")})
    blob = fetch_binary(f"{CONFIG['comfy_url']}/view?{q}")
    ext = os.path.splitext(item["filename"])[1] or ".png"
    name = f"{prefix}{ext}"
    with open(os.path.join(OUTPUT_DIR, name), "wb") as f:
        f.write(blob)
    meta = item.get("metadata") or {}
    return name, {
        "bytes": len(blob),
        "width": meta.get("width"),
        "height": meta.get("height"),
        "duration": meta.get("duration"),
        "fps": meta.get("fps"),
        "frame_count": meta.get("frame_count"),
    }


def snap8(v):
    """VAEEncode 只吃 8 的倍数，按浏览器报回来的原始尺寸对齐。"""
    return max(64, int(v) // 8 * 8)


def fit_sdxl_dimensions(w, h, max_pixels=1024 * 1024):
    """保持长宽比，将图片等比缩放到 SDXL 适宜的像素量 (~1MP)，并对齐到 64 的倍数，防止显存爆炸与速度骤降。"""
    try:
        w, h = float(w), float(h)
    except (ValueError, TypeError):
        return 1024, 1024
    if w <= 0 or h <= 0:
        return 1024, 1024
    scale = (max_pixels / (w * h)) ** 0.5
    target_w = w * scale
    target_h = h * scale
    # SDXL 标准画幅步长为 64，限制单边在 512 ~ 1536 之间
    sw = max(512, min(1536, int(round(target_w / 64.0)) * 64))
    sh = max(512, min(1536, int(round(target_h / 64.0)) * 64))
    return sw, sh


def stage_image(job, prompt, params, seed, ref=None):
    """ref=None 是纯文生图；ref 给定则拿那张图做以图生图。"""
    if ref:
        rw = params.get("ref_width") or params.get("width") or 1024
        rh = params.get("ref_height") or params.get("height") or 1024
        w, h = fit_sdxl_dimensions(rw, rh)
        init, temp = stage_ref(ref, job)
        job["logs"].append(f"以图生图尺寸优化：原图 {rw}x{rh} -> SDXL 适配分辨率 {w}x{h}")
    else:
        w, h, init, temp = params["width"], params["height"], None, False
    try:
        is_lightning = bool(params.get("lightning", False))
        wf = wf_image(
            prompt,
            w,
            h,
            params["steps"],
            seed,
            init=init,
            denoise=params["denoise"] if init else 1.0,
            neg=params.get("negative_prompt"),
            cfg=params.get("cfg", 1.5 if is_lightning else 6.0),
            sampler=params.get("sampler", "euler" if is_lightning else "dpmpp_2m_sde"),
            scheduler=params.get("scheduler", "sgm_uniform" if is_lightning else "karras"),
            checkpoint=params.get("checkpoint"),
            lora_name=params.get("lora_name"),
            lora_strength=params.get("lora_strength", 1.0),
            lightning=is_lightning,
            upscale_1080p=bool(params.get("upscale_1080p", False)),
        )
        pid = comfy_post("/prompt", {"prompt": wf, "client_id": job["id"]})["prompt_id"]
        info_parts = [f"{'以图生图' if init else '文生图'}已提交 {w}x{h}"]
        if params.get("upscale_1080p"):
            info_parts.append("🖥️ 1080P壁纸高清放大")
        if is_lightning:
            info_parts.append(f"⚡ SDXL-Lightning 4步极速加速 (CFG {params.get('cfg', 1.5)})")
        if params.get("checkpoint"):
            info_parts.append(f"底模: {params['checkpoint']}")
        if params.get("lora_name"):
            info_parts.append(f"LoRA: {params['lora_name']} ({params.get('lora_strength', 1.0)})")
        job["logs"].append(f"{' | '.join(info_parts)} prompt_id={pid}")
        item, secs = wait_for_output(pid, "7", job=job)
        name, meta = pull(item, f"{job['id']}_img")
        job["image"] = {"file": name, "seconds": round(secs, 1), **meta}
        job["logs"].append(f"生图完成 {round(secs, 1)}s -> {name}")
        return name
    finally:
        if ref:
            unstage(init, temp)


def stage_video(job, prompt, params, seed, ref):
    name, temp = stage_ref(ref, job)
    segments = max(1, min(6, int(params.get("video_segments") or 1)))
    temp_inputs = []
    temp_segs = []
    try:
        if segments == 1:
            wf = wf_video(
                prompt,
                name,
                params["v_width"],
                params["v_height"],
                params["length"],
                params["v_steps"],
                seed,
                params["strength"],
                neg=params.get("negative_prompt"),
                cfg=params.get("v_cfg", 3.0),
            )
            pid = comfy_post("/prompt", {"prompt": wf, "client_id": job["id"]})["prompt_id"]
            job["logs"].append(f"图生视频已提交 prompt_id={pid}")
            item, secs = wait_for_output(pid, "22", job=job)
            fname, meta = pull(item, f"{job['id']}_vid")
            job["video"] = {"file": fname, "seconds": round(secs, 1), **meta}
            job["logs"].append(f"图生视频完成 {round(secs, 1)}s -> {fname}")
        else:
            cur_input_name = name
            total_secs = 0.0
            for seg_idx in range(segments):
                if job.get("state") == "cancelled":
                    raise InterruptedError("任务已被用户取消")
                job["logs"].append(f"🎬 开始生成第 {seg_idx + 1}/{segments} 段视频...")
                wf = wf_video(
                    prompt,
                    cur_input_name,
                    params["v_width"],
                    params["v_height"],
                    params["length"],
                    params["v_steps"],
                    seed + seg_idx,
                    params["strength"],
                    neg=params.get("negative_prompt"),
                    cfg=params.get("v_cfg", 3.0),
                )
                pid = comfy_post("/prompt", {"prompt": wf, "client_id": job["id"]})["prompt_id"]
                item, secs = wait_for_output(pid, "22", job=job)
                total_secs += secs
                seg_fname, _ = pull(item, f"{job['id']}_seg{seg_idx}")
                seg_path = os.path.join(OUTPUT_DIR, seg_fname)
                temp_segs.append(seg_path)
                job["logs"].append(f"✅ 第 {seg_idx + 1}/{segments} 段完成 ({round(secs, 1)}s)")

                if seg_idx < segments - 1:
                    next_frame_name = f"chain_{job['id']}_{seg_idx}.png"
                    next_frame_path = os.path.join(COMFY_INPUT_DIR, next_frame_name)
                    extract_last_frame_png(seg_path, next_frame_path)
                    temp_inputs.append(next_frame_path)
                    cur_input_name = next_frame_name

            final_fname = f"{job['id']}_vid.mp4"
            final_path = os.path.join(OUTPUT_DIR, final_fname)
            job["logs"].append(f"🔗 正在无缝拼接 {segments} 段视频...")
            c_meta = concat_mp4_segments(temp_segs, final_path, fps=24)
            fname = final_fname
            job["video"] = {"file": final_fname, "seconds": round(total_secs, 1), **c_meta}
            job["logs"].append(f"🎉 长视频拼接完成：总时长 {c_meta.get('duration')}s ({c_meta.get('frame_count')} 帧) -> {final_fname}")

        # 如果开启了自动生成 GIF 动图
        if params.get("auto_gif"):
            job["logs"].append("正在自动将视频导出为动态表情包 GIF...")
            gif_name = convert_mp4_to_gif(fname, job_meta=job)
            if gif_name:
                job["gif"] = {"file": gif_name}
                job["logs"].append(f"动图 GIF 导出完成 -> {gif_name}")
    finally:
        unstage(name, temp)
        for tp in temp_inputs + temp_segs:
            if os.path.isfile(tp):
                safe_remove_file(tp, retries=2)


def run_job(job):
    params, ref = job["params"], job["ref"]
    try:
        if job.get("state") == "cancelled":
            return

        prompt_en = (job.get("prompt_en") or "").strip()
        used_llm = False
        llm_err = ""

        # 如果前端没有显式提供已确认的 prompt_en，或者 prompt_en 中仍残存未翻译中文，则触发自动改写与编译
        has_cjk = bool(CJK.search(prompt_en))
        if not prompt_en or has_cjk:
            style = job.get("style", "photorealistic")
            target = prompt_en if has_cjk else job["prompt_raw"]
            job["logs"].append(f"检测到中文描述，正在调用 AI 进行英文提示词编译 (风格: {style})...")
            compiled_en, used_llm, llm_err = translate(target, style=style, mode=job["mode"], job=job)
            if used_llm and compiled_en:
                prompt_en = compiled_en
                job["logs"].append(f"AI 提示词编译完成 -> {prompt_en[:120]}...")
            elif llm_err:
                job["logs"].append(f"提示词编译提示: {llm_err}")
        else:
            used_llm = True
            job["logs"].append(f"使用已确认的英文提示词 -> {prompt_en[:120]}...")

        if job.get("state") == "cancelled":
            return

        job["llm_error"] = llm_err
        job["prompt_en"] = prompt_en
        job["llm_used"] = used_llm
        seed = params.get("seed") or int(time.time()) % (2**31)
        job["seed"] = seed
        job["params"]["seed"] = seed

        if job["mode"] == "video":
            if ref is None:
                job["logs"].append("文生视频 = 两步串联：SDXL 先出首帧，LTX-Video 再让它动起来")
                img = stage_image(job, prompt_en, params, seed)
                if job.get("state") == "cancelled":
                    return
                ref = {"source": "ours", "name": img, "subfolder": ""}
            else:
                job["logs"].append("图生视频：直接采用选定参考图作为起始帧驱动 LTX-Video")
            stage_video(job, prompt_en, params, seed, ref)
        else:
            stage_image(job, prompt_en, params, seed, ref)

        if job.get("state") != "cancelled":
            job["state"] = "done"
            save_job_meta(job)
    except InterruptedError:
        job["state"] = "cancelled"
        job["logs"].append("任务已被用户取消")
    except Exception as e:
        if job.get("state") != "cancelled":
            job["state"] = "error"
            job["error"] = f"{type(e).__name__}: {e}"
            job["logs"].append(f"任务出错: {job['error']}")
    finally:
        job["finished_at"] = time.time()
        with LOCK:
            JOBS[job["id"]]["logs"] = list(job["logs"])


def serialize_job(job, position=None):
    """格式化任务对象，附带排队位次与状态"""
    if not job:
        return None

    return {
        "id": job["id"],
        "owner": job.get("owner") or "admin",
        "mode": job.get("mode", "image"),
        "prompt_raw": job.get("prompt_raw", ""),
        "prompt_en": job.get("prompt_en", ""),
        "style": job.get("style", "photorealistic"),
        "state": job.get("state", "queued"),
        "logs": list(job.get("logs", [])),
        "image": job.get("image"),
        "video": job.get("video"),
        "gif": job.get("gif"),
        "seed": job.get("seed", 0),
        "params": dict(job.get("params") or {}),
        "created_at": job.get("created_at", 0),
        "started_at": job.get("started_at", 0),
        "finished_at": job.get("finished_at", 0),
        "error": job.get("error"),
        "queue_position": position,
    }


def get_queue_info(viewer=None):
    """获取当前生成队列状态：仅返回当前登录用户自己的工作台任务（管理员看全量请走画廊筛选）"""
    vname = viewer.get("username") if viewer else None
    def _visible(j):
        if not viewer:
            return False
        return (j.get("owner") or "admin") == vname

    with LOCK:
        running = None
        if CURRENT_JOB_ID and CURRENT_JOB_ID in JOBS and _visible(JOBS[CURRENT_JOB_ID]):
            running = serialize_job(JOBS[CURRENT_JOB_ID], position=0)

        queued = []
        pos = 1
        for jid in list(JOB_QUEUE.queue):
            j = JOBS.get(jid)
            if j and j.get("state") == "queued":
                if _visible(j):
                    queued.append(serialize_job(j, position=pos))
                pos += 1

        recent = [
            serialize_job(j) for j in JOBS.values()
            if j.get("state") in ("done", "error", "cancelled") and _visible(j)
        ]
        recent.sort(key=lambda x: x.get("finished_at") or 0, reverse=True)

        return {
            "current_job_id": CURRENT_JOB_ID,
            "running": running,
            "queued": queued,
            "queued_count": len(queued),
            "recent": recent[:10],
        }


def cancel_job(jid):
    """取消指定任务：若排队中则直接置为 cancelled；若正在运行则发送 /interrupt 给 ComfyUI"""
    global CURRENT_JOB_ID
    with LOCK:
        job = JOBS.get(jid)
        if not job:
            return False, "任务不存在"
        state = job.get("state")
        if state in ("done", "error", "cancelled"):
            return False, f"任务已处于结束状态 ({state})"

        if state == "queued":
            job["state"] = "cancelled"
            job["finished_at"] = time.time()
            job["logs"].append("用户取消了排队中的任务")
            return True, "已移出排队队列"

        if state == "running":
            job["state"] = "cancelled"
            job["finished_at"] = time.time()
            job["logs"].append("用户请求中断任务，正在通知 ComfyUI 停止计算...")
            comfy_interrupt()
            return True, "已发送中断信号"

    return False, "未知状态"


def queue_worker():
    """单并发 FIFO 队列调度工作线程，严格保证同一时刻仅运行一个绘图/渲染任务，杜绝显存 OOM"""
    global CURRENT_JOB_ID
    while True:
        try:
            jid = JOB_QUEUE.get()
            with LOCK:
                job = JOBS.get(jid)
                if not job or job.get("state") == "cancelled":
                    JOB_QUEUE.task_done()
                    continue
                CURRENT_JOB_ID = jid
                job["state"] = "running"
                job["started_at"] = time.time()
                job["logs"].append("队列调度就绪，开始执行生成任务...")
            try:
                run_job(job)
            finally:
                with LOCK:
                    CURRENT_JOB_ID = None
                JOB_QUEUE.task_done()
        except Exception as e:
            print(f"[queue_worker error] {e}")
            time.sleep(0.5)


def new_job(mode, prompt, params, ref, prompt_en="", style="photorealistic", owner="admin"):
    jid = uuid.uuid4().hex[:12]
    job = {
        "id": jid,
        "owner": owner or "admin",
        "mode": mode,
        "prompt_raw": prompt,
        "prompt_en": prompt_en,
        "style": style,
        "ref": ref,
        "params": params,
        "state": "queued",
        "logs": ["已加入生成队列，等待排队调度..."],
        "image": None,
        "video": None,
        "created_at": time.time(),
        "started_at": 0,
        "finished_at": 0,
    }
    with LOCK:
        JOBS[jid] = job
    JOB_QUEUE.put(jid)
    return jid


USERS_PATH = os.path.join(HERE, "users.json")
SESSIONS_PATH = os.path.join(HERE, "sessions.json")
AUTH_LOCK = threading.Lock()
SESSIONS = {}  # token_sha256 -> {"username": str, "role": str, "exp": float}
LOGIN_FAILS = {}  # (ip, username) -> {"count": int, "until": float}
SESSION_TTL = 7 * 24 * 3600

SHOWCASE_ITEMS = [
    {
        "title": "日光窗边 · 二次元少女",
        "model": "Meina_V10_baked_VAE (SD 1.5)",
        "style": "Danbooru 二创 · 4x-UltraSharp 超分",
        "size": "1280×1920",
        "url": "/static/showcase/demo_miku_window.png",
    },
    {
        "title": "自然光人像 · 写实摄影",
        "model": "majicmixRealistic_v7 (SD 1.5)",
        "style": "写实摄影 · 20 步",
        "size": "512×768",
        "url": "/static/showcase/demo_realistic.png",
    },
    {
        "title": "夜色灯笼 · 动漫立绘",
        "model": "Meina_V10_baked_VAE (SD 1.5)",
        "style": "二次元动漫 · 20 步",
        "size": "512×768",
        "url": "/static/showcase/demo_anime_night.png",
    },
    {
        "title": "蓝焰微光 · 极速出图",
        "model": "Meina_V10 + LCM-LoRA",
        "style": "LCM 极速 · 6 步 (~4.5s)",
        "size": "512×768",
        "url": "/static/showcase/demo_anime_glow.png",
    },
]


def _hash_password(password, salt_hex=None):
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100000)
    return f"{salt.hex()}:{dk.hex()}"


def _verify_password(password, stored):
    try:
        salt_hex, dk_hex = stored.split(":", 1)
        expected = _hash_password(password, salt_hex).split(":", 1)[1]
        return hmac.compare_digest(expected, dk_hex)
    except Exception:
        return False


def _load_users():
    if os.path.isfile(USERS_PATH):
        try:
            with open(USERS_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict) and data:
                    return data
        except Exception:
            pass
    default_admin_pw = os.environ.get("COMFYWEB_ADMIN_PASS", "admin123")
    users = {
        "admin": {
            "username": "admin",
            "password_hash": _hash_password(default_admin_pw),
            "role": "admin",
            "created_at": time.time(),
        }
    }
    _save_users(users)
    return users


def _save_users(users):
    with open(USERS_PATH, "w", encoding="utf-8") as f:
        json.dump(users, f, ensure_ascii=False, indent=2)


def _hash_token(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _load_sessions():
    global SESSIONS
    if os.path.isfile(SESSIONS_PATH):
        try:
            with open(SESSIONS_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                now = time.time()
                if isinstance(data, dict):
                    SESSIONS = {k: v for k, v in data.items() if isinstance(v, dict) and v.get("exp", 0) > now}
                    return
        except Exception:
            pass
    SESSIONS = {}


def _save_sessions():
    try:
        now = time.time()
        clean = {k: v for k, v in SESSIONS.items() if v.get("exp", 0) > now}
        with open(SESSIONS_PATH, "w", encoding="utf-8") as f:
            json.dump(clean, f, ensure_ascii=False, indent=2)
    except Exception:
        pass


def _cookie_header(handler, value, max_age):
    is_https = (handler.headers.get("X-Forwarded-Proto") or "").lower() == "https"
    sec = "; Secure" if is_https else ""
    return ("Set-Cookie", f"comfyweb_sid={value}; Path=/; HttpOnly; SameSite=Lax{sec}; Max-Age={max_age}")


def _create_session(username, role):
    token = secrets.token_urlsafe(32)
    th = _hash_token(token)
    with AUTH_LOCK:
        SESSIONS[th] = {"username": username, "role": role, "exp": time.time() + SESSION_TTL}
        _save_sessions()
    return token


def _get_current_user(handler):
    raw_cookie = handler.headers.get("Cookie") or ""
    if not raw_cookie:
        return None
    try:
        c = http.cookies.SimpleCookie()
        c.load(raw_cookie)
        morsel = c.get("comfyweb_sid")
        token = morsel.value if morsel else ""
    except Exception:
        token = ""
    if not token:
        return None
    th = _hash_token(token)
    with AUTH_LOCK:
        sess = SESSIONS.get(th)
        if not sess:
            return None
        if sess["exp"] < time.time():
            SESSIONS.pop(th, None)
            _save_sessions()
            return None
        return {"username": sess["username"], "role": sess["role"], "token_hash": th}


def _require_user(handler):
    u = _get_current_user(handler)
    if not u:
        handler.send_json(401, {"error": "请先注册并登录账户后再使用工作台"})
        return None
    return u


def _require_admin(handler):
    u = _require_user(handler)
    if not u:
        return None
    if u.get("role") != "admin":
        handler.send_json(403, {"error": "仅管理员有权访问该功能"})
        return None
    return u


_load_users()
_load_sessions()


def is_local_client(handler):
    """判断请求是否来自服务器本机，严格拦截任何公网穿透/反向代理/局域网远程访问"""
    # 检查反向代理/公网穿透常用请求头（若有说明经过了外网或代理映射转发）
    for h in ("X-Forwarded-For", "X-Real-IP", "CF-Connecting-IP", "X-Client-IP", "True-Client-IP"):
        val = handler.headers.get(h)
        if val:
            ips = [x.strip() for x in val.split(",")]
            for ip in ips:
                if ip not in ("127.0.0.1", "::1", "localhost"):
                    return False
    # 检查底层 socket 客户端直连 IP
    client_ip = handler.client_address[0] if handler.client_address else ""
    if client_ip not in ("127.0.0.1", "::1", "localhost"):
        return False
    # 检查 Host 头部（防止外网域名解析映射进入）
    host = handler.headers.get("Host", "").split(":")[0].strip().lower()
    if host and host not in ("127.0.0.1", "localhost", "::1"):
        return False
    return True


THUMB_DIR = os.path.join(OUTPUT_DIR, ".thumbs")
THUMB_ALLOWED_WIDTHS = (320, 480, 720, 800)


def _normalize_thumb_width(raw_w, default=480):
    try:
        w = int(raw_w)
    except (TypeError, ValueError):
        return default
    for bucket in THUMB_ALLOWED_WIDTHS:
        if w <= bucket:
            return bucket
    return THUMB_ALLOWED_WIDTHS[-1]


def get_or_create_webp_thumb(src_path, cache_stem, max_w=480, quality=82):
    """生成并持久化缓存 WebP 缩略图（原子写入，并发安全），大幅降低公网/FRP 带宽占用。"""
    if not os.path.isfile(src_path):
        return None
    os.makedirs(THUMB_DIR, exist_ok=True)
    safe_stem = re.sub(r"[^a-zA-Z0-9._-]", "_", cache_stem)
    thumb_path = os.path.join(THUMB_DIR, f"{safe_stem}_w{max_w}.webp")
    try:
        src_mtime = os.path.getmtime(src_path)
        if os.path.isfile(thumb_path) and os.path.getmtime(thumb_path) >= src_mtime:
            return thumb_path
        from PIL import Image
        with Image.open(src_path) as im:
            if im.mode not in ("RGB", "RGBA"):
                im = im.convert("RGB")
            im.thumbnail((max_w, max_w * 2), Image.Resampling.LANCZOS)
            tmp_path = f"{thumb_path}.{threading.get_ident()}.tmp"
            im.save(tmp_path, format="WEBP", quality=quality, method=4)
            os.replace(tmp_path, thumb_path)
        return thumb_path
    except Exception:
        return None


def cleanup_thumbs_for(filename):
    if not os.path.isdir(THUMB_DIR):
        return
    stem = os.path.splitext(os.path.basename(filename))[0]
    prefix = re.sub(r"[^a-zA-Z0-9._-]", "_", stem) + "_w"
    try:
        for fn in os.listdir(THUMB_DIR):
            if fn.startswith(prefix) and fn.endswith(".webp"):
                safe_remove_file(os.path.join(THUMB_DIR, fn), retries=2)
    except OSError:
        pass


def safe_remove_file(filepath, retries=5, delay=0.25):
    """安全删除文件，带垃圾回收与多次重试，化解 Windows [WinError 32] 句柄占用问题"""
    import gc
    last_err = None
    for attempt in range(retries):
        try:
            gc.collect()
            if os.path.exists(filepath):
                os.remove(filepath)
            return True, None
        except (PermissionError, OSError) as e:
            last_err = e
            time.sleep(delay)

    # 兜底：若文件仍被外部播放器或句柄短暂锁定，尝试原子移动/重命名到 outputs/.trash 暂存区
    try:
        gc.collect()
        trash_dir = os.path.join(OUTPUT_DIR, ".trash")
        os.makedirs(trash_dir, exist_ok=True)
        trash_path = os.path.join(trash_dir, f"{os.path.basename(filepath)}.{uuid.uuid4().hex[:6]}.del")
        os.replace(filepath, trash_path)
        try:
            os.remove(trash_path)
        except Exception:
            pass
        return True, None
    except Exception:
        pass

    return False, str(last_err)


# ---------- 路由 ----------

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def send_json(self, code, obj, extra_headers=None):
        blob = json.dumps(obj, ensure_ascii=False).encode()
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.send_header("Pragma", "no-cache")
            if extra_headers:
                for k, v in extra_headers:
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(blob)))
            self.end_headers()
            self.wfile.write(blob)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def send_blob(self, code, blob, ctype, extra_headers=None):
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(blob)))
            if extra_headers:
                for k, v in extra_headers:
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(blob)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def send_file_cached(self, full_path, ctype, cache_control="private, max-age=604800, immutable"):
        try:
            st = os.stat(full_path)
        except OSError:
            self.send_json(404, {"error": "not found"})
            return
        etag = f'"{int(st.st_mtime)}-{st.st_size}"'
        inm = (self.headers.get("If-None-Match") or "").strip()
        if inm == etag:
            try:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", cache_control)
                self.end_headers()
            except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
                pass
            return
        with open(full_path, "rb") as f:
            data = f.read()
        self.send_blob(200, data, ctype, extra_headers=[
            ("ETag", etag),
            ("Cache-Control", cache_control),
        ])

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path in ("/", "/index.html"):
            with open(os.path.join(HERE, "index.html"), "rb") as f:
                self.send_blob(200, f.read(), "text/html; charset=utf-8")
        elif path == "/favicon.ico":
            fav = os.path.join(HERE, "static", "favicon.svg")
            if os.path.isfile(fav):
                self.send_file_cached(fav, "image/svg+xml", "public, max-age=604800")
            else:
                self.send_json(404, {"error": "not found"})
        elif path in ("/gallery", "/gallery.html"):
            with open(os.path.join(HERE, "gallery.html"), "rb") as f:
                self.send_blob(200, f.read(), "text/html; charset=utf-8")
        elif path.startswith("/api/thumb/"):
            user = _require_user(self)
            if not user:
                return
            name = os.path.basename(urllib.parse.unquote(path[len("/api/thumb/"):]))
            if not name or ".." in name:
                self.send_json(400, {"error": "非法文件名"})
                return
            if user.get("role") != "admin" and get_file_owner(name) != user.get("username"):
                self.send_json(403, {"error": "无权访问其他用户的作品"})
                return
            full = os.path.join(OUTPUT_DIR, name)
            if not os.path.isfile(full):
                self.send_json(404, {"error": "not found"})
                return
            q = urllib.parse.parse_qs(parsed.query)
            max_w = _normalize_thumb_width((q.get("w") or ["480"])[0], default=480)
            stem = os.path.splitext(name)[0]
            thumb_path = get_or_create_webp_thumb(full, stem, max_w=max_w, quality=82)
            if thumb_path and os.path.isfile(thumb_path):
                self.send_file_cached(thumb_path, "image/webp", "private, max-age=604800, immutable")
            else:
                ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
                self.send_file_cached(full, ctype, "private, max-age=604800, immutable")
        elif path.startswith("/api/showcase/thumb/"):
            name = os.path.basename(urllib.parse.unquote(path[len("/api/showcase/thumb/"):]))
            if not name or ".." in name:
                self.send_json(400, {"error": "非法文件名"})
                return
            full = os.path.join(HERE, "static", "showcase", name)
            if not os.path.isfile(full):
                self.send_json(404, {"error": "not found"})
                return
            q = urllib.parse.parse_qs(parsed.query)
            max_w = _normalize_thumb_width((q.get("w") or ["720"])[0], default=720)
            stem = "showcase_" + os.path.splitext(name)[0]
            thumb_path = get_or_create_webp_thumb(full, stem, max_w=max_w, quality=84)
            if thumb_path and os.path.isfile(thumb_path):
                self.send_file_cached(thumb_path, "image/webp", "public, max-age=604800, immutable")
            else:
                ctype = mimetypes.guess_type(name)[0] or "image/png"
                self.send_file_cached(full, ctype, "public, max-age=604800, immutable")
        elif path.startswith("/outputs/"):
            user = _require_user(self)
            if not user:
                return
            name = os.path.basename(urllib.parse.unquote(path))
            if user.get("role") != "admin" and get_file_owner(name) != user.get("username"):
                self.send_json(403, {"error": "无权访问其他用户的作品"})
                return
            full = os.path.join(OUTPUT_DIR, name)
            if not os.path.isfile(full):
                self.send_json(404, {"error": "not found"})
                return
            ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
            self.send_file_cached(full, ctype, "private, max-age=604800, immutable")
        elif path.startswith("/uploads/"):
            name = os.path.basename(path)
            full = os.path.join(UPLOAD_DIR, name)
            if not os.path.isfile(full):
                self.send_json(404, {"error": "not found"})
                return
            ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
            self.send_file_cached(full, ctype, "private, max-age=86400")
        elif path.startswith("/assets/"):
            rel_path = path[len("/assets/"):].replace("\\", "/")
            if ".." in rel_path:
                self.send_json(400, {"error": "非法路径"})
                return
            full = os.path.join(HERE, "assets", rel_path)
            if not os.path.isfile(full):
                self.send_json(404, {"error": "not found"})
                return
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            self.send_file_cached(full, ctype, "public, max-age=86400")
        elif path.startswith("/static/"):
            rel_path = path[len("/static/"):].replace("\\", "/").lstrip("/")
            if ".." in rel_path or not rel_path:
                self.send_json(400, {"error": "非法路径"})
                return
            static_root = os.path.abspath(os.path.join(HERE, "static"))
            full = os.path.abspath(os.path.join(static_root, rel_path))
            if not full.startswith(static_root + os.sep) or not os.path.isfile(full):
                self.send_json(404, {"error": "not found"})
                return
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            if full.endswith(".js"):
                ctype = "application/javascript; charset=utf-8"
            elif full.endswith(".css"):
                ctype = "text/css; charset=utf-8"
            with open(full, "rb") as f:
                self.send_blob(200, f.read(), ctype)
        elif path == "/api/loras/preview":
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            lora_rel = (q.get("name") or [""])[0]
            if not lora_rel or ".." in lora_rel:
                self.send_json(400, {"error": "非法文件名"})
                return
            comfy_dir = CONFIG.get("comfy_dir") or resolve_comfy_dir()
            loras_dir = os.path.join(comfy_dir.replace("\\", "/"), "models", "loras")
            full_path = os.path.join(loras_dir, lora_rel)
            base, _ = os.path.splitext(full_path)
            found_img = None
            for p_ext in (".preview.png", ".preview.jpg", ".preview.jpeg", ".preview.webp", ".png", ".jpg", ".jpeg", ".webp"):
                cand = base + p_ext
                if os.path.isfile(cand):
                    found_img = cand
                    break
            if not found_img:
                self.send_json(404, {"error": "未找到预览缩略图"})
                return
            with open(found_img, "rb") as f:
                blob = f.read()
            ctype = mimetypes.guess_type(found_img)[0] or "image/jpeg"
            self.send_blob(200, blob, ctype)
        elif path == "/api/showcase":
            items = []
            for item in SHOWCASE_ITEMS:
                rel = item["url"].lstrip("/")
                if os.path.isfile(os.path.join(HERE, rel)):
                    fn = os.path.basename(rel)
                    items.append({
                        **item,
                        "url": f"/api/showcase/thumb/{urllib.parse.quote(fn)}?w=720",
                        "original_url": item["url"],
                    })
            self.send_json(200, items)
        elif path == "/api/auth/me":
            u = _get_current_user(self)
            user_info = None
            if u:
                with AUTH_LOCK:
                    users = _load_users()
                    rec = users.get(u["username"], {})
                user_info = {
                    "username": u["username"],
                    "role": u["role"],
                    "nickname": rec.get("nickname", ""),
                }
            self.send_json(200, {
                "authenticated": bool(u),
                "user": user_info,
            })
        elif path == "/api/auth/users":
            u = _require_admin(self)
            if not u:
                return
            with AUTH_LOCK:
                users = _load_users()
            items = [
                {"username": v["username"], "role": v.get("role", "user"), "created_at": v.get("created_at", 0)}
                for v in users.values()
            ]
            items.sort(key=lambda x: (0 if x["role"] == "admin" else 1, x["username"]))
            self.send_json(200, items)
        elif path == "/api/status":
            u = _get_current_user(self)
            llm_info = llm_view() if (u and u.get("role") == "admin") else {"enabled": bool(CONFIG["llm"].get("enabled")), "ready": llm_ready()}
            try:
                st = comfy_get("/system_stats", timeout=5)
                dev = (st.get("devices") or [{}])[0]
                self.send_json(
                    200,
                    {
                        "comfy": True,
                        "gpu": dev.get("name"),
                        "vram_gb": round((dev.get("vram_total") or 0) / 1024**3, 1),
                        "llm": llm_info,
                        "user": {"username": u["username"], "role": u["role"]} if u else None,
                        "is_local": is_local_client(self),
                        "models": {
                            "image": CONFIG["image_checkpoint"],
                            "video": CONFIG["video_checkpoint"],
                        },
                    },
                )
            except Exception as e:
                self.send_json(200, {"comfy": False, "error": str(e), "llm": llm_info, "user": {"username": u["username"], "role": u["role"]} if u else None, "is_local": is_local_client(self)})
        elif path == "/api/settings":
            if not _require_admin(self):
                return
            self.send_json(200, llm_view())
        elif path == "/api/presets":
            u = _require_user(self)
            if not u:
                return
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            source = (q.get("source") or ["ours"])[0]
            if source not in ("ours", "uploads", "input", "output"):
                self.send_json(400, {"error": "source 只能是 ours / uploads / input / output"})
                return
            self.send_json(200, list_presets(source, viewer=u))
        elif path == "/api/gallery":
            u = _require_user(self)
            if not u:
                return
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            filter_owner = (q.get("owner") or [""])[0].strip() or None
            self.send_json(200, list_gallery(viewer=u, filter_owner=filter_owner))
        elif path == "/api/monitor":
            self.send_json(200, SYSTEM_METRICS)
        elif path == "/api/styles":
            self.send_json(200, get_styles())
        elif path == "/api/models":
            self.send_json(200, list_local_models())
        elif path == "/api/lmstudio/status":
            self.send_json(200, lmstudio_status())
        elif path == "/api/preview":
            u = _require_user(self)
            if not u:
                return
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            ref = {
                "source": (q.get("source") or [""])[0],
                "name": (q.get("name") or [""])[0],
                "subfolder": (q.get("subfolder") or [""])[0],
            }
            if ref["source"] == "ours" and u.get("role") != "admin" and get_file_owner(os.path.basename(ref["name"])) != u.get("username"):
                self.send_json(403, {"error": "无权访问其他用户的作品"})
                return
            try:
                blob = ref_blob(ref)
            except Exception as e:
                self.send_json(404, {"error": f"{type(e).__name__}: {e}"})
                return
            ctype = mimetypes.guess_type(ref["name"])[0] or "image/png"
            self.send_blob(200, blob, ctype)
        elif path == "/api/queue":
            u = _require_user(self)
            if not u:
                return
            self.send_json(200, get_queue_info(viewer=u))
        elif path.startswith("/api/jobs/"):
            u = _require_user(self)
            if not u:
                return
            jid = path.rsplit("/", 1)[-1]
            with LOCK:
                job = JOBS.get(jid)
                if job:
                    if u.get("role") != "admin" and (job.get("owner") or "admin") != u.get("username"):
                        self.send_json(403, {"error": "无权查看其他用户的任务"})
                        return
                    pos = None
                    if CURRENT_JOB_ID == jid:
                        pos = 0
                    elif job.get("state") == "queued":
                        q_list = list(JOB_QUEUE.queue)
                        if jid in q_list:
                            pos = q_list.index(jid) + 1
                    snapshot = serialize_job(job, position=pos)
                else:
                    snapshot = None
            if not snapshot:
                meta = get_file_metadata(f"{jid}_img.png")
                if meta and meta.get("id"):
                    if u.get("role") != "admin" and (meta.get("owner") or "admin") != u.get("username"):
                        self.send_json(403, {"error": "无权查看其他用户的任务"})
                        return
                    snapshot = meta
            if not snapshot:
                self.send_json(404, {"error": "no such job"})
                return
            self.send_json(200, snapshot)
        elif path == "/api/jobs":
            u = _require_user(self)
            if not u:
                return
            with LOCK:
                items = [
                    serialize_job(v) for v in JOBS.values()
                    if u.get("role") == "admin" or (v.get("owner") or "admin") == u.get("username")
                ]
            items.sort(key=lambda x: x["created_at"] or x["started_at"], reverse=True)
            self.send_json(200, items[:50])
        else:
            self.send_json(404, {"error": "not found"})

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        return json.loads(self.rfile.read(n).decode() or "{}")

    def do_DELETE(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/api/gallery", "/api/gallery/delete"):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            file = (q.get("file") or [""])[0]
            if not file:
                try:
                    body = self.read_body()
                    file = body.get("file", "")
                except Exception:
                    file = ""
            self.handle_gallery_delete({"file": file})
        else:
            self.send_json(404, {"error": "not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/upload":
            if not _require_user(self):
                return
            self.handle_upload()
            return
        try:
            body = self.read_body()
        except Exception as e:
            self.send_json(400, {"error": f"请求体不是合法 JSON：{type(e).__name__}: {e}"})
            return

        if path == "/api/auth/register":
            self.handle_auth_register(body)
        elif path == "/api/auth/login":
            self.handle_auth_login(body)
        elif path == "/api/auth/logout":
            self.handle_auth_logout()
        elif path == "/api/auth/profile":
            self.handle_auth_profile(body)
        elif path == "/api/jobs":
            u = _require_user(self)
            if not u:
                return
            self.handle_job(body, owner=u["username"])
        elif path == "/api/jobs/cancel":
            u = _require_user(self)
            if not u:
                return
            jid = str(body.get("id") or body.get("jid") or "").strip()
            if not jid:
                self.send_json(400, {"error": "缺少任务 ID"})
                return
            with LOCK:
                j = JOBS.get(jid)
                if j and u.get("role") != "admin" and (j.get("owner") or "admin") != u.get("username"):
                    self.send_json(403, {"error": "无权取消其他用户的任务"})
                    return
            ok, msg = cancel_job(jid)
            self.send_json(200, {"ok": ok, "message": msg, "id": jid})
        elif path.startswith("/api/jobs/") and path.endswith("/cancel"):
            u = _require_user(self)
            if not u:
                return
            jid = path.split("/")[3]
            with LOCK:
                j = JOBS.get(jid)
                if j and u.get("role") != "admin" and (j.get("owner") or "admin") != u.get("username"):
                    self.send_json(403, {"error": "无权取消其他用户的任务"})
                    return
            ok, msg = cancel_job(jid)
            self.send_json(200, {"ok": ok, "message": msg, "id": jid})
        elif path == "/api/queue/clear":
            u = _require_user(self)
            if not u:
                return
            cleared = []
            with LOCK:
                for jid in list(JOB_QUEUE.queue):
                    j = JOBS.get(jid)
                    if j and j.get("state") == "queued" and (u.get("role") == "admin" or (j.get("owner") or "admin") == u.get("username")):
                        j["state"] = "cancelled"
                        j["finished_at"] = time.time()
                        j["logs"].append("用户清空了排队队列")
                        cleared.append(jid)
            self.send_json(200, {"ok": True, "cleared_count": len(cleared), "ids": cleared})
        elif path == "/api/gallery/delete":
            self.handle_gallery_delete(body)
        elif path == "/api/gallery/batch_delete":
            self.handle_gallery_batch_delete(body)
        elif path == "/api/gallery/batch_download":
            self.handle_gallery_batch_download(body)
        elif path == "/api/video/to-gif":
            if not _require_user(self):
                return
            self.handle_video_to_gif(body)
        elif path == "/api/prompt/optimize":
            if not _require_user(self):
                return
            self.handle_prompt_optimize(body)
        elif path == "/api/settings":
            if not _require_admin(self):
                return
            self.handle_settings(body)
        elif path == "/api/settings/test":
            if not _require_admin(self):
                return
            self.handle_settings_test(body)
        elif path == "/api/settings/models":
            if not _require_admin(self):
                return
            self.handle_settings_models(body)
        elif path == "/api/settings/models/test_batch":
            if not _require_admin(self):
                return
            self.handle_settings_models_test_batch(body)
        elif path == "/api/gallery/open-folder":
            if not _require_admin(self):
                return
            self.handle_open_folder(body)
        elif path == "/api/lmstudio/start":
            if not _require_admin(self):
                return
            self.send_json(200, lmstudio_start())
        elif path == "/api/lmstudio/stop":
            if not _require_admin(self):
                return
            self.send_json(200, lmstudio_stop())
        else:
            self.send_json(404, {"error": "not found"})

    def handle_video_to_gif(self, body):
        file = os.path.basename(str(body.get("file") or "").strip())
        if not file or not file.lower().endswith(".mp4"):
            self.send_json(400, {"error": "请提供有效的 MP4 视频文件名"})
            return
        full = os.path.join(OUTPUT_DIR, file)
        if not os.path.isfile(full):
            self.send_json(404, {"error": "未找到视频源文件"})
            return
        max_dim = int(body.get("max_dim") or 480)
        target_fps = int(body.get("target_fps") or 12)
        gif_name = convert_mp4_to_gif(file, max_dim=max_dim, target_fps=target_fps)
        if not gif_name:
            self.send_json(500, {"error": "GIF 转换失败，请检查视频流或后台依赖"})
            return
        self.send_json(200, {
            "ok": True,
            "gif": gif_name,
            "url": f"/outputs/{gif_name}",
            "file": gif_name
        })

    def handle_open_folder(self, body=None):
        if not is_local_client(self):
            self.send_json(403, {"error": "仅支持在运行本服务的电脑本机打开文件夹，远程网络或穿透映射访问已被禁止。"})
            return
        try:
            target = os.path.normpath(os.path.abspath(OUTPUT_DIR))
            if not os.path.exists(target):
                os.makedirs(target, exist_ok=True)
            select_file = os.path.basename(str((body or {}).get("file") or "").strip())
            select_path = os.path.normpath(os.path.join(target, select_file)) if select_file else ""
            if sys.platform == "win32":
                if select_path and os.path.isfile(select_path):
                    subprocess.Popen(["explorer.exe", f"/select,{select_path}"])
                else:
                    subprocess.Popen(["explorer.exe", target])
            elif sys.platform == "darwin":
                if select_path and os.path.isfile(select_path):
                    subprocess.Popen(["open", "-R", select_path])
                else:
                    subprocess.Popen(["open", target])
            else:
                subprocess.Popen(["xdg-open", target])
            self.send_json(200, {"ok": True, "path": target})
        except Exception as e:
            self.send_json(500, {"error": f"打开文件夹失败: {e}"})

    def _delete_single_gallery_file(self, raw_name):
        """删除单个图库产物及其关联元数据，返回 (ok, status_code, err_msg, clean_file)。"""
        file = os.path.basename(str(raw_name or "").strip())
        if not file or file in (".", ".."):
            return False, 400, "无效的文件名", file
        full = os.path.join(OUTPUT_DIR, file)
        if not os.path.isfile(full):
            full = os.path.join(UPLOAD_DIR, file)
        if not os.path.isfile(full):
            return False, 404, "文件不存在或已被删除", file

        ok, err = safe_remove_file(full)
        if not ok or os.path.exists(full):
            return False, 500, f"删除失败: {err or '文件仍被占用'}", file

        jid = file.split("_")[0]
        meta_path = os.path.join(OUTPUT_DIR, f"{jid}.meta.json")
        if os.path.isfile(meta_path):
            safe_remove_file(meta_path, retries=2)
        spec_meta = os.path.join(OUTPUT_DIR, f"{file}.meta.json")
        if os.path.isfile(spec_meta):
            safe_remove_file(spec_meta, retries=2)
        cleanup_thumbs_for(file)
        return True, 200, "", file

    def handle_auth_register(self, body):
        username = str(body.get("username") or "").strip()
        password = str(body.get("password") or "")
        if not re.match(r"^[a-zA-Z0-9_\u4e00-\u9fa5-]{2,24}$", username):
            self.send_json(400, {"error": "用户名需为 2-24 位中英文、数字、下划线或短横线"})
            return
        if len(password) < 4:
            self.send_json(400, {"error": "密码长度至少 4 位"})
            return
        with AUTH_LOCK:
            users = _load_users()
            if username in users:
                self.send_json(409, {"error": "该用户名已被注册"})
                return
            users[username] = {
                "username": username,
                "password_hash": _hash_password(password),
                "role": "user",
                "created_at": time.time(),
            }
            _save_users(users)
        token = _create_session(username, "user")
        self.send_json(
            200,
            {"ok": True, "user": {"username": username, "role": "user"}},
            extra_headers=[_cookie_header(self, token, SESSION_TTL)],
        )

    def handle_auth_login(self, body):
        username = str(body.get("username") or "").strip()
        password = str(body.get("password") or "")
        ip = self.client_address[0] if self.client_address else "unknown"
        key = (ip, username)
        now = time.time()
        with AUTH_LOCK:
            rec = LOGIN_FAILS.get(key)
            if rec and rec.get("until", 0) > now:
                wait_s = int(rec["until"] - now) + 1
                self.send_json(429, {"error": f"尝试次数过多，请 {wait_s} 秒后再试"})
                return
            users = _load_users()
            u = users.get(username)
        if not u or not _verify_password(password, u.get("password_hash", "")):
            with AUTH_LOCK:
                rec = LOGIN_FAILS.get(key, {"count": 0, "until": 0})
                rec["count"] += 1
                if rec["count"] >= 5:
                    rec["until"] = time.time() + 60
                    rec["count"] = 0
                LOGIN_FAILS[key] = rec
            self.send_json(401, {"error": "用户名或密码错误"})
            return
        with AUTH_LOCK:
            LOGIN_FAILS.pop(key, None)
        role = u.get("role", "user")
        token = _create_session(username, role)
        self.send_json(
            200,
            {"ok": True, "user": {"username": username, "role": role, "nickname": u.get("nickname", "")}},
            extra_headers=[_cookie_header(self, token, SESSION_TTL)],
        )

    def handle_auth_logout(self):
        u = _get_current_user(self)
        if u and u.get("token_hash"):
            with AUTH_LOCK:
                SESSIONS.pop(u["token_hash"], None)
                _save_sessions()
        self.send_json(
            200,
            {"ok": True},
            extra_headers=[_cookie_header(self, "", 0)],
        )

    def handle_auth_profile(self, body):
        u = _require_user(self)
        if not u:
            return
        username = u["username"]
        has_nick = "nickname" in body
        nickname = str(body.get("nickname") or "").strip()[:24]
        old_pw = str(body.get("old_password") or "")
        new_pw = str(body.get("new_password") or "")

        with AUTH_LOCK:
            users = _load_users()
            rec = users.get(username)
            if not rec:
                self.send_json(404, {"error": "用户不存在"})
                return
            if new_pw:
                if not old_pw or not _verify_password(old_pw, rec.get("password_hash", "")):
                    self.send_json(400, {"error": "当前密码不正确"})
                    return
                if len(new_pw) < 4:
                    self.send_json(400, {"error": "新密码长度至少 4 位"})
                    return
                rec["password_hash"] = _hash_password(new_pw)
            if has_nick:
                rec["nickname"] = nickname
            _save_users(users)
            out_user = {
                "username": username,
                "role": rec.get("role", "user"),
                "nickname": rec.get("nickname", ""),
            }
        self.send_json(200, {"ok": True, "user": out_user})

    def handle_gallery_delete(self, body):
        u = _require_user(self)
        if not u:
            return
        fn = os.path.basename(str(body.get("file") or "").strip())
        if u.get("role") != "admin" and fn and get_file_owner(fn) != u.get("username"):
            self.send_json(403, {"error": "无权删除其他用户的作品"})
            return
        ok, code, err, file = self._delete_single_gallery_file(body.get("file"))
        if not ok:
            self.send_json(code, {"error": err})
            return
        self.send_json(200, {"ok": True, "file": file})

    def handle_gallery_batch_delete(self, body):
        u = _require_user(self)
        if not u:
            return
        files = body.get("files") or []
        if not isinstance(files, list) or not files:
            self.send_json(400, {"error": "请提供待删除的文件列表"})
            return
        deleted = []
        failed = []
        for raw_name in files:
            fn = os.path.basename(str(raw_name or "").strip())
            if u.get("role") != "admin" and fn and get_file_owner(fn) != u.get("username"):
                failed.append({"file": fn, "error": "无权删除其他用户作品"})
                continue
            ok, _, err, clean = self._delete_single_gallery_file(raw_name)
            if ok:
                deleted.append(clean)
            else:
                failed.append({"file": clean, "error": err})
        self.send_json(200, {"ok": True, "deleted": deleted, "failed": failed})

    def handle_gallery_batch_download(self, body):
        u = _require_user(self)
        if not u:
            return
        import io
        import zipfile
        files = body.get("files") or []
        if not isinstance(files, list) or not files:
            self.send_json(400, {"error": "请提供待打包下载的文件列表"})
            return
        buf = io.BytesIO()
        added = 0
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
            for raw_name in files:
                file = os.path.basename(str(raw_name or "").strip())
                if not file or file in (".", ".."):
                    continue
                full = os.path.join(OUTPUT_DIR, file)
                if not os.path.isfile(full):
                    full = os.path.join(UPLOAD_DIR, file)
                if os.path.isfile(full):
                    zf.write(full, arcname=file)
                    added += 1
        if added == 0:
            self.send_json(404, {"error": "未找到可下载的文件"})
            return
        blob = buf.getvalue()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", 'attachment; filename="comfyweb_gallery_batch.zip"')
            self.send_header("Content-Length", str(len(blob)))
            self.end_headers()
            self.wfile.write(blob)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def handle_upload(self):
        ctype = self.headers.get("Content-Type", "")
        if "multipart/form-data" not in ctype:
            self.send_json(400, {"error": "需要 multipart/form-data"})
            return
        boundary = ""
        for piece in ctype.split(";"):
            piece = piece.strip()
            if piece.startswith("boundary="):
                boundary = piece.split("=", 1)[1].strip('"')
        if not boundary:
            self.send_json(400, {"error": "缺少 multipart boundary"})
            return
        n = int(self.headers.get("Content-Length") or 0)
        if n > 30 * 1024 * 1024:
            self.send_json(400, {"error": "图片太大（上限 30 MB）"})
            return
        blob = self.rfile.read(n)
        fields = parse_multipart(blob, boundary.encode())
        upload = next((v for k, v in fields if k == "file" and v[1]), None)
        if not upload:
            self.send_json(400, {"error": "没收到文件字段 file"})
            return
        filename, content = upload
        ext = os.path.splitext(filename)[1].lower()
        if ext not in IMG_EXT:
            self.send_json(400, {"error": f"只支持 {'/'.join(IMG_EXT)}，收到 {ext or '无后缀'}"})
            return
        name = f"{uuid.uuid4().hex[:8]}_up{ext}"
        with open(os.path.join(UPLOAD_DIR, name), "wb") as f:
            f.write(content)
        self.send_json(200, {"source": "upload", "name": name, "subfolder": ""})

    def handle_prompt_optimize(self, body):
        prompt = (body.get("prompt") or "").strip()
        style = (body.get("style") or "photorealistic").strip()
        mode = (body.get("mode") or "image").strip()
        aspect = (body.get("aspect") or "").strip() or None
        if not prompt:
            self.send_json(400, {"error": "提示词不能为空"})
            return
        if not llm_ready():
            self.send_json(200, {
                "ok": False,
                "error": "LLM 未就绪：请先在设置中填写并保存 Base URL、Model 与 API Key",
                "prompt_raw": prompt,
                "prompt_en": prompt,
                "style": style,
                "used": False,
            })
            return
        out, used, err = translate(prompt, style=style, mode=mode, aspect=aspect)
        self.send_json(200, {
            "ok": not bool(err),
            "prompt_raw": prompt,
            "prompt_en": out,
            "style": style,
            "used": used,
            "error": err,
        })

    def handle_settings_models(self, body):
        base_url = (body.get("base_url") or CONFIG["llm"].get("base_url") or "").strip().rstrip("/")
        api_key = (body.get("api_key") or CONFIG["llm"].get("api_key") or "").strip()
        if api_key.startswith("****"):
            api_key = CONFIG["llm"].get("api_key", "")
        if not base_url or not api_key:
            self.send_json(200, {"ok": False, "error": "需要填写 Base URL 与 API Key", "models": []})
            return
        try:
            models = fetch_llm_models(base_url, api_key)
            self.send_json(200, {"ok": True, "models": models})
        except Exception as e:
            self.send_json(200, {"ok": False, "error": str(e), "models": []})

    def handle_settings_models_test_batch(self, body):
        base_url = (body.get("base_url") or CONFIG["llm"].get("base_url") or "").strip().rstrip("/")
        api_key = (body.get("api_key") or CONFIG["llm"].get("api_key") or "").strip()
        if api_key.startswith("****"):
            api_key = CONFIG["llm"].get("api_key", "")
        if not base_url or not api_key:
            self.send_json(200, {"ok": False, "error": "需要填写 Base URL 与 API Key", "results": []})
            return
        models = body.get("models")
        if not isinstance(models, list) or not models:
            try:
                models = fetch_llm_models(base_url, api_key)
            except Exception as e:
                self.send_json(200, {"ok": False, "error": f"获取模型列表失败: {e}", "results": []})
                return
        models = [str(m).strip() for m in models if str(m).strip()]
        if not models:
            self.send_json(200, {"ok": False, "error": "没有可测试的模型", "results": []})
            return
        workers = min(6, len(models))
        results = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futs = {pool.submit(test_single_llm_model, base_url, api_key, m): m for m in models}
            fut_map = {}
            for fut, m in futs.items():
                try:
                    fut_map[m] = fut.result()
                except Exception as e:
                    fut_map[m] = {"model": m, "ok": False, "latency_ms": 0, "error": str(e)[:160]}
            results = [fut_map[m] for m in models]
        self.send_json(200, {"ok": True, "results": results})

    def handle_job(self, body, owner="admin"):
        try:
            mode = body.get("mode", "image")
            prompt = (body.get("prompt") or "").strip()
            prompt_en = (body.get("prompt_en") or "").strip()
            style = (body.get("style") or "photorealistic").strip()
            negative_prompt = (body.get("negative_prompt") or "").strip()

            if not prompt and not prompt_en:
                raise ValueError("提示词不能为空")
            if mode not in ("image", "video"):
                raise ValueError("mode 只能是 image 或 video")

            params = {
                "width": int(body.get("width", 1024)),
                "height": int(body.get("height", 1024)),
                "steps": int(body.get("steps", 25)),
                "seed": int(body.get("seed", 0)),
                "cfg": float(body.get("cfg", 6.0)),
                "sampler": str(body.get("sampler") or "dpmpp_2m_sde").strip(),
                "scheduler": str(body.get("scheduler") or "karras").strip(),
                "checkpoint": str(body.get("checkpoint") or "").strip() or None,
                "lora_name": str(body.get("lora_name") or "").strip() or None,
                "lora_strength": float(body.get("lora_strength", 1.0)),
                "lightning": bool(body.get("lightning", False)),
                "upscale_1080p": bool(body.get("upscale_1080p", False)),
                "auto_gif": bool(body.get("auto_gif", False)),
                "v_width": int(body.get("v_width", 768)),
                "v_height": int(body.get("v_height", 512)),
                "length": int(body.get("length", 49)),
                "video_segments": max(1, min(6, int(body.get("video_segments") or 1))),
                "v_steps": int(body.get("v_steps", 20)),
                "v_cfg": float(body.get("v_cfg", 3.0)),
                "denoise": min(1.0, max(0.1, float(body.get("denoise", 0.50)))),
                "strength": min(1.0, max(0.0, float(body.get("strength", 1.0)))),
                "negative_prompt": negative_prompt,
                "ref_width": int(body.get("ref_width") or 0),
                "ref_height": int(body.get("ref_height") or 0),
            }
            ref = body.get("ref")
            if not ref:
                ref = None
            else:
                if not isinstance(ref, dict) or ref.get("source") not in ("ours", "upload", "uploads", "input", "output"):
                    raise ValueError('ref 需要形如 {"source": "ours/upload/uploads/input/output", "name": "文件名"}')
                if not str(ref.get("name", "")).strip():
                    raise ValueError("ref.name 不能为空")
                ref = {"source": ref["source"], "name": str(ref["name"]).strip(), "subfolder": str(ref.get("subfolder", ""))}
        except Exception as e:
            self.send_json(400, {"error": f"{type(e).__name__}: {e}"})
            return
        self.send_json(200, {"id": new_job(mode, prompt, params, ref, prompt_en=prompt_en, style=style, owner=owner)})

    def handle_settings(self, body):
        llm = CONFIG["llm"]
        if "enabled" in body:
            llm["enabled"] = bool(body["enabled"])
        if "base_url" in body:
            llm["base_url"] = str(body["base_url"]).strip().rstrip("/")
        if "model" in body:
            llm["model"] = str(body["model"]).strip()
        if body.get("clear_key"):
            llm["api_key"] = ""
        key = str(body.get("api_key") or "").strip()
        if key and not key.startswith("****"):
            llm["api_key"] = key
        try:
            save_config()
        except Exception as e:
            self.send_json(500, {"error": f"写入 config.json 失败：{type(e).__name__}: {e}"})
            return
        self.send_json(200, llm_view())

    def handle_settings_test(self, body):
        sample = str(body.get("prompt") or "").strip() or "一只红色狐狸坐在雪地松林里，夕阳逆光，镜头缓慢推进，电影感"
        style = str(body.get("style") or "photorealistic").strip()
        base_url = str(body.get("base_url") or CONFIG["llm"].get("base_url") or "").strip().rstrip("/")
        model = str(body.get("model") or CONFIG["llm"].get("model") or "").strip()
        api_key = str(body.get("api_key") or CONFIG["llm"].get("api_key") or "").strip()
        if api_key.startswith("****"):
            api_key = CONFIG["llm"].get("api_key", "")
        if not (base_url and model and api_key):
            self.send_json(200, {
                "ok": False,
                "in": sample,
                "error": "LLM 未就绪：需要填写有效 Base URL、Model 与 API Key",
            })
            return
        out, used, err = translate(
            sample,
            style=style,
            llm_override={"base_url": base_url, "model": model, "api_key": api_key},
        )
        self.send_json(200, {"ok": not err, "in": sample, "out": out, "used": used, "error": err})


def _detect_lan_ip():
    import socket
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def main():
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", 8189))
    lan_ip = _detect_lan_ip()
    print(f"comfy-web  ->  http://127.0.0.1:{port}")
    if host == "0.0.0.0" and lan_ip != "127.0.0.1":
        print(f"LAN Access ->  http://{lan_ip}:{port}  (画廊: http://{lan_ip}:{port}/gallery)")
    elif host != "127.0.0.1":
        print(f"LAN Access ->  http://{host}:{port}  (画廊: http://{host}:{port}/gallery)")
    print(f"ComfyUI    ->  {CONFIG['comfy_url']}")
    if llm_ready():
        state = "已启用 " + CONFIG["llm"]["model"]
    elif not CONFIG["llm"].get("enabled"):
        state = "已在页面关闭（中文按原文送进模型）"
    else:
        state = "未配置（点击右上角设置填入 API Key 与服务商地址）"
    print(f"LLM 改写   ->  {state}")
    threading.Thread(target=queue_worker, daemon=True).start()
    threading.Thread(target=monitor_loop, daemon=True).start()
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
