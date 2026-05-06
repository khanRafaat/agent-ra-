import * as vscode from "vscode";
import { execSync } from "child_process";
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
      onEvent({ type: "status", text: "Sending request" });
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
        { preview: false, preserveFocus: false }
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
    // Always start fresh — never generate from stale memory
    this.history = [];
    onEvent({ type: "status", text: "Scanning project for latest changes…" });
    const files = await this.contextManager.scanFiles();
    onEvent({ type: "scan", text: `Found ${files.length} files`, success: true });

    // ── Gather real project context programmatically ─────────
    onEvent({ type: "status", text: "Analyzing project…" });

    // 1. Git remote URL (silent, no permission popup)
    let gitRemote = "(no git remote found)";
    try {
      const output = execSync("git remote -v", {
        cwd: this.contextManager.getWorkspaceRoot(),
        encoding: "utf-8",
        timeout: 5000,
        windowsHide: true,
      });
      gitRemote = output.trim() || "(no git remote found)";
    } catch {
      gitRemote = "(no git remote configured)";
    }

    // 2. Read config files (package.json, composer.json, .env.example, etc.)
    const configCandidates = [
      "package.json",
      "composer.json",
      ".env.example",
      ".env",
      "vite.config.js",
      "vite.config.ts",
      "tsconfig.json",
      "webpack.config.js",
      "artisan",
      "requirements.txt",
      "Pipfile",
      "Cargo.toml",
      "go.mod",
      "pom.xml",
      "build.gradle",
      "Gemfile",
    ];
    const configContents: string[] = [];
    for (const cfg of configCandidates) {
      if (files.some((f) => f === cfg || f.endsWith(`/${cfg}`))) {
        const content = this.contextManager.readFile(cfg);
        if (!content.startsWith("ERROR")) {
          configContents.push(`── ${cfg} ──\n${content}`);
          onEvent({ type: "file_read", path: cfg, success: true });
        }
      }
    }

    // 3. Deep project analysis — two-tier approach
    //    Tier 1: Full read of high-priority files (controllers, routes, models, services)
    //    Tier 2: Signature extraction from ALL remaining source files
    const sourcePatterns = [/\.(ts|js|tsx|jsx|php|py|go|rs|java|rb|vue|svelte)$/i];
    const importantKeywords = [
      "controller",
      "route",
      "model",
      "service",
      "middleware",
      "app",
      "main",
      "index",
      "server",
      "api",
      "handler",
      "provider",
      "factory",
      "config",
      "migration",
      "seeder",
      "helper",
      "util",
    ];
    const sourceFiles = files.filter((f) =>
      sourcePatterns.some((p) => p.test(f))
    );
    // Prioritize files with important keywords in name
    const prioritized = [...sourceFiles].sort((a, b) => {
      const aScore = importantKeywords.filter((kw) =>
        a.toLowerCase().includes(kw)
      ).length;
      const bScore = importantKeywords.filter((kw) =>
        b.toLowerCase().includes(kw)
      ).length;
      return bScore - aScore;
    });

    // Tier 1: Full content of top 8 most important files
    const fullReadFiles = prioritized.slice(0, 8);
    const sourceContents: string[] = [];
    for (const srcFile of fullReadFiles) {
      const content = this.contextManager.readFile(srcFile);
      if (!content.startsWith("ERROR") && content.length < 100_000) {
        const lines = content.split(/\r?\n/);
        const truncated =
          lines.length > 200
            ? lines.slice(0, 200).join("\n") +
              `\n\n... (${lines.length - 200} more lines)`
            : content;
        sourceContents.push(`── ${srcFile} (FULL) ──\n${truncated}`);
        onEvent({ type: "file_read", path: srcFile, success: true });
      }
    }

    // Tier 2: Extract signatures/structure from ALL remaining source files
    const remainingFiles = prioritized.slice(8);
    const signatureSummaries: string[] = [];
    for (const srcFile of remainingFiles) {
      const content = this.contextManager.readFile(srcFile);
      if (!content.startsWith("ERROR") && content.length < 100_000) {
        const signatures = this.extractSignatures(content);
        if (signatures.length > 0) {
          signatureSummaries.push(
            `── ${srcFile} ──\n${signatures.join("\n")}`
          );
        }
        onEvent({ type: "file_read", path: srcFile, success: true });
      }
    }

    // 4. Build the file tree string
    const fileTree = files.join("\n");

    // ── Build the prompt with real data injected ─────────────
    const prompt = `Generate a stunning, GitHub-showcase-quality README.md for this project.
All the project data you need has been gathered and provided below. Use ONLY this data — do NOT hallucinate or assume any technologies, features, or dependencies that are not shown.

══════════════════════════════════════════════════
  ACTUAL PROJECT DATA (use this, nothing else)
══════════════════════════════════════════════════

GIT REMOTE:
${gitRemote}

PROJECT FILES:
${fileTree}

CONFIG FILES:
${configContents.length > 0 ? configContents.join("\n\n") : "(no config files found)"}

KEY SOURCE FILES (full content of most important files):
${sourceContents.length > 0 ? sourceContents.join("\n\n") : "(no source files read)"}

CODE STRUCTURE OF ALL OTHER FILES (class/function/route signatures):
${signatureSummaries.length > 0 ? signatureSummaries.join("\n\n") : "(no additional files)"}

══════════════════════════════════════════════════
  README DESIGN SYSTEM — Follow Precisely
══════════════════════════════════════════════════

Write the README using <WRITE_FILE path="README.md"> with these sections. Add --- (horizontal rule) between every major section for visual separation.

SECTION 1: HEADER BLOCK
- Use an HTML-centered block:
  <div align="center">
    <h1>🔥 Project Name</h1>
    <p><em>A compelling one-line tagline based on what the project actually does</em></p>
    <p>
      badge images here
    </p>
  </div>
  ---
- Badge rules:
  • Show 4-5 badges MAX for the MAIN technologies only (e.g. the framework, language, main build tool)
  • License badge: always include
  • Version badge: SKIP if version is "0.0.0" or "1.0.0" with no real releases
  • Tech badges: use shields.io with logo parameter, e.g.:
    ![Vue](https://img.shields.io/badge/Vue-3.5-4FC08D?logo=vue.js&logoColor=white)
  • Do NOT create a badge for every single dependency

SECTION 2: OVERVIEW
- ## 📖 Overview
- 2-4 compelling sentences about what the project does and who it's for.
- Base ONLY on actual source code provided above.

SECTION 3: QUICK START
- ## ⚡ Quick Start
- A single fenced code block showing the fastest way to get running (3-4 commands max):
  \`\`\`bash
  git clone <ACTUAL_URL>
  cd project-name
  npm install
  npm run dev
  \`\`\`
- This section is for people who just want to run it NOW.

SECTION 4: KEY FEATURES
- ## ✨ Key Features
- Use emoji bullets with bold title and a dash-separated description:
  - 🚀 **Feature Name** — Brief description of what it does
- List 4-8 features MAX. Only features verifiable from source code.
- Group related features if there are many.

SECTION 5: TECH STACK
- ## 🛠️ Tech Stack
- Split into TWO tables: "Core" and "Development" (dev dependencies)
- **Core** table (max 8-10 rows) — only production dependencies:
  | Technology | Version | Purpose |
  |:-----------|:--------|:--------|
- **Development** table (max 5 rows) — linters, formatters, type checkers:
  | Tool | Version | Purpose |
  |:-----|:--------|:--------|
- Extract versions ONLY from the config files. Clean version strings (remove ^ ~ >= etc. for display).
- Do NOT list every sub-dependency. Focus on what a developer needs to know.

SECTION 6: PROJECT STRUCTURE
- ## 📁 Project Structure
- Fenced \`\`\`text code block with tree diagram.
- ONLY show directories and key files (max 20-25 lines).
- Add inline # comments for non-obvious items.
- Collapse vendor/node_modules/build output directories.

SECTION 7: ARCHITECTURE
- ## 🏗️ Architecture
- Start with a TEXT-BASED flow diagram showing how modules connect. Use a fenced code block:
  \`\`\`
  ┌─────────┐    ┌───────────┐    ┌──────────┐
  │  Client  │───▶│  Router   │───▶│  Views   │
  └─────────┘    └───────────┘    └──────────┘
                                       │
                                  ┌────▼────┐
                                  │ Services │
                                  └─────────┘
  \`\`\`
- Then for each major module, use H3 with blockquote:
  ### 🔄 Module Name
  > One-line summary
  - **Key Files**: \`file1\`, \`file2\`
  - **Responsibilities**: What it handles
  - **Connects to**: Which modules it talks to

SECTION 8: GETTING STARTED (detailed version)
- ## 🚀 Getting Started
- ### Prerequisites
  Bullet list with minimum versions from config files
- ### Installation
  Numbered steps with fenced bash code blocks. Use ACTUAL git clone URL.
- ### Running Locally
  Table of available npm/composer scripts:
  | Command | Description |
  |:--------|:------------|
  | \`npm run dev\` | Start development server |
  | \`npm run build\` | Create production build |

SECTION 9: CONFIGURATION
- ## ⚙️ Configuration
- If .env.example exists: show a table of ALL variables found:
  | Variable | Description | Required |
  |:---------|:------------|:--------:|
  | DB_HOST  | Database host | ✅ |
- If no .env: explain where config lives (e.g. "Configuration is in \`src/config.ts\`").

SECTION 10: API / USAGE
- ## 📡 API Reference (or ## 💻 Usage — pick whichever fits)
- For APIs: use colored method badges before each endpoint:
  \`\`\`
  ![GET](https://img.shields.io/badge/GET-brightgreen) \`/api/users\` — List all users
  ![POST](https://img.shields.io/badge/POST-blue) \`/api/users\` — Create a user
  ![PUT](https://img.shields.io/badge/PUT-orange) \`/api/users/:id\` — Update a user
  ![DELETE](https://img.shields.io/badge/DELETE-red) \`/api/users/:id\` — Delete a user
  \`\`\`
- For libraries/CLI tools: show import and usage examples in fenced code blocks.
- Only show endpoints you can VERIFY from the source code.

SECTION 11: CONTRIBUTING
- ## 🤝 Contributing
- Start with: "Contributions are welcome! Here's how to get started:"
- Numbered steps: Fork → Branch → Code → Commit → Push → PR
- Include branch naming convention: \`feature/\`, \`fix/\`, \`docs/\`

SECTION 12: LICENSE
- ## 📄 License
- One line stating the license. Link to LICENSE file if it exists.

══════════════════════════════════════════════════
  MANDATORY RULES
══════════════════════════════════════════════════
1. Use ONLY data from the ACTUAL PROJECT DATA section — NEVER hallucinate technologies, versions, or features
2. Tech stack table MUST match actual dependencies — separate core from dev dependencies
3. Do NOT dump every single package into the tech stack — curate the most important ones
4. Use the ACTUAL git remote URL — never use placeholder URLs
5. Every section heading must have exactly ONE emoji
6. Add --- horizontal rules between major sections
7. Keep text concise — no filler paragraphs
8. API endpoints must use shields.io method badges (GET=brightgreen, POST=blue, PUT=orange, DELETE=red)
9. The README must look premium when rendered on GitHub — like a top trending repo

CRITICAL: You MUST wrap your entire README output inside <WRITE_FILE path="README.md">...</WRITE_FILE> tags. Do NOT output raw markdown without the tags. Do NOT ask for permission. Just generate the file.`;

    await this.chat(prompt, onEvent);

    // Auto-accept any pending README proposal
    for (const [id, proposal] of this.pendingProposals) {
      if (proposal.filePath === "README.md") {
        const result = await this.acceptProposal(id);
        if (result.success) {
          onEvent({ type: "status", text: "README.md saved and opened" });
        }
        return;
      }
    }

    // Fallback: if model output markdown text without WRITE_FILE tags,
    // extract it from the last assistant message and write directly
    const lastAssistant = [...this.history].reverse().find(m => m.role === "assistant");
    if (lastAssistant?.content) {
      const content = lastAssistant.content.trim();
      // Check if it looks like markdown content (has headings)
      if (content.includes("# ") && content.length > 200) {
        onEvent({ type: "status", text: "Writing README.md from response" });
        await this.directWriteFile("README.md", content, onEvent);
      }
    }
  }

  /**
   * Extract structural signatures from source code (works across PHP, JS/TS, Python, Go, Java, Ruby).
   * Pulls class/function/method declarations, route definitions, imports, exports, and decorators.
   */
  private extractSignatures(content: string): string[] {
    const lines = content.split(/\r?\n/);
    const signatures: string[] = [];
    const seen = new Set<string>();

    const signaturePatterns = [
      // PHP
      /^\s*(namespace\s+.+)/,
      /^\s*(use\s+[A-Z].+)/,
      /^\s*(class\s+\w+.*)/,
      /^\s*(interface\s+\w+.*)/,
      /^\s*(trait\s+\w+.*)/,
      /^\s*(public|protected|private)?\s*(static\s+)?function\s+\w+\s*\(/,
      /^\s*Route::(get|post|put|patch|delete|resource|apiResource)\s*\(/,
      // JS/TS
      /^\s*(export\s+)?(default\s+)?(class|interface|type|enum)\s+\w+/,
      /^\s*(export\s+)?(async\s+)?function\s+\w+/,
      /^\s*(export\s+)?(const|let)\s+\w+\s*=\s*(async\s+)?\(/,
      /^\s*(import\s+.+from\s+.+)/,
      /^\s*(export\s+default\s+)/,
      /^\s*(app|router)\.(get|post|put|patch|delete|use)\s*\(/,
      // Python
      /^\s*(class\s+\w+.*:)/,
      /^\s*(def\s+\w+\s*\(.*\).*:)/,
      /^\s*(from\s+.+import\s+.+)/,
      /^\s*@(app|router)\.(route|get|post|put|delete)\s*\(/,
      // Go
      /^\s*(func\s+(\(\w+\s+\*?\w+\)\s+)?\w+\s*\()/,
      /^\s*(type\s+\w+\s+(struct|interface)\s*\{)/,
      // Java
      /^\s*(public|private|protected)\s+(static\s+)?(class|interface|enum)\s+\w+/,
      /^\s*(public|private|protected)\s+(static\s+)?[\w<>\[\]]+\s+\w+\s*\(/,
      /^\s*@(Controller|Service|Repository|Component|RestController|RequestMapping|GetMapping|PostMapping)/,
      // Ruby
      /^\s*(class\s+\w+(\s*<\s*\w+)?)/,
      /^\s*(module\s+\w+)/,
      /^\s*(def\s+\w+)/,
    ];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) {
        continue;
      }
      for (const pattern of signaturePatterns) {
        if (pattern.test(line)) {
          // Normalize whitespace and cap line length
          const clean = trimmed.slice(0, 120);
          if (!seen.has(clean)) {
            seen.add(clean);
            signatures.push(clean);
          }
          break;
        }
      }
    }

    return signatures;
  }

  private async directWriteFile(filePath: string, content: string, onEvent: (event: AgentEvent) => void): Promise<void> {
    const result = this.contextManager.writeFile(filePath, content);
    if (result === "OK") {
      onEvent({ type: "file_write", path: filePath, success: true, text: `Created ${filePath}` });
      try {
        await vscode.window.showTextDocument(
          this.contextManager.getFileUri(filePath),
          { preview: false, preserveFocus: false }
        );
      } catch {}
    } else {
      onEvent({ type: "error", text: `Failed to write ${filePath}: ${result}` });
    }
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
