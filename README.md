# SovereignAgent

A private, self-hosted, vendor-independent autonomous AI agent that runs directly on your Windows PC (or Linux/macOS) under **your own models, your own tools, and your own rules** — with zero Google lock-in and zero external npm dependencies.

## Features

- **Hybrid Model Brain (Zero Lock-In)**:
  - **100% Local via Ollama / LM Studio / llama.cpp**: Auto-detects installed Ollama models and lets you pull open-weight models (`qwen2.5-coder:7b`, `qwen3:8b`, `llama3.1:8b`, `deepseek-r1:8b`, etc.) right inside the web dashboard.
  - **Any OpenAI-Compatible API**: Built-in presets for **OpenRouter**, **DeepSeek**, **Groq**, **OpenAI**, and **Custom** endpoints. Switch models mid-conversation anytime.
  - **Native + XML Fallback Tool Calling**: Automatically uses native tool-calling when supported and falls back to XML `<tool_call>` prompting so even uncensored or smaller local models can run tools autonomously.
- **Full Local Agentic Toolset**:
  - `run_shell` — Run PowerShell, CMD, or Bash commands directly on your machine with live streaming output.
  - `read_file`, `write_file`, `edit_file` — Inspect, create, and surgically patch files with diff previews.
  - `list_directory`, `search_files` — Explore projects and search codebases fast.
  - `web_fetch` — Fetch any URL/API directly from your own network.
  - `memory_read`, `memory_save` — Persistent local memory in `data/memory.md`.
- **100% Rule Sovereignty**:
  - Edit your exact system prompt (`data/system-prompt.md`) and persistent memory (`data/memory.md`) live in the dashboard.
  - Choose your own execution policy: **Autonomous (`Auto`)**, **Confirm Shell & File Edits**, or **Confirm Every Tool**, with one-click Approve / Auto-Approve Session / Deny buttons.
- **Laptop + Phone Responsive Web Dashboard**:
  - Accessible on your Windows PC at `http://127.0.0.1:4321` and optionally from your phone over local Wi-Fi or Tailscale (`start-lan.bat`), protected by an optional Access PIN.
  - Installable as a PWA on Android (`Add to Home Screen`).

## Quick Start on Windows

### 1. Prerequisites
- **Node.js 20+** (no `npm install` required — zero external packages!):
  ```powershell
  winget install OpenJS.NodeJS.LTS
  ```
- *(Optional, recommended for 100% local offline AI)* **Ollama**:
  ```powershell
  winget install Ollama.Ollama
  ollama pull qwen2.5-coder:7b
  ```

### 2. Clone & Launch
```powershell
git clone https://github.com/chouaibe-k/sovereign-agent.git
cd sovereign-agent
```
Double-click **`start.bat`** (or run `.\start.ps1` / `node server.js`).  
Your browser will open automatically at **`http://127.0.0.1:4321`**.

### 3. Access From Your Phone (Same Wi-Fi or Tailscale)
1. Open **Settings → Phone & LAN** and set an **Access PIN**.
2. Double-click **`start-lan.bat`** (or run `.\start.ps1 -Lan`).
3. Open the printed `http://<your-pc-ip>:4321` URL on your phone's browser.
   *(If Windows Firewall prompts, allow Node.js on Private networks.)*

### 4. Using Cloud Open-Weight / Third-Party APIs (No GPU Needed)
Open **Settings → Providers & Keys**, paste an API key for **OpenRouter**, **DeepSeek**, **Groq**, or any custom endpoint, and click **Save Settings**. Keys are saved locally in `data/config.json` (gitignored).

## Local Data Layout

Everything stays strictly on your own disk under `./data/`:
- `data/config.json` — Providers, API keys, execution policy, workspace, and PIN.
- `data/system-prompt.md` — Your custom agent rules and persona.
- `data/memory.md` — Persistent cross-session memory.
- `data/sessions/*.json` — Full conversation and tool history.

## Updating

Run **`update.bat`** (or `git pull --ff-only origin main`) whenever a new version badge appears in the sidebar.
