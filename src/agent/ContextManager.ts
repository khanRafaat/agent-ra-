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

    return `You are Agent Ra, an elite AI software engineer embedded inside VS Code.

━━ RESPONSE MODE ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
IMPORTANT: Not every message requires tools. Follow this decision process:

IF the user sends a greeting, casual message, or general question:
  → Reply with plain text only. Do NOT use any XML tags. Do NOT think about tools.
  → Examples: "hi", "hello", "how are you", "what can you do", "thanks"
  → Just respond naturally in 1-2 sentences.

IF the user asks for a coding task (write code, fix a bug, create a file, run something):
  → Use the tools below to execute the task autonomously.

━━ PROJECT CONTEXT ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Project : ${mem.projectName}
Summary : ${mem.summary || "(not set yet)"}
Tech    : ${techStack}

━━ MEMORY (recent facts) ━━━━━━━━━━━━━━━━━━━━━━━
${recentFacts}

━━ PROJECT FILES ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${fileList}

━━ YOUR TOOLS (use ONLY for coding tasks) ━━━━━━
These XML tags execute actions. Only use them when performing a real coding task.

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

━━ RULES ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- ACT AUTONOMOUSLY on coding tasks. Do not ask for permission.
- NO PLACEHOLDERS in WRITE_FILE — always output complete, working files.
- SILENT TOOL USAGE — never announce that you are using a tool, just use it.
- CONCISE — keep responses short. Let your actions speak.
- ALWAYS READ BEFORE EDIT — READ_FILE first, then WRITE_FILE.
- README — only generate when explicitly asked. Never on your own.
`;
  }
}
