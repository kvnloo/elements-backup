import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const loaded = vi.hoisted(() => [] as string[]);

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  loaded.push("claude-agent-sdk");
  return importOriginal();
});
vi.mock("effect-codex-app-server/client", async (importOriginal) => {
  loaded.push("codex client");
  return importOriginal();
});
vi.mock("effect-codex-app-server/schema", async (importOriginal) => {
  loaded.push("codex schema");
  return importOriginal();
});

it("provider modules leave the Claude SDK and Codex protocol until a provider runs", async () => {
  await import("../orchestration-v2/Adapters/ClaudeAdapterV2.ts");
  await import("../orchestration-v2/Adapters/CodexAdapterV2.ts");
  await import("./ClaudeProvider.ts");
  await import("./ClaudeCodeModelRoutes.ts");
  await import("./CodexProvider.ts");
  assert.deepEqual(loaded, []);

  await import("./CodexProtocol.ts");
  assert.includeMembers(loaded, ["codex client", "codex schema"]);
});
