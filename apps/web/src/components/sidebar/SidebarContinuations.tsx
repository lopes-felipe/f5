import { ChevronRightIcon, UnlinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { SIDEBAR_TREE_LEVEL_CLASS_NAME } from "../Sidebar.logic";
import { SidebarMenuSub, SidebarMenuSubItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SidebarTreeParentContext, useSidebarTreeRowProps } from "./sidebarTreeRow";

export function SidebarContinuations(props: {
  id: string;
  title: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const row = useSidebarTreeRowProps(props.id);
  return (
    <SidebarMenuSubItem className="ms-4 border-l border-sidebar-border">
      <button
        type="button"
        {...row}
        aria-label={props.title + " continuations (" + props.count + ")"}
        aria-expanded={props.expanded}
        className="flex h-6 w-full items-center gap-1.5 rounded-md ps-2 pe-3 text-2xs text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={props.onToggle}
      >
        <ChevronRightIcon className={cn("size-3.5", props.expanded && "rotate-90")} />
        Continuations <span className="tabular-nums">{props.count}</span>
        <span className="ms-1 h-px grow bg-sidebar-border" />
      </button>
      {props.expanded && (
        <SidebarTreeParentContext.Provider value={props.id}>
          <SidebarMenuSub className={cn(SIDEBAR_TREE_LEVEL_CLASS_NAME, "ms-0 border-l-0")}>
            {props.children}
          </SidebarMenuSub>
        </SidebarTreeParentContext.Provider>
      )}
    </SidebarMenuSubItem>
  );
}

export function UnlinkContinuation({ title, onUnlink }: { title: string; onUnlink: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={"Unlink " + title + " from source"}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 group-hover/thread-row:opacity-100 group-hover/workflow-row:opacity-100 group-focus-within/thread-row:opacity-100 group-focus-within/workflow-row:opacity-100 hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:opacity-100"
            onClick={(event) => {
              event.stopPropagation();
              onUnlink();
            }}
          >
            <UnlinkIcon className="size-3.5" />
          </button>
        }
      />
      <TooltipPopup side="top">Unlink from source in sidebar</TooltipPopup>
    </Tooltip>
  );
}
