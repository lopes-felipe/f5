import { CheckIcon, CopyIcon } from "lucide-react";
import { useRef, type ComponentProps } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { readSelectedMarkdownText } from "../../lib/assistantQuoteSelection";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

type TableFormat = "markdown" | "csv";

function tableText(table: HTMLTableElement, format: TableFormat): string {
  const range = table.ownerDocument.createRange();
  const rows = Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => {
      range.selectNodeContents(cell);
      return readSelectedMarkdownText(cell, range);
    }),
  );
  if (format === "csv") {
    return rows
      .map((row) =>
        row
          .map((cell) => (/[",\r\n]/u.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell))
          .join(","),
      )
      .join("\r\n");
  }
  const header = rows[0];
  if (!header?.length) return "";
  const lines = rows.map(
    (row) =>
      "| " +
      row
        .map((cell) =>
          cell.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/gu, "<br>"),
        )
        .join(" | ") +
      " |",
  );
  lines.splice(1, 0, "| " + header.map(() => "---").join(" | ") + " |");
  return lines.join("\n");
}

export function MarkdownTable({
  wordWrap,
  ...tableProps
}: ComponentProps<"table"> & { wordWrap: boolean }) {
  const tableRef = useRef<HTMLTableElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<TableFormat>({
    timeout: 1200,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: "Could not copy table",
        description: error.message,
      }),
  });
  const copy = (format: TableFormat) => {
    if (tableRef.current) copyToClipboard(tableText(tableRef.current, format), format);
  };

  return (
    <div>
      <div
        className={
          wordWrap
            ? "chat-markdown-table-container chat-markdown-table-wrap"
            : "chat-markdown-table-container"
        }
        data-word-wrap={wordWrap ? "true" : "false"}
      >
        <table {...tableProps} ref={tableRef} />
      </div>
      <div className="-mt-1 flex justify-end" data-assistant-quote-exclude data-thread-find-ignore>
        <Menu>
          <MenuTrigger
            render={<Button size="icon-xs" variant="ghost" />}
            aria-label={isCopied ? "Copied" : "Copy table"}
            title={isCopied ? "Copied" : "Copy table"}
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => copy("markdown")}>Copy as Markdown</MenuItem>
            <MenuItem onClick={() => copy("csv")}>Copy as CSV</MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}
