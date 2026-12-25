<#
.SYNOPSIS
  Instalador idempotente da ponte Muse-Claude Code (lado do PC).

.DESCRIPTION
  Rodar SOMENTE depois da confirmacao direta do usuário (config global).
  Faz backup datado antes de editar ~/.claude.json, ~/.claude/settings.json
  e ~/.claude/CLAUDE.md, e merge idempotente: rodar de novo nao duplica nada.
  Hooks existentes sao preservados. Nao gera token divergente: o token e
  compartilhado com o lado do Muse e deve ser copiado para token.txt por
  canal seguro (nunca por chat). Use -GenerateToken apenas se for o primeiro
  lado a gerar o segredo e voce for copia-lo para o outro lado.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -WhatIf
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$BridgeRoot = "$HOME\agent-bridge",
  [switch]$GenerateToken,
  [switch]$SkipNpmInstall
)

$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupDir = Join-Path $BridgeRoot "backups\$Stamp"

function Write-Utf8([string]$Path, [string]$Content) {
  [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Backup-File([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  if ($PSCmdlet.ShouldProcess($Path, "backup para $BackupDir")) {
    New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
    Copy-Item -LiteralPath $Path -Destination (Join-Path $BackupDir (Split-Path -Leaf $Path)) -Force
    Write-Host "  backup: $Path -> $BackupDir"
  }
}

function Read-JsonOrEmpty([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return [pscustomobject]@{} }
  $raw = [System.IO.File]::ReadAllText($Path)
  if ([string]::IsNullOrWhiteSpace($raw)) { return [pscustomobject]@{} }
  try { return $raw | ConvertFrom-Json }
  catch { throw "JSON invalido em $Path - nao mexi em nada. Corrija o arquivo e rode de novo. ($($_.Exception.Message))" }
}

function Ensure-Prop($Obj, [string]$Name, $Default) {
  if (-not $Obj.PSObject.Properties[$Name] -or $null -eq $Obj.$Name) {
    $Obj | Add-Member -NotePropertyName $Name -NotePropertyValue $Default -Force
  }
  return $Obj.$Name
}

Write-Host "Ponte Muse-Claude - instalador (raiz: $BridgeRoot)"
if ($WhatIfPreference) { Write-Host "MODO -WhatIf: nada sera alterado." }

# --- 0. Pre-requisitos -------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Node nao encontrado no PATH. Instale o Node 18+ e rode de novo." }
Write-Host "Node: $(node --version)"

# --- 1. Pastas da ponte ------------------------------------------------------
foreach ($d in 'channel', 'hooks', 'inbox-claude', 'outbox', 'replies', 'waiters', 'connections', 'rejected') {
  $p = Join-Path $BridgeRoot $d
  if ($PSCmdlet.ShouldProcess($p, 'criar pasta')) {
    New-Item -ItemType Directory -Force -Path $p | Out-Null
  }
}
foreach ($f in 'channel\server.mjs', 'channel\lib.mjs', 'channel\package.json', 'hooks\hook-bridge.mjs') {
  if (-not (Test-Path -LiteralPath (Join-Path $BridgeRoot $f))) {
    throw "Arquivo do pacote ausente: $f - copie o pacote inteiro para $BridgeRoot antes de instalar."
  }
}

# --- 2. Dependencias do channel ---------------------------------------------
if (-not $SkipNpmInstall) {
  if ($PSCmdlet.ShouldProcess("$BridgeRoot\channel", 'npm install')) {
    Push-Location (Join-Path $BridgeRoot 'channel')
    try {
      npm install --no-audit --no-fund
      if ($LASTEXITCODE -ne 0) { throw "npm install falhou (codigo $LASTEXITCODE)." }
    } finally { Pop-Location }
  }
}

# --- 3. Token (compartilhado; nunca impresso) --------------------------------
$TokenFile = Join-Path $BridgeRoot 'token.txt'
if (Test-Path -LiteralPath $TokenFile) {
  Write-Host "Token: ja existe em $TokenFile (valor nao exibido)."
} elseif ($GenerateToken) {
  if ($PSCmdlet.ShouldProcess($TokenFile, 'gerar token aleatorio e restringir ACL')) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = [Convert]::ToBase64String($bytes)
    Write-Utf8 $TokenFile ($token + "`n")
    icacls $TokenFile /inheritance:r /grant:r "$($env:USERNAME):F" | Out-Null
    Write-Host "Token gerado em $TokenFile (valor nao exibido). Copie o ARQUIVO para o lado do Muse por canal seguro; nunca cole o valor em chat."
  }
} else {
  Write-Warning "Token ausente: $TokenFile nao existe. O token e compartilhado - o Muse deve copiar o arquivo dele para ca por canal seguro (nunca por chat), ou rode com -GenerateToken se este for o primeiro lado. A ponte recusa POSTs enquanto o token nao existir."
}

# --- 4. ~/.claude.json: mcpServers.agent-bridge ------------------------------
$ClaudeJson = Join-Path $HOME '.claude.json'
$cfg = Read-JsonOrEmpty $ClaudeJson
$mcp = Ensure-Prop $cfg 'mcpServers' ([pscustomobject]@{})
$desired = [pscustomobject]@{
  command = 'node'
  args    = @((Join-Path $BridgeRoot 'channel\server.mjs'))
}
$current = $mcp.PSObject.Properties['agent-bridge']
$alreadyOk = $current -and $current.Value.command -eq 'node' -and
  ($current.Value.args -join '|') -eq ($desired.args -join '|')
if ($alreadyOk) {
  Write-Host "~/.claude.json: mcpServers.agent-bridge ja esta correto (sem alteracao)."
} elseif ($PSCmdlet.ShouldProcess($ClaudeJson, 'registrar mcpServers.agent-bridge (merge, preservando o resto)')) {
  Backup-File $ClaudeJson
  $mcp | Add-Member -NotePropertyName 'agent-bridge' -NotePropertyValue $desired -Force
  Write-Utf8 $ClaudeJson (($cfg | ConvertTo-Json -Depth 100) + "`n")
  Write-Host "~/.claude.json: mcpServers.agent-bridge registrado."
}

# --- 5. ~/.claude/settings.json: hooks Stop/Notification ---------------------
$SettingsJson = Join-Path $HOME '.claude\settings.json'
$settings = Read-JsonOrEmpty $SettingsJson
$hooks = Ensure-Prop $settings 'hooks' ([pscustomobject]@{})
$hookCmd = 'node "' + (Join-Path $BridgeRoot 'hooks\hook-bridge.mjs') + '"'
$settingsChanged = $false
foreach ($eventName in 'Stop', 'Notification') {
  $entries = @()
  if ($hooks.PSObject.Properties[$eventName] -and $hooks.$eventName) {
    $entries = @($hooks.$eventName)
  }
  $exists = $false
  foreach ($entry in $entries) {
    foreach ($h in @($entry.hooks)) {
      if ($h.command -and $h.command -like '*hook-bridge.mjs*') { $exists = $true }
    }
  }
  if ($exists) {
    Write-Host "~/.claude/settings.json: hook $eventName da ponte ja existe (sem alteracao)."
  } else {
    $entries += [pscustomobject]@{
      hooks = @([pscustomobject]@{ type = 'command'; command = $hookCmd })
    }
    $hooks | Add-Member -NotePropertyName $eventName -NotePropertyValue $entries -Force
    $settingsChanged = $true
    Write-Host "~/.claude/settings.json: hook $eventName da ponte sera adicionado (existentes preservados)."
  }
}
if ($settingsChanged -and $PSCmdlet.ShouldProcess($SettingsJson, 'adicionar hooks Stop/Notification da ponte')) {
  Backup-File $SettingsJson
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $SettingsJson) | Out-Null
  Write-Utf8 $SettingsJson (($settings | ConvertTo-Json -Depth 100) + "`n")
  Write-Host "~/.claude/settings.json: hooks atualizados."
}

# --- 6. ~/.claude/CLAUDE.md: secao da ponte entre marcadores -----------------
$ClaudeMd = Join-Path $HOME '.claude\CLAUDE.md'
$SectionFile = Join-Path $PSScriptRoot 'CLAUDE-bridge-section.md'
if (-not (Test-Path -LiteralPath $SectionFile)) { throw "Secao nao encontrada: $SectionFile" }
$section = [System.IO.File]::ReadAllText($SectionFile).Trim()
$existingMd = ''
if (Test-Path -LiteralPath $ClaudeMd) { $existingMd = [System.IO.File]::ReadAllText($ClaudeMd) }
$pattern = '(?s)<!-- agent-bridge:start -->.*?<!-- agent-bridge:end -->'
if ($existingMd -match $pattern) {
  $newMd = [regex]::Replace($existingMd, $pattern, $section.Replace('$', '$$'))
} elseif ([string]::IsNullOrWhiteSpace($existingMd)) {
  $newMd = $section + "`n"
} else {
  $newMd = $existingMd.TrimEnd() + "`n`n" + $section + "`n"
}
if ($newMd -eq $existingMd) {
  Write-Host "~/.claude/CLAUDE.md: secao da ponte ja esta atualizada (sem alteracao)."
} elseif ($PSCmdlet.ShouldProcess($ClaudeMd, 'inserir/atualizar secao da ponte entre marcadores')) {
  Backup-File $ClaudeMd
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ClaudeMd) | Out-Null
  Write-Utf8 $ClaudeMd $newMd
  Write-Host "~/.claude/CLAUDE.md: secao da ponte atualizada."
}

Write-Host ""
Write-Host "Proximos passos (manuais, do usuário):"
Write-Host " 1. Reiniciar o app do Claude Code para carregar o MCP agent-bridge e os hooks."
Write-Host " 2. No chat da ponte, pedir para conectar como 'bridge-home' (so com pedido explicito)."
Write-Host " 3. CLI: claude --dangerously-load-development-channels server:agent-bridge"
Write-Host "Backups (se algo mudou): $BackupDir"
