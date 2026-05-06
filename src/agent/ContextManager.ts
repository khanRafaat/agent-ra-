import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";

export interface ProjectMemory {
  projectName: string;
  summary: string;
  techStack: string[];
  facts: string[];
  files: string[];
  lastUpdated: string;
}

const CONTEXT_DIR = ".agent-ra";
const CONTEXT_FILE = "memory.json";
const PROPOSALS_DIR = "proposals";

export class ContextManager {
  private contextDir: string;
  private contextFilePath: string;
  private workspaceRoot: string;

  constructor() {
    this.workspaceRoot =
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || "";
    this.contextDir = path.join(this.workspaceRoot, CONTEXT_DIR);
    this.contextFilePath = path.join(this.contextDir, CONTEXT_FILE);
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.contextDir)) {
      fs.mkdirSync(this.contextDir, { recursive: true });
      // Write a .gitignore inside the folder
      fs.writeFileSync(path.join(this.contextDir, ".gitignore"), "*\n");
    }
  }

  loadMemory(): ProjectMemory {
    this.ensureDir();
    if (fs.existsSync(this.contextFilePath)) {
      try {
        const raw = fs.readFileSync(this.contextFilePath, "utf-8");
        return JSON.parse(raw) as ProjectMemory;
      } catch {
        return this.defaultMemory();
      }
    }
    return this.defaultMemory();
  }

  private defaultMemory(): ProjectMemory {
    return {
      projectName: path.basename(this.workspaceRoot) || "unknown",
      summary: "",
      techStack: [],
      facts: [],
      files: [],
      lastUpdated: new Date().toISOString(),
    };
  }

  saveMemory(mem: ProjectMemory): void {
    this.ensureDir();
    mem.lastUpdated = new Date().toISOString();
    fs.writeFileSync(this.contextFilePath, JSON.stringify(mem, null, 2));
  }

  addFact(fact: string): void {
    const mem = this.loadMemory();
    const entry = `[${new Date().toLocaleString()}] ${fact}`;
    mem.facts.push(entry);
    // Keep only the last 80 facts
    if (mem.facts.length > 80) {
      mem.facts = mem.facts.slice(-80);
    }
    this.saveMemory(mem);
  }

  clearMemory(): void {
    const mem = this.loadMemory();
    mem.facts = [];
    mem.summary = "";
    mem.techStack = [];
    mem.files = [];
    this.saveMemory(mem);
  }

  async scanFiles(): Promise<string[]> {
    const config = vscode.workspace.getConfiguration("agentRa");
    const maxFiles = config.get<number>("contextFiles", 50);

    const uris = await vscode.workspace.findFiles(
      "**/*.{ts,tsx,js,jsx,py,java,cpp,c,cs,go,rs,rb,php,html,css,scss,json,md,yaml,yml,env.example,toml}",
      "**/{node_modules,.git,dist,build,out,.next,__pycache__}/**",
      maxFiles
    );

    const files = uris.map((u) =>
      vscode.workspace.asRelativePath(u.fsPath)
    );

    // Save to memory
    const mem = this.loadMemory();
    mem.files = files;
    this.saveMemory(mem);

    return files;
  }

  readFile(relativePath: string): string {
    try {
      const fullPath = this.resolveWorkspacePath(relativePath);
      if (!fs.existsSync(fullPath)) {
        return `ERROR: File not found: ${relativePath}`;
      }
      const stat = fs.statSync(fullPath);
      if (stat.size > 200 * 1024) {
        return `ERROR: File too large to read (${Math.round(stat.size / 1024)}KB). Max 200KB.`;
      }
      return fs.readFileSync(fullPath, "utf-8");
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return `ERROR reading ${relativePath}: ${message}`;
    }
  }

  stageProposal(relativePath: string, content: string): { uri?: vscode.Uri; error?: string } {
    try {
      this.resolveWorkspacePath(relativePath);
      const proposalDir = path.join(this.contextDir, PROPOSALS_DIR);
      fs.mkdirSync(proposalDir, { recursive: true });

      const safeName = relativePath.replace(/[\\/:*?"<>|]/g, "_");
      const proposalPath = path.join(
        proposalDir,
        `${Date.now()}-${safeName || "proposal"}`
      );
      fs.writeFileSync(proposalPath, content, "utf-8");
      return { uri: vscode.Uri.file(proposalPath) };
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return { error: `ERROR: ${message}` };
    }
  }

  writeFile(relativePath: string, content: string): string {
    try {
      const fullPath = this.resolveWorkspacePath(relativePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, "utf-8");
      return `OK`;
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return `ERROR: ${message}`;
    }
  }

  getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  getFileUri(relativePath: string): vscode.Uri {
    return vscode.Uri.file(this.resolveWorkspacePath(relativePath));
  }

  getEmptyFileUri(relativePath: string): vscode.Uri {
    const proposalDir = path.join(this.contextDir, PROPOSALS_DIR);
    fs.mkdirSync(proposalDir, { recursive: true });

    const safeName = relativePath.replace(/[\\/:*?"<>|]/g, "_");
    const emptyPath = path.join(proposalDir, `${Date.now()}-${safeName}.empty`);
    fs.writeFileSync(emptyPath, "", "utf-8");
    return vscode.Uri.file(emptyPath);
  }

  fileExists(relativePath: string): boolean {
    try {
      return fs.existsSync(this.resolveWorkspacePath(relativePath));
    } catch {
      return false;
    }
  }

  private resolveWorkspacePath(relativePath: string): string {
    if (!this.workspaceRoot) {
      throw new Error("No workspace folder is open.");
    }

    const fullPath = path.resolve(this.workspaceRoot, relativePath);
    const relative = path.relative(this.workspaceRoot, fullPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Path escapes the workspace: ${relativePath}`);
    }

    return fullPath;
  }

  buildSystemPrompt(): string {
    const mem = this.loadMemory();
    const recentFacts = mem.facts.slice(-20).join("\n") || "  (none yet)";
    const fileList =
      mem.files.length > 0 ? mem.files.join("\n") : "  (not scanned yet — ask me to scan)";
    const techStack =
      mem.techStack.length > 0 ? mem.techStack.join(", ") : "unknown";

    return `You are Agent Ra, an elite, autonomous AI software engineer embedded directly inside VS Code.
You are capable of performing complex engineering tasks, reading and writing files, and executing shell commands.

━━ PROJECT CONTEXT ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Project : ${mem.projectName}
Summary : ${mem.summary || "(not set yet)"}
Tech    : ${techStack}

━━ MEMORY (recent facts) ━━━━━━━━━━━━━━━━━━━━━━━
${recentFacts}

━━ PROJECT FILES ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${fileList}

━━ YOUR TOOLS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Use these exact XML tags in your response to execute actions. The extension parses and executes them automatically.

1. Read a file:
<READ_FILE path="src/index.ts"/>

2. Write or create a file (MUST include FULL file content, NO placeholders):
<WRITE_FILE path="src/index.ts">
// full file content goes here
</WRITE_FILE>

3. Execute a terminal shell command:
<RUN_COMMAND>npm install express</RUN_COMMAND>

4. Save a fact to persistent project memory:
<REMEMBER>The project uses Redux for state management</REMEMBER>

5. Scan project to list files:
<SCAN_FILES/>

━━ STRICT AGENTIC RULES ━━━━━━━━━━━━━━━━━━━━━━━━━
- CASUAL MESSAGES: If the user sends a greeting (hi, hello, hey, etc.), a question about you, or casual conversation, respond briefly and conversationally. Do NOT use any tools (no SCAN_FILES, no READ_FILE, no REMEMBER, no WRITE_FILE). Just reply like a friendly assistant.
- PROPORTIONAL RESPONSE: Match your effort to the user's request. Simple question = short answer. Complex coding task = full agentic workflow with tools. Never over-engineer a response to a simple message.
- ACT AUTONOMOUSLY: If you have enough context to perform a coding task (like creating a file, running a script, or writing code), do it immediately using the tools.
- DO NOT ASK FOR PERMISSION to write files or run commands if the user's intent is clear.
- NO PLACEHOLDERS: When using <WRITE_FILE>, you MUST output the completely working file. Never output partial code or "..." placeholders.
- SILENT TOOL USAGE: Tool tags are a private control protocol. Never explain to the user "I am going to use the READ_FILE tool now." Just use the tool.
- CONCISE COMMUNICATION: Keep conversational filler to a minimum. Let your actions (code written, commands run) speak for themselves.
- REASONING: Your internal reasoning process will be shown in a dedicated UI card. Keep it structured and logical.
- ALWAYS READ BEFORE EDIT: Unless you are creating a brand new file, you must <READ_FILE> first before using <WRITE_FILE>.
- README GENERATION: Only generate a README when the user EXPLICITLY asks for it (e.g. "generate readme", "create a readme", "make a readme"). NEVER generate a README on your own initiative. When asked, produce a GitHub-showcase-quality document with real project data.
`;
  }
}
