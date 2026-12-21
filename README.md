# ComfyWeb Studio · 本地高速 AI 视觉创作工坊

[![Python](https://img.shields.io/badge/Python-3.10+-blue.svg)](https://www.python.org/)
[![ComfyUI](https://img.shields.io/badge/Backend-ComfyUI-orange.svg)](https://github.com/comfyanonymous/ComfyUI)
[![VRAM](https://img.shields.io/badge/VRAM-4GB+_Optimized-C46C48.svg)]()
[![Multi-User](https://img.shields.io/badge/Auth-Multi--User_Isolated-2F7D57.svg)]()
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

> 温暖简约风格的本地 AI 图像与视频创作工作台，专为消费级显卡（4GB 显存如 RTX 3050 / 3050 Ti 及以上）深度优化。集成 **常规写实工坊**、**二次元角色二创工坊**、**独立大图画廊**、**多账户鉴权隔离** 与 **WebP 缩略图公网加速**，支持本地直连与 FRP 穿透部署。

---

## ✨ 核心特性

### 1. 温暖简约公开首页与统一工作台
- **居中 3D 立体切牌展厅**：未登录首页自动隐藏顶部硬件状态栏，首屏居中大尺寸展示精选作品，支持自动轮播、悬停暂停、左右按钮/副卡片点击、键盘方向键与触控滑动切换，下滑后呈现项目介绍与核心特性。
- **统一暖色工作台**：采用暖米白基底、深暖炭排版与陶土暖橙/柔和玫瑰点缀，兼顾长时间创作的视觉舒适度与画布色彩还原。

### 2. 🎨 常规通用工坊 (Standard Studio)
- **四合一多模态生成**：文生图、图生图（可调 Denoise）、文生视频（首帧生图 + LTX-Video）、图生视频，支持自动导出轻量循环 GIF。
- **写实人像秘诀预置（6 种气质 × 8 种场景）**：内置温柔治愈系、清冷氛围感、日系胶片、都市轻熟、慵懒法式、清透微光等人物气质，与午后咖啡馆、黄昏海边、春日樱花、雨夜霓虹等场景自由组合；一键自动匹配写实底模、推荐竖屏比例与防崩手负面词，并可在中文框自由补充服装/动作细节。
- **完整画幅与高清超分**：支持 `1:1`、`2:3`、`3:2`、`9:16`、`16:9`、`3:4`、`4:3` 共 7 种横竖屏比例，勾选 **1080P 超分放大** 即可经 `4x-UltraSharp` 直出高清大图。
- **手部与手指生成优化**：默认内置加权防崩手负面约束，并自动扫描 `ComfyUI/models/embeddings/` 挂载 `bad-hands-5` / `EasyNegative` 等 SD 1.5 负面 Embedding（0 额外显存占用）。

### 3. 🌸 二次元角色二创工坊 (Anime Studio)
- **Danbooru 角色库（免 LoRA）**：收录星穹铁道、原神、绝区零、鸣潮、蔚蓝档案、热门动画等角色预设标签，支持本地角色头像缩略图、作品分类筛选、自由换装排除原版服饰。
- **可视化本地 LoRA 卡片**：自动扫描 `ComfyUI/models/loras/` 及同名预览图，支持权重滑块与触发词联动。
- **50+ 精选剧情场景库 & 画风注入**：10 大主题分类下拉即用，支持新海诚、京阿尼、水彩、轻小说等画风质感。
- **Danbooru 智能编译器**：自然中文脑洞一键编译为标准英文 Danbooru Tags，编译/润色完成后弹出全局 Toast 提醒。

### 4. 🔐 多账户鉴权与数据隔离
- **独立私人工作台**：支持自助注册、登录、修改昵称与密码（PBKDF2-SHA256 加盐哈希 + HttpOnly 会话 Cookie）。
- **严格数据隔离**：每位成员的生成画廊、任务队列、参考图列表严格隔离；切换账号时即时清空前端缓存、主画布与参考图状态，无需强制刷新；管理员支持按用户筛选或查看全局作品。
- **远程访问安全防护**：本机直连（`127.0.0.1`）可调用资源管理器打开输出目录并高亮选中文件；通过域名或 FRP 穿透访问时自动隐藏并禁止本机目录接口。

### 5. ⚡ 低带宽 / FRP 画廊加速与独立画廊页
- **WebP 缩略图持久化缓存**：后端使用 Pillow 自动生成并缓存 WebP 缩略图至 `outputs/.thumbs/`（画廊整体体积可压缩约 **40~50 倍**，10 Mbps 穿透带宽下依然秒开），删除作品时自动联动清理缩略图。
- **渐进式原图加载 + HTTP 强缓存**：画廊网格、主展示台与胶片条优先加载轻量 WebP；点开灯箱或独立画廊 `/gallery` 全屏欣赏器时，先秒显缩略图再后台无缝替换为无损原图，下载按钮始终直连原图；全面启用 `ETag` / `304` 与 `Cache-Control`。

### 6. ⏳ FIFO 异步队列、本地翻译与实时遥测
- **单并发 FIFO 队列**：防止 4GB 显存并发 OOM，支持排队查看、单条取消、清空与实时中断 ComfyUI 计算，刷新页面自动重连当前任务。
- **本地纯 CPU 提示词翻译**：支持通过本地 LM Studio（如 `qwen2.5-3b-abliterated`，纯 CPU 运行不占显存）或云端 OpenAI 兼容 API（DeepSeek / 智谱 / MiniMax / Kimi 等）进行中文润色与翻译。
- **顶栏硬件遥测**：实时监控 CPU、内存、GPU 显存、显卡功耗与温度，以及 ComfyUI / LLM / 本地翻译运行状态。

---

## 📁 项目目录结构

推荐将 `ComfyUI` 与 `comfy-web` 平级放置，便于跨机迁移：

```text
AI-Studio-Root/
├── ComfyUI/
│   ├── models/
│   │   ├── checkpoints/               # 生图与视频底模
│   │   │   ├── majicmixRealistic_v7.safetensors   # 4GB 显存写实主力 (SD 1.5)
│   │   │   ├── Meina_V10_baked_VAE.safetensors    # 4GB 显存二次元主力 (SD 1.5)
│   │   │   └── ltx-video-2b-v0.9.5.safetensors    # (可选) 视频生成底模
│   │   ├── upscale_models/            # (可选) 4x-UltraSharp.pth 超分模型
│   │   ├── embeddings/                # (推荐) bad-hands-5.pt / EasyNegative.safetensors
│   │   ├── clip/                      # (可选) t5xxl_fp8_e4m3fn_scaled.safetensors (视频)
│   │   └── loras/                     # (可选) 角色与风格 LoRA
│   └── main.py
│
└── comfy-web/
    ├── server.py                      # 后端调度、鉴权、队列与 WebP 缩略图服务
    ├── launcher.py                    # 纯 Python 跨环境一键启停器
    ├── start_web.bat                  # Windows 一键启动脚本（无隐藏 PS，避免杀软误报）
    ├── stop_web.bat                   # Windows 一键停服并释放显存
    ├── index.html                     # 公开首页 + 双工坊主界面
    ├── gallery.html                   # 独立全屏瀑布流画廊 (/gallery)
    ├── static/                        # 前端样式、脚本、favicon 与首页展示图
    ├── config.example.json            # 配置模版（复制为 config.json 使用）
    ├── outputs/                       # 作品输出目录与 .thumbs/ 缩略图缓存（已 gitignore）
    └── uploads/                       # 参考图上传目录（已 gitignore）
```

---

## 🚀 快速开始

### 1. 环境要求
- **系统**：Windows 10/11 或 Linux
- **Python**：3.10+
- **显卡**：NVIDIA 显卡（4GB 显存及以上即可流畅生图）

### 2. 安装与配置
```bash
git clone -b feat/multi-user-auth https://github.com/cyz-domo/comfy-web.git
cd comfy-web
copy config.example.json config.json
pip install pillow psutil
```

> `pillow` 用于自动生成 WebP 缩略图加速画廊加载；`psutil` 用于顶栏 CPU / 内存实时遥测。

按需编辑 `config.json`（确认 `comfy_dir`、`image_checkpoint` 与 `llm` 配置；LLM 也可在登录后点击右上角「设置」可视化配置与测活）：

```json
{
  "comfy_url": "http://127.0.0.1:8188",
  "comfy_dir": "../ComfyUI",
  "image_checkpoint": "majicmixRealistic_v7.safetensors",
  "video_checkpoint": "ltx-video-2b-v0.9.5.safetensors",
  "video_text_encoder": "t5xxl_fp8_e4m3fn_scaled.safetensors",
  "llm": {
    "enabled": true,
    "base_url": "http://127.0.0.1:1234/v1",
    "api_key": "lm-studio",
    "model": "qwen2.5-3b-abliterated"
  }
}
```

### 3. 一键启动与停止
- **启动**：直接双击 **`start_web.bat`**（或命令行运行 `python launcher.py`），自动探测并拉起 ComfyUI 与 ComfyWeb，就绪后自动打开 `http://127.0.0.1:8189`。
- **停止**：双击 **`stop_web.bat`**（或运行 `python launcher.py --stop`），精准关闭 `8189` / `8188` 服务并释放 GPU 显存。

> 首次启动时会自动初始化默认管理员账号（可通过环境变量 `COMFYWEB_ADMIN_PASS` 指定初始密码），登录后建议在右上角「个人」中修改密码。`users.json`、`sessions.json` 与 `config.json` 均已加入 `.gitignore`，不会被提交到仓库。

---

## 🌿 分支说明
- `master`：本地单人免登录版。
- `feat/multi-user-auth`：多用户鉴权隔离、温暖简约首页与工作台重构、独立画廊、WebP 缩略图加速与手部优化版（当前分支）。

---

## 📄 开源许可

本项目遵循 [MIT License](LICENSE) 开源协议。
