import * as vscode from "vscode";
import { spawn } from "child_process";

export interface CommandResult {
  ran: boolean;
  message: string;
  exitCode?: number | null;
  durationMs?: number;
}

export class TerminalManager {
  private terminal: vscode.Terminal | undefined;

  async runCommand(
    command: string,
    onOutput?: (text: string) => void
  ): Promise<CommandResult> {
    const config = vscode.workspace.getConfiguration("agentRa");
    const alwaysAllow = config.get<boolean>("allowTerminal", false);

    if (!alwaysAllow) {
      const choice = await vscode.window.showWarningMessage(
        `Agent Ra wants to run a terminal command:`,
        { detail: `"${command}"`, modal: true },
        "Run Once",
        "Always Allow",
        "Skip"
      );

      if (!choice || choice === "Skip") {
        return { ran: false, message: "User skipped command.", durationMs: 0 };
      }

      if (choice === "Always Allow") {
        await config.update(
          "allowTerminal",
          true,
          vscode.ConfigurationTarget.Workspace
        );
      }
    } else {
      // Even with always-allow, show a non-modal notification
      const choice = await vscode.window.showInformationMessage(
        `Agent Ra: Run command? → ${command}`,
        "Run",
        "Skip"
      );
      if (choice !== "Run") {
        return { ran: false, message: "User skipped command.", durationMs: 0 };
      }
    }

    return this.runCapturedCommand(command, onOutput);
  }

  private runCapturedCommand(
    command: string,
    onOutput?: (text: string) => void
  ): Promise<CommandResult> {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const started = Date.now();

    return new Promise((resolve) => {
      const child = spawn(command, {
        cwd: workspaceRoot,
        shell: true,
        windowsHide: true,
        env: process.env,
      });

      child.stdout.on("data", (chunk: Buffer) => {
        onOutput?.(chunk.toString("utf-8"));
      });

      child.stderr.on("data", (chunk: Buffer) => {
        onOutput?.(chunk.toString("utf-8"));
      });

      child.on("error", (error: Error) => {
        resolve({
          ran: false,
          message: error.message,
          durationMs: Date.now() - started,
        });
      });

      child.on("close", (code) => {
        resolve({
          ran: true,
          message: code === 0 ? "Command completed." : `Command exited with code ${code}.`,
          exitCode: code,
          durationMs: Date.now() - started,
        });
      });
    });
  }

  private ensureTerminal(): void {
    // Reuse existing terminal or create new one
    if (!this.terminal || this.terminal.exitStatus !== undefined) {
      this.terminal = vscode.window.createTerminal({
        name: "Agent Ra",
        iconPath: new vscode.ThemeIcon("robot"),
      });
    }
  }

  showTerminal(): void {
    this.ensureTerminal();
    this.terminal!.show(false);
  }

  dispose(): void {
    this.terminal?.dispose();
  }
}
