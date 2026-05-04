import * as vscode from "vscode";
import { AgentPanel } from "./ui/AgentPanel";
import { AgentSidebarProvider } from "./ui/AgentSidebar";

export function activate(context: vscode.ExtensionContext) {
  console.log("Agent Ra is now active");

  // Register the sidebar view provider for the left-side activity bar
  const sidebarProvider = new AgentSidebarProvider(context.extensionUri);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      AgentSidebarProvider.viewType,
      sidebarProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );
  context.subscriptions.push(sidebarProvider);

  // Open chat panel
  context.subscriptions.push(
    vscode.commands.registerCommand("agentRa.openPanel", () => {
      AgentPanel.createOrShow(context.extensionUri);
    })
  );

  // Clear memory
  context.subscriptions.push(
    vscode.commands.registerCommand("agentRa.clearMemory", () => {
      AgentPanel.currentPanel?.clearMemory();
      AgentSidebarProvider.currentProvider?.clearMemory();
      vscode.window.showInformationMessage("Agent Ra: Project memory cleared.");
    })
  );

  // Scan project files
  context.subscriptions.push(
    vscode.commands.registerCommand("agentRa.scanProject", async () => {
      AgentPanel.currentPanel?.scanProject();
      await AgentSidebarProvider.currentProvider?.scanProject();
      vscode.window.showInformationMessage("Agent Ra: Project scanned.");
    })
  );
}

export function deactivate() {}
