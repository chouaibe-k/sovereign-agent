# SovereignAgent

A private, self-hosted, vendor-independent autonomous AI agent that runs directly on your Windows PC (or Linux/macOS) with a **native Android APK** that stays **simultaneously and instantaneously synced** with your PC — powered by **your own models, your own tools, and your own rules**, with zero Google lock-in and zero external npm dependencies.

## Features

- **Instant PC ↔ Android Real-Time Sync**:
  - Built-in multi-device SSE sync bus (`/api/sync/events`) broadcasts every message, streaming token, thinking trace, shell output, tool approval, session change, setting, system rule, and memory edit **simultaneously across your PC and Android app in real time**.
  - Approve or stop a running command on your PC right from your Android phone, or start a task on your phone and watch it stream live on your PC.
- **Native Android App (`SovereignAgent.apk`)**:
  - **1-Tap Wi-Fi Auto-Scan**: Automatically finds your Windows PC running SovereignAgent on port `4321`.
  - **Tailscale / Remote Support**: Save both your Home Wi-Fi IP and Tailscale IP for instant switching from anywhere.
  - **Built-in Instant Auto-Updater**: Checks GitHub & CK Play on every app open with zero cooldown and installs new releases automatically.
  - Install with 1 tap from CK Play: https://chouaibe-k.github.io/ck-play/#app/sovereign-agent
- **Hybrid Model Brain (Zero Lock-In)**:
  - **100% Local via Ollama / LM Studio / llama.cpp**: Auto-detects installed Ollama models and lets you pull open-weight models (`qwen2.5-coder:7b`, `qwen3:8b`, `llama3.1:8b`, `deepseek-r1:8b`, etc.) right inside the dashboard.
  - **Any OpenAI-Compatible API**: Built-in presets for **OpenRouter**, **DeepSeek**, **Groq**, **OpenAI**, and **Custom** endpoints.
  - **Native + XML Fallback Tool Calling**: Automatically falls back to XML `<tool_call>` prompting so even uncensored or smaller local models can use tools autonomously.
- **Full Local Agentic Toolset**:
  - `run_shell` (PowerShell / CMD / Bash), `read_file`, `write_file`, `edit_file` (with diffs), `list_directory`, `search_files`, `web_fetch`, and `memory_read` / `memory_save`.

## Quick Start on Windows + Android

### 1. Start on Your Windows PC
1. Install **Node.js 20+** (zero `npm install` needed):
   ```powershell
   winget install OpenJS.NodeJS.LTS
   ```
   *(Optional, for 100% local offline models)*:
   ```powershell
   winget install Ollama.Ollama
   ollama pull qwen2.5-coder:7b
   ```
2. Clone or update the repo and double-click **`start.bat`** (automatically enables LAN sync on port `4321`):
   ```powershell
   git clone https://github.com/chouaibe-k/sovereign-agent.git
   cd sovereign-agent
   ```
   *(If Windows Firewall prompts, allow Node.js on Private networks. For shared Wi-Fi, set an Access PIN in **Settings → Phone & LAN**.)*

### 2. Install & Pair on Your Android Phone
1. Open **CK Play** on your phone and tap **Install APK**:
   https://chouaibe-k.github.io/ck-play/#app/sovereign-agent
2. Open **SovereignAgent** on your phone — it automatically scans your Wi-Fi and finds your PC.
3. Tap your PC to connect! Every change you make on either device now happens simultaneously and instantaneously on both.

## Updating

- **Windows PC**: Run **`update.bat`** (or `git pull --ff-only origin main`).
- **Android Phone**: Open the app — the header update pill automatically checks and installs new versions on every launch.
