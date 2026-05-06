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
    private readonly extensionUri: vscode.Uri
  ) {
    AgentSidebarProvider.currentProvider = this;
  }

  public dispose(): void {
    this.runner.dispose();
    this.disposables.forEach((d) => { d.dispose(); });
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.buildHtml();

    webviewView.webview.onDidReceiveMessage(async (msg: AgentSidebarMessage) => {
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
        case "mentionFile": {
          const uris = await vscode.window.showOpenDialog({
            canSelectMany: false,
            openLabel: "Mention File",
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          });
          if (uris && uris.length > 0) {
            const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || "";
            let rel = uris[0].fsPath;
            if (root && rel.startsWith(root)) {
              rel = rel.substring(root.length + 1).replace(/\\/g, "/");
            }
            this.postMessage({ type: "fileMentioned", path: rel });
          }
          break;
        }
        case "openExternal":
          if (msg.text) {
            vscode.env.openExternal(vscode.Uri.parse(msg.text));
          }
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
      case "command_request":
        this.postMessage({ type: "command_request", text: event.text, commandId: event.commandId });
        break;
      case "command_output":
        this.postMessage({ type: "command_output", text: event.text, commandId: event.commandId });
        break;
      case "command_run":
        this.postMessage({ type: "command_run", text: event.text, commandId: event.commandId, success: event.success });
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
    const apiKey = config.get<string>("apiKey", "");
    this.postMessage({
      type: "settings",
      hasApiKey: !!apiKey,
      maskedKey: apiKey ? "••••••••" + apiKey.slice(-4) : "",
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
    --accent-glow: rgba(0,122,204,0.15);
    --bg: var(--vscode-sideBar-background);
    --fg: var(--vscode-foreground);
    --input-bg: var(--vscode-input-background);
    --input-fg: var(--vscode-input-foreground);
    --border: var(--vscode-widget-border);
    --success: #48c774;
    --danger: #ff3860;
  }
  * { box-sizing: border-box; }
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
    padding: 10px 14px;
    background: var(--vscode-sideBarSectionHeader-background);
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: center;
    z-index: 10;
    backdrop-filter: blur(8px);
  }
  .title { font-weight: 700; font-size: 11px; letter-spacing: 1px; text-transform: uppercase; display: flex; align-items: center; gap: 6px; opacity: 0.85; }
  .header-actions { display: flex; gap: 4px; }
  .icon-btn { 
    background: none; border: none; color: var(--fg); opacity: 0.5; cursor: pointer; padding: 5px; border-radius: 6px;
    display: flex; align-items: center; justify-content: center; transition: all 0.15s ease;
  }
  .icon-btn:hover { opacity: 1; background: var(--accent-glow); color: var(--accent); }
  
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
    padding: 10px 14px; 
    border-radius: 12px; 
    font-size: 13px; 
    line-height: 1.55;
    word-break: break-word;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
    animation: fadeIn 0.2s ease;
  }
  @keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
  .user .bubble { 
    background: var(--vscode-button-background); 
    color: var(--vscode-button-foreground); 
    border-bottom-right-radius: 3px;
  }
  .assistant .bubble { 
    background: var(--vscode-editor-background); 
    color: var(--fg); 
    border: 1px solid var(--border);
    border-bottom-left-radius: 3px;
    box-shadow: 0 1px 6px rgba(0,0,0,0.08);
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

  /* File Tags */
  #file-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  #file-tags:empty { display: none; }
  .file-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: var(--accent-glow);
    color: var(--accent);
    font-size: 11px;
    font-family: var(--vscode-editor-font-family);
    padding: 2px 8px;
    border-radius: 10px;
    border: 1px solid rgba(0,122,204,0.2);
    animation: fadeIn 0.15s ease;
  }
  .file-tag .remove-tag {
    cursor: pointer;
    opacity: 0.6;
    font-size: 13px;
    line-height: 1;
  }
  .file-tag .remove-tag:hover { opacity: 1; }
  #send { 
    background: var(--vscode-button-background); 
    color: var(--vscode-button-foreground); 
    border: none; 
    padding: 5px 14px; 
    border-radius: 6px; 
    font-weight: 600;
    font-size: 12px;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  #send:hover { background: var(--vscode-button-hoverBackground); transform: translateY(-1px); }
  #send:disabled { opacity: 0.4; cursor: not-allowed; transform: none; }

  /* Continue / Retry Button */
  .continue-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 8px;
    padding: 6px 14px;
    background: var(--accent);
    color: #fff;
    border: none;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
    animation: fadeIn 0.3s ease;
  }
  .continue-btn:hover { filter: brightness(1.2); transform: translateY(-1px); }
  .continue-btn svg { opacity: 0.9; }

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
    max-height: 150px;
    overflow-y: auto;
    transition: max-height 0.3s ease;
  }
  .reasoning-bubble::-webkit-scrollbar { width: 4px; }
  .reasoning-bubble::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.15); border-radius: 4px; }
  .reasoning-bubble.active { display: block; }
  .reasoning-bubble.collapsed { max-height: 0; padding: 0 10px; border: none; margin: 0; overflow: hidden; }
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
    margin: 2px 0;
    padding: 4px 8px;
    font-size: 11px;
    display: flex;
    align-items: center;
    gap: 6px;
    opacity: 0.7;
    font-family: var(--vscode-editor-font-family);
  }
  .activity-log.success { color: var(--success); }
  .activity-log.failure { color: var(--danger); }

  /* Expandable Activity Groups */
  .activity-group {
    margin: 6px 0;
    border-radius: 6px;
    overflow: hidden;
  }
  .activity-group-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    font-size: 12px;
    cursor: pointer;
    user-select: none;
    border-radius: 6px;
    transition: background 0.15s;
    color: var(--fg);
    opacity: 0.75;
  }
  .activity-group-header:hover { opacity: 1; background: rgba(255,255,255,0.04); }
  .activity-group-header .ag-chevron {
    font-size: 10px;
    transition: transform 0.2s;
    opacity: 0.5;
  }
  .activity-group-header.expanded .ag-chevron { transform: rotate(90deg); }
  .activity-group-content {
    max-height: 0;
    overflow: hidden;
    transition: max-height 0.25s ease;
    padding-left: 20px;
  }
  .activity-group-content.open { max-height: 600px; }
  .activity-group-item {
    font-size: 11px;
    opacity: 0.55;
    padding: 3px 8px;
    display: flex;
    align-items: center;
    gap: 6px;
    font-family: var(--vscode-editor-font-family);
  }
  .generating-indicator {
    font-size: 12px;
    opacity: 0.5;
    padding: 4px 0;
    font-style: italic;
  }

  /* Proposal Card */
  .proposal-card {
    background: var(--vscode-editor-background);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px;
    margin: 8px 0;
  }
  .proposal-header { font-weight: 600; margin-bottom: 8px; font-size: 12px; display: flex; align-items: center; gap: 6px; }

  .hidden { display: none !important; }
  
  /* Typing Indicator */
  .typing { display: flex; gap: 4px; padding: 4px 8px; }
  .dot { width: 4px; height: 4px; background: currentColor; border-radius: 50%; opacity: 0.4; animation: blink 1.4s infinite; }
  .dot:nth-child(2) { animation-delay: 0.2s; }
  .dot:nth-child(3) { animation-delay: 0.4s; }
  @keyframes blink { 0%, 100% { opacity: 0.4; } 50% { opacity: 1; } }

  /* Terminal Card */
  .terminal-card {
    margin: 6px 0;
    border-radius: 8px;
    overflow: hidden;
    border: 1px solid rgba(255,255,255,0.06);
    animation: fadeIn 0.2s ease;
  }
  .terminal-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    background: rgba(30,30,30,0.9);
    font-size: 11px;
    font-family: var(--vscode-editor-font-family);
    color: rgba(255,255,255,0.5);
    border-bottom: 1px solid rgba(255,255,255,0.06);
  }
  .terminal-header .cmd-text {
    color: rgba(255,255,255,0.8);
    font-weight: 600;
  }
  .terminal-body {
    background: rgba(20,20,20,0.95);
    padding: 8px 12px;
    font-size: 11px;
    font-family: var(--vscode-editor-font-family);
    color: rgba(255,255,255,0.7);
    white-space: pre-wrap;
    word-break: break-all;
    max-height: 180px;
    overflow-y: auto;
    line-height: 1.5;
  }
  .terminal-body::-webkit-scrollbar { width: 4px; }
  .terminal-body::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 4px; }
  .terminal-status {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 10px;
    background: rgba(30,30,30,0.9);
    font-size: 10px;
    font-family: var(--vscode-editor-font-family);
    border-top: 1px solid rgba(255,255,255,0.06);
  }
  .terminal-status.success { color: var(--success); }
  .terminal-status.failure { color: var(--danger); }
</style>
</head>
<body>
  <div id="header">
    <div class="title">
      <span>AGENT RA</span>
    </div>
    <div class="header-actions">
      <button class="icon-btn" title="Generate README" onclick="cmd('generateReadme')">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M14 3.5l-3.5-3.5h-7c-.55 0-1 .45-1 1v14c0 .55.45 1 1 1h10c.55 0 1-.45 1-1v-11.5zM10.5 1.5L13 4h-2.5v-2.5zM13 14h-10v-13h6.5v4h4v9zM6 6h4v1h-4v-1zm0 2h4v1h-4v-1zm0 2h4v1h-4v-1z"/></svg>
      </button>
      <button class="icon-btn" title="Scan Project" onclick="cmd('scanProject')">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7H9V2H7v5H2v2h5v5h2V9h5V7z"/></svg>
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
      <label class="setting-label">API Key</label>
      <input type="password" id="api-key-input" class="setting-input" placeholder="sk-...">
    </div>
    <div class="setting-item">
      <label class="setting-label">Model ID</label>
      <input type="text" id="model-input" class="setting-input" placeholder="e.g. google/gemini-flash-1.5">
    </div>
    <div class="settings-actions">
      <button class="btn-secondary" id="settings-cancel">Cancel</button>
      <button class="btn-primary" id="settings-save">Save Settings</button>
    </div>
    <button class="btn-secondary" id="clear-memory-btn" style="margin-top:10px;width:100%;display:flex;align-items:center;justify-content:center;gap:6px;">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M10 1H6L5 2H2v2h12V2h-3l-1-1zM3 5v9c0 1.1.9 2 2 2h6c1.1 0 2-.9 2-2V5H3zm2 9V7h1v7H5zm2 0V7h1v7H7zm2 0V7h1v7H9z"/></svg>
      Clear Memory
    </button>
    <div style="font-size: 11px; opacity: 0.6; margin-top: 10px; line-height: 1.4;">
      Enter your API key and preferred model ID above.
    </div>
  </div>

  <div id="composer-container">
    <div id="composer">
      <div id="file-tags"></div>
      <textarea id="input" placeholder="Ask Agent Ra..."></textarea>
      <div class="composer-footer">
        <div style="display:flex;align-items:center;gap:6px;">
          <button class="icon-btn" id="mention-file-btn" title="Mention a file" style="opacity:0.5;padding:3px;">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M13.8 4.7L10.3 1.2C10.1 1.1 9.9 1 9.7 1H3.5C2.7 1 2 1.7 2 2.5v11C2 14.3 2.7 15 3.5 15h9c.8 0 1.5-.7 1.5-1.5V5.3c0-.2-.1-.4-.2-.6zM10 2.4l2.6 2.6H10V2.4zM13 13.5c0 .3-.2.5-.5.5h-9c-.3 0-.5-.2-.5-.5v-11c0-.3.2-.5.5-.5H9v4h4v7.5z"/></svg>
          </button>
          <select class="model-select" id="current-model-display">
            <option value="openrouter/free">Auto (Free)</option>
            <option value="google/gemma-4-31b-it:free">gemma-4-31b</option>
            <option value="google/gemma-4-26b-a4b-it:free">gemma-4-26b</option>
            <option value="meta-llama/llama-3.3-70b-instruct:free">llama-3.3-70b</option>
            <option value="qwen/qwen3-coder:free">qwen3-coder</option>
            <option value="qwen/qwen3-next-80b-a3b-instruct:free">qwen3-next-80b</option>
            <option value="nvidia/nemotron-3-super-120b-a12b:free">nemotron-3-120b</option>
            <option value="openai/gpt-oss-120b:free">gpt-oss-120b</option>
            <option value="minimax/minimax-m2.5:free">minimax-m2.5</option>
            <option value="nousresearch/hermes-3-llama-3.1-405b:free">hermes-3-405b</option>
          </select>
        </div>
        <button id="send">Send</button>
      </div>
    </div>
  </div>

<script>
  const vscode = acquireVsCodeApi();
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
  const fileTags = document.getElementById('file-tags');
  const mentionBtn = document.getElementById('mention-file-btn');
  let mentionedFiles = [];

  mentionBtn.onclick = () => {
    vscode.postMessage({ type: 'mentionFile' });
  };

  function addFileTag(path) {
    if (mentionedFiles.includes(path)) return;
    mentionedFiles.push(path);
    const tag = document.createElement('span');
    tag.className = 'file-tag';
    const label = document.createTextNode('\uD83D\uDCC4 ' + path + ' ');
    const removeBtn = document.createElement('span');
    removeBtn.className = 'remove-tag';
    removeBtn.textContent = '\u00d7';
    removeBtn.onclick = function() {
      mentionedFiles = mentionedFiles.filter(function(f) { return f !== path; });
      tag.remove();
    };
    tag.appendChild(label);
    tag.appendChild(removeBtn);
    fileTags.appendChild(tag);
  }

  function removeFileTag(el, path) {
    mentionedFiles = mentionedFiles.filter(function(f) { return f !== path; });
    el.parentElement.remove();
  }

  modelDisplay.addEventListener('change', () => {
    const newModel = modelDisplay.value;
    vscode.postMessage({ type: 'updateSettings', model: newModel });
    modelInput.value = newModel;
  });

  let isWorking = false;
  let reasoningStartTime = null;
  let currentExploreGroup = null;
  let exploreCount = 0;
  let currentStatusGroup = null;
  let statusCount = 0;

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
    vscode.postMessage({type:c}); 
  }

  function continueChat(btn) {
    btn.remove();
    setWorkingState(true);
    vscode.postMessage({ type: 'chat', text: 'Continue from where you left off. If you were writing a file, output the full WRITE_FILE block now.' });
  }

  function createActivityGroup(label, icon) {
    const group = document.createElement('div');
    group.className = 'activity-group';
    group.innerHTML = '<div class="activity-group-header" onclick="toggleGroup(this)"><span>' + icon + '</span><span class="ag-label">' + label + '</span><svg class="ag-chevron" width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M4.646 1.646a.5.5 0 0 1 .708 0l6 6a.5.5 0 0 1 0 .708l-6 6a.5.5 0 0 1-.708-.708L10.293 8 4.646 2.354a.5.5 0 0 1 0-.708z"/></svg></div><div class="activity-group-content"></div>';
    return group;
  }

  function toggleGroup(header) {
    header.classList.toggle('expanded');
    header.nextElementSibling.classList.toggle('open');
  }

  function addGroupItem(group, text) {
    const content = group.querySelector('.activity-group-content');
    const item = document.createElement('div');
    item.className = 'activity-group-item';
    item.textContent = text;
    content.appendChild(item);
  }

  function updateGroupLabel(group, text) {
    group.querySelector('.ag-label').textContent = text;
  }

  function appendAssistantBubble() {
    const div = document.createElement('div');
    div.className = 'msg assistant';
    div.innerHTML = '<div class="reasoning-header hidden" onclick="toggleReasoning(this)"><span class="reasoning-label">Thinking</span><svg class="chevron" width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M4.646 1.646a.5.5 0 0 1 .708 0l6 6a.5.5 0 0 1 0 .708l-6 6a.5.5 0 0 1-.708-.708L10.293 8 4.646 2.354a.5.5 0 0 1 0-.708z"/></svg></div><div class="reasoning-bubble"></div><div class="bubble-content"></div>';
    messages.appendChild(div);
    return div;
  }

  function toggleReasoning(header) {
    const bubble = header.nextElementSibling;
    bubble.classList.remove('collapsed');
    bubble.classList.toggle('active');
    header.classList.toggle('expanded');
  }

  function sendMsg() {
    if (isWorking) return;
    const val = input.value.trim();
    if (!val && mentionedFiles.length === 0) return;
    
    // Build message with mentioned files
    let fullText = val;
    if (mentionedFiles.length > 0) {
      const fileCtx = mentionedFiles.map(f => '[File: ' + f + ']').join(' ');
      fullText = fileCtx + String.fromCharCode(10) + val;
    }

    const div = document.createElement('div');
    div.className = 'msg user';
    div.innerHTML = '<div class="bubble"></div>';
    div.querySelector('.bubble').textContent = val;
    if (mentionedFiles.length > 0) {
      const tagLine = document.createElement('div');
      tagLine.style.cssText = 'font-size:10px;opacity:0.6;margin-top:4px;';
      tagLine.textContent = '📎 ' + mentionedFiles.join(', ');
      div.querySelector('.bubble').appendChild(tagLine);
    }
    messages.appendChild(div);
    messages.scrollTop = messages.scrollHeight;
    
    input.value = '';
    input.style.height = 'auto';
    mentionedFiles = [];
    fileTags.innerHTML = '';
    setWorkingState(true);
    vscode.postMessage({ type: 'chat', text: fullText });
  }

  sendBtn.onclick = sendMsg;
  input.onkeydown = (e) => { 
    if(e.keyCode === 13 && !e.shiftKey) { 
      e.preventDefault(); 
      sendMsg(); 
    } 
  };
  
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

  document.getElementById('clear-memory-btn').onclick = () => {
    cmd('clearMemory');
    settingsPanel.style.display = 'none';
  };

  function resetActivityGroups() {
    currentExploreGroup = null;
    exploreCount = 0;
    currentStatusGroup = null;
    statusCount = 0;
  }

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
        if (!reasoningStartTime) reasoningStartTime = Date.now();
        const last = getOrAppendAssistant();
        const header = last.querySelector('.reasoning-header');
        const bubble = last.querySelector('.reasoning-bubble');
        header.classList.remove('hidden');
        bubble.classList.remove('collapsed');
        bubble.classList.add('active');
        header.classList.add('expanded');
        const elapsed = ((Date.now() - reasoningStartTime) / 1000).toFixed(0);
        header.querySelector('.reasoning-label').textContent = 'Thinking for ' + elapsed + 's';
        bubble.textContent += m.text;
        // Auto-scroll within the reasoning bubble
        bubble.scrollTop = bubble.scrollHeight;
        break;
      }
      case 'thinking': {
        setWorkingState(true);
        reasoningStartTime = null;
        resetActivityGroups();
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
        const last = getOrAppendAssistant();
        const content = last.querySelector('.bubble-content');
        if (!currentStatusGroup) {
          currentStatusGroup = createActivityGroup('1 action', '⚡');
          statusCount = 0;
          content.appendChild(currentStatusGroup);
        }
        statusCount++;
        updateGroupLabel(currentStatusGroup, statusCount + (statusCount === 1 ? ' action' : ' actions'));
        addGroupItem(currentStatusGroup, m.text);
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'action': {
        const last = getOrAppendAssistant();
        const content = last.querySelector('.bubble-content');
        
        if (m.action === 'file_proposed') {
          const card = document.createElement('div');
          card.className = 'proposal-card';
          var hdr = document.createElement('div');
          hdr.className = 'proposal-header';
          hdr.textContent = 'File Update Proposed';
          card.appendChild(hdr);
          var pathEl = document.createElement('div');
          pathEl.style.cssText = 'font-size:11px;font-family:var(--vscode-editor-font-family);opacity:0.8;margin-bottom:10px;';
          pathEl.textContent = m.path || '';
          card.appendChild(pathEl);
          var footer = document.createElement('div');
          footer.className = 'action-footer';
          var viewBtn = document.createElement('button');
          viewBtn.className = 'btn-primary';
          viewBtn.style.padding = '4px 10px';
          viewBtn.textContent = 'View Diff';
          viewBtn.onclick = function() { vscode.postMessage({type:'openProposal', proposalId: m.proposalId}); };
          var accBtn = document.createElement('button');
          accBtn.className = 'btn-primary';
          accBtn.style.cssText = 'padding:4px 10px;background:#48c774;';
          accBtn.textContent = 'Accept';
          accBtn.onclick = function() { vscode.postMessage({type:'acceptProposal', proposalId: m.proposalId}); };
          var rejBtn = document.createElement('button');
          rejBtn.className = 'btn-secondary';
          rejBtn.style.padding = '4px 10px';
          rejBtn.textContent = 'Reject';
          rejBtn.onclick = function() { vscode.postMessage({type:'rejectProposal', proposalId: m.proposalId}); };
          footer.appendChild(viewBtn);
          footer.appendChild(accBtn);
          footer.appendChild(rejBtn);
          card.appendChild(footer);
          content.appendChild(card);
        } else if (m.action === 'file_read' || m.action === 'scan') {
          if (!currentExploreGroup) {
            currentExploreGroup = createActivityGroup('Explored 1 file', '📂');
            exploreCount = 0;
            content.appendChild(currentExploreGroup);
          }
          exploreCount++;
          updateGroupLabel(currentExploreGroup, 'Explored ' + exploreCount + (exploreCount === 1 ? ' file' : ' files'));
          addGroupItem(currentExploreGroup, (m.action === 'scan' ? 'Scanned: ' : 'Read: ') + (m.path || m.text || ''));
        } else if (m.action === 'command_run') {
          // Legacy fallback - new flow uses separate command_request/output/run events
          const log = document.createElement('div');
          log.className = 'activity-log ' + (m.success ? 'success' : 'failure');
          log.textContent = (m.success ? '✓ ' : '✗ ') + 'command: ' + (m.text || m.path || '');
          content.appendChild(log);
        } else {
          const log = document.createElement('div');
          log.className = 'activity-log ' + (m.success ? 'success' : 'failure');
          log.textContent = (m.success ? '✓ ' : '✗ ') + (m.action || '').replace('_', ' ') + ': ' + (m.path || m.text || '');
          content.appendChild(log);
        }
        
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'done': {
        setWorkingState(false);
        const thinking = messages.querySelector('.thinking-msg');
        if (thinking) thinking.remove();

        // Collapse reasoning with final time
        const last = messages.lastElementChild;
        if (last && last.classList.contains('assistant')) {
          const bubble = last.querySelector('.reasoning-bubble');
          const header = last.querySelector('.reasoning-header');
          if (bubble && bubble.textContent.length > 0) {
            bubble.classList.add('collapsed');
            bubble.classList.remove('active');
            if(header) {
              header.classList.remove('expanded');
              if (reasoningStartTime) {
                const secs = ((Date.now() - reasoningStartTime) / 1000).toFixed(0);
                header.querySelector('.reasoning-label').textContent = 'Thought for ' + secs + 's';
              }
            }
          }
        }
        reasoningStartTime = null;
        resetActivityGroups();
        break;
      }
      case 'command_request': {
        const last = getOrAppendAssistant();
        const content = last.querySelector('.bubble-content');
        const card = document.createElement('div');
        card.className = 'terminal-card';
        card.id = 'term-' + m.commandId;
        card.innerHTML = '<div class="terminal-header"><span>\$</span> <span class="cmd-text">' + (m.text || '') + '</span></div><div class="terminal-body"></div>';
        content.appendChild(card);
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'command_output': {
        const card = document.getElementById('term-' + m.commandId);
        if (card) {
          const body = card.querySelector('.terminal-body');
          body.textContent += m.text;
          body.scrollTop = body.scrollHeight;
        }
        messages.scrollTop = messages.scrollHeight;
        break;
      }
      case 'command_run': {
        const card = document.getElementById('term-' + m.commandId);
        if (card) {
          const status = document.createElement('div');
          status.className = 'terminal-status ' + (m.success ? 'success' : 'failure');
          status.textContent = m.success ? '✓ Completed' : '✗ Failed';
          card.appendChild(status);
        }
        break;
      }
      case 'settings': {
        if (m.hasApiKey) {
          apiKeyInput.value = '';
          apiKeyInput.placeholder = m.maskedKey || '••••••••';
          // Remove onboarding card if it exists
          const onboard = document.getElementById('onboarding-card');
          if (onboard) onboard.remove();
        } else {
          // Show onboarding instructions if no API key
          if (!document.getElementById('onboarding-card')) {
            const card = document.createElement('div');
            card.id = 'onboarding-card';
            card.className = 'msg assistant';
            card.innerHTML = '<div class="bubble" style="line-height:1.7;">'
              + '<div style="font-size:14px;font-weight:700;margin-bottom:8px;">&#128273; API Key Required</div>'
              + '<div style="font-size:12px;opacity:0.85;margin-bottom:12px;">Agent Ra uses <strong>OpenRouter</strong> to access AI models (free tier available).</div>'
              + '<div style="font-size:12px;margin-bottom:4px;"><strong>Setup in 3 steps:</strong></div>'
              + '<div style="font-size:12px;padding-left:8px;">'
              + '1. Go to openrouter.ai/keys<br>'
              + '2. Sign up (free) and create an API key<br>'
              + '3. Click the button below to paste your key'
              + '</div>'
              + '<div style="margin-top:12px;display:flex;gap:8px;">'
              + '<button id="onboard-settings-btn" class="btn-primary" style="font-size:12px;padding:6px 14px;">&#9881;&#65039; Open Settings</button>'
              + '<button id="onboard-getkey-btn" class="btn-secondary" style="font-size:12px;padding:6px 14px;">&#127760; Get Free Key</button>'
              + '</div>'
              + '</div>';
            messages.appendChild(card);
            messages.scrollTop = messages.scrollHeight;
            // Attach event listeners programmatically (avoids inline quote escaping issues)
            var settingsBtn = document.getElementById('onboard-settings-btn');
            if (settingsBtn) {
              settingsBtn.addEventListener('click', function() {
                settingsPanel.style.display = 'flex';
                vscode.postMessage({ type: 'requestSettings' });
              });
            }
            var getkeyBtn = document.getElementById('onboard-getkey-btn');
            if (getkeyBtn) {
              getkeyBtn.addEventListener('click', function() {
                vscode.postMessage({ type: 'openExternal', text: 'https://openrouter.ai/keys' });
              });
            }
          }
        }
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
        break;
      }
      case 'cleared': {
        messages.innerHTML = '<div class="msg assistant"><div class="bubble">Memory cleared. How can I help?</div></div>';
        resetActivityGroups();
        break;
      }
      case 'fileMentioned': {
        addFileTag(m.path);
        input.focus();
        break;
      }
      case 'error': {
        setWorkingState(false);
        const thinking = messages.querySelector('.thinking-msg');
        if (thinking) thinking.remove();
        const div = document.createElement('div');
        div.className = 'msg assistant';
        div.innerHTML = '<div class="bubble" style="color: var(--vscode-errorForeground); border-color: var(--vscode-errorForeground);">Error: ' + m.text + '</div><button class="continue-btn" onclick="continueChat(this)"><svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 12.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11zM6 5v6l5-3-5-3z"/></svg>Continue</button>';
        messages.appendChild(div);
        resetActivityGroups();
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
