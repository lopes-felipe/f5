import "../../index.css";

import { page, userEvent } from "vitest/browser";
import { expect, it } from "vitest";
import { render } from "vitest-browser-react";

import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "./tooltip";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";

it("restores the enclosing tooltip when leaving a nested trigger", async () => {
  await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger render={<div />} label="Thread details">
        <span>Thread title</span>
        <SharedTooltipTrigger
          render={
            <button type="button" data-slot="snooze-action">
              Snooze
            </button>
          }
          label="Snooze thread"
        />
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  const title = page.getByText("Thread title");
  await userEvent.hover(title);
  await expect.element(page.getByText("Thread details")).toBeVisible();
  const snooze = page.getByRole("button", { name: "Snooze" });
  await expect.element(snooze).toHaveAttribute("data-slot", "snooze-action");
  await userEvent.hover(snooze);
  await expect.element(page.getByText("Snooze thread")).toBeVisible();
  await userEvent.hover(title);
  await expect.element(page.getByText("Thread details")).toBeVisible();
});

function Fixture() {
  return (
    <TooltipScrollDismissArea>
      <div data-testid="scroller" style={{ height: 120, overflowY: "auto" }}>
        <Tooltip>
          <TooltipTrigger delay={0} render={<button type="button" />}>
            Hover me
          </TooltipTrigger>
          <TooltipPopup>Row details</TooltipPopup>
        </Tooltip>
        <div style={{ height: 600 }} />
      </div>
    </TooltipScrollDismissArea>
  );
}

// The scroll event is dispatched without moving the content: Chromium's own synthetic
// mousemove after a real scroll arrives later (and not during momentum scrolling), so only the
// dismiss area can close the tooltip here.
it("closes a hovered tooltip when its area scrolls but keeps a focused one", async () => {
  await render(<Fixture />);
  const trigger = page.getByRole("button", { name: "Hover me" });
  const scroller = page.getByTestId("scroller").element() as HTMLElement;
  const popup = page.getByText("Row details");

  await userEvent.hover(trigger);
  await expect.element(popup).toBeVisible();
  scroller.dispatchEvent(new Event("scroll"));
  await expect.element(popup).not.toBeInTheDocument();

  await userEvent.unhover(trigger);
  (trigger.element() as HTMLElement).focus();
  await expect.element(popup).toBeVisible();
  await userEvent.hover(trigger);
  scroller.dispatchEvent(new Event("scroll"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await expect.element(popup).toBeVisible();
});
