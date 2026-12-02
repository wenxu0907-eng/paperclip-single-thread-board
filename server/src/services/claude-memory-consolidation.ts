import fs from "node:fs/promises";
import path from "node:path";

/**
 * One-time merge of Claude auto-memory that per-task workspaces split into one
 * folder per task, back into each agent's one memory dir (the dir runs are now
 * pinned to). Copies, never moves or deletes: the per-task folders stay as the
 * backup. Never overwrites: a name clash with different content is copied under
 * a suffixed name and its MEMORY.md pointer is rewritten to match. Re-running
 * is a no-op once everything is present.
 */

export interface ConsolidationSource {
  /** Per-task auto-memory folder, e.g. ~/.claude/projects/<encoded task cwd>/memory. */
  fragmentDir: string;
  /** The agent's one memory dir. */
  canonicalDir: string;
  /** Short tag for suffixing clashing names, e.g. the first 8 chars of the issue id. */
  tag: string;
}

export type ConsolidationAction =
  | { kind: "copy"; from: string; to: string }
  | { kind: "copy-renamed"; from: string; to: string }
  | { kind: "already-present"; from: string; to: string }
  | { kind: "skip-non-markdown"; from: string }
  | { kind: "index-lines"; canonicalIndex: string; lines: string[] };

const INDEX_FILE = "MEMORY.md";

async function readIfFile(filePath: string): Promise<string | null> {
  const stat = await fs.lstat(filePath).catch(() => null);
  if (!stat?.isFile()) return null;
  return fs.readFile(filePath, "utf8");
}

function suffixed(name: string, tag: string, attempt: number): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  return `${stem}--from-${tag}${attempt > 1 ? `-${attempt}` : ""}${ext}`;
}

/** Plan one fragment's merge. Reads only. */
export async function planFragmentConsolidation(source: ConsolidationSource): Promise<ConsolidationAction[]> {
  const actions: ConsolidationAction[] = [];
  const entries = await fs.readdir(source.fragmentDir, { withFileTypes: true }).catch(() => []);
  const renames = new Map<string, string>();

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === INDEX_FILE) continue;
    const from = path.join(source.fragmentDir, entry.name);
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) {
      actions.push({ kind: "skip-non-markdown", from });
      continue;
    }
    const content = await fs.readFile(from, "utf8");
    let attempt = 0;
    let name = entry.name;
    for (;;) {
      const to = path.join(source.canonicalDir, name);
      const existing = await readIfFile(to);
      if (existing === null) {
        actions.push({ kind: attempt === 0 ? "copy" : "copy-renamed", from, to });
        break;
      }
      if (existing === content) {
        actions.push({ kind: "already-present", from, to });
        break;
      }
      attempt += 1;
      name = suffixed(entry.name, source.tag, attempt);
    }
    if (name !== entry.name) renames.set(entry.name, name);
  }

  const fragmentIndex = await readIfFile(path.join(source.fragmentDir, INDEX_FILE));
  if (fragmentIndex) {
    const canonicalIndex = path.join(source.canonicalDir, INDEX_FILE);
    const present = new Set(((await readIfFile(canonicalIndex)) ?? "").split("\n").map((line) => line.trim()));
    const lines = fragmentIndex
      .split("\n")
      .filter((line) => line.trim().startsWith("- "))
      .map((line) => {
        let next = line;
        for (const [oldName, newName] of renames) next = next.split(`(${oldName})`).join(`(${newName})`);
        return next.trimEnd();
      })
      .filter((line) => !present.has(line.trim()));
    if (lines.length > 0) actions.push({ kind: "index-lines", canonicalIndex, lines });
  }
  return actions;
}

/** Apply a plan from planFragmentConsolidation. */
export async function applyConsolidation(actions: ConsolidationAction[]): Promise<void> {
  for (const action of actions) {
    if (action.kind === "copy" || action.kind === "copy-renamed") {
      await fs.mkdir(path.dirname(action.to), { recursive: true });
      // COPYFILE_EXCL: never overwrite, even if something appeared since planning.
      await fs.copyFile(action.from, action.to, fs.constants.COPYFILE_EXCL);
    } else if (action.kind === "index-lines") {
      await fs.mkdir(path.dirname(action.canonicalIndex), { recursive: true });
      const current = (await readIfFile(action.canonicalIndex)) ?? "";
      const separator = current === "" || current.endsWith("\n") ? "" : "\n";
      const tmp = `${action.canonicalIndex}.consolidate-${process.pid}.tmp`;
      await fs.writeFile(tmp, `${current}${separator}${action.lines.join("\n")}\n`, "utf8");
      await fs.rename(tmp, action.canonicalIndex);
    }
  }
}
