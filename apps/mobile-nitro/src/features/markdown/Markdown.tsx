import {
  isNativeMarkdownTooLarge,
  nativeMarkdownSnippetAsMarkdown,
} from "@t3tools/shared/markdownNativeSize";
import { msg } from "gt-i18n";
import { T3MarkdownView } from "app-t3markdown";
import { memo, type ReactNode, useCallback } from "react";
import { Platform } from "nitro-ui-core";
import { registerView, type SharedViewProps, View, viewPropsSetters } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { appearanceTypographyAtom, useAppearanceTypography } from "../../ui/fonts.ts";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  joinLinksJson,
  type MarkdownImage,
  type MarkdownPart,
  markdownLinksJson,
  markdownCitationRange,
  markdownParts,
  markdownWithHtmlImages,
  markdownWithMultilineFileLinks,
  markdownWithNativeAutolinks,
} from "./markdownDocument.ts";
import { fileLinkColor, markdownStyleJson, type MarkdownStyleVariant } from "./markdownStyle.ts";

interface NativeMarkdownProps extends SharedViewProps {
  markdown?: string;
  styleJson?: string;
  linksJson?: string;
  linkMenusJson?: string;
  hugsContent?: boolean;
  preserveSoftBreaks?: boolean;
  literalMath?: boolean;
  blockSlotsJson?: string;
  streaming?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    T3MarkdownView: { view: T3MarkdownView; props: NativeMarkdownProps };
  }
}

const NativeMarkdown = registerView("T3MarkdownView", () => new T3MarkdownView(), {
  ...viewPropsSetters,
  styleJson: (view, styleJson) => {
    view.styleJson = styleJson ?? "";
  },
  linksJson: (view, linksJson) => {
    view.linksJson = linksJson ?? "";
  },
  linkMenusJson: (view, linkMenusJson) => {
    view.linkMenusJson = linkMenusJson ?? "";
  },
  hugsContent: (view, hugsContent) => {
    view.hugsContent = hugsContent ?? false;
  },
  literalMath: (view, literalMath) => {
    view.literalMath = literalMath ?? false;
  },
  preserveSoftBreaks: (view, preserveSoftBreaks) => {
    view.preserveSoftBreaks = preserveSoftBreaks ?? false;
  },
  blockSlotsJson: (view, blockSlotsJson) => {
    view.blockSlotsJson = blockSlotsJson ?? "";
  },
  markdown: (view, markdown) => {
    view.markdown = markdown ?? "";
  },
  streaming: (view, streaming) => {
    view.streaming = streaming ?? false;
  },
});

function preparedMarkdown(text: string, windowsDrivePaths: boolean | undefined): string {
  const markdown = markdownWithHtmlImages(text);
  // Only the iOS renderer parses with md4c; Android's links these URLs itself.
  return markdownWithMultilineFileLinks(
    Platform.OS === "ios" ? markdownWithNativeAutolinks(markdown) : markdown,
    windowsDrivePaths,
  );
}

function prepareBoundedMarkdown(
  text: string,
  windowsDrivePaths: boolean | undefined,
  literal: boolean | undefined,
): { readonly markdown: string; readonly oversized: boolean } {
  if (literal) return { markdown: text, oversized: true };
  const prepared = preparedMarkdown(text, windowsDrivePaths);
  if (isNativeMarkdownTooLarge(prepared)) {
    return { markdown: nativeMarkdownSnippetAsMarkdown(text), oversized: true };
  }
  return { markdown: prepared, oversized: false };
}

let prewarmHost: T3MarkdownView | null = null;

/** Pre-parses and pre-lays out non-streaming markdown off the scroll critical path. */
export function prewarmMarkdown(
  text: string,
  theme: Theme,
  m: MessageResolver,
  options?: {
    readonly splitImages?: boolean;
    readonly width?: number;
    readonly windowsDrivePaths?: boolean;
  },
): void {
  if (text.trim().length === 0 || isNativeMarkdownTooLarge(text)) return;
  prewarmHost ??= new T3MarkdownView();
  const typography = appAtomRegistry.get(appearanceTypographyAtom);
  const windowsDrivePaths = options?.windowsDrivePaths;
  const styleJson = markdownStyleJson(theme, m, typography, undefined, windowsDrivePaths);
  const fileColor = fileLinkColor(theme);
  const width = options?.width ?? 0;
  if (options?.splitImages) {
    const parts = markdownParts(text);
    for (const part of parts) {
      if (part.kind !== "markdown" || part.text.trim().length === 0) continue;
      const prepared = preparedMarkdown(part.text, windowsDrivePaths);
      if (isNativeMarkdownTooLarge(prepared)) continue;
      prewarmHost.prewarm(prepared, styleJson, markdownLinksJson(prepared, fileColor), width);
    }
    return;
  }
  const prepared = preparedMarkdown(text, windowsDrivePaths);
  if (isNativeMarkdownTooLarge(prepared)) return;
  prewarmHost.prewarm(prepared, styleJson, markdownLinksJson(prepared, fileColor), width);
}

export type { MarkdownImage };

export interface MarkdownProps {
  readonly text: string;
  readonly streaming?: boolean;
  /** A link tapped, or opened from the default menu; without it, web links open in Safari. */
  readonly onLinkPress?: (url: string) => void;
  /**
   * Long-press menus of the links that have their own, as the native view's `linkMenusJson`. Any
   * other link gets Open, Copy and (on iOS) Share.
   */
  readonly linkMenusJson?: string;
  readonly onCite?: ((text: string, start: number, end: number) => void) | undefined;
  /** An item of a link's own menu chosen, by its id. */
  readonly onLinkMenuAction?: (url: string, id: string) => void;
  /** More `linksJson` entries for this document (thread and mention chips), ahead of its file links. */
  readonly linksJson?: string;
  /** Where the text is drawn, when not on the thread's canvas. */
  readonly variant?: MarkdownStyleVariant;
  /** The host's `windowsDrivePaths` capability; `false` leaves inline `C:\x` as code. */
  readonly windowsDrivePaths?: boolean;
  /** An image drawn inside the native renderer tapped; falls back to `onLinkPress`. */
  readonly onImagePress?: (url: string) => void;
  /** Called when a GFM task-list checkbox is toggled. */
  readonly onTaskListItemPress?: (index: number, checked: boolean, text: string) => void;
  /** Active native block slots (`{ [slotId]: heightPt }`) and layout callback. */
  readonly blockSlotsJson?: string;
  readonly onBlockSlotsLayout?: (layoutJson: string) => void;
  /** Draws images alone on a line, as apps/mobile's image renderer does; else the renderer does. */
  readonly renderImage?: (image: MarkdownImage, index: number) => ReactNode;
}

const PARTS_LAYOUT = { gap: 8, alignItems: "stretch" } as const;
const IMAGE_PART_LAYOUT = { alignItems: "flex-start" } as const;

function markdownImageIndexes(parts: ReadonlyArray<MarkdownPart>): ReadonlyArray<number> {
  const indexes: number[] = [];
  let imageIndex = 0;
  for (const part of parts) {
    if (part.kind === "image") {
      indexes.push(imageIndex);
      imageIndex += 1;
    } else {
      indexes.push(-1);
    }
  }
  return indexes;
}

/** Markdown drawn by the enriched-markdown renderer, the one the React Native app uses. */
export const Markdown = memo(function Markdown(props: MarkdownProps) {
  if (isNativeMarkdownTooLarge(props.text)) {
    // Literal escaped source does not match rendered citation offsets, so omit Cite on oversized fallbacks.
    return (
      <MarkdownText
        text={nativeMarkdownSnippetAsMarkdown(props.text)}
        variant={props.variant}
        windowsDrivePaths={props.windowsDrivePaths}
        preserveSoftBreaks
        literal
      />
    );
  }
  const parts = props.renderImage ? markdownParts(props.text) : null;
  if (parts === null || parts.length === 1) {
    const only = parts?.[0];
    return only?.kind === "image" ? (
      props.renderImage!(only.image, 0)
    ) : (
      <MarkdownText
        text={props.text}
        streaming={props.streaming}
        onLinkPress={props.onLinkPress}
        linkMenusJson={props.linkMenusJson}
        onCite={props.onCite}
        onLinkMenuAction={props.onLinkMenuAction}
        linksJson={props.linksJson}
        variant={props.variant}
        windowsDrivePaths={props.windowsDrivePaths}
        onImagePress={props.onImagePress}
        onTaskListItemPress={props.onTaskListItemPress}
        blockSlotsJson={props.blockSlotsJson}
        onBlockSlotsLayout={props.onBlockSlotsLayout}
      />
    );
  }
  const cite = props.onCite;
  const views = cite ? new Map<number, T3MarkdownView>() : undefined;
  const imageIndexes = markdownImageIndexes(parts);
  return (
    <View layout={PARTS_LAYOUT}>
      {parts.map((part, index) =>
        part.kind === "image" ? (
          <View key={`img:${part.line}:${part.slot ?? 0}`} layout={IMAGE_PART_LAYOUT}>
            {props.renderImage!(part.image, imageIndexes[index]!)}
          </View>
        ) : (
          <MarkdownText
            key={`md:${part.line}`}
            text={part.text}
            streaming={props.streaming === true && index === parts.length - 1}
            onLinkPress={props.onLinkPress}
            linkMenusJson={props.linkMenusJson}
            bindCitationView={
              views
                ? (view) => {
                    if (view) views.set(index, view);
                    else views.delete(index);
                  }
                : undefined
            }
            onCite={
              cite && views
                ? (text, start, end) => {
                    const range = markdownCitationRange(
                      parts,
                      index,
                      (i) => (i === index ? text : (views.get(i)?.citationText() ?? "")),
                      start,
                      end,
                    );
                    cite(range.text, range.start, range.end);
                  }
                : undefined
            }
            onLinkMenuAction={props.onLinkMenuAction}
            linksJson={props.linksJson}
            variant={props.variant}
            windowsDrivePaths={props.windowsDrivePaths}
            onImagePress={props.onImagePress}
            onTaskListItemPress={props.onTaskListItemPress}
            blockSlotsJson={props.blockSlotsJson}
            onBlockSlotsLayout={props.onBlockSlotsLayout}
          />
        ),
      )}
    </View>
  );
});

const MarkdownText = memo(function MarkdownText(props: {
  readonly text: string;
  readonly streaming?: boolean | undefined;
  readonly onLinkPress?: ((url: string) => void) | undefined;
  readonly linkMenusJson?: string | undefined;
  readonly bindCitationView?: ((view: T3MarkdownView | null) => void) | undefined;
  readonly onCite?: MarkdownProps["onCite"];
  readonly onLinkMenuAction?: ((url: string, id: string) => void) | undefined;
  readonly linksJson?: string | undefined;
  readonly variant?: MarkdownStyleVariant | undefined;
  readonly windowsDrivePaths?: boolean | undefined;
  readonly preserveSoftBreaks?: boolean | undefined;
  readonly literal?: boolean | undefined;
  readonly onImagePress?: ((url: string) => void) | undefined;
  readonly onTaskListItemPress?:
    | ((index: number, checked: boolean, text: string) => void)
    | undefined;
  readonly blockSlotsJson?: string | undefined;
  readonly onBlockSlotsLayout?: ((layoutJson: string) => void) | undefined;
}) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  const styleJson = markdownStyleJson(theme, m, typography, props.variant, props.windowsDrivePaths);
  const { markdown: preparedText, oversized } = prepareBoundedMarkdown(
    props.text,
    props.windowsDrivePaths,
    props.literal,
  );
  const linksJson = oversized
    ? ""
    : joinLinksJson(props.linksJson ?? "", markdownLinksJson(preparedText, fileLinkColor(theme)));
  const bindCitationView = oversized ? undefined : props.bindCitationView;
  const onCite = oversized ? undefined : props.onCite;
  const onLinkPress = oversized ? undefined : props.onLinkPress;
  const onLinkMenuAction = oversized ? undefined : props.onLinkMenuAction;
  const onImagePress = oversized ? undefined : props.onImagePress;
  const onTaskListItemPress = oversized ? undefined : props.onTaskListItemPress;
  const onBlockSlotsLayout = oversized ? undefined : props.onBlockSlotsLayout;
  const imagePress = onImagePress ?? onLinkPress;
  const bind = useCallback(
    (view: T3MarkdownView | null) => {
      if (view === null) return;
      bindCitationView?.(view);
      if (onCite) view.setOnCite(m(msg({ context: "verb, quote selected text" })`Cite`), onCite);
      if (onLinkPress !== undefined) {
        view.setOnLinkPress(onLinkPress);
      }
      if (onLinkMenuAction !== undefined) {
        view.setOnLinkMenuAction(onLinkMenuAction);
      }
      if (imagePress !== undefined) {
        view.setOnImagePress(imagePress);
      }
      if (onTaskListItemPress !== undefined) {
        view.setOnTaskListItemPress(onTaskListItemPress);
      }
      if (onBlockSlotsLayout !== undefined) {
        view.setOnBlockSlotsLayout(onBlockSlotsLayout);
      }
      return () => {
        bindCitationView?.(null);
        if (onCite) view.setOnCite("", undefined);
        view.setOnLinkPress(undefined);
        view.setOnLinkMenuAction(undefined);
        view.setOnImagePress(undefined);
        view.setOnTaskListItemPress(undefined);
        view.setOnBlockSlotsLayout(undefined);
      };
    },
    [
      bindCitationView,
      m,
      onCite,
      onLinkPress,
      onLinkMenuAction,
      imagePress,
      onTaskListItemPress,
      onBlockSlotsLayout,
    ],
  );
  return (
    <NativeMarkdown
      styleJson={styleJson}
      linksJson={linksJson}
      linkMenusJson={oversized ? "" : (props.linkMenusJson ?? "")}
      hugsContent={props.variant === "userBubble"}
      // apps/mobile's `preserveSoftBreaks`: a line break the user typed stays a line break.
      preserveSoftBreaks={
        oversized ? true : (props.preserveSoftBreaks ?? props.variant === "userBubble")
      }
      literalMath={props.variant === "userBubble"}
      blockSlotsJson={oversized ? "" : (props.blockSlotsJson ?? "")}
      markdown={preparedText}
      streaming={oversized ? false : (props.streaming ?? false)}
      ref={bind}
    />
  );
});
