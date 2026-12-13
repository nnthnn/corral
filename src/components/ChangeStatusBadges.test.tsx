import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChangeStat } from "./ChangeStatusBadges";

afterEach(cleanup);

describe("ChangeStat", () => {
  it("renders both sides when both are non-zero", () => {
    const { getByText } = render(
      <ChangeStat file={{ added: 5, removed: 2 }} />,
    );
    expect(getByText("+5")).toBeInTheDocument();
    expect(getByText("-2")).toBeInTheDocument();
  });

  it("omits a zero side", () => {
    const { getByText, queryByText } = render(
      <ChangeStat file={{ added: 5, removed: 0 }} />,
    );
    expect(getByText("+5")).toBeInTheDocument();
    expect(queryByText("-0")).not.toBeInTheDocument();
  });
});
