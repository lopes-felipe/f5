import {
  type McpComposerPrompt,
  type McpComposerResource,
  type ProjectEntry,
} from "@t3tools/contracts";
import { memo } from "react";
import {
  type ComposerPathSearchTarget,
  type ComposerSlashCommand,
  type ComposerTriggerKind,
} from "../../composer-logic";
import { BotIcon, FileTextIcon, MessageSquareTextIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { Command, CommandItem, CommandList } from "../ui/command";
import { VscodeEntryIcon } from "./VscodeEntryIcon";

export type ComposerCommandItem =
  | {
      id: string;
      type: "model";
      instanceId: string;
      model: string;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "path";
      path: string;
      pathKind: ProjectEntry["kind"];
      searchTarget: ComposerPathSearchTarget;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "slash-command";
      command: ComposerSlashCommand;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "skill";
      name: string;
      label: string;
      description: string;
      argumentHint: string | null;
      /** Catalog the entry came from; session and instance catalogs are private. */
      source?: "session" | "instance" | "project";
    }
  | {
      id: string;
      type: "mcp-prompt";
      serverName: string;
      prompt: McpComposerPrompt;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "mcp-resource";
      serverName: string;
      resource: McpComposerResource;
      label: string;
      description: string;
    };

/** The editor's aria-activedescendant target for one suggestion in one composer's list. */
export function composerSuggestionOptionId(listId: string, itemId: string): string {
  // JSON escapes lone UTF-16 surrogates before URI encoding without losing identity.
  return `${listId}-${encodeURIComponent(JSON.stringify(itemId))}`;
}

export function composerCommandMenuEmptyText(
  isLoading: boolean,
  triggerKind: ComposerTriggerKind | null,
): string {
  if (isLoading) return "Searching workspace files...";
  return triggerKind === "path" ? "No matching files or folders." : "No matching command.";
}

const LISTBOX_LABEL_BY_TRIGGER: Record<ComposerTriggerKind, string> = {
  path: "Files and folders",
  "slash-command": "Commands",
  skill: "Skills",
};

const SKILL_SOURCE_LABELS = {
  session: "session",
  instance: "instance",
  project: "project",
} as const;

export const ComposerCommandMenu = memo(function ComposerCommandMenu(props: {
  listId: string;
  items: ComposerCommandItem[];
  resolvedTheme: "light" | "dark";
  isLoading: boolean;
  triggerKind: ComposerTriggerKind | null;
  activeItemId: string | null;
  onHighlightedItemChange: (itemId: string | null) => void;
  onSelect: (item: ComposerCommandItem) => void;
}) {
  return (
    <Command
      mode="none"
      onItemHighlighted={(highlightedValue, details) => {
        // The composer owns the default selection. Only user navigation sets an explicit one.
        if (details.reason === "none") return;
        props.onHighlightedItemChange(
          typeof highlightedValue === "string" ? highlightedValue : null,
        );
      }}
    >
      <div className="relative overflow-hidden rounded-xl border border-border/80 bg-popover/96 shadow-lg/8 backdrop-blur-xs">
        <CommandList
          id={props.listId}
          aria-label={props.triggerKind ? LISTBOX_LABEL_BY_TRIGGER[props.triggerKind] : undefined}
          className={cn(
            "max-h-64",
            props.isLoading && props.triggerKind === "path" && "opacity-50",
          )}
          aria-busy={props.isLoading}
        >
          {props.items.map((item) => (
            <ComposerCommandMenuItem
              key={item.id}
              optionId={composerSuggestionOptionId(props.listId, item.id)}
              item={item}
              resolvedTheme={props.resolvedTheme}
              isActive={props.activeItemId === item.id}
              onSelect={props.onSelect}
            />
          ))}
        </CommandList>
        {props.items.length === 0 && (
          <p className="px-3 py-2 text-muted-foreground text-xs">
            {composerCommandMenuEmptyText(props.isLoading, props.triggerKind)}
          </p>
        )}
      </div>
    </Command>
  );
});

const ComposerCommandMenuItem = memo(function ComposerCommandMenuItem(props: {
  optionId: string;
  item: ComposerCommandItem;
  resolvedTheme: "light" | "dark";
  isActive: boolean;
  onSelect: (item: ComposerCommandItem) => void;
}) {
  return (
    <CommandItem
      render={<div id={props.optionId} />}
      aria-selected={props.isActive}
      value={props.item.id}
      className={cn(
        "cursor-pointer select-none gap-2",
        props.isActive && "bg-accent text-accent-foreground",
      )}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        props.onSelect(props.item);
      }}
    >
      {props.item.type === "path" ? (
        <VscodeEntryIcon
          pathValue={props.item.path}
          kind={props.item.pathKind}
          theme={props.resolvedTheme}
        />
      ) : null}
      {props.item.type === "slash-command" ? (
        <BotIcon className="size-4 shrink-0 text-muted-foreground" />
      ) : null}
      {props.item.type === "skill" ? (
        <BotIcon className="size-4 shrink-0 text-muted-foreground" />
      ) : null}
      {props.item.type === "model" ? (
        <BotIcon className="size-4 shrink-0 text-muted-foreground" />
      ) : null}
      {props.item.type === "mcp-prompt" ? (
        <MessageSquareTextIcon className="size-4 shrink-0 text-muted-foreground" />
      ) : null}
      {props.item.type === "mcp-resource" ? (
        <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
      ) : null}
      {/* The name wins the space; the description takes what is left. */}
      <span className="flex min-w-0 max-w-[60%] shrink-0 items-center gap-1.5">
        <span className="truncate">{props.item.label}</span>
      </span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
        {props.item.description}
      </span>
      {props.item.type === "skill" && props.item.argumentHint ? (
        <span className="truncate text-2xs text-muted-foreground">{props.item.argumentHint}</span>
      ) : null}
      {props.item.type === "mcp-prompt" || props.item.type === "mcp-resource" ? (
        <span
          className="shrink-0 rounded-sm border border-border/60 px-1 text-2xs text-muted-foreground"
          title={`From the MCP server ${props.item.serverName}`}
        >
          MCP
        </span>
      ) : null}
      {props.item.type === "skill" && props.item.source ? (
        <span
          className="shrink-0 rounded-sm border border-border/60 px-1 text-2xs text-muted-foreground"
          title={`From the ${SKILL_SOURCE_LABELS[props.item.source]} catalog`}
        >
          {SKILL_SOURCE_LABELS[props.item.source]}
        </span>
      ) : null}
    </CommandItem>
  );
});
