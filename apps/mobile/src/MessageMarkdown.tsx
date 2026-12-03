import { marked, type Token, type Tokens } from "marked";
import { memo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { styles } from "./ui";

function inline(tokens: readonly Token[], depth = 0): ReactNode {
  return tokens.map((token, index) => {
    const part = token as Tokens.Generic;
    const body =
      depth < 12 && part.tokens ? inline(part.tokens, depth + 1) : (part.text ?? part.raw);
    if (token.type === "strong")
      return (
        <Text key={index} style={{ fontWeight: "700" }}>
          {body}
        </Text>
      );
    if (token.type === "em")
      return (
        <Text key={index} style={{ fontStyle: "italic" }}>
          {body}
        </Text>
      );
    if (token.type === "codespan")
      return (
        <Text key={index} style={{ fontFamily: "Menlo" }}>
          {body}
        </Text>
      );
    if (token.type === "br") return "\n";
    if (token.type === "link" && typeof part.href === "string" && part.href !== part.text)
      return (
        <Text key={index}>
          {body} ({part.href})
        </Text>
      );
    return <Text key={index}>{body}</Text>;
  });
}

function blocks(tokens: readonly Token[], depth = 0): ReactNode {
  return tokens.map((token, index) => {
    const part = token as Tokens.Generic;
    if (depth >= 12)
      return (
        <Text key={index} selectable style={styles.text}>
          {part.raw}
        </Text>
      );
    if (token.type === "blockquote" && part.tokens)
      return (
        <View key={index} style={{ paddingLeft: 12, gap: 4 }}>
          {blocks(part.tokens, depth + 1)}
        </View>
      );
    if (token.type === "space") return null;
    if (token.type === "code")
      return (
        <Text
          key={index}
          selectable
          style={[styles.text, styles.quiet, { fontFamily: "Menlo", padding: 8 }]}
        >
          {part.text}
        </Text>
      );
    if (token.type === "list") {
      const list = token as Tokens.List;
      const start = typeof list.start === "number" ? list.start : 1;
      return (
        <View key={index} style={{ gap: 4 }}>
          {list.items.map((item, i) => (
            <View key={i} style={{ flexDirection: "row", gap: 6 }}>
              <Text style={styles.text}>{list.ordered ? start + i + "." : "•"}</Text>
              <View style={{ flex: 1, gap: 4 }}>{blocks(item.tokens, depth + 1)}</View>
            </View>
          ))}
        </View>
      );
    }
    return (
      <Text key={index} selectable style={token.type === "heading" ? styles.heading : styles.text}>
        {part.tokens ? inline(part.tokens) : (part.text ?? part.raw)}
      </Text>
    );
  });
}

export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  if (streaming)
    return (
      <Text selectable style={styles.text}>
        {text || "…"}
      </Text>
    );
  let tokens: readonly Token[];
  try {
    tokens = marked.lexer(text);
  } catch {
    return (
      <Text selectable style={styles.text}>
        {text}
      </Text>
    );
  }
  return <View style={{ gap: 8 }}>{blocks(tokens)}</View>;
});
