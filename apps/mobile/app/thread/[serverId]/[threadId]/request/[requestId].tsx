import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useMobileModel } from "../../../../../src/core/model";
import { EmptyState, Screen } from "../../../../../src/design/primitives";
import { space } from "../../../../../src/design/tokens";
import { showToast } from "../../../../../src/design/toast";
import { ApprovalDetails, QuestionForm } from "../../../../../src/features/thread/requests";

import { onActiveHost } from "../../../../../src/features/thread/HostGuard";
export { RouteErrorBoundary as ErrorBoundary } from "../../../../../src/features/shared/ErrorBoundary";

/** An approval or question in full. Closes itself once the host resolves the request. */
function RequestSheet() {
  const router = useRouter();
  const { threadId, requestId } = useLocalSearchParams<{ threadId: string; requestId: string }>();
  const detail = useMobileModel((state) => state.details.get(threadId));
  const disabled = useMobileModel((state) => state.status !== "ready");
  const approval = detail?.approvals.find((entry) => entry.requestId === requestId);
  const input = detail?.pendingInputs.find((entry) => entry.requestId === requestId);
  const seen = useRef(false);
  if (approval || input) seen.current = true;
  useEffect(() => {
    if (seen.current && detail && !approval && !input) {
      showToast("Request resolved", { tone: "success" });
      router.back();
    }
  }, [approval, detail, input, router]);
  return (
    <Screen>
      <KeyboardAwareScrollView
        bottomOffset={space.xl}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.xl, gap: space.lg }}
      >
        {approval ? (
          <ApprovalDetails approval={approval} threadId={threadId} disabled={disabled} />
        ) : input ? (
          <QuestionForm input={input} threadId={threadId} disabled={disabled} />
        ) : (
          <EmptyState
            icon="checkmark.circle"
            title="No longer waiting"
            message="This request was answered or withdrawn."
          />
        )}
      </KeyboardAwareScrollView>
    </Screen>
  );
}

export default onActiveHost(RequestSheet);
