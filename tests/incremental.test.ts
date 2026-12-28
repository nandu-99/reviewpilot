import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { checkoutPullRequest } from "../src/git.js";
import { GitHubClient, parsePullRequestUrl } from "../src/github.js";
import { renderPullRequestComment, REVIEWPILOT_COMMENT_MARKER } from "../src/report.js";
import { executeReview, type ReviewOptions } from "../src/reviewer.js";
import type { Finding } from "../src/types.js";

vi.mock("../src/git.js", () => ({ checkoutPullRequest: vi.fn() }));
const url = "https://github.com/acme/shop/pull/42";
const ref = parsePullRequestUrl(url);
const first = "a".repeat(40),
  second = "b".repeat(40);
const finding: Finding = {
  severity: "high",
  confidence: 0.95,
  category: "correctness",
  file: "a.ts",
  line: 1,
  title: "Broken calculation",
  evidence: "Adds discount",
  impact: "Price increases",
  suggestion: "Subtract it"
};
const patch = {
  filename: "b.ts",
  status: "modified",
  additions: 1,
  deletions: 1,
  changes: 2,
  patch: "@@ -1 +1 @@\n-old()\n+updated()"
};
const initial = "diff --git a/a.ts b/a.ts\n@@ -0,0 +1 @@\n+broken()";
const answer = (findings: Finding[] = []) => ({
  actualModel: "mock",
  result: {
    summary: "Result",
    riskLevel: "none" as const,
    findings,
    reviewedAreas: [],
    uncertainties: []
  }
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pilot-history-"));
  vi.mocked(checkoutPullRequest).mockResolvedValue({ directory: dir, cleanup: async () => {} });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function history(findings: Finding[] = [finding], linked = false, firstDiff = initial) {
  const client = GitHubClient.prototype;
  const pr = {
    ...ref,
    headSha: first,
    baseSha: "c".repeat(40),
    title: "Test",
    body: linked ? "Closes #7" : "",
    baseRef: "main",
    headRef: "feature",
    author: "dev",
    draft: false,
    changedFiles: 1
  };
  const issue = {
    ...ref,
    number: 7,
    title: "Discount",
    body: "Cap at 500",
    state: "open" as const,
    author: "dev",
    assignees: [],
    labels: [],
    updatedAt: "today"
  };
  const getIssue = vi.spyOn(client, "getIssue").mockResolvedValue(issue);
  const metadata = vi.spyOn(client, "getPullRequest").mockResolvedValue(pr);
  const files = vi.spyOn(client, "getPullRequestFiles").mockResolvedValue([]);
  const full = vi.spyOn(client, "getPullRequestDiff").mockResolvedValue(firstDiff);
  const compare = vi.spyOn(client, "compareCommits").mockResolvedValue([patch]);
  const comment = vi.spyOn(client, "findOwnComment").mockResolvedValue(undefined);
  const review = vi
    .fn(async (_model: string, _prompt: string) => answer())
    .mockResolvedValueOnce(answer(findings));
  const options: ReviewOptions = {
    pullRequestUrl: url,
    config: await loadConfig(dir),
    outputDirectory: dir,
    memoryFile: path.join(dir, "first.json"),
    providers: [{ name: "gemini", model: "mock", client: { review } }],
    runChecks: false,
    force: false,
    postComment: true
  };
  const { report } = await executeReview(options);
  const body = renderPullRequestComment(report);
  comment.mockResolvedValue({ body, id: 1, html_url: url, user: { login: "github-actions[bot]" } });
  metadata.mockResolvedValue({ ...pr, headSha: second });
  // Each Actions runner starts without the previous local cache.
  options.memoryFile = path.join(dir, "second.json");
  return { issue, getIssue, options, compare, review, full, files, metadata, pr, comment, body };
}

describe("incremental reviews", () => {
  it("restores the bot checkpoint, limits the prompt and retains risk from untouched files", async () => {
    const { options, compare, review, full } = await history();
    review.mockResolvedValueOnce(answer([{ ...finding, file: "b.ts", line: 99 }]));
    const { report } = await executeReview(options);
    expect(compare).toHaveBeenCalledWith(expect.anything(), first, second);
    expect(full).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[1]![1]).toContain("+updated()");
    expect(review.mock.calls[1]![1]).not.toContain("+broken()");
    expect(report.scope).toMatchObject({ mode: "incremental", fromSha: first, carried: 1 });
    expect(report.review.findings).toEqual([finding]);
    expect(report.review.riskLevel).toBe("high");
    expect(renderPullRequestComment(report)).toContain("Incremental since");
    expect((await executeReview(options)).cached).toBe(true);
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("rechecks the current PR patch for a previously flagged file and clears a fixed defect", async () => {
    const { options, compare, files, review } = await history();
    compare.mockResolvedValue([{ ...patch, filename: "a.ts" }]);
    files.mockResolvedValue([
      { ...patch, filename: "a.ts", patch: "@@ -1 +1 @@\n-base()\n+fixed()" }
    ]);
    const { report } = await executeReview(options);
    expect(review.mock.calls[1]![1]).toContain("+fixed()");
    expect(report.review.findings).toEqual([]);
    expect(report.review.riskLevel).toBe("none");
  });

  it("keeps the last successful baseline after a provider failure", async () => {
    const { options, review, compare } = await history();
    review.mockRejectedValueOnce(new Error("unavailable"));
    await expect(executeReview(options)).rejects.toThrow("unavailable");
    expect((await executeReview(options)).report.scope?.fromSha).toBe(first);
    expect(compare).toHaveBeenCalledTimes(2);
  });

  it("uses local history without reading GitHub comments in CLI mode", async () => {
    const { options, comment } = await history();
    options.postComment = false;
    options.memoryFile = path.join(dir, "first.json");
    comment.mockClear();
    expect((await executeReview(options)).report.scope?.mode).toBe("incremental");
    expect(comment).not.toHaveBeenCalled();
  });

  it.each([
    "force",
    "new base",
    "edited description",
    "settings",
    "malformed comment",
    "missing comparison",
    "truncated patch",
    "rename",
    "API error"
  ])("falls back to a full review for %s", async (reason) => {
    const { options, metadata, pr, compare, comment, full } = await history();
    if (reason === "force") options.force = true;
    if (reason === "new base")
      metadata.mockResolvedValue({ ...pr, headSha: second, baseSha: "d".repeat(40) });
    if (reason === "edited description")
      metadata.mockResolvedValue({ ...pr, headSha: second, body: "New requirements" });
    if (reason === "settings") options.config.review.minimumConfidence = 0.9;
    if (reason === "malformed comment")
      comment.mockResolvedValue({
        body: "<!-- reviewpilot:v1:AAAA -->\n" + REVIEWPILOT_COMMENT_MARKER,
        id: 1,
        html_url: url,
        user: null
      });
    if (reason === "missing comparison") compare.mockResolvedValue(undefined);
    if (reason === "truncated patch") compare.mockResolvedValue([{ ...patch, additions: 42 }]);
    if (reason === "rename") compare.mockResolvedValue([{ ...patch, status: "renamed" }]);
    if (reason === "API error") compare.mockRejectedValue(new Error("comparison unavailable"));
    expect((await executeReview(options)).report.scope?.mode).toBe("full");
    expect(full).toHaveBeenCalledTimes(2);
  });

  it("rejects another user's checkpoint", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    const client = new GitHubClient("fake", async () =>
      Response.json([{ body: REVIEWPILOT_COMMENT_MARKER, user: { login: "someone" } }])
    );
    expect(await client.findOwnComment(ref, REVIEWPILOT_COMMENT_MARKER)).toBeUndefined();
  });

  it.each(["diverged", "behind", "identical"])("rejects %s commit comparisons", async (status) => {
    const client = new GitHubClient("fake", async (url) => {
      expect(String(url)).toContain(`/compare/${first}...${second}`);
      return Response.json({ status, files: [patch] });
    });
    expect(await client.compareCommits(ref, first, second)).toBeUndefined();
  });
});

describe("review scope and prompt safety", () => {
  it("rechecks requirements after an issue edit even when the commit is unchanged", async () => {
    const { options, issue, getIssue, metadata, pr, compare } = await history([], true);
    metadata.mockResolvedValue(pr);
    options.memoryFile = path.join(dir, "first.json");
    getIssue.mockResolvedValue({ ...issue, body: "Cap at 300" });
    const result = await executeReview(options);
    expect(result.cached).toBe(false);
    expect(result.report.scope?.mode).toBe("full");
    expect(compare).not.toHaveBeenCalled();
  });

  it("requires the full diff to resolve unlocated requirements", async () => {
    const { options, compare } = await history(
      [{ ...finding, file: null, line: null, category: "requirements" }],
      true
    );
    expect((await executeReview(options)).report.scope?.mode).toBe("full");
    expect(compare).not.toHaveBeenCalled();
  });

  it("does not infer missing requirements from a partial diff", async () => {
    const { options, review } = await history([], true);
    review.mockResolvedValueOnce(
      answer([{ ...finding, file: null, line: null, category: "requirements" }])
    );
    const result = await executeReview(options);
    expect(result.report.scope?.mode).toBe("incremental");
    expect(result.report.review.findings).toEqual([]);
  });

  it("masks credentials before sending a comparison to the provider", async () => {
    const { options, compare, review } = await history([]);
    const dummy = "AIza" + "dummy".repeat(7);
    compare.mockResolvedValue([{ ...patch, patch: patch.patch.replace("updated()", dummy) }]);
    await executeReview(options);
    const prompt = review.mock.calls[1]![1];
    expect(prompt).not.toContain(dummy);
    expect(prompt).toContain("[REDACTED_GEMINI_KEY]");
  });

  it("merges new and retained findings, recomputing risk", async () => {
    const { options, review } = await history();
    const next = { ...finding, file: "b.ts", severity: "critical" as const };
    review.mockResolvedValueOnce(answer([next]));
    const { report } = await executeReview(options);
    expect(report.review.findings).toEqual([next, finding]);
    expect(report.review.riskLevel).toBe("critical");
  });

  it("sends less text than a forced full review of a large PR with one small update", async () => {
    const large = "diff --git a/a.ts b/a.ts\n@@ -0,0 +1,500 @@" + "\n+unchanged()".repeat(500);
    const { options, full, review } = await history([], false, large);
    full.mockResolvedValue(large + "\ndiff --git a/b.ts b/b.ts\n" + patch.patch);
    const incremental = (await executeReview(options)).report.scope!;
    const forced = (await executeReview({ ...options, force: true })).report.scope!;
    expect(incremental.mode).toBe("incremental");
    expect(forced.mode).toBe("full");
    expect(incremental.promptCharacters).toBe(review.mock.calls[1]![1].length);
    expect(incremental.promptCharacters).toBeLessThan(forced.promptCharacters);
    expect(incremental.diffCharacters).toBeLessThan(forced.diffCharacters);
  });
});

it("keeps a rechecked defect at its new line after an insertion", async () => {
  const { options, files, compare, review } = await history();
  compare.mockResolvedValue([
    { ...patch, filename: "a.ts", patch: "@@ -1 +1,2 @@\n+setup()\n broken()", deletions: 0 }
  ]);
  files.mockResolvedValue([
    {
      ...patch,
      filename: "a.ts",
      patch: "@@ -0,0 +1,2 @@\n+setup()\n+broken()",
      additions: 2,
      deletions: 0
    }
  ]);
  const moved = { ...finding, line: 2 };
  review.mockResolvedValueOnce(answer([moved]));
  const { report } = await executeReview(options);
  expect(report.scope?.mode).toBe("incremental");
  expect(report.review.findings).toEqual([moved]);
});

it("never treats an incomplete full review as a baseline", async () => {
  const { options, compare } = await history([], false, initial + "\n+tooLong()".repeat(6000));
  expect((await executeReview(options)).report.scope?.mode).toBe("full");
  expect(compare).not.toHaveBeenCalled();
});

it("rejects potentially capped comparisons", async () => {
  const client = new GitHubClient("fake", async () =>
    Response.json({ status: "ahead", files: Array(300).fill(patch) })
  );
  expect(await client.compareCommits(ref, first, second)).toBeUndefined();
});
