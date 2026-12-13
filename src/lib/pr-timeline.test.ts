import { describe, expect, it } from "vitest";
import type { PrComment, PrCommit, PrDetails } from "../types";
import { buildPrTimeline } from "./pr-timeline";

const commit = (oid: string, at: string): PrCommit => ({
  oid,
  headline: `commit ${oid}`,
  committed_at: at,
  author: "nnthnn",
});

const comment = (
  id: string,
  at: string,
  extra: Partial<PrComment> = {},
): PrComment => ({
  id,
  author: "sarah",
  body: "text",
  created_at: at,
  url: "",
  review_state: "",
  ...extra,
});

const details = (extra: Partial<PrDetails>): PrDetails => ({
  number: 1,
  head_sha: null,
  title: "t",
  body: "b",
  author: "nnthnn",
  review_decision: "",
  comments: [],
  reviews: [],
  created_at: "2026-12-12T10:00:00Z",
  commits: [],
  ...extra,
});

const kinds = (d: PrDetails) =>
  buildPrTimeline(d).map((item) =>
    item.kind === "commits"
      ? `commits(${item.commits.map((c) => c.oid).join(",")})`
      : item.kind,
  );

describe("buildPrTimeline", () => {
  it("opens with the PR, then the commits pushed before it was opened", () => {
    expect(
      kinds(
        details({
          commits: [
            commit("a", "2026-12-12T09:00:00Z"),
            commit("b", "2026-12-12T09:30:00Z"),
          ],
        }),
      ),
    ).toEqual(["opened", "commits(a,b)"]);
  });

  it("splits commits into runs around the conversation", () => {
    expect(
      kinds(
        details({
          commits: [
            commit("a", "2026-12-12T10:10:00Z"),
            commit("b", "2026-12-12T10:20:00Z"),
            commit("c", "2026-12-12T12:00:00Z"),
          ],
          comments: [
            comment("review:1", "2026-12-12T11:00:00Z", {
              review_state: "CHANGES_REQUESTED",
            }),
          ],
          reviews: [
            {
              author: "sarah",
              state: "CHANGES_REQUESTED",
              submitted_at: "2026-12-12T11:00:00Z",
            },
            {
              author: "sarah",
              state: "APPROVED",
              submitted_at: "2026-12-12T13:00:00Z",
            },
          ],
        }),
      ),
    ).toEqual(["opened", "commits(a,b)", "comment", "commits(c)", "review"]);
  });

  it("gives a review with a card no second line, and drops a bare 'commented' review", () => {
    const items = buildPrTimeline(
      details({
        comments: [
          comment("review:1", "2026-12-12T11:00:00Z", {
            author: "Sarah",
            review_state: "APPROVED",
          }),
        ],
        reviews: [
          // The same review as the card above (login casing differs).
          {
            author: "sarah",
            state: "APPROVED",
            submitted_at: "2026-12-12T11:00:00Z",
          },
          {
            author: "sam",
            state: "COMMENTED",
            submitted_at: "2026-12-12T12:00:00Z",
          },
        ],
      }),
    );
    expect(items.map((i) => i.kind)).toEqual(["opened", "comment"]);
  });

  it("still builds a timeline for a record with no opening time or commits", () => {
    expect(
      kinds(
        details({
          created_at: undefined,
          commits: undefined,
          comments: [comment("c1", "2026-12-12T11:00:00Z")],
        }),
      ),
    ).toEqual(["comment"]);
  });

  it("tells reviews apart by id, not by who and when", () => {
    const items = buildPrTimeline(
      details({
        comments: [
          comment("review:PRR_1", "2026-12-12T11:00:00Z", {
            review_state: "COMMENTED",
          }),
        ],
        reviews: [
          {
            id: "review:PRR_1",
            author: "sarah",
            state: "COMMENTED",
            submitted_at: "2026-12-12T11:00:00Z",
          },
          // Same reviewer, same second, a different review: it still gets
          // its own line.
          {
            id: "review:PRR_2",
            author: "sarah",
            state: "APPROVED",
            submitted_at: "2026-12-12T11:00:00Z",
          },
        ],
      }),
    );
    expect(items.map((i) => i.kind)).toEqual(["opened", "comment", "review"]);
  });

  it("gives a dismissed review no line of its own", () => {
    expect(
      kinds(
        details({
          reviews: [
            {
              id: "review:PRR_1",
              author: "sarah",
              state: "DISMISSED",
              submitted_at: "2026-12-12T11:00:00Z",
            },
          ],
        }),
      ),
    ).toEqual(["opened"]);
  });
});
