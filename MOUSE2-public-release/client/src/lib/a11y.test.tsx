import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { arrowKeyMove, clickOnEnterOrSpace } from "./a11y";

function Card({ onActivate, onInner }: { onActivate: () => void; onInner: () => void }) {
  return (
    <div role="button" tabIndex={0} aria-label="card" onClick={onActivate} onKeyDown={clickOnEnterOrSpace}>
      <button type="button" onClick={(e) => { e.stopPropagation(); onInner(); }}>inner</button>
    </div>
  );
}

describe("clickOnEnterOrSpace", () => {
  it("activates the card with Enter and Space, not other keys", async () => {
    const user = userEvent.setup();
    const onActivate = vi.fn();
    render(<Card onActivate={onActivate} onInner={() => {}} />);
    screen.getByRole("button", { name: "card" }).focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    await user.keyboard("a");
    expect(onActivate).toHaveBeenCalledTimes(2);
  });

  it("leaves keys pressed on a nested control to that control", async () => {
    const user = userEvent.setup();
    const onActivate = vi.fn();
    const onInner = vi.fn();
    render(<Card onActivate={onActivate} onInner={onInner} />);
    screen.getByRole("button", { name: "inner" }).focus();
    await user.keyboard("{Enter}");
    expect(onInner).toHaveBeenCalledTimes(1);
    expect(onActivate).not.toHaveBeenCalled();
  });
});

describe("arrowKeyMove", () => {
  it("steps 10 px, 50 px with Shift, resets on Home and ignores other keys", async () => {
    const user = userEvent.setup();
    const moves: unknown[] = [];
    render(<div tabIndex={0} aria-label="handle" onKeyDown={(e) => { if (e.key !== "Shift") moves.push(arrowKeyMove(e)); }} />);
    screen.getByLabelText("handle").focus();
    await user.keyboard("{ArrowLeft}{ArrowDown}{Shift>}{ArrowRight}{ArrowUp}{/Shift}{Home}x");
    expect(moves).toEqual([
      { dx: -10, dy: 0 }, { dx: 0, dy: 10 }, { dx: 50, dy: 0 }, { dx: 0, dy: -50 }, "reset", null,
    ]);
  });
});
