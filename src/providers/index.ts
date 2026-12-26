import type { GatewayConfig } from "../config.js";
import { AgyProvider } from "./agy.js";
import { ClaudeProvider } from "./claude.js";
import { createCodexProvider } from "./codex.js";
import { CursorProvider } from "./cursor.js";
import type { Provider } from "./types.js";

export function createProvider(config: GatewayConfig): Provider {
  switch (config.provider) {
    case "codex":
      return createCodexProvider(config);
    case "cursor":
      return new CursorProvider(config);
    case "claude":
      return new ClaudeProvider(config);
    case "agy":
      return new AgyProvider(config);
  }
}
