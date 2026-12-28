import { useRef, type KeyboardEvent } from "react";

/**
 * onKeyDown for an element that acts as a button but cannot be a <button>
 * (a card or row that contains other buttons). Enter and Space click it, as
 * they would a native button. Keys pressed on a nested control are left alone.
 * Pair with role="button" and tabIndex={0}.
 */
export function clickOnEnterOrSpace(e: KeyboardEvent<HTMLElement>): void {
  if (e.target !== e.currentTarget) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    e.currentTarget.click();
  }
}

/**
 * For a drag handle that also moves with the keyboard (WCAG 2.1.1): the move
 * an arrow key asks for, 10 px or 50 px with Shift, or "reset" for Home.
 * Returns null for any other key, so the caller leaves it alone.
 */
export function arrowKeyMove(e: KeyboardEvent<HTMLElement>): { dx: number; dy: number } | "reset" | null {
  const step = e.shiftKey ? 50 : 10;
  switch (e.key) {
    case "ArrowLeft": return { dx: -step, dy: 0 };
    case "ArrowRight": return { dx: step, dy: 0 };
    case "ArrowUp": return { dx: 0, dy: -step };
    case "ArrowDown": return { dx: 0, dy: step };
    case "Home": return "reset";
    default: return null;
  }
}

/**
 * WCAG 2.4.3: a modal must hand focus back to whatever opened it. Radix sends
 * focus to its <XxxTrigger> on close, but a dialog opened from state (an edit
 * button on a card, a menu item, a row action) has no Trigger, and Radix then
 * leaves focus on <body>. These handlers remember the element that had focus
 * when the dialog opened and return focus there on close, unless the caller's
 * own handler already prevented the default. Spread into the Radix Content.
 */
export function useRestoreFocusOnClose<E extends Event>(props: {
  onOpenAutoFocus?: (e: E) => void;
  onCloseAutoFocus?: (e: E) => void;
}): { onOpenAutoFocus: (e: E) => void; onCloseAutoFocus: (e: E) => void } {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: (e: E) => {
      // Radix calls this before it moves focus into the dialog.
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
      props.onOpenAutoFocus?.(e);
    },
    onCloseAutoFocus: (e: E) => {
      props.onCloseAutoFocus?.(e);
      if (e.defaultPrevented) return;
      const el = opener.current;
      opener.current = null;
      if (el && el.isConnected) {
        el.focus({ preventScroll: true });
        // Only take over if the opener could really take focus (not disabled or hidden).
        if (document.activeElement === el) e.preventDefault();
      }
      // Otherwise Radix's default runs: its Trigger, if there is one.
    },
  };
}

const TABBABLE =
  'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"]';

/** Elements Tab can reach inside root, in document order. */
export function tabbableElements(root: ParentNode = document): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => {
    if (el.tabIndex < 0 || (el as HTMLButtonElement).disabled) return false;
    if ((el as HTMLInputElement).type === "hidden") return false;
    if (el.closest("[hidden],[inert]")) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden";
  });
}

/**
 * WCAG 2.4.3 / 2.1.2 for non-modal popups (Radix Popover): Radix loops Tab
 * inside the content, so keyboard users can only leave with Escape. This makes
 * Tab past the last control (or Shift+Tab before the first) close the popup
 * and carry on in the page's tab order. Spread into PopoverPrimitive.Content.
 */
export function useTabOutCloses<K extends { key: string; shiftKey: boolean; defaultPrevented: boolean; currentTarget: EventTarget; preventDefault(): void }, C extends Event>(props: {
  onKeyDown?: (e: K) => void;
  onCloseAutoFocus?: (e: C) => void;
}): { onKeyDown: (e: K) => void; onCloseAutoFocus: (e: C) => void } {
  const exit = useRef<0 | 1 | -1>(0);
  return {
    onKeyDown: (e: K) => {
      props.onKeyDown?.(e);
      if (e.defaultPrevented || e.key !== "Tab") return;
      const content = e.currentTarget as HTMLElement;
      const items = tabbableElements(content);
      const active = content.ownerDocument.activeElement;
      const leaving = items.length === 0
        || (e.shiftKey ? active === items[0] || active === content : active === items[items.length - 1]);
      if (!leaving) return;
      e.preventDefault();
      exit.current = e.shiftKey ? -1 : 1;
      // Radix closes the top layer on Escape and then returns focus to the trigger.
      content.ownerDocument.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    },
    onCloseAutoFocus: (e: C) => {
      props.onCloseAutoFocus?.(e);
      const dir = exit.current;
      exit.current = 0;
      if (dir !== 1 || e.defaultPrevented) return;
      // Shift+Tab out: focus stays on the trigger, just before the popup.
      // Tab out: once Radix has focused the trigger, move one step on from it.
      setTimeout(() => {
        const from = document.activeElement;
        if (!(from instanceof HTMLElement)) return;
        const all = tabbableElements(document);
        const next = all[all.indexOf(from) + 1];
        next?.focus();
      }, 0);
    },
  };
}
