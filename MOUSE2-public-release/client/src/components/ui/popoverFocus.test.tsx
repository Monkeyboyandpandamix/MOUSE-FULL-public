/**
 * WCAG 2.4.3 / 2.1.2 guard for the non-modal Popover wrapper: Radix loops Tab
 * inside a popover, so before this the only way out was Escape. Tab past the
 * last control, or Shift+Tab before the first, now closes it and moves on.
 */
import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

function Bar() {
  return (
    <>
      <button type="button">before</button>
      <Popover>
        <PopoverTrigger>Diagnostics</PopoverTrigger>
        <PopoverContent aria-label="Diagnostics panel">
          <button type="button">first</button>
          <button type="button">last</button>
        </PopoverContent>
      </Popover>
      <button type="button">after</button>
    </>
  );
}

const panel = () => screen.queryByRole("dialog", { name: "Diagnostics panel" });

describe("Popover keyboard exit", () => {
  it("Tab past the last control closes it and focuses the next control after the trigger", async () => {
    const user = userEvent.setup();
    render(<Bar />);
    await user.click(screen.getByRole("button", { name: "Diagnostics" }));
    await waitFor(() => expect(panel()).not.toBeNull());
    screen.getByRole("button", { name: "last" }).focus();
    await user.tab();
    await waitFor(() => expect(panel()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "after" })));
  });

  it("Shift+Tab before the first control closes it and returns to the trigger", async () => {
    const user = userEvent.setup();
    render(<Bar />);
    const trigger = screen.getByRole("button", { name: "Diagnostics" });
    await user.click(trigger);
    await waitFor(() => expect(panel()).not.toBeNull());
    screen.getByRole("button", { name: "first" }).focus();
    await user.tab({ shift: true });
    await waitFor(() => expect(panel()).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("Tab between inner controls stays inside, and Escape still closes to the trigger", async () => {
    const user = userEvent.setup();
    render(<Bar />);
    const trigger = screen.getByRole("button", { name: "Diagnostics" });
    await user.click(trigger);
    await waitFor(() => expect(panel()).not.toBeNull());
    screen.getByRole("button", { name: "first" }).focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "last" }));
    expect(panel()).not.toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(panel()).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});
