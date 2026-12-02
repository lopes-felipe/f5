import type { MobileApproval, MobilePendingInput } from "@t3tools/contracts/mobile/v1";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import { useAppPreferences } from "../../core/appPreferences";
import { useMobileModel } from "../../core/model";
import {
  clearNotificationDraft,
  readNotificationDraft,
  subscribeNotificationDraft,
} from "../../core/notificationActions";
import { mobileSync } from "../../core/sync";
import { haptic } from "../../design/haptics";
import { Icon } from "../../design/icons";
import { Button, Card, Chip, Field, Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { radius, space } from "../../design/tokens";
import { confirmWithDevice } from "../security/AppLock";
import { useHostAction } from "../shared/hostAction";

export type Approval = typeof MobileApproval.Type;
export type Input = typeof MobilePendingInput.Type;
type Decision = Approval["decisions"][number];

const decisionLabel: Record<Decision, string> = {
  accept: "Approve once",
  decline: "Decline",
  cancel: "Cancel request",
};
const REQUEST_ERRORS = {
  "stale-action": "This request may have been answered on another device.",
  "host-only": "Open this request on the host.",
};

/** The decision shown as primary: decline when the request defaults to no, otherwise accept. */
export function primaryDecision(approval: Approval): Decision | undefined {
  const preferred =
    approval.defaultToNo || approval.decisions[0] === "decline" ? "decline" : "accept";
  return approval.decisions.includes(preferred) ? preferred : approval.decisions[0];
}

export function ApprovalDecisions({
  approval,
  threadId,
  disabled,
  compact,
}: {
  approval: Approval;
  threadId: string;
  disabled: boolean;
  compact?: boolean;
}) {
  const confirm = useAppPreferences((state) => state.confirmApprovals);
  const action = useHostAction({ settleMs: 10_000, overrides: REQUEST_ERRORS });
  const primary = primaryDecision(approval);
  if (!approval.decisions.length)
    return (
      <Text variant="callout" tone="muted">
        Open this approval on the host.
      </Text>
    );
  return (
    <View style={{ gap: space.xs }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {approval.decisions.map((choice) => (
          <Button
            key={choice}
            label={decisionLabel[choice]}
            size={compact ? "sm" : "md"}
            variant={choice === primary ? "primary" : choice === "cancel" ? "ghost" : "secondary"}
            disabled={disabled || action.pending}
            loading={action.pending && choice === primary}
            style={compact ? undefined : { flexGrow: 1 }}
            onPress={async () => {
              // Confirm before the action starts, so "Sent" never shows behind Face ID and a
              // cancel stays quiet.
              if (
                choice === "accept" &&
                confirm &&
                !(await confirmWithDevice("Approve this request"))
              )
                return;
              void action.run(async () => {
                await mobileSync.rpc(
                  "respondToApproval",
                  { threadId, requestId: approval.requestId, decision: choice },
                  true,
                );
                if (choice === "accept") haptic.success();
                else haptic.warning();
              });
            }}
          />
        ))}
      </View>
      {action.pending ? (
        <Text variant="footnote" tone="muted" accessibilityLiveRegion="polite">
          Sent. Waiting for the host…
        </Text>
      ) : action.error && action.error !== "The request could not be confirmed." ? (
        <Text variant="footnote" tone="warning" accessibilityLiveRegion="polite">
          {action.error}
        </Text>
      ) : action.error ? (
        <Text variant="footnote" tone="warning" accessibilityLiveRegion="polite">
          The response could not be confirmed.
        </Text>
      ) : null}
    </View>
  );
}

/** Full approval details, shown in the request sheet. */
export function ApprovalDetails({
  approval,
  threadId,
  disabled,
}: {
  approval: Approval;
  threadId: string;
  disabled: boolean;
}) {
  const palette = useTheme();
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
        <Icon name="exclamationmark.circle.fill" size={18} color={palette.status.warning.fill} />
        <Text variant="title3" style={{ flex: 1 }}>
          {approval.title || "Approval needed"}
        </Text>
      </View>
      {approval.description ? <Text selectable>{approval.description}</Text> : null}
      {approval.detail ? (
        <View
          style={{
            backgroundColor: palette.secondary,
            borderRadius: radius.control,
            padding: space.md,
          }}
        >
          <Text selectable mono>
            {approval.detail}
          </Text>
        </View>
      ) : null}
      {approval.decisionReason ? (
        <Text selectable variant="callout" tone="muted">
          {approval.decisionReason}
        </Text>
      ) : null}
      <ApprovalDecisions approval={approval} threadId={threadId} disabled={disabled} />
    </View>
  );
}

export function QuestionForm({
  input,
  threadId,
  disabled,
  onDone,
}: {
  input: Input;
  threadId: string;
  disabled: boolean;
  onDone?: () => void;
}) {
  const deviceId = useMobileModel((state) => state.server?.deviceId);
  const recovered = useSyncExternalStore(subscribeNotificationDraft, () =>
    readNotificationDraft(deviceId, threadId, input.requestId),
  );
  const [answers, setAnswers] = useState<Record<string, string | readonly string[]>>(() =>
    Object.fromEntries(
      input.questions.flatMap((question) =>
        question.initialAnswer && question.allowCustomAnswer !== false
          ? [[question.id, question.initialAnswer]]
          : [],
      ),
    ),
  );
  useEffect(() => {
    if (!recovered) return;
    const question = input.questions.length === 1 ? input.questions[0] : undefined;
    if (
      question &&
      !input.hostOnly &&
      !question.multiSelect &&
      question.allowCustomAnswer !== false
    )
      setAnswers((previous) => ({ ...previous, [question.id]: recovered }));
    clearNotificationDraft(deviceId, threadId, input.requestId);
  }, [deviceId, threadId, input, recovered]);
  const action = useHostAction({ settleMs: 10_000, overrides: REQUEST_ERRORS });
  const unavailable = disabled || action.pending;
  const incomplete = input.questions.some((question) => {
    const answer = answers[question.id];
    return !question.optional && (typeof answer === "string" ? !answer.trim() : !answer?.length);
  });
  if (input.hostOnly)
    return (
      <Text tone="muted">
        This question needs the host. Open the conversation there to answer it.
      </Text>
    );
  return (
    <View style={{ gap: space.lg }}>
      {input.responseMode === "message" ? (
        <Text variant="callout" tone="muted">
          Your answers send a follow-up message.
        </Text>
      ) : null}
      {input.questions.map((question) => {
        const current = answers[question.id];
        const selected = Array.isArray(current) ? current : [];
        return (
          <View key={question.id} style={{ gap: space.sm }}>
            <Text variant="headline">
              {question.header}
              {question.optional ? (
                <Text variant="footnote" tone="muted">
                  {"  "}Optional
                </Text>
              ) : null}
            </Text>
            <Text selectable>{question.question}</Text>
            <View style={{ gap: space.xs }}>
              {question.options.map((option) => {
                const value = option.value ?? option.label;
                const checked = selected.includes(value);
                return (
                  <OptionRow
                    key={value}
                    label={option.label}
                    description={option.description}
                    checked={checked}
                    multi={question.multiSelect === true}
                    disabled={unavailable}
                    onPress={() =>
                      setAnswers((previous) => ({
                        ...previous,
                        [question.id]: question.multiSelect
                          ? checked
                            ? selected.filter((choice) => choice !== value)
                            : [...selected, value]
                          : checked && question.optional
                            ? []
                            : [value],
                      }))
                    }
                  />
                );
              })}
            </View>
            {question.allowCustomAnswer !== false ? (
              <Field
                accessibilityLabel={question.header + " custom answer"}
                editable={!unavailable}
                value={typeof current === "string" ? current : ""}
                placeholder={question.options.length ? "Or type an answer" : "Type an answer"}
                multiline
                maxLength={8000}
                style={{ minHeight: 88, textAlignVertical: "top" }}
                onChangeText={(text) =>
                  setAnswers((previous) => ({ ...previous, [question.id]: text }))
                }
              />
            ) : null}
          </View>
        );
      })}
      <View style={{ gap: space.sm }}>
        <Button
          label="Submit answers"
          variant="primary"
          disabled={unavailable || incomplete}
          loading={action.pending}
          onPress={() => {
            const values = Object.fromEntries(
              input.questions.map((question) => {
                const answer = answers[question.id];
                return [
                  question.id,
                  typeof answer === "string"
                    ? answer.trim()
                    : question.multiSelect && answer?.length
                      ? answer
                      : (answer?.[0] ?? ""),
                ];
              }),
            );
            void action
              .run(() =>
                mobileSync.rpc(
                  "respondToQuestion",
                  { threadId, requestId: input.requestId, answers: values },
                  true,
                ),
              )
              .then((result) => {
                if (result !== undefined) {
                  haptic.success();
                  onDone?.();
                }
              });
          }}
        />
        <Button
          label="Dismiss question"
          variant="ghost"
          disabled={unavailable}
          onPress={() =>
            void action
              .run(() =>
                mobileSync.rpc("dismissQuestion", { threadId, requestId: input.requestId }, true),
              )
              .then((result) => result !== undefined && onDone?.())
          }
        />
        {action.error ? (
          <Text variant="footnote" tone="warning" accessibilityLiveRegion="polite">
            {action.error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function OptionRow({
  label,
  description,
  checked,
  multi,
  disabled,
  onPress,
}: {
  label: string;
  description: string;
  checked: boolean;
  multi: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const palette = useTheme();
  return (
    <Pressable
      accessibilityRole={multi ? "checkbox" : "radio"}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={() => {
        haptic.selection();
        onPress();
      }}
      style={({ pressed }) => ({
        flexDirection: "row",
        gap: space.md,
        alignItems: "flex-start",
        padding: space.md,
        borderRadius: radius.control,
        borderWidth: 1,
        borderColor: checked ? palette.ring : palette.border,
        backgroundColor: pressed
          ? palette.controlHover
          : checked
            ? palette.background
            : palette.card,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      <Icon
        name={
          multi
            ? checked
              ? "checkmark.square.fill"
              : "square"
            : checked
              ? "largecircle.fill.circle"
              : "circle"
        }
        size={18}
        color={checked ? palette.primary : palette.faintForeground}
      />
      <View style={{ flex: 1, gap: 2 }}>
        <Text>{label}</Text>
        {description ? (
          <Text variant="footnote" tone="muted">
            {description}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/**
 * Pending approvals and questions pinned above the composer, where they can't scroll away.
 * Approvals decide in place; questions and long approvals open the request sheet.
 */
export function ActionDock({
  approvals,
  inputs,
  threadId,
  disabled,
  onOpenRequest,
}: {
  approvals: readonly Approval[];
  inputs: readonly Input[];
  threadId: string;
  disabled: boolean;
  onOpenRequest: (requestId: string) => void;
}) {
  const palette = useTheme();
  if (!approvals.length && !inputs.length) return null;
  return (
    <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.sm }}>
      {approvals.slice(0, 2).map((approval) => (
        <Card key={approval.requestId} tone="warning" style={{ padding: space.md, gap: space.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityHint="Shows the full request"
            onPress={() => onOpenRequest(approval.requestId)}
            style={{ gap: space.xs }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Icon
                name="exclamationmark.circle.fill"
                size={15}
                color={palette.status.warning.fill}
              />
              <Text variant="headline" numberOfLines={1} style={{ flex: 1 }}>
                {approval.title || "Approval needed"}
              </Text>
              <Text variant="footnote" tone="primary">
                Details
              </Text>
            </View>
            {approval.detail ? (
              <Text variant="footnote" mono numberOfLines={2}>
                {approval.detail}
              </Text>
            ) : approval.description ? (
              <Text variant="footnote" numberOfLines={2}>
                {approval.description}
              </Text>
            ) : null}
          </Pressable>
          <ApprovalDecisions approval={approval} threadId={threadId} disabled={disabled} compact />
        </Card>
      ))}
      {inputs.slice(0, 2).map((input) => (
        <Card key={input.requestId} tone="attention" style={{ padding: space.md, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Icon name="bubble.left.fill" size={15} color={palette.status.attention.fill} />
            <Text variant="headline" style={{ flex: 1 }} numberOfLines={1}>
              {input.questions[0]?.header || "Answer needed"}
            </Text>
            {input.questions.length > 1 ? (
              <Chip label={`${input.questions.length} questions`} />
            ) : null}
          </View>
          {input.questions[0] ? (
            <Text variant="footnote" numberOfLines={2}>
              {input.questions[0].question}
            </Text>
          ) : null}
          <Button
            label={input.hostOnly ? "Open on the host" : "Answer"}
            size="sm"
            variant="primary"
            disabled={input.hostOnly || disabled}
            onPress={() => onOpenRequest(input.requestId)}
            style={{ alignSelf: "flex-start" }}
          />
        </Card>
      ))}
      {approvals.length + inputs.length > 4 ? (
        <Text variant="footnote" tone="muted">
          More requests are waiting. Answer these first.
        </Text>
      ) : null}
    </View>
  );
}
