/**
 * WCAG 2.4.3 / 2.1.2 guards for the modal wrappers: focus is trapped while a
 * dialog is open and goes back to whatever opened it on close, including the
 * many dialogs here that are opened from state with no <DialogTrigger>.
 */
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "./dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle,
} from "./alert-dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "./sheet";

function StateOpened({ kind }: { kind: "dialog" | "alert" | "sheet" }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button">before</button>
      <button type="button" onClick={() => setOpen(true)}>Edit drone</button>
      {kind === "dialog" && (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent>
            <DialogTitle>Edit</DialogTitle>
            <DialogDescription>d</DialogDescription>
            <input aria-label="Name" />
            <button type="button" onClick={() => setOpen(false)}>Save</button>
          </DialogContent>
        </Dialog>
      )}
      {kind === "alert" && (
        <AlertDialog open={open} onOpenChange={setOpen}>
          <AlertDialogContent>
            <AlertDialogTitle>Delete?</AlertDialogTitle>
            <AlertDialogDescription>d</AlertDialogDescription>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction>Delete</AlertDialogAction>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {kind === "sheet" && (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent>
            <SheetTitle>Panel</SheetTitle>
            <SheetDescription>d</SheetDescription>
            <button type="button" onClick={() => setOpen(false)}>Save</button>
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}

describe("modal focus return", () => {
  // Documents why the wrappers need useRestoreFocusOnClose: plain Radix, opened
  // from state, drops focus on <body> when it closes.
  it("raw Radix Dialog without a Trigger loses focus to body (the bug being guarded)", async () => {
    const user = userEvent.setup();
    function Raw() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Edit drone</button>
          <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Content aria-describedby={undefined}>
                <DialogPrimitive.Title>Edit</DialogPrimitive.Title>
                <button type="button" onClick={() => setOpen(false)}>Save</button>
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
        </>
      );
    }
    render(<Raw />);
    await user.click(screen.getByRole("button", { name: "Edit drone" }));
    await user.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(document.body);
  });

  for (const kind of ["dialog", "alert", "sheet"] as const) {
    it(`${kind}: opened from state, returns focus to the opener on close (button and Escape)`, async () => {
      const user = userEvent.setup();
      render(<StateOpened kind={kind} />);
      const opener = screen.getByRole("button", { name: "Edit drone" });

      opener.focus();
      await user.keyboard("{Enter}");
      const dialog = await screen.findByRole(kind === "alert" ? "alertdialog" : "dialog");
      expect(dialog.contains(document.activeElement)).toBe(true);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole(kind === "alert" ? "alertdialog" : "dialog")).toBeNull());
      expect(document.activeElement).toBe(opener);

      await user.click(opener);
      const closeName = kind === "alert" ? "Cancel" : "Save";
      await user.click(await screen.findByRole("button", { name: closeName }));
      await waitFor(() => expect(screen.queryByRole(kind === "alert" ? "alertdialog" : "dialog")).toBeNull());
      expect(document.activeElement).toBe(opener);
    });
  }

  it("dialog traps Tab and Shift+Tab inside while open", async () => {
    const user = userEvent.setup();
    render(<StateOpened kind="dialog" />);
    await user.click(screen.getByRole("button", { name: "Edit drone" }));
    const dialog = await screen.findByRole("dialog");
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    for (let i = 0; i < 6; i++) {
      await user.tab({ shift: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it("still returns focus to a Trigger, and respects a caller's own onCloseAutoFocus", async () => {
    const user = userEvent.setup();
    function WithTrigger() {
      return (
        <>
          <button type="button" id="elsewhere">elsewhere</button>
          <Dialog>
            <DialogTrigger>Open settings</DialogTrigger>
            <DialogContent
              onCloseAutoFocus={(e) => { e.preventDefault(); document.getElementById("elsewhere")!.focus(); }}
            >
              <DialogTitle>S</DialogTitle>
              <DialogDescription>d</DialogDescription>
            </DialogContent>
          </Dialog>
          <Dialog>
            <DialogTrigger>Open plain</DialogTrigger>
            <DialogContent>
              <DialogTitle>P</DialogTitle>
              <DialogDescription>d</DialogDescription>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<WithTrigger />);
    await user.click(screen.getByRole("button", { name: "Open settings" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(document.getElementById("elsewhere"));

    const plain = screen.getByRole("button", { name: "Open plain" });
    await user.click(plain);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(plain);
  });
});
