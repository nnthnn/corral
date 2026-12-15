import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { GithubIssue, LinearIssue } from "../types";
import {
  attachGithubIssueToAgent,
  attachIssueToAgent,
  formatGithubIssueAttachment,
  formatIssueAttachment,
  githubIssueRef,
  issueAttachmentPrompt,
} from "./linear";
import { invoke } from "./tauri";
import * as toasts from "./toasts";

vi.mock("./tauri", () => ({ invoke: vi.fn() }));
vi.mock("./toasts", () => ({
  showError: vi.fn(),
  showInfo: vi.fn(),
  showSuccess: vi.fn(),
}));

const issue: LinearIssue = {
  id: "uuid-1",
  identifier: "ENG-123",
  title: "Fix login timeout",
  description: "Sessions expire too early.\n\nRepro steps…",
  url: "https://linear.app/acme/issue/ENG-123",
  state: { name: "In Progress", color: "#e2e2e2" },
  team: "Engineering",
  project: { name: "Q3 Auth", color: "#5e6ad2" },
  assignee: "Ada",
  priority: "High",
  labels: ["bug", "auth"],
};

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(toasts.showError).mockReset();
  vi.mocked(toasts.showSuccess).mockReset();
  vi.mocked(toasts.showInfo).mockReset();
});

describe("formatIssueAttachment", () => {
  it("renders the ticket header, metadata, and body as markdown", () => {
    const text = formatIssueAttachment(issue);
    expect(text).toContain("# ENG-123: Fix login timeout");
    expect(text).toContain("- **URL:** https://linear.app/acme/issue/ENG-123");
    expect(text).toContain("- **State:** In Progress");
    expect(text).toContain("- **Project:** Q3 Auth");
    expect(text).toContain("- **Labels:** bug, auth");
    expect(text).toContain("## Description");
    expect(text).toContain("Sessions expire too early.");
  });

  it("falls back to a placeholder body and omits missing metadata", () => {
    const text = formatIssueAttachment({
      ...issue,
      description: null,
      state: null,
      team: null,
      project: null,
      assignee: null,
      priority: null,
      labels: [],
    });
    expect(text).toContain("(no description)");
    expect(text).not.toContain("**State:**");
    expect(text).not.toContain("**Project:**");
    expect(text).not.toContain("**Assignee:**");
  });
});

describe("issueAttachmentPrompt", () => {
  it("references the attachment path and leaves room to type an instruction", () => {
    const prompt = issueAttachmentPrompt(issue, "/tmp/corral-attach-1.txt");
    expect(prompt).toContain('Linear ticket ENG-123: "Fix login timeout"');
    expect(prompt).toContain("/tmp/corral-attach-1.txt");
    expect(prompt.endsWith(" ")).toBe(true);
  });
});

describe("attachIssueToAgent", () => {
  it("saves the body to a temp file and inserts a reference without submitting", async () => {
    vi.mocked(invoke).mockResolvedValue("/tmp/corral-attach-1.txt");
    const insertToActive = vi.fn(() => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });

    expect(await attachIssueToAgent(issue)).toBe(true);

    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: formatIssueAttachment(issue),
    });
    expect(insertToActive).toHaveBeenCalledWith(
      issueAttachmentPrompt(issue, "/tmp/corral-attach-1.txt"),
    );
    expect(useStore.getState().activeTab).toBe("agent");
    expect(toasts.showSuccess).toHaveBeenCalled();
  });

  it("explains that a running session is required", async () => {
    vi.mocked(invoke).mockResolvedValue("/tmp/corral-attach-1.txt");
    useStore.setState({ sessionMgr: { insertToActive: () => false } as never });

    expect(await attachIssueToAgent(issue)).toBe(false);
    expect(toasts.showSuccess).not.toHaveBeenCalled();
    expect(toasts.showInfo).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Start the agent first" }),
    );
  });

  it("reports a failed temp-file write instead of inserting a broken path", async () => {
    vi.mocked(invoke).mockRejectedValue("disk full");
    const insertToActive = vi.fn(() => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });

    expect(await attachIssueToAgent(issue)).toBe(false);
    expect(insertToActive).not.toHaveBeenCalled();
    expect(toasts.showError).toHaveBeenCalled();
  });
});

const ghIssue: GithubIssue = {
  number: 42,
  title: "Retry flaky push",
  body: "Push retries twice after a 5xx.",
  url: "https://github.com/nnthnn/corral/issues/42",
  state: "OPEN",
  labels: ["ci", "bug"],
  author: "octocat",
};

describe("formatGithubIssueAttachment", () => {
  it("renders the same markdown shape as a Linear ticket", () => {
    const text = formatGithubIssueAttachment(ghIssue);
    expect(text).toContain("# #42: Retry flaky push");
    expect(text).toContain("- **State:** open");
    expect(text).toContain("- **Author:** @octocat");
    expect(text).toContain("- **Labels:** ci, bug");
    expect(text).toContain("## Description");
    expect(text).toContain("Push retries twice after a 5xx.");
  });

  it("falls back to a placeholder body and omits missing metadata", () => {
    const text = formatGithubIssueAttachment({
      ...ghIssue,
      body: null,
      author: null,
      labels: [],
    });
    expect(text).toContain("(no description)");
    expect(text).not.toContain("**Author:**");
    expect(text).not.toContain("**Labels:**");
  });
});

describe("attachGithubIssueToAgent", () => {
  it("writes the body and inserts a GitHub-reference prompt", async () => {
    vi.mocked(invoke).mockResolvedValue("/tmp/corral-attach-2.txt");
    const insertToActive = vi.fn((_text: string) => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });

    expect(await attachGithubIssueToAgent(ghIssue)).toBe(true);

    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: formatGithubIssueAttachment(ghIssue),
    });
    const prompt = insertToActive.mock.calls[0]?.[0];
    expect(prompt).toContain('GitHub issue #42: "Retry flaky push"');
    expect(prompt).toContain("/tmp/corral-attach-2.txt");
    expect(prompt.endsWith(" ")).toBe(true);
    expect(toasts.showSuccess).toHaveBeenCalledWith(
      "Attached #42 to the agent",
    );
  });

  it("uses the same session requirement and failure paths as Linear", async () => {
    vi.mocked(invoke).mockResolvedValue("/tmp/corral-attach-2.txt");
    useStore.setState({ sessionMgr: { insertToActive: () => false } as never });
    expect(await attachGithubIssueToAgent(ghIssue)).toBe(false);
    expect(toasts.showInfo).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Start the agent first" }),
    );

    vi.mocked(invoke).mockRejectedValue("disk full");
    const insertToActive = vi.fn((_text: string) => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });
    expect(await attachGithubIssueToAgent(ghIssue)).toBe(false);
    expect(insertToActive).not.toHaveBeenCalled();
    expect(toasts.showError).toHaveBeenCalledTimes(1);
  });
});

describe("githubIssueRef", () => {
  it("is GitHub's #number spelling", () => {
    expect(githubIssueRef({ number: 7 })).toBe("#7");
  });
});
