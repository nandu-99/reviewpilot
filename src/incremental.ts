import { z } from "zod";
import type { GitHubClient } from "./github.js";
import { modelReviewSchema } from "./openrouter.js";
import type { Finding, PullRequestFile, PullRequestMetadata, ReviewReport } from "./types.js";

const checkpointSchema = z.object({
  head: z.string().regex(/^[a-f0-9]{40}$/),
  cacheKey: z.string(),
  findings: modelReviewSchema.shape.findings
});
type Checkpoint = z.infer<typeof checkpointSchema>;

export function checkpoint(report: ReviewReport): Checkpoint | undefined {
  if (!report.scope || report.scope.truncated || report.review.findings.some((f) => !f.file))
    return;
  return { head: report.pr.headSha, cacheKey: report.cacheKey, findings: report.review.findings };
}

export function encodeCheckpoint(state: Checkpoint): string {
  return `<!-- reviewpilot:v1:${Buffer.from(JSON.stringify(state)).toString("base64")} -->`;
}

export function readCheckpoint(body: string, marker: string): Checkpoint | undefined {
  if (!body.endsWith(marker)) return;
  const encoded = /<!-- reviewpilot:v1:([A-Za-z0-9+/=]+) -->\s*$/.exec(
    body.slice(0, -marker.length)
  )?.[1];
  if (!encoded) return;
  try {
    return checkpointSchema.parse(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
  } catch {
    return;
  }
}

export interface ReviewInput {
  apiFiles: PullRequestFile[];
  rawDiff: string;
  carried: Finding[];
  fromSha?: string;
}

function completePatch(file: PullRequestFile): boolean {
  if (!file.additions || !file.patch?.startsWith("@@ ") || /[\r\n"]/.test(file.filename))
    return false;
  let additions = 0;
  let deletions = 0;
  for (const line of file.patch.split("\n")) {
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  return additions === file.additions && deletions === file.deletions;
}

export async function incrementalInput(
  github: GitHubClient,
  pr: PullRequestMetadata,
  state: Checkpoint | undefined,
  cachePrefix: string,
  settings: string
): Promise<ReviewInput | undefined> {
  if (
    !state ||
    state.head === pr.headSha ||
    state.cacheKey !== `${cachePrefix}${state.head}:${settings}` ||
    state.findings.some((f) => !f.file || !f.line)
  )
    return;

  const files = await github.compareCommits(pr, state.head, pr.headSha);
  if (!files || files.some((f) => !["added", "modified"].includes(f.status) || !completePatch(f)))
    return;

  const paths = new Set(files.map((f) => f.filename));
  const carried = state.findings.filter((f) => !paths.has(f.file!.replace(/^\.\//, "")));
  // Recheck the entire current PR patch of files with previous findings. The
  // latest push alone may omit an unresolved line or change its line number.
  const recheck = new Set(
    state.findings.map((f) => f.file!.replace(/^\.\//, "")).filter((p) => paths.has(p))
  );
  let apiFiles: PullRequestFile[] = files;
  if (recheck.size) {
    const current = new Map((await github.getPullRequestFiles(pr)).map((f) => [f.filename, f]));
    apiFiles = [];
    for (const file of files) {
      const patch = recheck.has(file.filename) ? current.get(file.filename) : file;
      if (!patch || !completePatch(patch) || !["added", "modified"].includes(patch.status)) return;
      apiFiles.push(patch);
    }
  }
  const rawDiff = apiFiles
    .map(
      (f) =>
        `diff --git a/${f.filename} b/${f.filename}\n${f.status === "added" ? "new file mode 100644\n" : ""}--- ${f.status === "added" ? "/dev/null" : "a/" + f.filename}\n+++ b/${f.filename}\n${f.patch}`
    )
    .join("\n");
  return { apiFiles, rawDiff, carried, fromSha: state.head };
}
