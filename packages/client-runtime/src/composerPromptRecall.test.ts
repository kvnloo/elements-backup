import { ComposerContextId, type OrchestrationMessageContext } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  PLAN_IMPLEMENTATION_PROMPT_PREFIX,
  buildRevertedComposerDraft,
  recallComposerMessage,
  recallableComposerPrompt,
} from "./composerPromptRecall.ts";

describe("composerPromptRecall", () => {
  it("strips Ultrathink prefix, bootstrap prompt, and plan prefix", () => {
    expect(recallableComposerPrompt("Ultrathink:\nFix the bug")).toBe("Fix the bug");
    expect(recallableComposerPrompt(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT)).toBe("");
    expect(recallableComposerPrompt(`${PLAN_IMPLEMENTATION_PROMPT_PREFIX}Step 1`)).toBe("");
  });

  it("preserves extraKeptContextIds alongside thread/environment mentions", () => {
    const fileChip = "[spec.pdf](t3-context://v1/file/ctx-file-1)";
    const droppedChip = "[stale.png](t3-context://v1/image/ctx-drop)";
    const context: OrchestrationMessageContext = {
      version: 1,
      records: [
        {
          version: 1,
          contextId: ComposerContextId.make("ctx-file-1"),
          kind: "file",
          label: "spec.pdf",
          attachmentId: "att-1",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 128,
        },
      ],
    };

    const result = recallComposerMessage(
      { text: `Check ${fileChip} and ${droppedChip}`, context },
      new Map(),
      new Set(["ctx-file-1"]),
    );
    expect(result.prompt).toBe(`Check ${fileChip} and`);
  });

  it("remaps attachment context bindings and cleans Ultrathink prefix", () => {
    const fileChip = "[notes.pdf](t3-context://v1/file/ctx-file-1)";
    const context: OrchestrationMessageContext = {
      version: 1,
      records: [
        {
          version: 1,
          contextId: ComposerContextId.make("ctx-file-1"),
          kind: "file",
          label: "notes.pdf",
          attachmentId: "server-att-1",
          name: "notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 256,
        },
      ],
    };

    const draft = buildRevertedComposerDraft(
      {
        text: `Ultrathink:\nReview ${fileChip}`,
        context,
        attachments: [{ id: "server-att-1" }],
      },
      [
        {
          id: "local-att-1",
          name: "notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 256,
          isMedia: false,
        },
      ],
    );

    expect(draft.text).toBe(`Review ${fileChip}`);
    expect(draft.records).toEqual([
      expect.objectContaining({
        contextId: ComposerContextId.make("ctx-file-1"),
        attachmentId: "local-att-1",
      }),
    ]);
  });

  it("synthesizes an inline file chip for non-media attachments sent without one", () => {
    const draft = buildRevertedComposerDraft(
      {
        text: "Summarize this CSV",
        attachments: [{ id: "server-att-2" }],
      },
      [
        {
          id: "local-att-2",
          name: "report.csv",
          mimeType: "text/csv",
          sizeBytes: 42,
          isMedia: false,
        },
      ],
    );

    expect(draft.text).toContain("Summarize this CSV");
    expect(draft.text).toContain("t3-context://v1/file/");
    expect(draft.records).toEqual([
      expect.objectContaining({
        kind: "file",
        attachmentId: "local-att-2",
        name: "report.csv",
      }),
    ]);
  });
});
