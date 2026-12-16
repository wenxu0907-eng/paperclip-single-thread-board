import { realpathSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { ExecutionWorkspace } from "@paperclipai/shared";
import { parseObject } from "../adapters/utils.js";
import { assertWorkspaceStorageAvailable, resolvePaperclipWorkspaceStorageRoot, workspaceStorageRoots } from "../workspace-storage.js";

/** A repository-free sandbox task needs isolation, but has no Git base. */
export function shouldUseIsolatedTaskDirectory(input: {
  trustPreset: string;
  environmentDriver: string | null;
  mode: string;
  hasProjectWorkspace: boolean;
  projectWorkspaceId: string | null;
  workspaceStrategies: unknown[];
}): boolean {
  return input.trustPreset === "low_trust_review"
    && input.environmentDriver === "sandbox"
    && input.mode === "isolated_workspace"
    && !input.hasProjectWorkspace
    && !input.projectWorkspaceId
    // Never discard an explicit repository/branch requirement or setup hook.
    && input.workspaceStrategies.every((value) => Object.keys(parseObject(value)).length === 0);
}

/** True when `cwd` is a per-task directory materialized by materializeIsolatedTaskDirectory. */
export function isIsolatedTaskDirectoryPath(cwd: string | null | undefined): boolean {
  if (!cwd || !path.isAbsolute(cwd)) return false;
  // Materialized paths are realpaths, so also compare against each resolved root.
  const bases = workspaceStorageRoots().flatMap((root) => {
    try {
      return [root, realpathSync(root)];
    } catch {
      // A missing root has no task directories under it either way.
      return [root];
    }
  });
  return bases.some((base) => isTaskDirectorySegments(path.relative(base, path.resolve(cwd)).split(path.sep)));
}

function isTaskDirectorySegments(segments: string[]) {
  return (segments[0] === "isolated-workspaces" && segments.length === 3)
    || (segments[0] === "isolated-workspace-attempts" && segments.length === 4);
}

/** Stable across turns, separate from project roots and shared agent homes. */
export async function materializeIsolatedTaskDirectory(input: {
  companyId: string;
  issueId: string;
  attemptId?: string;
  /** Validate retained files in place; never recreate a missing directory. */
  reuseCwd?: string;
}): Promise<string> {
  // Files belong to the task, so reassignment preserves the same workspace.
  let identities = [input.companyId, input.issueId, ...(input.attemptId ? [input.attemptId] : [])];
  if (identities.some((value) => !/^[a-zA-Z0-9_-]+$/.test(value))) {
    throw new Error("Invalid isolated task workspace identity");
  }
  let cwd: string;
  let namespace = input.attemptId ? "isolated-workspace-attempts" : "isolated-workspaces";
  if (input.reuseCwd) {
    // A retained directory may still sit under the instance root it was created in before the
    // storage root moved; it stays valid where it is until the migration moves it.
    const reuseCwd = input.reuseCwd;
    const match = input.attemptId || path.resolve(reuseCwd) !== reuseCwd ? null
      : (await Promise.all(workspaceStorageRoots().map(root => realpath(root).catch(() => null))))
        .filter((root): root is string => root !== null)
        .map(root => ({ root, segments: path.relative(root, reuseCwd).split(path.sep) }))
        .find(({ segments }) => segments[1] === input.companyId && segments[2] === input.issueId &&
          ((segments[0] === "isolated-workspaces" && segments.length === 3) ||
            (segments[0] === "isolated-workspace-attempts" && segments.length === 4 && /^[a-zA-Z0-9_-]+$/.test(segments[3]))));
    if (!match) throw new Error("Isolated task workspace path is not this task's directory");
    cwd = match.root;
    namespace = match.segments[0];
    identities = match.segments.slice(1);
  } else {
    const root = resolvePaperclipWorkspaceStorageRoot();
    // Refuse before mkdir: an unmounted volume must never turn into a folder on the internal disk.
    await assertWorkspaceStorageAvailable(root);
    await mkdir(root, { recursive: true });
    cwd = await realpath(root);
  }
  // A retry is a sibling namespace, never a descendant of the retained root.
  // An old copyback operation must not be able to overwrite its replacement.
  for (const segment of [namespace, ...identities]) {
    cwd = path.join(cwd, segment);
    if (!input.reuseCwd) await mkdir(cwd, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(cwd);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(cwd) !== cwd) {
      throw new Error("Isolated task workspace path is not a private directory");
    }
  }
  return cwd;
}

export async function isBoundIsolatedTaskDirectory(input: {
  companyId: string; issueId: string; workspaceId: string | null;
  workspace: Pick<ExecutionWorkspace, "id" | "companyId" | "sourceIssueId" | "status" | "mode" | "strategyType" | "providerType" | "cwd" | "repoUrl" | "branchName"> | null;
}): Promise<boolean> {
  const workspace = input.workspace;
  if (!workspace || workspace.id !== input.workspaceId || workspace.companyId !== input.companyId ||
      workspace.sourceIssueId !== input.issueId || workspace.status !== "active" ||
      workspace.mode !== "isolated_workspace" || workspace.strategyType !== "project_primary" ||
      workspace.providerType !== "local_fs" || !workspace.cwd || workspace.repoUrl || workspace.branchName) return false;
  try {
    await materializeIsolatedTaskDirectory({ companyId: input.companyId, issueId: input.issueId, reuseCwd: workspace.cwd });
    return true;
  } catch {
    return false;
  }
}
