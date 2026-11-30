import { CopyIcon } from "lucide-react";
import { useRef, type ComponentProps } from "react";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { canCopyImageToClipboard, copyPngToClipboard } from "./imageAttachmentActions";

export function MarkdownTable({
  wordWrap,
  ...props
}: ComponentProps<"table"> & { wordWrap: boolean }) {
  const table = useRef<HTMLTableElement>(null);
  return (
    <div className="group/table relative">
      <div
        className={`chat-markdown-table-container${wordWrap ? " chat-markdown-table-wrap" : ""}`}
        data-word-wrap={wordWrap ? "true" : "false"}
      >
        <table {...props} ref={table} />
      </div>
      {canCopyImageToClipboard() ? (
        <div
          data-thread-find-ignore
          className="absolute top-1 right-1 opacity-0 group-hover/table:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
        >
          <Menu>
            <MenuTrigger
              render={<Button size="icon-xs" variant="outline" aria-label="Copy table" />}
            >
              <CopyIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                onClick={() => {
                  const element = table.current;
                  if (!element) return;
                  void copyPngToClipboard(() =>
                    import("./tablePng").then(({ renderTablePng }) => renderTablePng(element)),
                  ).then(
                    () => toastManager.add({ type: "success", title: "Table copied" }),
                    (error: unknown) =>
                      toastManager.add({
                        type: "error",
                        title: "Unable to copy table",
                        description: error instanceof Error ? error.message : undefined,
                      }),
                  );
                }}
              >
                Copy as PNG
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      ) : null}
    </div>
  );
}
