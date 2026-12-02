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
 * Standard settings card: rounded bordered section with a title, optional description,
 * optional header actions (status badges, small buttons) and body content.
 * `settingId` wires the card to settings search (`data-settings-search-target`) and, for an
 * item bound to a setting, shows the changed dot and reset button. `searchTarget` is the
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
  const reset = bound ? <SettingReset bound={bound} /> : null;
  return (
    <section
      className={cn("group/setting rounded-xl border border-border bg-card p-5", className)}
      data-settings-search-target={id}
    >
      <div
        className={cn(
          "mb-4",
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
  children,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly control?: ReactNode;
  readonly settingId?: string;
  /** @deprecated Use `settingId`. */
  readonly searchTarget?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const id = settingId ?? searchTarget;
  const bound = useBoundSetting(id);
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
        className={cn("group/setting border-b border-border py-2 last:border-b-0", className)}
        data-settings-search-target={id}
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
        "group/setting flex flex-wrap items-center justify-between gap-4 border-b border-border py-2 last:border-b-0",
        className,
      )}
      data-settings-search-target={id}
    >
      {heading}
      {controls ?? <div className="shrink-0" />}
    </div>
  );
}
