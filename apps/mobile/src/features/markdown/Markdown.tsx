import * as Clipboard from "expo-clipboard";
import type { Token, Tokens } from "marked";
import { memo, useMemo, useRef, type ReactNode } from "react";
import {
  ActionSheetIOS,
  Linking,
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
} from "react-native";
import { Icon } from "../../design/icons";
import { Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { codeText, monoFamily, radius, space, typeScale, type Palette } from "../../design/tokens";
import { showToast } from "../../design/toast";
import { lex, makeStreamingLexer, safeLinkUrl } from "./parse";

const MAX_DEPTH = 12;

function openLink(href: string) {
  const url = safeLinkUrl(href);
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: url ?? href,
      message: url ? undefined : "F5 opens only web and mail links.",
      options: url ? ["Open", "Copy link", "Cancel"] : ["Copy", "Cancel"],
      cancelButtonIndex: url ? 2 : 1,
    },
    (index) => {
      if (url && index === 0)
        void Linking.openURL(url).catch(() => showToast("Couldn't open the link"));
      if ((url && index === 1) || (!url && index === 0))
        void Clipboard.setStringAsync(url ?? href).then(() => showToast("Copied"));
    },
  );
}

function inline(tokens: readonly Token[], palette: Palette, depth = 0): ReactNode {
  return tokens.map((token, index) => {
    const part = token as Tokens.Generic;
    const body =
      depth < MAX_DEPTH && part.tokens
        ? inline(part.tokens, palette, depth + 1)
        : (part.text ?? part.raw);
    switch (token.type) {
      case "strong":
        return (
          <NativeText key={index} style={{ fontWeight: "600" }}>
            {body}
          </NativeText>
        );
      case "em":
        return (
          <NativeText key={index} style={{ fontStyle: "italic" }}>
            {body}
          </NativeText>
        );
      case "del":
        return (
          <NativeText key={index} style={{ textDecorationLine: "line-through" }}>
            {body}
          </NativeText>
        );
      case "codespan":
        return (
          <NativeText
            key={index}
            style={{
              fontFamily: monoFamily.regular,
              fontSize: codeText.fontSize,
              backgroundColor: palette.secondary,
            }}
          >
            {` ${part.text ?? ""} `}
          </NativeText>
        );
      case "br":
        return "\n";
      case "link":
        return (
          <NativeText
            key={index}
            accessibilityRole="link"
            onPress={() => openLink(String(part.href ?? ""))}
            style={{ color: palette.primary, textDecorationLine: "underline" }}
          >
            {body}
          </NativeText>
        );
      case "image":
        return (
          <NativeText key={index} style={{ color: palette.mutedForeground }}>
            [{part.text || "image"}]
          </NativeText>
        );
      case "escape":
      case "text":
        return <NativeText key={index}>{body}</NativeText>;
      default:
        return <NativeText key={index}>{part.raw}</NativeText>;
    }
  });
}

function CodeBlock({ code, language }: { code: string; language: string | undefined }) {
  const palette = useTheme();
  return (
    <View
      style={{
        backgroundColor: palette.secondary,
        borderRadius: radius.control,
        borderCurve: "continuous",
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: space.md,
          paddingRight: space.xs,
          minHeight: 32,
          borderBottomWidth: 1,
          borderBottomColor: palette.border,
        }}
      >
        <Text variant="caption" tone="muted">
          {language || "code"}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Copy code"
          hitSlop={8}
          onPress={() => void Clipboard.setStringAsync(code).then(() => showToast("Code copied"))}
          style={{ padding: space.sm }}
        >
          <Icon name="doc.on.doc" size={13} color={palette.mutedForeground} />
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text selectable mono style={{ padding: space.md }}>
          {code}
        </Text>
      </ScrollView>
    </View>
  );
}

function Table({ table, palette }: { table: Tokens.Table; palette: Palette }) {
  const cell = (content: readonly Token[], header: boolean, key: number) => (
    <View
      key={key}
      style={{
        minWidth: 96,
        maxWidth: 260,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        borderRightWidth: 1,
        borderRightColor: palette.border,
      }}
    >
      <Text variant="callout" style={header ? { fontWeight: "600" } : undefined}>
        {inline(content, palette)}
      </Text>
    </View>
  );
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <View
        style={{
          borderWidth: 1,
          borderColor: palette.border,
          borderRadius: radius.control,
          overflow: "hidden",
        }}
      >
        <View style={{ flexDirection: "row", backgroundColor: palette.secondary }}>
          {table.header.map((header, index) => cell(header.tokens, true, index))}
        </View>
        {table.rows.map((row, rowIndex) => (
          <View
            key={rowIndex}
            style={{ flexDirection: "row", borderTopWidth: 1, borderTopColor: palette.border }}
          >
            {row.map((value, index) => cell(value.tokens, false, index))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const HEADING = [
  typeScale.title3,
  typeScale.title3,
  typeScale.headline,
  typeScale.headline,
  typeScale.subhead,
  typeScale.subhead,
];

function blocks(tokens: readonly Token[], palette: Palette, depth = 0): ReactNode {
  return tokens.map((token, index) => {
    const part = token as Tokens.Generic;
    if (depth >= MAX_DEPTH)
      return (
        <Text key={index} selectable>
          {part.raw}
        </Text>
      );
    switch (token.type) {
      case "space":
        return null;
      case "heading": {
        const heading = token as Tokens.Heading;
        return (
          <Text
            key={index}
            selectable
            accessibilityRole="header"
            style={[HEADING[Math.min(5, heading.depth - 1)], { marginTop: space.xs }]}
          >
            {inline(heading.tokens, palette)}
          </Text>
        );
      }
      case "code":
        return (
          <CodeBlock key={index} code={part.text ?? ""} language={(token as Tokens.Code).lang} />
        );
      case "blockquote":
        return (
          <View
            key={index}
            style={{
              borderLeftWidth: 3,
              borderLeftColor: palette.border,
              paddingLeft: space.md,
              gap: space.xs,
            }}
          >
            {blocks(part.tokens ?? [], palette, depth + 1)}
          </View>
        );
      case "hr":
        return (
          <View
            key={index}
            style={{ height: 1, backgroundColor: palette.border, marginVertical: space.xs }}
          />
        );
      case "table":
        return <Table key={index} table={token as Tokens.Table} palette={palette} />;
      case "list": {
        const list = token as Tokens.List;
        const start = typeof list.start === "number" ? list.start : 1;
        return (
          <View key={index} style={{ gap: space.xs }}>
            {list.items.map((item, itemIndex) => (
              <View key={itemIndex} style={{ flexDirection: "row", gap: space.sm }}>
                <Text tone="muted" style={{ minWidth: list.ordered ? 22 : 12, textAlign: "right" }}>
                  {item.task
                    ? item.checked
                      ? "☑"
                      : "☐"
                    : list.ordered
                      ? start + itemIndex + "."
                      : "•"}
                </Text>
                <View style={{ flex: 1, gap: space.xs }}>
                  {blocks(item.tokens, palette, depth + 1)}
                </View>
              </View>
            ))}
          </View>
        );
      }
      case "paragraph":
      case "text":
        return (
          <Text key={index} selectable>
            {part.tokens ? inline(part.tokens, palette) : (part.text ?? part.raw)}
          </Text>
        );
      case "html":
        return (
          <Text key={index} selectable tone="muted" mono>
            {part.raw.trim()}
          </Text>
        );
      default:
        return (
          <Text key={index} selectable>
            {part.raw}
          </Text>
        );
    }
  });
}

/**
 * A message's markdown: tappable web links, sized headings, scrollable code and tables. While a
 * message streams, finished blocks keep their layout and only the last block updates.
 */
export const Markdown = memo(function Markdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const palette = useTheme();
  const stream = useRef<ReturnType<typeof makeStreamingLexer> | null>(null);
  stream.current ??= makeStreamingLexer();
  const tokens = useMemo(() => (streaming ? stream.current!(text) : lex(text)), [streaming, text]);
  if (!text && streaming)
    return (
      <Text tone="muted" accessibilityLabel="Writing">
        …
      </Text>
    );
  return <View style={{ gap: space.sm }}>{blocks(tokens, palette)}</View>;
});
