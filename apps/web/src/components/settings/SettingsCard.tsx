import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { type BoundSettingsItemDescriptor, useSettingsRegistry } from "./settingsRegistryContext";

/** The bound descriptor for `settingId`, when this row renders inside global Settings. */
function useBoundSetting(settingId: string | undefined) {
  const registry = useSettingsRegistry();
  if (!settingId || !registry) return null;
  const descriptor = registry.getDescriptor(settingId);
  return descriptor?.binding
    ? { descriptor: descriptor as BoundSettingsItemDescriptor, registry }
    : null;
}

type BoundSetting = NonNullable<ReturnType<typeof useBoundSetting>>;

/** True while `settingId` is an advanced item on a page that hides advanced rows. */
function useHiddenAsAdvanced(settingId: string | undefined): boolean {
  const registry = useSettingsRegistry();
  return settingId !== undefined && registry !== null && registry.isHiddenAsAdvanced(settingId);
}

function SettingTitle({
  as: Tag,
  className,
  title,
  bound,
}: {
  readonly as: "h2" | "p";
  readonly className: string;
  readonly title: ReactNode;
  readonly bound: BoundSetting | null;
}) {
  return (
    <Tag className={className}>
      {title}
      {bound ? <bound.registry.ModifiedDot descriptor={bound.descriptor} /> : null}
    </Tag>
  );
}

function SettingReset({ bound }: { readonly bound: BoundSetting }) {
  return <bound.registry.ResetButton descriptor={bound.descriptor} />;
}

/**
 * The changed dot and reset button for a custom row that isn't a `SettingsRow` (font
 * fields, pickers). Place `dot` after the title and `reset` before the control, inside an
 * element with the `group/setting-row` class so the button shows on hover.
 */
export function useSettingAdornments(settingId: string): {
  readonly dot: ReactNode;
  readonly reset: ReactNode;
} {
  const bound = useBoundSetting(settingId);
  if (!bound) return { dot: null, reset: null };
  return {
    dot: <bound.registry.ModifiedDot descriptor={bound.descriptor} />,
    reset: <SettingReset bound={bound} />,
  };
}

/**
 * Standard settings card: rounded bordered section with a title, optional description,
 * optional header actions (status badges, small buttons) and body content.
 * `settingId` wires the card to settings search (`data-settings-search-target`) and, for an
 * item bound to a setting, shows the changed dot and reset button. An advanced item's card
 * renders nothing until its page shows advanced rows. `searchTarget` is the
 * older name for the same id.
 */
export function SettingsCard({
  title,
  description,
  actions,
  settingId,
  searchTarget,
  className,
  children,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly settingId?: string;
  /** @deprecated Use `settingId`. */
  readonly searchTarget?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const id = settingId ?? searchTarget;
  const bound = useBoundSetting(id);
  const hidden = useHiddenAsAdvanced(id);
  if (hidden) return null;
  const reset = bound ? <SettingReset bound={bound} /> : null;
  return (
    <section
      className={cn("rounded-xl border border-border bg-card p-5", className)}
      data-settings-search-target={id}
    >
      <div
        // The header is the card's own hover group, so hovering one of its rows reveals only
        // that row's reset button, not the card's or its siblings'.
        className={cn(
          "mb-4",
          bound && "group/setting-row",
          actions || reset
            ? "flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
            : undefined,
        )}
      >
        <div className="min-w-0">
          <SettingTitle
            as="h2"
            className="text-sm font-semibold text-foreground"
            title={title}
            bound={bound}
          />
          {description ? <p className="mt-1 text-ui text-muted-foreground">{description}</p> : null}
        </div>
        {actions || reset ? (
          <div className="flex flex-wrap items-center gap-2">
            {reset}
            {actions}
          </div>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/**
 * Standard settings row: a title, optional description and a right-aligned
 * control (switch, select, button), separated from the next row by a hairline
 * divider rather than its own box. Wide editors (textareas, lists) go in
 * `children`, which renders full width below the title. `settingId` works as on
 * `SettingsCard`.
 */
export function SettingsRow({
  title,
  description,
  control,
  settingId,
  searchTarget,
  className,
  keepMountedWhenHidden = false,
  children,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly control?: ReactNode;
  readonly settingId?: string;
  /** @deprecated Use `settingId`. */
  readonly searchTarget?: string;
  readonly className?: string;
  /**
   * While hidden as advanced, keep the row mounted (and its editor's unsaved draft) instead
   * of unmounting it.
   */
  readonly keepMountedWhenHidden?: boolean;
  readonly children?: ReactNode;
}) {
  const id = settingId ?? searchTarget;
  const bound = useBoundSetting(id);
  const hidden = useHiddenAsAdvanced(id);
  if (hidden && !keepMountedWhenHidden) return null;
  const heading = (
    <div className="min-w-0 flex-[1_1_14rem]">
      <SettingTitle
        as="p"
        className="text-sm font-medium text-foreground"
        title={title}
        bound={bound}
      />
      {description ? <p className="text-ui text-muted-foreground">{description}</p> : null}
    </div>
  );
  const controls =
    control || bound ? (
      <div className="flex shrink-0 items-center gap-1">
        {bound ? <SettingReset bound={bound} /> : null}
        {control}
      </div>
    ) : null;
  if (children) {
    return (
      <div
        className={cn("group/setting-row border-b border-border py-2 last:border-b-0", className)}
        data-settings-search-target={id}
        hidden={hidden}
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          {heading}
          {controls}
        </div>
        <div className="mt-2">{children}</div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "group/setting-row flex flex-wrap items-center justify-between gap-4 border-b border-border py-2 last:border-b-0",
        className,
      )}
      data-settings-search-target={id}
      hidden={hidden}
    >
      {heading}
      {controls ?? <div className="shrink-0" />}
    </div>
  );
}

/**
 * Hides custom markup for an advanced item while its page hides advanced rows. Rows and
 * cards with a `settingId` do this themselves; this is for anything else.
 */
export function SettingsAdvancedGate({
  settingId,
  keepMounted = false,
  children,
}: {
  readonly settingId: string;
  /**
   * Hide instead of unmounting, for editors whose unsaved draft lives in component state,
   * so turning "Show advanced" off and on keeps what the user typed.
   */
  readonly keepMounted?: boolean;
  readonly children: ReactNode;
}) {
  const hidden = useHiddenAsAdvanced(settingId);
  if (keepMounted) return <div hidden={hidden}>{children}</div>;
  return hidden ? null : children;
}

/** Whether an advanced row is hidden right now, for card actions that would reset it. */
export function useSettingHiddenAsAdvanced(settingId: string): boolean {
  return useHiddenAsAdvanced(settingId);
}
