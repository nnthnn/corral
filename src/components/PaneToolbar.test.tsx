import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PaneState, PaneToolbar } from "./PaneToolbar";

describe("PaneToolbar", () => {
  it("puts the state on the left and the actions on the right", () => {
    const { container } = render(
      <PaneToolbar state={<span>left</span>}>
        <button type="button">act</button>
      </PaneToolbar>,
    );
    const row = container.querySelector(".pane-toolbar");
    expect(row?.firstElementChild).toHaveTextContent("left");
    expect(row?.lastElementChild).toHaveTextContent("act");
    expect(row?.lastElementChild).toHaveClass("ml-auto");
  });

  it("draws no empty left side without a state", () => {
    const { container } = render(
      <PaneToolbar>
        <button type="button">act</button>
      </PaneToolbar>,
    );
    expect(container.querySelector(".pane-toolbar")?.children).toHaveLength(1);
  });
});

describe("PaneState", () => {
  it("names the command it's about, after the state", () => {
    const { container } = render(
      <PaneState tone="ok" text="Finished" command="pnpm dev" />,
    );
    expect(container.firstElementChild).toHaveTextContent(
      "Finished · pnpm dev",
    );
    expect(container.firstElementChild).toHaveAttribute("data-tone", "ok");
  });

  it("carries the full command as a title, for when it's cut short", () => {
    render(
      <PaneState tone="running" text="Running" command="just run-dev --x" />,
    );
    expect(screen.getByTitle("just run-dev --x")).toBeInTheDocument();
  });

  it("leaves the separator out without a command", () => {
    render(<PaneState tone="idle" text="Nothing running" />);
    expect(screen.getByText("Nothing running").parentElement).toHaveTextContent(
      /^Nothing running$/,
    );
  });

  it("marks each tone differently", () => {
    const marks = (["running", "ok", "failed", "idle"] as const).map((tone) => {
      const { container, unmount } = render(<PaneState tone={tone} text="x" />);
      const html =
        container.querySelector(".pane-state")?.firstElementChild?.outerHTML;
      unmount();
      return html;
    });
    expect(new Set(marks).size).toBe(4);
  });
});
