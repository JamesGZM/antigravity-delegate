import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

export interface ToolBridgeCallbacks {
  onToolInput?: (args: Record<string, unknown> | undefined) => void;
  onToolResult?: (
    structuredContent: Record<string, unknown> | undefined,
    isError?: boolean,
    errorText?: string,
  ) => void;
  onToolCancelled?: (reason?: string) => void;
  onHostContext?: (ctx: McpUiHostContext) => void;
}

export class DelegateHostBridge {
  readonly app: App;
  private connected = false;

  constructor(callbacks: ToolBridgeCallbacks) {
    this.app = new App(
      { name: "antigravity-delegate-ui", version: "0.1.0" },
      {},
      { autoResize: true },
    );

    // Register all handlers before connect() so no initial notification is dropped.
    this.app.ontoolinput = (params) => {
      callbacks.onToolInput?.(params.arguments as Record<string, unknown> | undefined);
    };
    this.app.ontoolresult = (params) => {
      const errorText = params.isError
        ? params.content
            ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("\n") || "Tool execution failed"
        : undefined;
      callbacks.onToolResult?.(
        params.structuredContent as Record<string, unknown> | undefined,
        params.isError,
        errorText,
      );
    };
    this.app.ontoolcancelled = (params) => {
      callbacks.onToolCancelled?.(params.reason);
    };
    this.app.onhostcontextchanged = (ctx) => {
      this.applyTheme(ctx);
      callbacks.onHostContext?.(ctx);
    };
  }

  private applyTheme(ctx: McpUiHostContext | undefined): void {
    if (!ctx) return;
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
  }

  async connect(): Promise<{
    capabilities: McpUiHostCapabilities | undefined;
    context: McpUiHostContext | undefined;
  }> {
    if (!this.connected) {
      await this.app.connect();
      this.connected = true;
    }
    const ctx = this.app.getHostContext();
    this.applyTheme(ctx);
    return {
      capabilities: this.app.getHostCapabilities(),
      context: ctx,
    };
  }

  getHostCapabilities(): McpUiHostCapabilities | undefined {
    return this.app.getHostCapabilities();
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await this.app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const msg =
        res.content
          ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("\n") || `Tool ${name} failed`;
      throw new Error(msg);
    }
    return (res.structuredContent ?? {}) as T;
  }

  async openFileInSidePane(absolutePath: string): Promise<boolean> {
    const normalized = absolutePath.startsWith("/") ? absolutePath : `/${absolutePath}`;
    const encodedPath = normalized
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const uri = `file://${encodedPath}`;
    try {
      const result = await this.app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        } as unknown as Parameters<App["request"]>[0],
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      return !result.isError;
    } catch {
      return false;
    }
  }

  /** Must only be called in response to an explicit user click. */
  async sendToChat(text: string): Promise<boolean> {
    const caps = this.app.getHostCapabilities();
    if (!caps?.message) return false;
    await this.app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    return true;
  }

  /** Must only be called in response to an explicit user click. */
  async attachContext(text: string): Promise<boolean> {
    const caps = this.app.getHostCapabilities();
    if (!caps?.updateModelContext) return false;
    await this.app.updateModelContext({
      content: [{ type: "text", text }],
    });
    return true;
  }
}
