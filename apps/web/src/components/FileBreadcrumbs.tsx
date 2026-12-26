import type { ThreadId } from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { projectListDirectoryQueryOptions } from "../lib/projectReactQuery";
import { useRightPanelStore } from "../rightPanelStore";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "./ui/popover";

function HomeFolderBreadcrumb(props: {
  label: string;
  path: string;
  onOpenFile: (path: string) => void;
}) {
  const [directory, setDirectory] = useState<string | null>(null);
  const entries = useQuery(
    projectListDirectoryQueryOptions({
      cwd: directory,
      relativePath: "",
      includeIgnored: true,
      limit: 250,
    }),
  );
  return (
    <Popover
      open={directory !== null}
      onOpenChange={(open) => setDirectory(open ? props.path : null)}
    >
      <PopoverTrigger className="hover:underline">{props.label}</PopoverTrigger>
      <PopoverPopup align="start" className="w-64">
        <div className="max-h-64 overflow-y-auto text-xs">
          <p className="mb-1 truncate font-medium">{directory}</p>
          {entries.isError ? <p role="alert">Unable to list this folder.</p> : null}
          {entries.isLoading ? <p>Loading files…</p> : null}
          {entries.data?.entries.length === 0 ? <p>This folder is empty.</p> : null}
          {entries.data?.entries.map((entry) => {
            const path = directory + "/" + entry.path;
            const className = "block w-full truncate rounded px-2 py-1 text-left hover:bg-accent";
            return entry.kind === "directory" ? (
              <button
                key={entry.path}
                type="button"
                className={className}
                onClick={() => setDirectory(path)}
              >
                {entry.path}/
              </button>
            ) : (
              <PopoverClose
                key={entry.path}
                className={className}
                onClick={() => props.onOpenFile(path)}
              >
                {entry.path}
              </PopoverClose>
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function FileBreadcrumbs({
  path,
  threadId,
  onOpenHostFile,
}: {
  path: string;
  threadId?: ThreadId;
  onOpenHostFile?: (path: string) => void;
}) {
  const parts = path.replaceAll("\\", "/").split("/");
  return (
    <nav
      aria-label="File location"
      className="flex min-w-0 flex-wrap items-center gap-1 text-2xs text-muted-foreground"
    >
      {parts.map((part, index) => (
        <span key={parts.slice(0, index + 1).join("/")}>
          {index > 0 && <span aria-hidden="true"> / </span>}
          {onOpenHostFile && index < parts.length - 1 ? (
            <HomeFolderBreadcrumb
              label={part}
              path={parts.slice(0, index + 1).join("/")}
              onOpenFile={onOpenHostFile}
            />
          ) : threadId && index < parts.length - 1 ? (
            <button
              className="hover:underline"
              onClick={() =>
                useRightPanelStore
                  .getState()
                  .openDirectory(threadId, parts.slice(0, index + 1).join("/"))
              }
            >
              {part}
            </button>
          ) : (
            <span>{part}</span>
          )}
        </span>
      ))}
    </nav>
  );
}
