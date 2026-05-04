import * as vscode from "vscode";
import { AgentRunner, AgentEvent } from "../agent/AgentRunner";
import { DEFAULT_MODEL, getModelName } from "../api/OpenRouterClient";

interface AgentPanelMessage {
  type: string;
  text?: string;
  apiKey?: string;
  model?: string;
  proposalId?: string;
}

export class AgentPanel {
  public static currentPanel: AgentPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly runner: AgentRunner;
  private readonly disposables: vscode.Disposable[] = [];

  private constructor(panel: vscode.WebviewPanel) {
    this.panel = panel;
    this.runner = new AgentRunner();
    this.panel.webview.html = this.buildHtml();

    // Handle messages from the webview
    this.panel.webview.onDidReceiveMessage(
      async (msg: AgentPanelMessage) => {
        switch (msg.type) {
          case "chat":
            await this.handleChat(msg.text || "");
            break;
          case "clearMemory":
            this.runner.clearHistory();
            this.postMessage({ type: "cleared" });
            break;
          case "scanProject":
            await this.scanProject();
            break;
          case "requestSettings": {
            const config = vscode.workspace.getConfiguration("agentRa");
            this.postMessage({
              type: "settings",
              apiKey: "",
              hasApiKey: Boolean(config.get<string>("apiKey", "").trim()),
              model: getModelName(),
            });
            break;
          }
          case "updateSettings": {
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
            break;
          }
          case "openSettingsPage":
            vscode.commands.executeCommand(
              "workbench.action.openSettings",
              "agentRa"
            );
            break;
          case "openFile":
            if (msg.text) {
              const workspaceRoot =
                vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || "";
              const uri = vscode.Uri.file(`${workspaceRoot}/${msg.text}`);
              vscode.window.showTextDocument(uri).then(() => {}, () => {});
            }
            break;
          case "openProposal":
            await this.runner.openProposal(msg.proposalId);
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

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    // Update model name display when config changes
    vscode.workspace.onDidChangeConfiguration(
      (e) => {
        if (e.affectsConfiguration("agentRa")) {
          this.postMessage({ type: "modelUpdate", model: getModelName() });
        }
      },
      undefined,
      this.disposables
    );
  }

  static createOrShow(extensionUri: vscode.Uri): void {
    if (AgentPanel.currentPanel) {
      AgentPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "agentRa",
      "Agent Ra",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri],
      }
    );
    AgentPanel.currentPanel = new AgentPanel(panel);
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

  private async handleChat(userMessage: string): Promise<void> {
    this.postMessage({ type: "thinking" });

    await this.runner.chat(userMessage, (event: AgentEvent) => {
      switch (event.type) {
        case "chunk":
          this.postMessage({ type: "chunk", text: event.text });
          break;
        case "file_read":
          this.postMessage({
            type: "action",
            action: "read",
            path: event.path,
            success: event.success,
          });
          break;
        case "file_write":
          this.postMessage({
            type: "action",
            action: "write",
            path: event.path,
            success: event.success,
          });
          break;
        case "file_proposed":
          this.postMessage({
            type: "action",
            action: "propose",
            path: event.path,
            proposalId: event.proposalId,
          });
          void this.promptForProposal(event.proposalId);
          break;
        case "command_request":
          this.postMessage({
            type: "action",
            action: "terminal",
            text: event.text,
            commandId: event.commandId,
          });
          break;
        case "command_output":
          this.postMessage({
            type: "action",
            action: "terminalOutput",
            text: event.text,
            commandId: event.commandId,
          });
          break;
        case "command_run":
          this.postMessage({
            type: "action",
            action: "run",
            text: event.text,
            success: event.success,
            commandId: event.commandId,
            durationMs: event.durationMs,
            exitCode: event.exitCode,
          });
          break;
        case "remember":
          this.postMessage({
            type: "action",
            action: "remember",
            text: event.text,
          });
          break;
        case "scan":
          this.postMessage({
            type: "action",
            action: "scan",
            text: event.text,
          });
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

  private postMessage(msg: Record<string, unknown>): void {
    this.panel.webview.postMessage(msg);
  }

  private async promptForProposal(proposalId: string | undefined): Promise<void> {
    if (!proposalId) {
      return;
    }
    await this.runner.openProposal(proposalId);
    const choice = await vscode.window.showInformationMessage(
      "Apply Agent Ra's proposed file change?",
      { modal: true },
      "Accept",
      "Reject"
    );
    if (choice === "Accept") {
      await this.acceptProposal(proposalId);
    } else {
      this.rejectProposal(proposalId);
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
  }

  private buildHtml(): string {
    const model = getModelName();
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<title>Agent Ra</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  :root {
    --gap: 10px;
    --radius: 6px;
    --font: -apple-system, 'Segoe UI', system-ui, sans-serif;
  }

  body {
    font-family: var(--font);
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    height: 100vh;
    display: flex;
    flex-direction: column;
    font-size: 13px;
    overflow: hidden;
  }

  /* ── Header ── */
  #header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    background: var(--vscode-titleBar-activeBackground, var(--vscode-sideBar-background));
    border-bottom: 1px solid var(--vscode-panel-border);
    flex-shrink: 0;
  }

  #header-left { display: flex; align-items: center; gap: 8px; }

  #logo {
    width: 22px; height: 22px;
    background: var(--vscode-button-background);
    border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    font-size: 12px; color: var(--vscode-button-foreground);
    font-weight: 600;
  }

  #title { font-weight: 600; font-size: 13px; }

  #model-badge {
    font-size: 10px;
    color: var(--vscode-descriptionForeground);
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
    padding: 2px 7px;
    border-radius: 10px;
    max-width: 200px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  #header-actions { display: flex; gap: 4px; }

  .hdr-btn {
    background: transparent;
    border: 1px solid var(--vscode-button-secondaryBorder, var(--vscode-panel-border));
    color: var(--vscode-foreground);
    padding: 3px 9px;
    border-radius: var(--radius);
    cursor: pointer;
    font-size: 11px;
    display: flex; align-items: center; gap: 4px;
    transition: background 0.1s;
  }
  .hdr-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }

  /* ── Messages ── */
  #messages {
    flex: 1;
    overflow-y: auto;
    padding: 14px 12px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    scroll-behavior: smooth;
  }

  .msg { display: flex; flex-direction: column; gap: 4px; max-width: 100%; }

  .msg.user { align-items: flex-end; }
  .msg.assistant { align-items: flex-start; }

  .bubble {
    padding: 9px 13px;
    border-radius: var(--radius);
    line-height: 1.6;
    word-break: break-word;
    white-space: pre-wrap;
    max-width: 88%;
  }

  .msg.user .bubble {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border-radius: var(--radius) var(--radius) 2px var(--radius);
  }

  .msg.assistant .bubble {
    background: var(--vscode-editor-inactiveSelectionBackground);
    border-radius: var(--radius) var(--radius) var(--radius) 2px;
    width: 100%;
    max-width: 100%;
  }

  /* Code blocks inside assistant bubble */
  .bubble code {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 12px;
    background: var(--vscode-textCodeBlock-background);
    padding: 1px 5px;
    border-radius: 3px;
  }

  .bubble pre {
    background: var(--vscode-textCodeBlock-background);
    padding: 10px;
    border-radius: var(--radius);
    overflow-x: auto;
    margin: 6px 0;
    font-size: 12px;
    font-family: var(--vscode-editor-font-family, monospace);
    line-height: 1.5;
  }

  .bubble pre code { background: none; padding: 0; }

  /* ── Action chips ── */
  .actions { display: flex; flex-direction: column; gap: 3px; margin-top: 4px; }

  .action-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    padding: 3px 9px;
    border-radius: 12px;
    width: fit-content;
    cursor: default;
  }

  .action-chip.read  { background: var(--vscode-editor-inactiveSelectionBackground); color: var(--vscode-descriptionForeground); }
  .action-chip.write { background: #1a3a1a; color: #6dbf6d; }
  .action-chip.run   { background: #2a2a14; color: #c0a040; }
  .action-chip.remember { background: #1a1a3a; color: #8080d0; }
  .action-chip.scan  { background: var(--vscode-editor-inactiveSelectionBackground); color: var(--vscode-descriptionForeground); }
  .action-chip.error { background: #3a1a1a; color: #d06060; }

  .action-chip.clickable { cursor: pointer; text-decoration: underline; text-decoration-style: dotted; }
  .action-chip.clickable:hover { opacity: 0.8; }

  /* ── Status bar ── */
  #status {
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    padding: 3px 12px;
    min-height: 20px;
    flex-shrink: 0;
    font-style: italic;
  }

  /* ── Input area ── */
  #input-area {
    display: flex;
    gap: 8px;
    padding: 10px 12px 12px;
    border-top: 1px solid var(--vscode-panel-border);
    flex-shrink: 0;
    align-items: flex-end;
  }

  #input {
    flex: 1;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: var(--radius);
    padding: 8px 11px;
    font-family: var(--font);
    font-size: 13px;
    resize: none;
    min-height: 56px;
    max-height: 160px;
    line-height: 1.5;
    transition: border-color 0.15s;
  }
  #input:focus { outline: none; border-color: var(--vscode-focusBorder); }
  #input::placeholder { color: var(--vscode-input-placeholderForeground); }

  #send-btn {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border: none;
    border-radius: var(--radius);
    padding: 8px 16px;
    cursor: pointer;
    font-size: 13px;
    font-weight: 500;
    align-self: flex-end;
    height: 36px;
    transition: background 0.1s;
    white-space: nowrap;
  }
  #send-btn:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  #send-btn:disabled { opacity: 0.5; cursor: not-allowed; }

  /* ── Welcome ── */
  #welcome {
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
    line-height: 1.8;
    padding: 4px 0;
  }
  #welcome strong { color: var(--vscode-foreground); }

  .suggestion {
    display: none;
    margin: 3px 3px 0 0;
    padding: 4px 10px;
    background: var(--vscode-editor-inactiveSelectionBackground);
    border-radius: 12px;
    font-size: 11px;
    cursor: pointer;
    transition: opacity 0.1s;
    border: none;
    color: var(--vscode-foreground);
  }
  .suggestion:hover { opacity: 0.7; }

  .settings-panel {
    display: none;
    flex-direction: column;
    gap: 12px;
    background: var(--vscode-editor-background);
    border: 1px solid var(--vscode-panel-border);
    border-radius: var(--radius);
    padding: 14px;
    margin: 10px 12px;
  }

  .settings-panel.visible { display: flex; }
  .settings-panel h2 { font-size: 14px; margin-bottom: 4px; }
  .settings-field { display: flex; flex-direction: column; gap: 4px; }
  .settings-field label { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .settings-field input,
  .settings-field select {
    padding: 8px;
    border-radius: var(--radius);
    border: 1px solid var(--vscode-input-border);
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    width: 100%;
  }

  #settings-actions { display:flex; gap:10px; flex-wrap:wrap; }
  #settings-status { font-size: 12px; color: var(--vscode-descriptionForeground); }

  /* Scrollbar */
  ::-webkit-scrollbar { width: 5px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--vscode-scrollbarSlider-background); border-radius: 3px; }
</style>
</head>
<body>

<div id="header">
  <div id="header-left">
    <div id="logo">Ra</div>
    <span id="title">Agent Ra</span>
    <span id="model-badge">${model}</span>
  </div>
  <div id="header-actions">
    <button class="hdr-btn" onclick="scanProject()" title="Scan project files">⊞ Scan</button>
    <button class="hdr-btn" onclick="clearMemory()" title="Clear memory and chat">↺ Clear</button>
    <button class="hdr-btn" onclick="toggleSettingsPanel()" title="Configure OpenRouter">⚙ Settings</button>
  </div>
</div>

<div id="settings-panel" class="settings-panel">
  <h2>Agent Ra Settings</h2>
  <div class="settings-field">
    <label for="api-key">OpenRouter API Key</label>
    <input id="api-key" type="password" placeholder="Paste your OpenRouter API key" />
  </div>
  <div class="settings-field">
    <label for="model-select">Model</label>
    <select id="model-select">
      <option value="${DEFAULT_MODEL}">${DEFAULT_MODEL}</option>
      <option value="deepseek/deepseek-r1:free">deepseek/deepseek-r1:free</option>
      <option value="deepseek/deepseek-v3-base:free">deepseek/deepseek-v3-base:free</option>
    </select>
  </div>
  <div id="settings-actions">
    <button class="hdr-btn" onclick="saveSettings()">Save settings</button>
    <button class="hdr-btn" onclick="closeSettings()">Close</button>
    <button class="hdr-btn" onclick="openSettingsEditor()">Open settings page</button>
  </div>
  <div id="settings-status"></div>
</div>

<div id="messages">
  <div class="msg assistant">
    <div class="bubble" id="welcome">
      <strong>Agent Ra is ready.</strong> I can read &amp; write files, run commands, and remember your project context across sessions.
    </div>
  </div>
</div>

<div id="status"></div>

<div id="input-area">
  <textarea
    id="input"
    placeholder="What should I build? (Shift+Enter for new line)"
    onkeydown="handleKey(event)"
    oninput="autoResize(this)"
  ></textarea>
  <button id="send-btn" onclick="sendMessage()">Send</button>
</div>

<script>
  const vscode = acquireVsCodeApi();

  let isLoading = false;
  let currentBubble = null;
  let currentActions = null;
  let rawText = '';

  // ── Send message ────────────────────────────────────────────
  function sendMessage() {
    if (isLoading) return;
    const input = document.getElementById('input');
    const text = input.value.trim();
    if (!text) return;

    appendUserMessage(text);
    input.value = '';
    autoResize(input);
    setLoading(true);
    vscode.postMessage({ type: 'chat', text });
  }

  function suggest(btn) {
    const input = document.getElementById('input');
    input.value = btn.textContent;
    input.focus();
  }

  function handleKey(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  }

  function autoResize(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 160) + 'px';
  }

  // ── DOM helpers ─────────────────────────────────────────────
  function appendUserMessage(text) {
    const msg = document.createElement('div');
    msg.className = 'msg user';
    msg.innerHTML = '<div class="bubble">' + escHtml(text) + '</div>';
    getMessages().appendChild(msg);
    scrollBottom();
  }

  function startAssistantMessage() {
    rawText = '';
    const msg = document.createElement('div');
    msg.className = 'msg assistant';
    currentBubble = document.createElement('div');
    currentBubble.className = 'bubble';
    currentActions = document.createElement('div');
    currentActions.className = 'actions';
    msg.appendChild(currentBubble);
    msg.appendChild(currentActions);
    getMessages().appendChild(msg);
    scrollBottom();
  }

  function appendChunk(text) {
    if (!currentBubble) startAssistantMessage();
    rawText += text;
    // Strip tool tags from display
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

  function addActionChip(cls, icon, label, path) {
    if (!currentActions) return;
    const chip = document.createElement('div');
    chip.className = 'action-chip ' + cls + (path ? ' clickable' : '');
    chip.textContent = icon + ' ' + label;
    if (path) {
      chip.title = 'Click to open ' + path;
      chip.onclick = () => vscode.postMessage({ type: 'openFile', text: path });
    }
    currentActions.appendChild(chip);
    scrollBottom();
  }

  // ── Markdown renderer (simple) ───────────────────────────────
  function renderMarkdown(text) {
    // Escape HTML first
    let safe = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    // Code blocks (triple backtick)
    safe = safe.replace(/\`\`\`(\w*)\n?([\s\S]*?)\`\`\`/g, (_, lang, code) => {
      return '<pre><code>' + code.trim() + '</code></pre>';
    });

    // Inline code
    safe = safe.replace(/\`([^\`]+)\`/g, '<code>$1</code>');

    // Bold
    safe = safe.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

    // Newlines
    safe = safe.replace(/\n/g, '<br>');

    return safe;
  }

  function escHtml(text) {
    return text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

  function getMessages() { return document.getElementById('messages'); }

  function scrollBottom() {
    const el = getMessages();
    el.scrollTop = el.scrollHeight;
  }

  function setStatus(text) {
    document.getElementById('status').textContent = text;
  }

  function setLoading(val) {
    isLoading = val;
    document.getElementById('send-btn').disabled = val;
    document.getElementById('input').disabled = val;
  }

  // ── VS Code message handler ─────────────────────────────────
  window.addEventListener('message', (e) => {
    const msg = e.data;

    switch (msg.type) {
      case 'thinking':
        startAssistantMessage();
        setStatus('Agent Ra is thinking…');
        break;

      case 'chunk':
        appendChunk(msg.text || '');
        break;

      case 'status':
        setStatus(msg.text || '');
        addActionChip('scan', '•', msg.text || 'Working', null);
        break;

      case 'action':
        switch (msg.action) {
          case 'read':
            addActionChip('read', '📖', 'Read: ' + msg.path, msg.path);
            break;
          case 'write':
            addActionChip('write', msg.success ? '✅' : '↩', (msg.success ? 'Applied: ' : 'Rejected: ') + msg.path, msg.success ? msg.path : null);
            break;
          case 'propose':
            addActionChip('write', 'Δ', 'Reviewing: ' + msg.path, null);
            break;
          case 'run':
            addActionChip('run', msg.success ? '▶' : '⏭', (msg.success ? 'Ran: ' : 'Skipped: ') + msg.text, null);
            break;
          case 'terminal':
            addActionChip('run', '>', 'Terminal approval: ' + msg.text, null);
            break;
          case 'remember':
            addActionChip('remember', '💾', 'Remembered: ' + msg.text.slice(0, 60), null);
            break;
          case 'scan':
            addActionChip('scan', '⊞', msg.text, null);
            break;
        }
        break;

      case 'error':
        if (!currentBubble) startAssistantMessage();
        currentBubble.innerHTML = '<span style="color:var(--vscode-errorForeground)">⚠ ' + escHtml(msg.text || 'Unknown error') + '</span>';
        setLoading(false);
        setStatus('');
        currentBubble = null;
        currentActions = null;
        break;

      case 'done':
        setLoading(false);
        setStatus('');
        currentBubble = null;
        currentActions = null;
        break;

      case 'cleared':
        document.getElementById('messages').innerHTML = '';
        startAssistantMessage();
        currentBubble.textContent = 'Memory and chat cleared. Starting fresh!';
        currentBubble = null;
        currentActions = null;
        setStatus('');
        break;

      case 'scanning':
        setStatus('Scanning project files…');
        break;

      case 'scanned':
        setStatus('Scanned ' + msg.count + ' files — context updated.');
        setTimeout(() => setStatus(''), 3000);
        break;

      case 'settings':
        populateSettings(msg);
        setSettingsStatus('Settings loaded.');
        break;

      case 'settingsSaved':
        setSettingsStatus('Settings saved.');
        setTimeout(() => setSettingsStatus(''), 3000);
        break;

      case 'modelUpdate':
        document.getElementById('model-badge').textContent = msg.model;
        if (settingsVisible) {
          const modelSelect = document.getElementById('model-select');
          if (modelSelect) modelSelect.value = msg.model;
        }
        break;
    }
  });

  // ── Helpers exposed to buttons ───────────────────────────────
  let settingsVisible = false;

  function clearMemory() { vscode.postMessage({ type: 'clearMemory' }); }
  function scanProject() { vscode.postMessage({ type: 'scanProject' }); }
  function toggleSettingsPanel() {
    const panel = document.getElementById('settings-panel');
    if (!panel) return;
    settingsVisible = !settingsVisible;
    panel.classList.toggle('visible', settingsVisible);
    if (settingsVisible) {
      requestSettings();
    }
  }

  function closeSettings() {
    const panel = document.getElementById('settings-panel');
    if (!panel) return;
    settingsVisible = false;
    panel.classList.remove('visible');
  }

  function openSettingsEditor() {
    vscode.postMessage({ type: 'openSettingsPage' });
  }

  function requestSettings() {
    vscode.postMessage({ type: 'requestSettings' });
    setSettingsStatus('Loading settings...');
  }

  function saveSettings() {
    const apiKeyInput = document.getElementById('api-key');
    const modelSelect = document.getElementById('model-select');
    const apiKey = apiKeyInput ? apiKeyInput['value'] : '';
    const model = modelSelect ? modelSelect['value'] : '';
    vscode.postMessage({ type: 'updateSettings', apiKey, model });
    setSettingsStatus('Saving settings...');
  }

  function setSettingsStatus(text) {
    const status = document.getElementById('settings-status');
    if (status) status.textContent = text;
  }

  function populateSettings(settings) {
    const apiKeyInput = document.getElementById('api-key');
    const modelSelect = document.getElementById('model-select');
    if (apiKeyInput && settings.apiKey !== undefined) apiKeyInput['value'] = settings.apiKey;
    if (modelSelect && settings.model !== undefined) modelSelect['value'] = settings.model;
  }
</script>
</body>
</html>`;
  }

  private dispose(): void {
    AgentPanel.currentPanel = undefined;
    this.runner.dispose();
    this.panel.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
