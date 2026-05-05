import * as vscode from "vscode";
import { AgentSidebarProvider } from "./ui/AgentSidebar";

export function activate(context: vscode.ExtensionContext) {
  const logChannel = vscode.window.createOutputChannel("Agent Ra");
  logChannel.appendLine("Agent Ra is now active");
  vscode.window.showInformationMessage("Agent Ra is now active");

  // Register the sidebar view provider for the left-side activity bar
  const sidebarProvider = new AgentSidebarProvider(context.extensionUri, logChannel);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      AgentSidebarProvider.viewType,
      sidebarProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );
  context.subscriptions.push(sidebarProvider);

  // Clear memory
  context.subscriptions.push(
    vscode.commands.registerCommand("agentRa.clearMemory", () => {
      AgentSidebarProvider.currentProvider?.clearMemory();
      vscode.window.showInformationMessage("Agent Ra: Project memory cleared.");
    })
  );

  // Scan project files
  context.subscriptions.push(
    vscode.commands.registerCommand("agentRa.scanProject", async () => {
      await AgentSidebarProvider.currentProvider?.scanProject();
      vscode.window.showInformationMessage("Agent Ra: Project scanned.");
    })
  );
}

export function deactivate() {}
