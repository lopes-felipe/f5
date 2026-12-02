import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { View } from "react-native";
import { Button, EmptyState, Screen, Spinner } from "../../../../../src/design/primitives";
import { PageView, useHtmlRender } from "../../../../../src/features/thread/PageView";

import { onActiveHost } from "../../../../../src/features/thread/HostGuard";
export { RouteErrorBoundary as ErrorBoundary } from "../../../../../src/features/shared/ErrorBoundary";

/** A page an agent showed, full screen: it scrolls and its scripts respond to touch. */
function PageScreen() {
  const router = useRouter();
  const { attachmentId, title } = useLocalSearchParams<{ attachmentId: string; title?: string }>();
  const { html, failure, retry } = useHtmlRender(attachmentId);
  return (
    <Screen>
      <Stack.Screen
        options={{
          title: title ?? "Page",
          headerRight: () => (
            <Button label="Done" variant="ghost" size="sm" onPress={() => router.back()} />
          ),
        }}
      />
      {failure ? (
        <EmptyState
          icon="exclamationmark.triangle"
          title={failure === "too-large" ? "Too large for iPhone" : "Could not load this page"}
          message={failure === "too-large" ? "Open it on the desktop." : undefined}
          action={failure === "failed" ? <Button label="Retry" onPress={retry} /> : undefined}
        />
      ) : html === null ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Spinner label="Loading page" />
        </View>
      ) : (
        <PageView html={html} interactive />
      )}
    </Screen>
  );
}

export default onActiveHost(PageScreen);
