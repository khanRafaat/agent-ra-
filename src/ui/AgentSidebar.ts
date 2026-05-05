import * as vscode from "vscode";
import { AgentEvent, AgentRunner } from "../agent/AgentRunner";
import { getModelName } from "../api/OpenRouterClient";

interface AgentSidebarMessage {
  type: string;
  text?: string;
  apiKey?: string;
  model?: string;
  proposalId?: string;
  level?: string;
}

export class AgentSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = "agentRaSidebarView";
  public static currentProvider: AgentSidebarProvider | undefined;

  private view: vscode.WebviewView | undefined;
  private readonly runner = new AgentRunner();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly logChannel?: vscode.OutputChannel
  ) {
    AgentSidebarProvider.currentProvider = this;
  }

  public dispose(): void {
    this.runner.dispose();
    this.disposables.forEach((d) => { d.dispose(); });
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.logChannel?.appendLine("[Host] Webview resolved");

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.buildHtml();

    webviewView.webview.onDidReceiveMessage(async (msg: AgentSidebarMessage) => {
      this.logChannel?.appendLine(`[Host] Received: ${msg.type}`);
      switch (msg.type) {
        case "ready":
          this.postSettings();
          break;
        case "log":
          this.logChannel?.appendLine(`[Webview ${msg.level || "INFO"}] ${msg.text}`);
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
          await vscode.commands.executeCommand("workbench.action.openSettings", "agentRa");
          break;
        case "openFile":
          if (msg.text) {
            this.openFile(msg.text);
          }
          break;
        case "openProposal":
          await this.runner.openProposal(msg.proposalId);
          break;
        case "acceptProposal": {
          const acc = await this.runner.acceptProposal(msg.proposalId);
          this.postMessage({ type: "action", action: "write", path: acc.path, success: acc.success, proposalId: msg.proposalId });
          break;
        }
        case "rejectProposal": {
          const rej = this.runner.rejectProposal(msg.proposalId);
          this.postMessage({ type: "action", action: "write", path: rej.path, success: false, proposalId: msg.proposalId });
          break;
        }
        case "generateReadme":
          await this.runner.generateReadme((event: AgentEvent) => {
            this.handleAgentEvent(event);
          });
          break;
      }
    }, undefined, this.disposables);
  }

  public clearMemory(): void {
    this.runner.clearHistory();
    this.postMessage({ type: "cleared" });
  }

  public async scanProject(): Promise<void> {
    this.postMessage({ type: "scanning" });
    const files = await this.runner.scanProject();
    this.postMessage({ type: "scanned", count: files.length });
  }

  private async handleChat(userMessage: string): Promise<void> {
    if (!userMessage.trim()) {
      return;
    }
    this.postMessage({ type: "thinking" });
    await this.runner.chat(userMessage, (event: AgentEvent) => this.handleAgentEvent(event));
  }

  private handleAgentEvent(event: AgentEvent): void {
    switch (event.type) {
      case "chunk":
        this.postMessage({ type: "chunk", text: event.text });
        break;
      case "reasoning":
        this.postMessage({ type: "reasoning", text: event.text });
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
      default:
        this.postMessage({
          type: "action",
          action: event.type,
          path: event.path,
          text: event.text,
          success: event.success,
          proposalId: event.proposalId,
        });
    }
  }

  private postSettings(): void {
    const config = vscode.workspace.getConfiguration("agentRa");
    this.postMessage({
      type: "settings",
      hasApiKey: !!config.get<string>("apiKey", ""),
      model: getModelName(),
    });
  }

  private async updateSettings(msg: AgentSidebarMessage): Promise<void> {
    const config = vscode.workspace.getConfiguration("agentRa");
    if (msg.apiKey) {
      await config.update("apiKey", msg.apiKey, vscode.ConfigurationTarget.Global);
    }
    if (msg.model) {
      await config.update("model", msg.model, vscode.ConfigurationTarget.Global);
    }
    this.postSettings();
    this.postMessage({ type: "settingsSaved" });
  }

  private async openFile(rel: string): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (root) {
      const uri = vscode.Uri.file(`${root}/${rel}`);
      await vscode.window.showTextDocument(uri);
    }
  }

  private postMessage(msg: Record<string, unknown>): void {
    this.view?.webview.postMessage(msg);
  }

  private buildHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  :root {
    --accent: #007acc;
    --bg: var(--vscode-sideBar-background);
    --fg: var(--vscode-foreground);
    --input-bg: var(--vscode-input-background);
    --input-fg: var(--vscode-input-foreground);
    --border: var(--vscode-widget-border);
  }
  body { 
    font-family: var(--vscode-font-family); 
    color: var(--fg); 
    background: var(--bg); 
    padding: 0; 
    margin: 0; 
    display: flex; 
    flex-direction: column; 
    height: 100vh; 
    overflow: hidden;
  }
  
  /* Header */
  #header {
    padding: 12px 16px;
    background: var(--vscode-sideBarSectionHeader-background);
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: center;
    z-index: 10;
  }
  .title { font-weight: 600; font-size: 12px; letter-spacing: 0.5px; display: flex; align-items: center; gap: 6px; }
  .title-icon { width: 14px; height: 14px; opacity: 0.9; }
  .header-actions { display: flex; gap: 8px; }
  .icon-btn { 
    background: none; border: none; color: var(--fg); opacity: 0.6; cursor: pointer; padding: 4px; border-radius: 4px;
    display: flex; align-items: center; justify-content: center; transition: all 0.2s;
  }
  .icon-btn:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
  
  /* Messages Area */
  #messages { 
    flex: 1; 
    overflow-y: auto; 
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .msg { max-width: 90%; }
  .msg.user { align-self: flex-end; }
  .msg.assistant { align-self: flex-start; }
  .bubble { 
    padding: 8px 12px; 
    border-radius: 8px; 
    font-size: 13px; 
    line-height: 1.5;
    word-break: break-word;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .user .bubble { 
    background: var(--vscode-button-background); 
    color: var(--vscode-button-foreground); 
    border-bottom-right-radius: 2px;
  }
  .assistant .bubble { 
    background: var(--vscode-editor-background); 
    color: var(--fg); 
    border: 1px solid var(--border);
    border-bottom-left-radius: 2px;
    box-shadow: 0 2px 8px rgba(0,0,0,0.1);
  }

  /* Composer */
  #composer-container {
    padding: 12px 16px 20px;
    background: var(--bg);
    border-top: 1px solid var(--border);
  }
  #composer { 
    background: var(--input-bg); 
    border: 1px solid var(--vscode-input-border); 
    border-radius: 6px; 
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    transition: border-color 0.2s;
  }
  #composer:focus-within { border-color: var(--vscode-focusBorder); }
  textarea { 
    width: 100%; 
    background: transparent; 
    color: var(--input-fg); 
    border: none; 
    outline: none; 
    resize: none; 
    min-height: 40px; 
    font-family: inherit;
    font-size: 13px;
  }
  .composer-footer { display: flex; justify-content: space-between; align-items: center; }
  .model-select {
    background: transparent;
    color: var(--input-fg);
    border: 1px solid var(--border);
    border-radius: 4px;
    font-size: 10px;
    padding: 2px 4px;
    opacity: 0.7;
    font-family: var(--vscode-editor-font-family);
    outline: none;
    cursor: pointer;
    max-width: 200px;
  }
  .model-select:hover, .model-select:focus {
    opacity: 1;
    border-color: var(--vscode-focusBorder);
  }
  .model-select option {
    background: var(--bg);
    color: var(--fg);
  }
  #send { 
    background: var(--vscode-button-background); 
    color: var(--vscode-button-foreground); 
    border: none; 
    padding: 4px 12px; 
    border-radius: 4px; 
    font-weight: 500;
    font-size: 12px;
  }
  #send:hover { background: var(--vscode-button-hoverBackground); }
  #send:disabled { opacity: 0.5; cursor: not-allowed; }

  /* Settings Panel Overlay */
  #settings-panel {
    position: absolute;
    top: 50px;
    left: 0;
    right: 0;
    bottom: 0;
    background: var(--bg);
    z-index: 20;
    padding: 20px;
    display: none;
    flex-direction: column;
    gap: 16px;
    animation: slideIn 0.2s ease-out;
  }
  @keyframes slideIn { from { transform: translateY(10px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
  .setting-item { display: flex; flex-direction: column; gap: 6px; }
  .setting-label { font-size: 11px; font-weight: 600; text-transform: uppercase; opacity: 0.7; }
  .setting-input { 
    background: var(--input-bg); 
    color: var(--input-fg); 
    border: 1px solid var(--vscode-input-border); 
    padding: 6px 10px; 
    border-radius: 4px;
    font-size: 13px;
  }
  .settings-actions { display: flex; gap: 10px; margin-top: 10px; }
  .btn-primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; flex: 1; font-weight: 500; }
  .btn-secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; flex: 1; font-weight: 500; }
  .btn-primary:hover { background: var(--vscode-button-hoverBackground); }
  .btn-secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }

  /* Reasoning / Thinking Block */
  .reasoning-bubble {
    font-size: 11px;
    color: var(--fg);
    opacity: 0.8;
    background: var(--vscode-editor-background);
    border: 1px solid var(--border);
    padding: 10px;
    border-radius: 6px;
    margin-bottom: 8px;
    white-space: pre-wrap;
    word-break: break-all;
    overflow-wrap: anywhere;
    display: none;
    box-shadow: inset 0 2px 4px rgba(0,0,0,0.05);
  }
  .reasoning-bubble.active { display: block; }
  .reasoning-header { 
    font-size: 10px; 
    font-weight: 600;
    text-transform: uppercase; 
    letter-spacing: 0.5px; 
    margin-bottom: 6px; 
    display: inline-flex; 
    align-items: center; 
    gap: 6px;
    cursor: pointer;
    user-select: none;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
    padding: 4px 8px;
    border-radius: 12px;
    opacity: 0.9;
    transition: opacity 0.2s;
  }
  .reasoning-header:hover { opacity: 1; }
  .reasoning-header .chevron { transition: transform 0.2s; }
  .reasoning-header.expanded .chevron { transform: rotate(90deg); }

  /* Tool Actions & Activity */
  .activity-log {
    margin: 4px 0 8px;
    padding: 6px 10px;
    background: rgba(0,0,0,0.2);
    border-radius: 4px;
    font-size: 11px;
    display: flex;
    align-items: center;
    gap: 8px;
    border-left: 2px solid var(--accent);
  }
  .activity-log.success { border-left-color: #48c774; }
  .activity-log.failure { border-left-color: #ff3860; }
  .activity-icon { font-size: 12px; }
  .activity-text { opacity: 0.8; font-family: var(--vscode-editor-font-family); }

  /* Proposal Card */
  .proposal-card {
    background: var(--vscode-editor-background);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px;
    margin: 8px 0;
  }
  .proposal-header { font-weight: 600; margin-bottom: 8px; font-size: 12px; display: flex; align-items: center; gap: 6px; }

  /* Utils */
  .hidden { display: none !important; }
  #debug-log { position: fixed; bottom: 0; left: 0; right: 0; font-size: 9px; color: #888; background: var(--bg); padding: 2px 16px; opacity: 0.5; pointer-events: none; }
  
  /* Typing Indicator */
  .typing { display: flex; gap: 4px; padding: 4px 8px; }
  .dot { width: 4px; height: 4px; background: currentColor; border-radius: 50%; opacity: 0.4; animation: blink 1.4s infinite; }
  .dot:nth-child(2) { animation-delay: 0.2s; }
  .dot:nth-child(3) { animation-delay: 0.4s; }
  @keyframes blink { 0%, 100% { opacity: 0.4; } 50% { opacity: 1; } }
</style>
</head>
<body>
  <div id="header">
    <div class="title">
      <span>AGENT RA v2.0</span>
    </div>
    <div class="header-actions">
      <button class="icon-btn" title="Generate README" onclick="cmd('generateReadme')">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M14 3.5l-3.5-3.5h-7c-.55 0-1 .45-1 1v14c0 .55.45 1 1 1h10c.55 0 1-.45 1-1v-11.5zM10.5 1.5L13 4h-2.5v-2.5zM13 14h-10v-13h6.5v4h4v9zM6 6h4v1h-4v-1zm0 2h4v1h-4v-1zm0 2h4v1h-4v-1z"/></svg>
      </button>
      <button class="icon-btn" title="Scan Project" onclick="cmd('scanProject')">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7H9V2H7v5H2v2h5v5h2V9h5V7z"/></svg>
      </button>
      <button class="icon-btn" title="Clear History" onclick="cmd('clearMemory')">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M10 1H6L5 2H2v2h12V2h-3l-1-1zM3 5v9c0 1.1.9 2 2 2h6c1.1 0 2-.9 2-2V5H3zm2 9V7h1v7H5zm2 0V7h1v7H7zm2 0V7h1v7H9z"/></svg>
      </button>
      <button class="icon-btn" title="Settings" id="settings-toggle">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M9.1 1.1L8.8.8c-.4-.4-1-.4-1.4 0l-.3.3c-.4.4-.4 1 0 1.4l.1.1c.2.2.3.5.3.7 0 .3-.1.5-.3.7L5.1 6.1c-.2.2-.5.3-.7.3-.3 0-.5-.1-.7-.3l-.1-.1c-.4-.4-1-.4-1.4 0l-.3.3c-.4.4-.4 1 0 1.4l.3.3c.4.4 1 .4 1.4 0l.1-.1c.2-.2.5-.3.7-.3.3 0 .5.1.7.3l2.1 2.1c.2.2.3.5.3.7 0 .3-.1.5-.3.7l-.1.1c-.4.4-.4 1 0 1.4l.3.3c.4.4 1 .4 1.4 0l.3-.3c.4-.4.4-1 0-1.4l-.1-.1c-.2-.2-.3-.5-.3-.7 0-.3.1-.5.3-.7l2.1-2.1c.2-.2.5-.3.7-.3.3 0 .5.1.7.3l.1.1c.4.4 1 .4 1.4 0l.3-.3c.4-.4.4-1 0-1.4l-.3-.3c-.4-.4-1-.4-1.4 0l-.1.1c-.2.2-.5.3-.7.3-.3 0-.5-.1-.7-.3l-2.1-2.1c-.2-.2-.3-.5-.3-.7 0-.3.1-.5.3-.7l.1-.1c.4-.4.4-1 0-1.4z"/></svg>
      </button>
    </div>
  </div>

  <div id="messages">
    <div class="msg assistant">
      <div class="bubble">Hello! I am Agent Ra. How can I help you with your code today?</div>
    </div>
  </div>

  <div id="settings-panel">
    <h3 style="margin: 0 0 10px 0; font-size: 14px;">Settings</h3>
    <div class="setting-item">
      <label class="setting-label">OpenRouter API Key</label>
      <input type="password" id="api-key-input" class="setting-input" placeholder="sk-or-v1-...">
    </div>
    <div class="setting-item">
      <label class="setting-label">Model ID</label>
      <input type="text" id="model-input" class="setting-input" placeholder="e.g. google/gemini-flash-1.5">
    </div>
    <div class="settings-actions">
      <button class="btn-secondary" id="settings-cancel">Cancel</button>
      <button class="btn-primary" id="settings-save">Save Settings</button>
    </div>
    <div style="font-size: 11px; opacity: 0.6; margin-top: 10px; line-height: 1.4;">
      Get your key at <a href="https://openrouter.ai/keys" style="color: var(--accent);">openrouter.ai</a>. 
      Common models: <code>openrouter/free</code>, <code>google/gemini-flash-1.5</code>, <code>anthropic/claude-3-sonnet</code>
    </div>
  </div>

  <div id="composer-container">
    <div id="composer">
      <textarea id="input" placeholder="Ask Agent Ra..."></textarea>
      <div class="composer-footer">
        <select class="model-select" id="current-model-display">
          <option value="openrouter/free">openrouter/free (Auto)</option>
          <option value="google/gemini-2.0-flash-exp:free">gemini-2.0-flash-exp:free</option>
          <option value="google/gemini-2.0-pro-exp-02-05:free">gemini-2.0-pro-exp-02-05:free</option>
          <option value="meta-llama/llama-3.3-70b-instruct:free">llama-3.3-70b-instruct:free</option>
          <option value="qwen/qwen-2.5-72b-instruct:free">qwen-2.5-72b-instruct:free</option>
          <option value="deepseek/deepseek-r1:free">deepseek-r1:free</option>
          <option value="deepseek/deepseek-chat:free">deepseek-chat:free</option>
          <option value="mistralai/mistral-nemo:free">mistral-nemo:free</option>
          <option value="nvidia/llama-3.1-nemotron-70b-instruct:free">llama-3.1-nemotron-70b:free</option>
        </select>
        <button id="send">Send</button>
      </div>
    </div>
  </div>

  <div id="debug-log">Log: Waiting...</div>

<script>
  const vscode = acquireVsCodeApi();
  const logEl = document.getElementById('debug-log');
  const input = document.getElementById('input');
  const messages = document.getElementById('messages');
  const sendBtn = document.getElementById('send');
  const modelDisplay = document.getElementById('current-model-display');
  
  const settingsPanel = document.getElementById('settings-panel');
  const settingsToggle = document.getElementById('settings-toggle');
  const settingsCancel = document.getElementById('settings-cancel');
  const settingsSave = document.getElementById('settings-save');
  const apiKeyInput = document.getElementById('api-key-input');
  const modelInput = document.getElementById('model-input');

  modelDisplay.addEventListener('change', () => {
    const newModel = modelDisplay.value;
    vscode.postMessage({ type: 'updateSettings', model: newModel });
    modelInput.value = newModel;
  });

  let isWorking = false;

  function setWorkingState(working) {
    isWorking = working;
    sendBtn.disabled = working;
    input.disabled = working;
    if (working) {
      sendBtn.textContent = '...';
      input.placeholder = 'Agent Ra is working...';
    } else {
      sendBtn.textContent = 'Send';
      input.placeholder = 'Ask Agent Ra...';
      input.focus();
    }
  }

  function log(t) { 
    if(logEl) logEl.textContent = '[JS] ' + t; 
    vscode.postMessage({type:'log', text:t}); 
  }
  
  function cmd(c) { 
    if (isWorking && c !== 'clearMemory') return;
    if (c === 'generateReadme') {
       setWorkingState(true);
       const div = document.createElement('div');
       div.className = 'msg user';
       div.innerHTML = '<div class="bubble">Generating README...</div>';
       messages.appendChild(div);
       messages.scrollTop = messages.scrollHeight;
    }
    log('Cmd: ' + c); 
    vscode.postMessage({type:c}); 
  }

  function appendAssistantBubble() {
    const div = document.createElement('div');
    div.className = 'msg assistant';
    div.innerHTML = '<div class="reasoning-header hidden" onclick="toggleReasoning(this)"><span>Thinking Process</span><svg class="chevron" width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M4.646 1.646a.5.5 0 0 1 .708 0l6 6a.5.5 0 0 1 0 .708l-6 6a.5.5 0 0 1-.708-.708L10.293 8 4.646 2.354a.5.5 0 0 1 0-.708z"/></svg></div><div class="reasoning-bubble"></div><div class="bubble-content"></div>';
    messages.appendChild(div);
    return div;
  }

  function toggleReasoning(header) {
    const bubble = header.nextElementSibling;
    const isHidden = bubble.style.display === 'none' || !bubble.classList.contains('active');
    bubble.classList.toggle('active');
    header.classList.toggle('expanded');
  }

  function sendMsg() {
    if (isWorking) return;
    const val = input.value.trim();
    if (!val) return;
    
    log('Chat: ' + val.substring(0, 20) + '...');
    
    const div = document.createElement('div');
    div.className = 'msg user';
    div.innerHTML = '<div class="bubble"></div>';
    div.querySelector('.bubble').textContent = val;
    messages.appendChild(div);
    messages.scrollTop = messages.scrollHeight;
    
    input.value = '';
    input.style.height = 'auto';
    setWorkingState(true);
    vscode.postMessage({ type: 'chat', text: val });
  }

  // Event Listeners
  sendBtn.onclick = sendMsg;
  input.onkeydown = (e) => { 
    if(e.keyCode === 13 && !e.shiftKey) { 
      e.preventDefault(); 
      sendMsg(); 
    } 
  };
  
  // Auto-resize textarea
  input.oninput = () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 200) + 'px';
  };

  settingsToggle.onclick = () => {
    settingsPanel.style.display = settingsPanel.style.display === 'flex' ? 'none' : 'flex';
    if (settingsPanel.style.display === 'flex') {
      vscode.postMessage({ type: 'requestSettings' });
    }
  };

  settingsCancel.onclick = () => {
    settingsPanel.style.display = 'none';
  };

  settingsSave.onclick = () => {
    const apiKey = apiKeyInput.value.trim();
    const model = modelInput.value.trim();
    vscode.postMessage({ type: 'updateSettings', apiKey, model });
    settingsPanel.style.display = 'none';
  };

  function getOrAppendAssistant() {
    let last = messages.lastElementChild;
    if (!last || !last.classList.contains('assistant') || last.classList.contains('thinking-msg') || last.classList.contains('status-msg')) {
      last = appendAssistantBubble();
    }
    return last;
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    switch (m.type) {
      case 'chunk': {
        const last = getOrAppendAssistant();
        let content = last.querySelector('.bubble-content');
        // If the last element is not a text bubble, create one
        if (!content.lastElementChild || !content.lastElementChild.classList.contains('bubble')) {
          const b = document.createElement('div');
          b.className = 'bubble';
          content.appendChild(b);
        }
        content.lastElementChild.textContent += m.text;
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'reasoning': {
        const last = getOrAppendAssistant();
        const header = last.querySelector('.reasoning-header');
        const bubble = last.querySelector('.reasoning-bubble');
        header.classList.remove('hidden');
        bubble.classList.add('active');
        bubble.textContent += m.text;
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'thinking': {
        setWorkingState(true);
        const div = document.createElement('div');
        div.className = 'msg assistant thinking-msg';
        div.innerHTML = '<div class="bubble typing"><div class="dot"></div><div class="dot"></div><div class="dot"></div></div>';
        messages.appendChild(div);
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'scanning': {
        setWorkingState(true);
        const div = document.createElement('div');
        div.className = 'msg assistant thinking-msg';
        div.innerHTML = '<div class="bubble typing"><div class="dot"></div><div class="dot"></div><div class="dot"></div></div>';
        messages.appendChild(div);
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'scanned': {
        setWorkingState(false);
        const thinking = messages.querySelector('.thinking-msg');
        if (thinking) thinking.remove();
        break;
      }
      case 'status': {
        const div = document.createElement('div');
        div.className = 'msg assistant status-msg';
        div.style.fontSize = '11px';
        div.style.opacity = '0.6';
        div.style.fontStyle = 'italic';
        div.style.margin = '4px 0';
        div.textContent = m.text;
        messages.appendChild(div);
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'action': {
        const last = getOrAppendAssistant();
        const content = last.querySelector('.bubble-content');
        
        if (m.action === 'file_proposed') {
          const card = document.createElement('div');
          card.className = 'proposal-card';
          card.innerHTML = \`
            <div class="proposal-header">
              <span>📝 File Update Proposed</span>
            </div>
            <div style="font-size: 11px; font-family: var(--vscode-editor-font-family); opacity: 0.8; margin-bottom: 10px;">\${m.path}</div>
            <div class="action-footer">
              <button class="btn-primary" style="padding: 4px 10px;" onclick="vscode.postMessage({type:'openProposal', proposalId:'\${m.proposalId}'})">View Diff</button>
              <button class="btn-primary" style="padding: 4px 10px; background: #48c774;" onclick="vscode.postMessage({type:'acceptProposal', proposalId:'\${m.proposalId}'})">Accept</button>
              <button class="btn-secondary" style="padding: 4px 10px;" onclick="vscode.postMessage({type:'rejectProposal', proposalId:'\${m.proposalId}'})">Reject</button>
            </div>
          \`;
          content.appendChild(card);
        } else {
          const log = document.createElement('div');
          log.className = 'activity-log ' + (m.success ? 'success' : 'failure');
          
          let iconSvg = '';
          if (m.action === 'command_run') {
             iconSvg = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M2.5 1h11c.8 0 1.5.7 1.5 1.5v11c0 .8-.7 1.5-1.5 1.5h-11C1.7 15 1 14.3 1 13.5v-11C1 1.7 1.7 1 2.5 1zm0 1C2.2 2 2 2.2 2 2.5v11c0 .3.2.5.5.5h11c.3 0 .5-.2.5-.5v-11c0-.3-.2-.5-.5-.5h-11z"/><path d="M4.1 4.1l4 4-4 4 .7.7 4.7-4.7-4.7-4.7-.7.7zM9 11h4v1H9v-1z"/></svg>';
          } else if (m.action === 'file_read') {
             iconSvg = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M13.8 4.7L10.3 1.2C10.1 1.1 9.9 1 9.7 1H3.5C2.7 1 2 1.7 2 2.5v11C2 14.3 2.7 15 3.5 15h9c.8 0 1.5-.7 1.5-1.5V5.3c0-.2-.1-.4-.2-.6zM10 2.4l2.6 2.6H10V2.4zM13 13.5c0 .3-.2.5-.5.5h-9c-.3 0-.5-.2-.5-.5v-11c0-.3.2-.5.5-.5H9v4h4v7.5z"/></svg>';
          } else {
             iconSvg = m.success ? '✓' : '✗';
          }

          let displayAction = m.action.replace('_', ' ').toUpperCase();

          log.innerHTML = \`
            <span class="activity-icon" style="display:flex;">\${iconSvg}</span>
            <span class="activity-text" style="font-weight:600; margin-right: 4px;">\${displayAction}:</span>
            <span class="activity-text" style="word-break: break-all;">\${m.path || m.text || ''}</span>
          \`;
          content.appendChild(log);
        }
        
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'done': {
        setWorkingState(false);
        const thinking = messages.querySelector('.thinking-msg');
        if (thinking) thinking.remove();
        
        const statusMsgs = messages.querySelectorAll('.status-msg');
        statusMsgs.forEach(s => s.remove());

        const last = messages.lastElementChild;
        if (last && last.classList.contains('assistant')) {
          const bubble = last.querySelector('.reasoning-bubble');
          const header = last.querySelector('.reasoning-header');
          if (bubble && bubble.textContent.length > 0) {
             bubble.classList.remove('active');
             if(header) header.classList.remove('expanded');
          }
        }
        break;
      }
      case 'settings': {
        if (m.hasApiKey) apiKeyInput.placeholder = '••••••••••••••••';
        if (m.model) {
          modelInput.value = m.model;
          let optionExists = false;
          for (let i=0; i<modelDisplay.options.length; i++) {
            if (modelDisplay.options[i].value === m.model) {
              optionExists = true; break;
            }
          }
          if (!optionExists) {
            const opt = document.createElement('option');
            opt.value = m.model;
            opt.textContent = m.model + ' (Custom)';
            modelDisplay.appendChild(opt);
          }
          modelDisplay.value = m.model;
        }
        break;
      }
      case 'settingsSaved': {
        log('Settings saved successfully');
        break;
      }
      case 'cleared': {
        messages.innerHTML = '<div class="msg assistant"><div class="bubble">Memory cleared. How can I help?</div></div>';
        break;
      }
      case 'error': {
        setWorkingState(false);
        const thinking = messages.querySelector('.thinking-msg');
        if (thinking) thinking.remove();
        const div = document.createElement('div');
        div.className = 'msg assistant';
        div.innerHTML = '<div class="bubble" style="color: var(--vscode-errorForeground); border-color: var(--vscode-errorForeground);">Error: ' + m.text + '</div>';
        messages.appendChild(div);
        break;
      }
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }

}
