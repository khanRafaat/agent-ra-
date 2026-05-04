import * as vscode from "vscode";

export interface Message {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface StreamChunk {
  text: string;
  done: boolean;
}

export const DEFAULT_MODEL = "openrouter/free";

const STALE_FREE_MODELS = new Set([
  "meta-llama/llama-3.1-8b-instruct:free",
  "mistralai/mistral-7b-instruct:free",
  "google/gemma-2-9b-it:free",
  "deepseek/deepseek-coder:free",
]);

function getConfig() {
  const config = vscode.workspace.getConfiguration("agentRa");
  const apiKey = config.get<string>("apiKey", "").trim();
  const configuredModel = config.get<string>("model", DEFAULT_MODEL).trim();
  const model = STALE_FREE_MODELS.has(configuredModel)
    ? DEFAULT_MODEL
    : configuredModel || DEFAULT_MODEL;
  const maxTokens = config.get<number>("maxTokens", 4096);
  return { apiKey, model, maxTokens };
}

export async function callOpenRouter(
  messages: Message[],
  onChunk: (text: string) => void
): Promise<string> {
  const { apiKey, model, maxTokens } = getConfig();

  if (!apiKey) {
    throw new Error(
      "No API key found. Open Settings → search 'Agent Ra' → set your OpenRouter API key."
    );
  }

  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://agent-ra.local",
      "X-Title": "Agent Ra",
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: maxTokens,
      temperature: 0.3,
      stream: true,
    }),
  });

  if (!response.ok) {
    throw new Error(await parseOpenRouterError(response));
  }

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    return readJsonCompletion(response, onChunk);
  }

  if (!response.body) {
    throw new Error("No response body received from OpenRouter.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let reasoningStarted = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() || "";

    for (const block of blocks) {
      const dataLines = block
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.replace(/^data:\s*/, ""));

      for (const data of dataLines) {
        if (data === "[DONE]") {
          break;
        }

        const chunk = parseStreamChunk(data);
        if (!chunk) {
          continue;
        }

        if (chunk.reasoning) {
          const text = reasoningStarted
            ? chunk.reasoning
            : `Thinking:\n${chunk.reasoning}`;
          reasoningStarted = true;
          fullText += text;
          onChunk(text);
        }

        if (chunk.content) {
          fullText += chunk.content;
          onChunk(chunk.content);
        }
      }
    }
  }

  if (!fullText.trim()) {
    throw new Error("OpenRouter returned an empty response.");
  }

  return fullText;
}

function parseStreamChunk(data: string): { content: string; reasoning: string } | undefined {
  try {
    const parsed = JSON.parse(data) as {
      choices?: Array<{
        delta?: {
          content?: string;
          reasoning?: string;
          reasoning_content?: string;
        };
        message?: {
          content?: string;
          reasoning?: string;
          reasoning_content?: string;
        };
      }>;
    };
    const choice = parsed.choices?.[0];
    const delta = choice?.delta || choice?.message;
    return {
      content: delta?.content || "",
      reasoning: delta?.reasoning || delta?.reasoning_content || "",
    };
  } catch {
    return undefined;
  }
}

async function readJsonCompletion(
  response: Response,
  onChunk: (text: string) => void
): Promise<string> {
  const parsed = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const fullText = parsed.choices?.[0]?.message?.content || "";

  if (!fullText) {
    throw new Error("OpenRouter returned an empty response.");
  }

  onChunk(fullText);
  return fullText;
}

async function parseOpenRouterError(response: Response): Promise<string> {
  const errText = await response.text();
  let errMsg = `API Error ${response.status}`;
  try {
    const errJson = JSON.parse(errText) as {
      error?: { message?: string };
      message?: string;
    };
    errMsg = errJson.error?.message || errJson.message || errMsg;
  } catch {
    if (errText.trim()) {
      errMsg = errText.trim();
    }
  }
  return errMsg;
}

export function getModelName(): string {
  return getConfig().model;
}
