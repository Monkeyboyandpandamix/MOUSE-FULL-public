import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PanelErrorBoundary } from "./PanelErrorBoundary";

const state = { broken: true };
function Panel() {
  if (state.broken) throw new Error("cannot read properties of null (reading 'length')");
  return <p>panel content</p>;
}

function Layout({ tab = "a" }: { tab?: string }) {
  return (
    <div>
      <button type="button">Emergency LAND</button>
      <PanelErrorBoundary label="Settings" resetKey={tab}>
        <Panel />
      </PanelErrorBoundary>
    </div>
  );
}

describe("PanelErrorBoundary", () => {
  it("keeps a panel crash inside the panel; the rest of the GCS stays up", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.broken = true;
    render(<Layout />);
    expect(screen.getByRole("alert")).toHaveTextContent("Settings hit an error");
    expect(screen.getByRole("alert")).toHaveTextContent("reading 'length'");
    expect(screen.getByRole("button", { name: "Emergency LAND" })).toBeInTheDocument();
  });

  it("Try again renders the panel afresh", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.broken = true;
    render(<Layout />);
    state.broken = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("panel content")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("changing the reset key (another tab) clears the error", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.broken = true;
    const view = render(<Layout tab="a" />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    state.broken = false;
    view.rerender(<Layout tab="b" />);
    expect(screen.getByText("panel content")).toBeInTheDocument();
  });
});
