import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function githubReleaseStatus(profile, run, source, taskId) {
  const repository = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
    profile?.repository || "",
  )?.[1];
  if (!repository || !/^\d{1,18}$/.test(run || "") ||
      !/^[a-f0-9]{40}$/.test(source || ""))
    throw Error("A configured GitHub repository and exact run ID and source SHA are required");
  const { stdout } = await exec("gh", [
    "run", "view", run, "--repo", repository, "--json",
    "databaseId,headSha,status,conclusion",
  ], { timeout: 10000, maxBuffer: 16000 });
  const data = JSON.parse(stdout);
  if (String(data.databaseId) !== run || data.headSha !== source)
    throw Error("The pipeline run does not match the requested source");

  let status = "pipeline-running";
  if (data.status === "waiting" || data.status === "pending")
    status = "pipeline-waiting";
  if (data.status === "completed")
    status = data.conclusion === "success" ? "pipeline-succeeded" : "pipeline-finished";
  return {
    kind: "github-pipeline",
    taskId, source, run, status,
    conclusion: data.conclusion || null,
    url: "https://github.com/" + repository + "/actions/runs/" + run,
  };
}
