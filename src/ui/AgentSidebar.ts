import * as vscode from "vscode";
import { AgentEvent, AgentRunner } from "../agent/AgentRunner";
import { DEFAULT_MODEL, getModelName } from "../api/OpenRouterClient";

interface AgentSidebarMessage {
  type: string;
  text?: string;
  apiKey?: string;
  model?: string;
  proposalId?: string;
}

export class AgentSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "agentRaSidebarView";
  public static currentProvider: AgentSidebarProvider | undefined;

  private view: vscode.WebviewView | undefined;
  private readonly runner = new AgentRunner();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly extensionUri: vscode.Uri) {
    AgentSidebarProvider.currentProvider = this;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    webviewView.webview.html = this.buildHtml();

    webviewView.webview.onDidReceiveMessage(
      async (msg: AgentSidebarMessage) => {
        switch (msg.type) {
          case "ready":
            this.postSettings();
            break;
          case "chat":
            await this.handleChat(msg.text || "");
            break;
          case "clearMemory":
            this.clearMemory();
            break;
          case "scanProject":
            await this.scanProject();
            break;
          case "requestSettings":
            this.postSettings();
            break;
          case "updateSettings":
            await this.updateSettings(msg);
            break;
          case "openSettingsPage":
            await vscode.commands.executeCommand(
              "workbench.action.openSettings",
              "agentRa"
            );
            break;
          case "openFile":
            await this.openFile(msg.text);
            break;
          case "openProposal":
            await this.openProposal(msg.proposalId);
            break;
          case "acceptProposal":
            await this.acceptProposal(msg.proposalId);
            break;
          case "rejectProposal":
            this.rejectProposal(msg.proposalId);
            break;
          case "openTerminal":
            this.runner.showTerminal();
            break;
        }
      },
      undefined,
      this.disposables
    );

    vscode.workspace.onDidChangeConfiguration(
      (event) => {
        if (event.affectsConfiguration("agentRa")) {
          this.postMessage({ type: "modelUpdate", model: getModelName() });
        }
      },
      undefined,
      this.disposables
    );
  }

  clearMemory(): void {
    this.runner.clearHistory();
    this.postMessage({ type: "cleared" });
  }

  async scanProject(): Promise<void> {
    this.postMessage({ type: "scanning" });
    const files = await this.runner.scanProject();
    this.postMessage({ type: "scanned", count: files.length });
  }

  dispose(): void {
    this.runner.dispose();
    this.disposables.forEach((disposable) => disposable.dispose());
    if (AgentSidebarProvider.currentProvider === this) {
      AgentSidebarProvider.currentProvider = undefined;
    }
  }

  private async handleChat(userMessage: string): Promise<void> {
    const trimmed = userMessage.trim();
    if (!trimmed) {
      this.postMessage({ type: "done" });
      return;
    }

    this.postMessage({ type: "thinking" });

    await this.runner.chat(trimmed, (event: AgentEvent) => {
      switch (event.type) {
        case "chunk":
          this.postMessage({ type: "chunk", text: event.text });
          break;
        case "file_read":
          this.postAction("read", event);
          break;
        case "file_proposed":
          this.postAction("propose", event);
          break;
        case "file_write":
          this.postAction("write", event);
          break;
        case "command_run":
          this.postAction("run", event);
          break;
        case "command_output":
          this.postAction("terminalOutput", event);
          break;
        case "command_request":
          this.postAction("terminal", event);
          break;
        case "remember":
          this.postAction("remember", event);
          break;
        case "scan":
          this.postAction("scan", event);
          break;
        case "status":
          this.postMessage({ type: "status", text: event.text });
          break;
        case "error":
          this.postMessage({ type: "error", text: event.text });
          break;
        case "done":
          this.postMessage({ type: "done" });
          break;
      }
    });
  }

  private postAction(action: string, event: AgentEvent): void {
    this.postMessage({
      type: "action",
      action,
      path: event.path,
      text: event.text,
      success: event.success,
      proposalId: event.proposalId,
      commandId: event.commandId,
      durationMs: event.durationMs,
      exitCode: event.exitCode,
    });
  }

  private async openProposal(proposalId: string | undefined): Promise<void> {
    const opened = await this.runner.openProposal(proposalId);
    if (!opened) {
      this.postMessage({
        type: "error",
        text: "This file preview is no longer available.",
      });
    }
  }

  private async acceptProposal(proposalId: string | undefined): Promise<void> {
    const result = await this.runner.acceptProposal(proposalId);
    this.postMessage({
      type: "action",
      action: "write",
      path: result.path,
      success: result.success,
      proposalId,
    });
    if (!result.success && result.error) {
      this.postMessage({ type: "error", text: result.error });
    }
  }

  private rejectProposal(proposalId: string | undefined): void {
    const result = this.runner.rejectProposal(proposalId);
    this.postMessage({
      type: "action",
      action: "write",
      path: result.path,
      success: false,
      proposalId,
    });
    if (!result.success && result.error) {
      this.postMessage({ type: "error", text: result.error });
    }
  }

  private async updateSettings(msg: AgentSidebarMessage): Promise<void> {
    const config = vscode.workspace.getConfiguration("agentRa");
    const apiKey = typeof msg.apiKey === "string" ? msg.apiKey.trim() : "";
    if (apiKey) {
      await config.update("apiKey", apiKey, vscode.ConfigurationTarget.Global);
    }
    if (typeof msg.model === "string") {
      await config.update("model", msg.model, vscode.ConfigurationTarget.Global);
      this.postMessage({ type: "modelUpdate", model: msg.model });
    }
    this.postMessage({ type: "settingsSaved" });
  }

  private postSettings(): void {
    const config = vscode.workspace.getConfiguration("agentRa");
    this.postMessage({
      type: "settings",
      hasApiKey: Boolean(config.get<string>("apiKey", "").trim()),
      apiKey: "",
      model: getModelName(),
    });
  }

  private async openFile(relativePath: string | undefined): Promise<void> {
    if (!relativePath) {
      return;
    }
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      return;
    }
    const uri = vscode.Uri.file(`${workspaceRoot}/${relativePath}`);
    await vscode.window.showTextDocument(uri).then(() => {}, () => {});
  }

  private postMessage(msg: Record<string, unknown>): void {
    this.view?.webview.postMessage(msg);
  }

  private buildHtml(): string {
    const model = getModelName();
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Agent Ra</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0;
    height: 100vh;
    overflow: hidden;
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    font: 12px var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  }
  #app { height: 100vh; display: flex; flex-direction: column; }
  #topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px;
    border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border));
  }
  #brand { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  #brand strong { font-size: 12px; font-weight: 600; }
  #model {
    color: var(--vscode-descriptionForeground);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 170px;
    font-size: 10px;
  }
  #tools { display: flex; gap: 4px; flex-shrink: 0; }
  button {
    border: 1px solid var(--vscode-button-border, transparent);
    border-radius: 4px;
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    cursor: pointer;
    font: inherit;
  }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { cursor: not-allowed; opacity: 0.55; }
  .icon-btn { width: 27px; height: 27px; display: grid; place-items: center; }
  .primary-btn {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .danger-btn {
    color: var(--vscode-errorForeground);
  }
  #settings {
    display: none;
    gap: 8px;
    padding: 10px 8px;
    border-bottom: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
  }
  #settings.visible { display: grid; }
  label { color: var(--vscode-descriptionForeground); font-size: 11px; }
  input, select, textarea {
    width: 100%;
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 4px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    font: inherit;
  }
  input, select { padding: 6px; }
  #settings-row { display: flex; gap: 6px; }
  #settings-row button { padding: 5px 8px; }
  #settings-status, #key-status { color: var(--vscode-descriptionForeground); font-size: 11px; }
  #messages {
    flex: 1;
    overflow-y: auto;
    padding: 10px 8px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .msg { display: flex; flex-direction: column; gap: 5px; }
  .msg.user { align-items: flex-end; }
  .bubble {
    max-width: 100%;
    padding: 8px 9px;
    border-radius: 6px;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .user .bubble {
    max-width: 92%;
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .assistant .bubble {
    width: 100%;
    background: var(--vscode-editor-inactiveSelectionBackground);
  }
  .assistant .bubble.pending { color: var(--vscode-descriptionForeground); }
  .bubble code {
    font-family: var(--vscode-editor-font-family, monospace);
    background: var(--vscode-textCodeBlock-background);
    padding: 1px 4px;
    border-radius: 3px;
  }
  .bubble pre {
    overflow-x: auto;
    padding: 8px;
    border-radius: 4px;
    background: var(--vscode-textCodeBlock-background);
  }
  .actions { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
  .chip {
    border: 1px solid var(--vscode-panel-border);
    border-radius: 999px;
    color: var(--vscode-descriptionForeground);
    padding: 3px 7px;
    font-size: 11px;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chip.clickable { cursor: pointer; text-decoration: underline; text-decoration-style: dotted; }
  .chip.status { border-style: dashed; }
  .tool-card {
    width: 100%;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 8px;
    background: var(--vscode-editor-background);
    overflow: hidden;
  }
  .tool-card.shell {
    background: var(--vscode-textCodeBlock-background);
  }
  .tool-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 8px;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .tool-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
  }
  .tool-state {
    color: var(--vscode-descriptionForeground);
    font-size: 10px;
    flex-shrink: 0;
  }
  .tool-state.success { color: var(--vscode-testing-iconPassed); }
  .tool-state.failed { color: var(--vscode-testing-iconFailed); }
  .tool-preview {
    max-height: 180px;
    overflow: auto;
    margin: 0;
    padding: 8px;
    background: var(--vscode-textCodeBlock-background);
    color: var(--vscode-editor-foreground);
    font: 11px/1.45 var(--vscode-editor-font-family, monospace);
    white-space: pre;
  }
  .tool-actions {
    display: flex;
    gap: 6px;
    padding: 7px 8px;
    flex-wrap: wrap;
  }
  .tool-actions button { padding: 4px 7px; }
  .terminal-command {
    margin: 0;
    padding: 8px;
    background: var(--vscode-textCodeBlock-background);
    color: var(--vscode-editor-foreground);
    font: 11px/1.45 var(--vscode-editor-font-family, monospace);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .terminal-output {
    max-height: 220px;
    overflow: auto;
    margin: 0;
    padding: 8px;
    color: var(--vscode-editor-foreground);
    font: 11px/1.5 var(--vscode-editor-font-family, monospace);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .tool-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 6px 8px;
    color: var(--vscode-descriptionForeground);
    border-top: 1px solid var(--vscode-panel-border);
    font-size: 11px;
  }
  #composer {
    padding: 8px;
    border-top: 1px solid var(--vscode-panel-border);
    background: var(--vscode-sideBar-background);
  }
  #input {
    min-height: 76px;
    max-height: 170px;
    resize: none;
    padding: 8px;
    line-height: 1.4;
  }
  #composer-actions { display: flex; align-items: center; gap: 6px; margin-top: 7px; }
  #send { flex: 1; padding: 6px 10px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  #status { color: var(--vscode-descriptionForeground); font-size: 11px; min-height: 14px; }
  .welcome { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<div id="app">
  <div id="topbar">
    <div id="brand">
      <strong>Agent Ra</strong>
      <span id="model">${model}</span>
    </div>
    <div id="tools">
      <button class="icon-btn" id="scan" title="Scan project">S</button>
      <button class="icon-btn" id="clear" title="Clear chat and memory">C</button>
      <button class="icon-btn" id="settings-toggle" title="Settings">...</button>
    </div>
  </div>

  <div id="settings">
    <div id="key-status">Checking API key...</div>
    <label for="api-key">OpenRouter API key</label>
    <input id="api-key" type="password" placeholder="Paste a new key, or leave blank to keep saved key" />
    <label for="model-select">Model</label>
    <select id="model-select">
      <option value="${DEFAULT_MODEL}">${DEFAULT_MODEL}</option>
      <option value="deepseek/deepseek-r1:free">deepseek/deepseek-r1:free</option>
      <option value="deepseek/deepseek-v3-base:free">deepseek/deepseek-v3-base:free</option>
    </select>
    <div id="settings-row">
      <button id="save-settings">Save</button>
      <button id="open-settings">VS Code Settings</button>
    </div>
    <div id="settings-status"></div>
  </div>

  <div id="messages">
    <div class="msg assistant">
      <div class="bubble welcome">Ask me to inspect, edit, review, or run checks in this workspace. Code changes open as a diff before they are applied.</div>
    </div>
  </div>

  <div id="composer">
    <textarea id="input" placeholder="Ask Agent Ra to work on this codebase..."></textarea>
    <div id="composer-actions">
      <button id="send">Send</button>
      <span id="status"></span>
    </div>
  </div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  const input = document.getElementById('input');
  const send = document.getElementById('send');
  const messages = document.getElementById('messages');
  const statusEl = document.getElementById('status');
  const settings = document.getElementById('settings');
  let loading = false;
  let currentBubble = null;
  let currentActions = null;
  let rawText = '';
  let lastStatus = '';

  document.getElementById('scan').addEventListener('click', () => vscode.postMessage({ type: 'scanProject' }));
  document.getElementById('clear').addEventListener('click', () => vscode.postMessage({ type: 'clearMemory' }));
  document.getElementById('settings-toggle').addEventListener('click', () => {
    settings.classList.toggle('visible');
    vscode.postMessage({ type: 'requestSettings' });
  });
  document.getElementById('open-settings').addEventListener('click', () => vscode.postMessage({ type: 'openSettingsPage' }));
  document.getElementById('save-settings').addEventListener('click', () => {
    const apiKey = document.getElementById('api-key').value;
    const model = document.getElementById('model-select').value;
    setSettingsStatus('Saving...');
    vscode.postMessage({ type: 'updateSettings', apiKey, model });
  });
  send.addEventListener('click', sendMessage);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 170) + 'px';
  });

  function sendMessage() {
    const text = input.value.trim();
    if (loading || !text) return;
    appendUser(text);
    input.value = '';
    input.style.height = 'auto';
    setLoading(true);
    vscode.postMessage({ type: 'chat', text });
  }

  function appendUser(text) {
    const msg = document.createElement('div');
    msg.className = 'msg user';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    msg.appendChild(bubble);
    messages.appendChild(msg);
    scrollBottom();
  }

  function startAssistant() {
    rawText = '';
    lastStatus = '';
    const msg = document.createElement('div');
    msg.className = 'msg assistant';
    currentBubble = document.createElement('div');
    currentBubble.className = 'bubble pending';
    currentBubble.textContent = 'Thinking...';
    currentActions = document.createElement('div');
    currentActions.className = 'actions';
    msg.appendChild(currentBubble);
    msg.appendChild(currentActions);
    messages.appendChild(msg);
    scrollBottom();
  }

  function appendChunk(text) {
    if (!currentBubble) startAssistant();
    currentBubble.classList.remove('pending');
    rawText += text;
    const display = stripToolText(rawText);
    currentBubble.innerHTML = renderMarkdown(display);
    scrollBottom();
  }

  function stripToolText(text) {
    return text
      .replace(/<WRITE_FILE\\b[^>]*>[\\s\\S]*?<\\/WRITE_FILE>/g, '')
      .replace(/<WRITE_FILE\\b[\\s\\S]*$/g, '')
      .replace(/<RUN_COMMAND>[\\s\\S]*?<\\/RUN_COMMAND>/g, '')
      .replace(/<RUN_COMMAND>[\\s\\S]*$/g, '')
      .replace(/<REMEMBER>[\\s\\S]*?<\\/REMEMBER>/g, '')
      .replace(/<REMEMBER>[\\s\\S]*$/g, '')
      .replace(/<READ_FILE\\b[^>]*(?:>|$)/g, '')
      .replace(/<SCAN_FILES\\b[^>]*(?:>|$)/g, '')
      .replace(/<\\/WRITE_FILE>|<\\/RUN_COMMAND>|<\\/REMEMBER>/g, '')
      .trim();
  }

  function addAction(action, msg) {
    if (!currentActions) startAssistant();
    if (action === 'propose') {
      addProposalCard(msg);
      return;
    }
    if (action === 'terminal') {
      addTerminalCard(msg);
      return;
    }
    if (action === 'terminalOutput') {
      appendTerminalOutput(msg.commandId, msg.text || '');
      return;
    }
    if (action === 'run' && msg.commandId) {
      finishTerminalCard(msg);
      return;
    }
    if (action === 'write' && msg.proposalId) {
      updateProposalCard(msg.proposalId, msg.success);
      return;
    }
    if (action === 'status' && msg.text === lastStatus) return;
    if (action === 'status') lastStatus = msg.text || '';

    const chip = document.createElement('div');
    const path = msg.path || '';
    chip.className = 'chip' + (action === 'status' ? ' status' : '') + (path && action !== 'propose' ? ' clickable' : '');
    chip.textContent = labelFor(action, msg);
    if (path && action !== 'propose') {
      chip.title = 'Open ' + path;
      chip.addEventListener('click', () => vscode.postMessage({ type: 'openFile', text: path }));
    }
    currentActions.appendChild(chip);
    scrollBottom();
  }

  function addProposalCard(msg) {
    const card = document.createElement('div');
    card.className = 'tool-card';
    card.dataset.proposalId = msg.proposalId || '';
    card.innerHTML =
      '<div class="tool-card-header">' +
        '<div class="tool-title">File preview: ' + esc(msg.path || 'file') + '</div>' +
        '<div class="tool-state">waiting</div>' +
      '</div>' +
      '<pre class="tool-preview">' + esc(msg.text || '') + '</pre>' +
      '<div class="tool-actions">' +
        '<button data-action="preview">Preview diff</button>' +
        '<button class="primary-btn" data-action="accept">Accept</button>' +
        '<button class="danger-btn" data-action="reject">Reject</button>' +
      '</div>';
    card.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement)) return;
      const proposalId = card.dataset.proposalId;
      if (target.dataset.action === 'preview') {
        vscode.postMessage({ type: 'openProposal', proposalId });
      } else if (target.dataset.action === 'accept') {
        setProposalState(card, 'applying');
        vscode.postMessage({ type: 'acceptProposal', proposalId });
      } else if (target.dataset.action === 'reject') {
        setProposalState(card, 'rejected');
        vscode.postMessage({ type: 'rejectProposal', proposalId });
      }
    });
    currentActions.appendChild(card);
    scrollBottom();
  }

  function addTerminalCard(msg) {
    const card = document.createElement('div');
    card.className = 'tool-card shell';
    card.dataset.commandId = msg.commandId || '';
    card.innerHTML =
      '<div class="tool-card-header">' +
        '<div class="tool-title">Shell</div>' +
        '<div class="tool-state">approval</div>' +
      '</div>' +
      '<pre class="terminal-output" data-output></pre>' +
      '<div class="tool-actions">' +
        '<button data-action="terminal">Open terminal</button>' +
      '</div>' +
      '<div class="tool-footer"><span data-duration></span><span data-result></span></div>';
    card.addEventListener('click', (event) => {
      const target = event.target;
      if (target instanceof HTMLButtonElement && target.dataset.action === 'terminal') {
        vscode.postMessage({ type: 'openTerminal' });
      }
    });
    currentActions.appendChild(card);
    appendTerminalOutput(msg.commandId, '$ ' + (msg.text || '') + '\\n\\n');
    scrollBottom();
  }

  function appendTerminalOutput(commandId, text) {
    const card = document.querySelector('[data-command-id="' + cssEscape(commandId) + '"]');
    if (!card) return;
    const output = card.querySelector('[data-output]');
    if (!output) return;
    output.textContent += text;
    output.scrollTop = output.scrollHeight;
    const state = card.querySelector('.tool-state');
    if (state) state.textContent = 'running';
    scrollBottom();
  }

  function finishTerminalCard(msg) {
    const card = document.querySelector('[data-command-id="' + cssEscape(msg.commandId) + '"]');
    if (!card) return;
    const state = card.querySelector('.tool-state');
    if (state) {
      state.textContent = msg.success ? 'success' : 'failed';
      state.classList.toggle('success', Boolean(msg.success));
      state.classList.toggle('failed', !msg.success);
    }
    const duration = card.querySelector('[data-duration]');
    if (duration) duration.textContent = 'Ran command for ' + formatDuration(msg.durationMs);
    const result = card.querySelector('[data-result]');
    if (result) result.textContent = msg.success ? '✓ Success' : '× Failed';
  }

  function formatDuration(durationMs) {
    const ms = Number(durationMs || 0);
    if (ms < 1000) return Math.max(ms, 0) + 'ms';
    return Math.round(ms / 1000) + 's';
  }

  function updateProposalCard(proposalId, accepted) {
    const card = document.querySelector('[data-proposal-id="' + cssEscape(proposalId) + '"]');
    if (!card) return;
    setProposalState(card, accepted ? 'applied' : 'rejected');
  }

  function setProposalState(card, state) {
    const stateEl = card.querySelector('.tool-state');
    if (stateEl) stateEl.textContent = state;
    const buttons = card.querySelectorAll('button');
    if (state === 'applied' || state === 'rejected') {
      buttons.forEach((button) => { button.disabled = true; });
    }
  }

  function cssEscape(value) {
    return String(value || '').replace(/["\\\\]/g, '\\\\$&');
  }

  function labelFor(action, msg) {
    if (action === 'read') return 'Read ' + msg.path;
    if (action === 'propose') return 'Reviewing diff ' + msg.path;
    if (action === 'write') return (msg.success ? 'Applied ' : 'Rejected ') + msg.path;
    if (action === 'run') return (msg.success ? 'Ran ' : 'Skipped ') + msg.text;
    if (action === 'remember') return 'Remembered ' + (msg.text || '').slice(0, 70);
    if (action === 'scan') return msg.text || 'Scanned project';
    if (action === 'status') return msg.text || 'Working';
    return action;
  }

  function renderMarkdown(text) {
    let safe = esc(text);
    safe = safe.replace(/\`\`\`(\\w*)\\n?([\\s\\S]*?)\`\`\`/g, (_, _lang, code) => '<pre><code>' + code.trim() + '</code></pre>');
    safe = safe.replace(/\`([^\`]+)\`/g, '<code>$1</code>');
    safe = safe.replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>');
    return safe.replace(/\\n/g, '<br>');
  }

  function esc(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function setLoading(value) {
    loading = value;
    input.disabled = value;
    send.disabled = value;
  }

  function setStatus(text) { statusEl.textContent = text; }
  function setSettingsStatus(text) { document.getElementById('settings-status').textContent = text; }
  function scrollBottom() { messages.scrollTop = messages.scrollHeight; }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'thinking') {
      startAssistant();
      setStatus('working...');
    } else if (msg.type === 'chunk') {
      appendChunk(msg.text || '');
    } else if (msg.type === 'status') {
      setStatus(msg.text || '');
      addAction('status', msg);
    } else if (msg.type === 'action') {
      addAction(msg.action, msg);
    } else if (msg.type === 'error') {
      if (!currentBubble) startAssistant();
      currentBubble.innerHTML = '<span style="color: var(--vscode-errorForeground)">' + esc(msg.text || 'Unknown error') + '</span>';
      setLoading(false);
      setStatus('');
      currentBubble = null;
      currentActions = null;
    } else if (msg.type === 'done') {
      setLoading(false);
      setStatus('');
      currentBubble = null;
      currentActions = null;
      input.focus();
    } else if (msg.type === 'cleared') {
      messages.innerHTML = '<div class="msg assistant"><div class="bubble welcome">Memory and chat cleared.</div></div>';
      setStatus('');
    } else if (msg.type === 'scanning') {
      setStatus('scanning...');
    } else if (msg.type === 'scanned') {
      setStatus('scanned ' + msg.count + ' files');
      setTimeout(() => setStatus(''), 2500);
    } else if (msg.type === 'settings') {
      document.getElementById('key-status').textContent = msg.hasApiKey ? 'OpenRouter key is saved.' : 'OpenRouter key is not set.';
      document.getElementById('model-select').value = msg.model;
      setSettingsStatus('');
    } else if (msg.type === 'settingsSaved') {
      document.getElementById('api-key').value = '';
      setSettingsStatus('Saved.');
      vscode.postMessage({ type: 'requestSettings' });
    } else if (msg.type === 'modelUpdate') {
      document.getElementById('model').textContent = msg.model;
      document.getElementById('model-select').value = msg.model;
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
