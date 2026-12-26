param(
  [switch]$Lan,
  [int]$Port = 4321,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[SovereignAgent] Node.js 20+ not found." -ForegroundColor Red
  Write-Host "Install it with: winget install OpenJS.NodeJS.LTS" -ForegroundColor Yellow
  exit 1
}

if (-not (Get-Command ollama -ErrorAction SilentlyContinue)) {
  Write-Host "[Tip] Ollama not detected. For 100% local open-weight models, install it with:" -ForegroundColor DarkYellow
  Write-Host "      winget install Ollama.Ollama" -ForegroundColor DarkYellow
}

$argsList = @("server.js", "--port", "$Port")
if ($Lan) {
  $argsList += "--lan"
}

if (-not $NoBrowser) {
  Start-Job -ScriptBlock {
    param($p)
    Start-Sleep -Seconds 2
    Start-Process "http://127.0.0.1:$p"
  } -ArgumentList $Port | Out-Null
}

& node @argsList
