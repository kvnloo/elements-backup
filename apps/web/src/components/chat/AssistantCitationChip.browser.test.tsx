import { type AssistantCitation, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import "~/index.css";
import { act, render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  observeSource: vi.fn(),
  dispose: vi.fn(),
  transcribeCalls: 0,
  transcript: null as Promise<string> | null,
}));
const environment = vi.hoisted(() => ({
  environmentId: "environment",
  serverConfig: {
    environment: { capabilities: { voiceTranscription: true, cloudVoiceTranscription: false } },
  },
}));
const preparedConnection = vi.hoisted(() => ({
  environmentId: "environment",
  label: "environment",
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  usePreparedConnection: ((environmentId: string | null) =>
    environmentId === preparedConnection.environmentId
      ? Option.some(preparedConnection)
      : Option.none()) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === environment.environmentId ? environment : null) as never,
}));
vi.mock(import("../../speech/runEnvironmentSpeech"), () => ({
  runEnvironmentSpeech: Effect.runPromise as never,
}));
vi.mock(import("@t3tools/client-runtime/voice-input"), async (importOriginal) => ({
  ...(await importOriginal()),
  getEnvironmentSpeechStatus: (() =>
    Effect.succeed({
      supported: true,
      state: "ready",
      modelId: "test-model",
      model: "Test",
      size: 1,
      supportsStreaming: false,
      supportsTranslation: false,
      acceleration: "auto",
      benchmarkTier: "accelerated",
      modelUnloadTimeout: "min_15",
      gpuDevices: [],
    })) as never,
}));
vi.mock(import("../../speech/browserVoiceInput"), () => ({
  createAppleSpeechVoiceInputPlatform: vi.fn() as never,
  createBrowserVoiceInputPlatform: (() => ({
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {},
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => ({
        locale: "en",
        transcribe: async () => {
          mocks.transcribeCalls += 1;
          return mocks.transcript ?? "dictated comment";
        },
      }),
    },
    cancelRecording() {},
    deleteRecording() {},
  })) as never,
}));
vi.mock(import("./AssistantCitationSource"), async (importOriginal) => ({
  ...(await importOriginal()),
  observeAssistantCitationCommentSource: mocks.observeSource,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
  Link: (({ children }: { children: ReactNode }) => <a>{children}</a>) as never,
}));

import { AssistantCitationChip } from "./AssistantCitationChip";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};

// The mocked source observer is shared, so every test starts by resetting it.
function setup() {
  mocks.observeSource.mockReset().mockReturnValue(mocks.dispose);
  mocks.dispose.mockClear();
  const source = document.createElement("p");
  source.textContent = "hello";
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);
  const sourceAnchor = { source, range, viewport: document.body } as AssistantCitationSourceAnchor;
  return { sourceAnchor, [Symbol.dispose]: () => source.remove() };
}

function mount(
  sourceAnchor: AssistantCitationSourceAnchor | undefined,
  onSave: () => boolean,
  chipCitation: AssistantCitation = citation,
  container?: HTMLElement,
) {
  function Composer() {
    const [open, setOpen] = useState(true);
    return (
      <AssistantCitationChip
        citation={chipCitation}
        commentEditor={{ open, sourceAnchor, onOpenChange: setOpen, onSave }}
      />
    );
  }
  return render(
    <>
      <Composer />
      <button type="button">Outside</button>
    </>,
    container ? { container } : {},
  );
}

const textarea = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on selected text"]');

async function typeComment(value: string) {
  const input = textarea()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function removeSource() {
  const { onUnavailable } = mocks.observeSource.mock.lastCall![0];
  await act(async () => onUnavailable());
}

async function clickButton(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button, `button ${label}`).toBeDefined();
  await act(async () => button!.click());
}

describe("citation comment source disappearance", () => {
  it("keeps a draft open and unsaved when the cited row unmounts mid-typing", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("if it's a good bug rep");
    await removeSource();

    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("if it's a good bug rep");

    await typeComment("if it's a good bug report");
    await clickButton("Save");
    expect(onSave).toHaveBeenCalledExactlyOnceWith("if it's a good bug report");
  });
});

describe("citation comment Enter shortcuts", () => {
  it("does not save on Alt+Enter or Ctrl+Alt+Enter", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("draft");

    const press = (init: KeyboardEventInit) =>
      act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
        );
      });
    await press({ altKey: true });
    await press({ altKey: true, ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();

    await press({});
    expect(onSave).toHaveBeenCalledExactlyOnceWith("draft");
  });
});

describe("citation comment popup position", () => {
  it("pins to the timeline edge the quote scrolled past, and typing scrolls nothing", async () => {
    using source = setup();
    const spacer = () => {
      const element = document.createElement("div");
      element.style.height = `${window.innerHeight * 2}px`;
      return element;
    };
    const timeline = document.createElement("div");
    timeline.style.cssText = "position: fixed; inset: 0; overflow-y: auto;";
    // Message lanes clip sideways, which Floating UI counts as clipping both axes.
    const lane = document.createElement("div");
    lane.className = "chat-content-lane";
    lane.style.overflowX = "clip";
    lane.append(source.sourceAnchor.source);
    const row = document.createElement("div");
    row.append(lane);
    timeline.append(spacer(), row, spacer());
    document.body.append(timeline);
    using _timeline = { [Symbol.dispose]: () => timeline.remove() };
    // Moving the source collapsed the range.
    source.sourceAnchor.range.selectNodeContents(source.sourceAnchor.source);
    const quoteAt = (top: number) => {
      timeline.scrollTop += source.sourceAnchor.source.getBoundingClientRect().top - top;
    };
    quoteAt(100);
    // The composer floats over the bottom of the timeline.
    const composer = document.createElement("div");
    composer.dataset.chatComposerStack = "true";
    composer.style.cssText = "position: fixed; inset-inline: 0; bottom: 0; height: 120px;";
    const composerTop = window.innerHeight - 120;

    await using _screen = await mount(
      { ...source.sourceAnchor, viewport: timeline },
      vi.fn(() => true),
      citation,
      composer,
    );
    const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-popup"]')!;
    // Popovers hide when their anchor leaves view; the pinned anchor must not.
    const shown = () =>
      getComputedStyle(popup().closest('[data-slot="popover-positioner"]')!).opacity !== "0";
    await vi.waitFor(() => {
      const quote = source.sourceAnchor.source.getBoundingClientRect();
      expect(popup().getBoundingClientRect().top).toBeGreaterThanOrEqual(quote.bottom);
    });

    // Scrolled up, the quote goes under the composer and the popup stops just above it.
    quoteAt(window.innerHeight);
    const scrolledUp = timeline.scrollTop;
    await vi.waitFor(() => {
      const rect = popup().getBoundingClientRect();
      expect(rect.bottom).toBeLessThanOrEqual(composerTop);
      expect(rect.bottom).toBeGreaterThan(composerTop - 20);
    });
    await userEvent.keyboard("note");
    expect(textarea()?.value).toBe("note");
    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(timeline.scrollTop).toBe(scrolledUp);
    expect(shown()).toBe(true);

    // Scrolled down past the quote, the popup stops at the top of the timeline.
    quoteAt(-200);
    const scrolledDown = timeline.scrollTop;
    await vi.waitFor(() => {
      const rect = popup().getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.top).toBeLessThan(20);
    });
    await userEvent.keyboard("!");
    expect(textarea()?.value).toBe("note!");
    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(timeline.scrollTop).toBe(scrolledDown);
    expect(shown()).toBe(true);
  });
});
