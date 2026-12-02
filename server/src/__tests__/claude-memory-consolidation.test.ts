import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyConsolidation, planFragmentConsolidation } from "../services/claude-memory-consolidation.js";

describe("claude memory consolidation", () => {
  let root: string;
  let fragmentDir: string;
  let canonicalDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-memory-consolidation-"));
    fragmentDir = path.join(root, "task", "memory");
    canonicalDir = path.join(root, "agent", "memory");
    await fs.mkdir(fragmentDir, { recursive: true });
    await fs.mkdir(canonicalDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function run() {
    const actions = await planFragmentConsolidation({ fragmentDir, canonicalDir, tag: "ab08aa9c" });
    await applyConsolidation(actions);
    return actions;
  }

  it("copies new facts and appends their index lines", async () => {
    await fs.writeFile(path.join(canonicalDir, "MEMORY.md"), "- [Old](old.md) — kept\n", "utf8");
    await fs.writeFile(path.join(fragmentDir, "new.md"), "new fact\n", "utf8");
    await fs.writeFile(path.join(fragmentDir, "MEMORY.md"), "# Index\n- [New](new.md) — hook\n", "utf8");

    await run();

    expect(await fs.readFile(path.join(canonicalDir, "new.md"), "utf8")).toBe("new fact\n");
    expect(await fs.readFile(path.join(canonicalDir, "MEMORY.md"), "utf8")).toBe(
      "- [Old](old.md) — kept\n- [New](new.md) — hook\n",
    );
  });

  it("never overwrites: a clashing name is copied under a suffix and its pointer follows", async () => {
    await fs.writeFile(path.join(canonicalDir, "prefs.md"), "canonical version\n", "utf8");
    await fs.writeFile(path.join(fragmentDir, "prefs.md"), "task version\n", "utf8");
    await fs.writeFile(path.join(fragmentDir, "MEMORY.md"), "- [Prefs](prefs.md) — hook\n", "utf8");

    await run();

    expect(await fs.readFile(path.join(canonicalDir, "prefs.md"), "utf8")).toBe("canonical version\n");
    expect(await fs.readFile(path.join(canonicalDir, "prefs--from-ab08aa9c.md"), "utf8")).toBe("task version\n");
    expect(await fs.readFile(path.join(canonicalDir, "MEMORY.md"), "utf8")).toBe(
      "- [Prefs](prefs--from-ab08aa9c.md) — hook\n",
    );
  });

  it("is a no-op when run again", async () => {
    await fs.writeFile(path.join(fragmentDir, "fact.md"), "fact\n", "utf8");
    await fs.writeFile(path.join(fragmentDir, "MEMORY.md"), "- [Fact](fact.md) — hook\n", "utf8");
    await run();
    const before = await fs.readdir(canonicalDir);
    const index = await fs.readFile(path.join(canonicalDir, "MEMORY.md"), "utf8");

    const second = await run();

    expect(second.every((action) => action.kind === "already-present")).toBe(true);
    expect(await fs.readdir(canonicalDir)).toEqual(before);
    expect(await fs.readFile(path.join(canonicalDir, "MEMORY.md"), "utf8")).toBe(index);
  });

  it("leaves the per-task folder untouched as the backup", async () => {
    await fs.writeFile(path.join(fragmentDir, "fact.md"), "fact\n", "utf8");
    await fs.mkdir(path.join(fragmentDir, "nested"));
    await run();
    expect((await fs.readdir(fragmentDir)).sort()).toEqual(["fact.md", "nested"]);
    expect(await fs.readFile(path.join(fragmentDir, "fact.md"), "utf8")).toBe("fact\n");
  });
});
