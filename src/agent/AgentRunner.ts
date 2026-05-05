import * as vscode from "vscode";
import { callOpenRouter, Message } from "../api/OpenRouterClient";
import { ContextManager } from "./ContextManager";
import { TerminalManager } from "./TerminalManager";

export interface AgentEvent {
  type:
    | "chunk"
    | "reasoning"
    | "file_read"
    | "file_write"
    | "command_run"
    | "command_output"
    | "remember"
    | "scan"
    | "file_proposed"
    | "command_request"
    | "status"
    | "error"
    | "done";
  text?: string;
  path?: string;
  proposalId?: string;
  commandId?: string;
  durationMs?: number;
  exitCode?: number | null;
  success?: boolean;
}

interface PendingProposal {
  id: string;
  filePath: string;
  content: string;
  originalUri: vscode.Uri;
  stagedUri: vscode.Uri;
}

export class AgentRunner {
  private contextManager: ContextManager;
  private terminalManager: TerminalManager;
  private history: Message[] = [];
  private activeUserRequest = "";
  private proposalSeq = 0;
  private commandSeq = 0;
  private readonly pendingProposals = new Map<string, PendingProposal>();

  constructor() {
    this.contextManager = new ContextManager();
    this.terminalManager = new TerminalManager();
  }

  async chat(
    userMessage: string,
    onEvent: (event: AgentEvent) => void
  ): Promise<void> {
    this.activeUserRequest = userMessage;
    this.history.push({ role: "user", content: userMessage });

    const systemPrompt = this.contextManager.buildSystemPrompt();
    const messages: Message[] = [
      { role: "system", content: systemPrompt },
      ...this.history.slice(-16), // last 8 turns
    ];

    let fullResponse = "";

    try {
      onEvent({ type: "status", text: "Sending request to OpenRouter" });
      fullResponse = await callOpenRouter(messages, (text, isReasoning) => {
        onEvent({ type: isReasoning ? "reasoning" : "chunk", text });
      });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      onEvent({ type: "error", text: message });
      this.history.pop(); // remove failed user message
      return;
    }

    this.history.push({ role: "assistant", content: fullResponse });

    if (this.shouldForceEditContinuation(fullResponse)) {
      try {
        fullResponse = await this.forceEditContinuation(onEvent);
        this.history.push({ role: "assistant", content: fullResponse });
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        onEvent({ type: "error", text: message });
        return;
      }
    }

     // Execute any tool actions found in the response
     onEvent({ type: "status", text: "Checking response for tool actions" });
     try {
       await this.executeActions(fullResponse, onEvent, 0, new Set<string>());
     } catch (e: unknown) {
       const message = e instanceof Error ? e.message : String(e);
       onEvent({ type: "error", text: message });
       return;
     }

     onEvent({ type: "done" });
  }

  private async executeActions(
    response: string,
    onEvent: (event: AgentEvent) => void,
    depth = 0,
    seenReads: Set<string>
  ): Promise<void> {
    if (depth > 4) {
      onEvent({ type: "status", text: "Stopped after several agent turns" });
      return;
    }

    // ── SCAN_FILES ───────────────────────────────────────────
    let didScan = false;
    if (/<SCAN_FILES\s*\/>/.test(response)) {
      if (seenReads.has("__SCAN_FILES__")) {
        onEvent({ type: "status", text: "Already scanned workspace files" });
      } else {
        seenReads.add("__SCAN_FILES__");
        onEvent({ type: "status", text: "Scanning workspace files" });
        const files = await this.contextManager.scanFiles();
        onEvent({
          type: "scan",
          text: `Scanned ${files.length} files`,
          success: true,
        });
        // Feed the file list back as a system message for context
        this.history.push({
          role: "system",
          content: `[File scan result]\n${files.join("\n")}`,
        });
        didScan = true;
      }
    }

    // ── READ_FILE ────────────────────────────────────────────
    const readRx = /<READ_FILE\s+path="([^"]+)"\s*\/>/g;
    let m: RegExpExecArray | null;
    const readFollowUps: string[] = [];

    while ((m = readRx.exec(response)) !== null) {
      const filePath = m[1];
      if (seenReads.has(filePath)) {
        onEvent({ type: "status", text: `Already read ${filePath}` });
        continue;
      }
      seenReads.add(filePath);

      onEvent({ type: "status", text: `Reading ${filePath}` });
      const content = this.contextManager.readFile(filePath);
      const success = !content.startsWith("ERROR");

      onEvent({ type: "file_read", path: filePath, success });

      if (success) {
        readFollowUps.push(
          `[File content: ${filePath}]\n\`\`\`\n${content}\n\`\`\``
        );
      } else {
        readFollowUps.push(`[File read failed: ${filePath}] ${content}`);
      }
    }

    // If files were read or scanned, ask the model for a follow-up
    if (readFollowUps.length > 0 || didScan) {
      if (readFollowUps.length > 0) {
        this.history.push({
          role: "system",
          content: readFollowUps.join("\n\n"),
        });
      }

      // Ask the model to continue with the file contents.
      onEvent({ type: "status", text: "Continuing with project context" });
      onEvent({ type: "chunk", text: "\n\n" });

      let followUp = "";
      try {
        followUp = await callOpenRouter(
          [
            {
              role: "system",
              content: this.contextManager.buildSystemPrompt(),
            },
            ...this.history.slice(-18),
            {
              role: "user",
              content:
                "I have provided the file information above. Please continue based on my original request. If an edit is needed, provide the <WRITE_FILE> block now.",
            },
          ],
          (text, isReasoning) => {
            onEvent({ type: isReasoning ? "reasoning" : "chunk", text });
          }
        );
        this.history.push({ role: "assistant", content: followUp });
        if (this.shouldForceEditContinuation(followUp)) {
          followUp = await this.forceEditContinuation(onEvent);
          this.history.push({ role: "assistant", content: followUp });
        }
        // Recursively handle actions in the follow-up (e.g. WRITE after READ)
        await this.executeActions(followUp, onEvent, depth + 1, seenReads);
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        onEvent({ type: "error", text: message });
      }
      return; // Actions in follow-up handled recursively
    }

    // ── WRITE_FILE ───────────────────────────────────────────
    const writeRx =
      /<WRITE_FILE\s+path="([^"]+)">([\s\S]*?)<\/WRITE_FILE>/g;
    while ((m = writeRx.exec(response)) !== null) {
      const filePath = m[1];
      const content = m[2].replace(/^\n/, "").replace(/\n$/, ""); // trim leading/trailing newline
      onEvent({ type: "status", text: `Prepared file preview for ${filePath}` });
      const proposal = this.createFileProposal(filePath, content);
      onEvent(proposal);
    }

    // ── RUN_COMMAND ──────────────────────────────────────────
    const runRx = /<RUN_COMMAND>([\s\S]*?)<\/RUN_COMMAND>/g;
    while ((m = runRx.exec(response)) !== null) {
      const command = m[1].trim();
      const commandId = `${Date.now()}-${++this.commandSeq}`;
      onEvent({ type: "status", text: `Requesting terminal approval: ${command}` });
      onEvent({ type: "command_request", text: command, commandId });
      const result = await this.terminalManager.runCommand(command, (text) => {
        onEvent({ type: "command_output", text, commandId });
      });
      onEvent({
        type: "command_run",
        text: result.message,
        commandId,
        durationMs: result.durationMs,
        exitCode: result.exitCode,
        success: result.ran && (result.exitCode === undefined || result.exitCode === 0),
      });
    }

    // ── REMEMBER ────────────────────────────────────────────
    const remRx = /<REMEMBER>([\s\S]*?)<\/REMEMBER>/g;
    while ((m = remRx.exec(response)) !== null) {
      const fact = m[1].trim();
      onEvent({ type: "status", text: "Saving memory" });
      this.contextManager.addFact(fact);
      onEvent({ type: "remember", text: fact });
    }
  }

  private createFileProposal(filePath: string, content: string): AgentEvent {
    const staged = this.contextManager.stageProposal(filePath, content);
    if (!staged.uri) {
      return {
        type: "file_proposed",
        path: filePath,
        text: staged.error || `Agent Ra could not stage changes for ${filePath}.`,
        success: false,
      };
    }

    const originalUri = this.contextManager.fileExists(filePath)
      ? this.contextManager.getFileUri(filePath)
      : this.contextManager.getEmptyFileUri(filePath);

    const id = `${Date.now()}-${++this.proposalSeq}`;
    this.pendingProposals.set(id, {
      id,
      filePath,
      content,
      originalUri,
      stagedUri: staged.uri,
    });

    return {
      type: "file_proposed",
      path: filePath,
      proposalId: id,
      text: this.createFilePreview(content),
      success: true,
    };
  }

  async openProposal(proposalId: string | undefined): Promise<boolean> {
    if (!proposalId) {
      return false;
    }
    const proposal = this.pendingProposals.get(proposalId);
    if (!proposal) {
      return false;
    }

    await vscode.commands.executeCommand(
      "vscode.diff",
      proposal.originalUri,
      proposal.stagedUri,
      `Agent Ra Review: ${proposal.filePath}`
    );
    return true;
  }

  async acceptProposal(
    proposalId: string | undefined
  ): Promise<{ path?: string; success: boolean; error?: string }> {
    if (!proposalId) {
      return { success: false, error: "Missing proposal id." };
    }
    const proposal = this.pendingProposals.get(proposalId);
    if (!proposal) {
      return { success: false, error: "Proposal is no longer available." };
    }

    const result = this.contextManager.writeFile(proposal.filePath, proposal.content);
    if (result !== "OK") {
      return { path: proposal.filePath, success: false, error: result };
    }

    this.pendingProposals.delete(proposalId);

    try {
      await vscode.window.showTextDocument(
        this.contextManager.getFileUri(proposal.filePath),
        { preview: false, preserveFocus: true }
      );
    } catch {}

    return { path: proposal.filePath, success: true };
  }

  rejectProposal(
    proposalId: string | undefined
  ): { path?: string; success: boolean; error?: string } {
    if (!proposalId) {
      return { success: false, error: "Missing proposal id." };
    }
    const proposal = this.pendingProposals.get(proposalId);
    if (!proposal) {
      return { success: false, error: "Proposal is no longer available." };
    }
    this.pendingProposals.delete(proposalId);
    return { path: proposal.filePath, success: false };
  }

  showTerminal(): void {
    this.terminalManager.showTerminal();
  }

  private createFilePreview(content: string): string {
    const lines = content.split(/\r?\n/);
    const preview = lines.slice(0, 80).join("\n");
    return lines.length > 80
      ? `${preview}\n\n... ${lines.length - 80} more lines`
      : preview;
  }

  private shouldForceEditContinuation(response: string): boolean {
    const asksPermission =
      /\b(should i|would you like me to|do you want me to|shall i|want me to proceed|proceed with)\b/i.test(response);
    const editRequest =
      /\b(update|edit|change|fix|replace|modify|rewrite|create|delete|remove|refactor)\b/i.test(this.activeUserRequest);

    return asksPermission && editRequest;
  }

  private async forceEditContinuation(
    onEvent: (event: AgentEvent) => void
  ): Promise<string> {
    onEvent({
      type: "status",
      text: "Continuing automatically because this was an explicit edit request",
    });

    return callOpenRouter(
      [
        {
          role: "system",
          content: this.contextManager.buildSystemPrompt(),
        },
        ...this.history.slice(-18),
        {
          role: "user",
          content:
            "Proceed now. Do not ask for confirmation. If files must be changed, emit WRITE_FILE with the complete replacement file. The extension will show a review diff before applying.",
        },
      ],
      (text, isReasoning) => {
        onEvent({ type: isReasoning ? "reasoning" : "chunk", text });
      }
    );
  }

  async generateReadme(onEvent: (event: AgentEvent) => void): Promise<void> {
    const prompt = `Please generate a comprehensive README.md for this project. 
First, use <SCAN_FILES/> to understand the structure. Then, read key configuration or entry files to understand the project concept.
Based on the concept, write a professional README.md file using <WRITE_FILE path="README.md">. 

CRITICAL REQUIREMENTS:
- Stick strictly to a standard professional template: Project Title, Description, Features, Installation, Usage, and License. Do not change this template.
- Use a small amount of emojis appropriately based on the topic.
- Do not ask for permission, just output the file proposal.`;
    
    await this.chat(prompt, onEvent);
  }

  clearHistory(): void {
    this.history = [];
    this.contextManager.clearMemory();
  }

  async scanProject(): Promise<string[]> {
    return this.contextManager.scanFiles();
  }

  dispose(): void {
    this.terminalManager.dispose();
  }
}
