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

  it("puts each review thread on the timeline by its root comment, not inside a review", () => {
    const items = buildPrTimeline(
      details({
        comments: [
          comment("review:bot", "2026-12-12T11:00:00Z", {
            author: "cursor",
            body: "found 2 issues",
            review_state: "COMMENTED",
          }),
        ],
        review_threads: [
          {
            id: "PRRT_1",
            resolved: true,
            path: "a.ts",
            line: 3,
            comments: [
              {
                ...comment("PRRC_1", "2026-12-12T11:00:00Z", {
                  author: "cursor",
                  body: "finding 1",
                }),
                location: { path: "a.ts", line: 3 },
              },
              {
                ...comment("PRRC_2", "2026-12-12T11:05:00Z", {
                  author: "mrunia",
                  body: "fine",
                }),
                location: { path: "a.ts", line: 3 },
              },
            ],
          },
          {
            id: "PRRT_2",
            resolved: false,
            path: "b.ts",
            line: 9,
            comments: [
              {
                ...comment("PRRC_3", "2026-12-12T12:00:00Z", {
                  author: "cursor",
                  body: "finding 2",
                }),
                location: { path: "b.ts", line: 9 },
              },
            ],
          },
        ],
      }),
    );
    expect(items.map((i) => i.kind)).toEqual([
      "opened",
      "comment",
      "thread",
      "thread",
    ]);
    const [first, second] = items.filter((i) => i.kind === "thread");
    expect(first.kind === "thread" && first.thread.id).toBe("PRRT_1");
    expect(second.kind === "thread" && second.thread.id).toBe("PRRT_2");
    // A thread's position follows its root comment's time, so the reply at
    // 11:05 doesn't move it after the 12:00 thread.
    expect(first.at).toBe("2026-12-12T11:00:00Z");
  });
});
