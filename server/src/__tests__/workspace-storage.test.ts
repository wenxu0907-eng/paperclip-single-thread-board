import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertWorkspaceStorageAvailable,
  checkWorkspaceStorage,
  classifyWorkspaceStoragePath,
  relocatedTaskDirectoryRoots,
  resolveWorkspaceStorageMinFreeBytes,
  resolveWorkspaceStorageMount,
  WorkspaceStorageUnavailableError,
  workspaceStorageRoots,
  type WorkspaceStorageProbe,
} from "../workspace-storage.js";
import { isIsolatedTaskDirectoryPath, materializeIsolatedTaskDirectory } from "../services/isolated-task-directory.js";

const GIB = 1024 ** 3;
const exists = (target: string) => fs.lstat(target).then(() => true, () => false);

/** A fake filesystem: each path maps to a device id; free space is shared. */
function probe(devices: Record<string, number>, freeBytes = 500 * GIB): WorkspaceStorageProbe {
  return {
    stat: async target => {
      const dev = devices[target];
      if (dev === undefined) throw Object.assign(new Error(`ENOENT ${target}`), { code: "ENOENT" });
      return { dev, isDirectory: () => true };
    },
    realpath: async target => target,
    availableBytes: async () => freeBytes,
  };
}

const ROOT = "/Volumes/Workspace/paperclip-workspaces";
const MOUNT = "/Volumes/Workspace";
const mounted = { "/Volumes": 1, [MOUNT]: 7, [ROOT]: 7 };

async function check(devices: Record<string, number>, freeBytes?: number) {
  return checkWorkspaceStorage({ root: ROOT, mount: MOUNT, minFreeBytes: 20 * GIB, probe: probe(devices, freeBytes) });
}

describe("workspace storage mount guard", () => {
  it("accepts a root on its mounted volume with room to spare", async () => {
    expect(await check(mounted)).toEqual({ ok: true, availableBytes: 500 * GIB });
  });

  it("refuses when the volume is not mounted at all", async () => {
    const result = await check({ "/Volumes": 1 });
    expect(result).toMatchObject({ ok: false, error: { reason: "mount_missing", code: "workspace_storage_unavailable" } });
  });

  it("refuses an empty mount-point folder left behind on the internal disk", async () => {
    // e.g. the volume remounted as "/Volumes/Workspace 1" and a stale folder stayed at the old path.
    const result = await check({ "/Volumes": 1, [MOUNT]: 1, [ROOT]: 1 });
    expect(result).toMatchObject({ ok: false, error: { reason: "not_a_mount_point" } });
  });

  it("refuses a root that is on a different device than the mount", async () => {
    const result = await check({ "/Volumes": 1, [MOUNT]: 7, [ROOT]: 1 });
    expect(result).toMatchObject({ ok: false, error: { reason: "root_not_on_mount" } });
  });

  it("refuses a missing root instead of creating it", async () => {
    const result = await check({ "/Volumes": 1, [MOUNT]: 7 });
    expect(result).toMatchObject({ ok: false, error: { reason: "root_missing" } });
  });

  it("refuses when free space is below the threshold", async () => {
    const result = await check(mounted, 5 * GIB);
    expect(result).toMatchObject({ ok: false, error: { reason: "insufficient_free_space" } });
    expect(result.ok ? "" : result.error.message).toMatch(/5\.0 GiB free, need at least 20\.0 GiB/);
  });
});

describe("workspace storage configuration", () => {
  const previous = { ...process.env };
  let home: string;
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-workspace-storage-")));
    process.env.PAPERCLIP_HOME = path.join(home, "home");
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    for (const key of ["PAPERCLIP_WORKSPACE_STORAGE_ROOT", "PAPERCLIP_WORKSPACE_STORAGE_MOUNT",
      "PAPERCLIP_WORKSPACE_STORAGE_MIN_FREE_GB", "PAPERCLIP_WORKSPACE_RELOCATED_ROOTS"]) delete process.env[key];
  });
  afterEach(async () => {
    process.env = { ...previous };
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  it("derives the mount from a /Volumes root and honours an explicit one", () => {
    expect(resolveWorkspaceStorageMount(ROOT)).toBe(MOUNT);
    expect(resolveWorkspaceStorageMount("/Volumes/Workspace 1/paperclip")).toBe("/Volumes/Workspace 1");
    expect(resolveWorkspaceStorageMount("/srv/paperclip")).toBeNull();
    process.env.PAPERCLIP_WORKSPACE_STORAGE_MOUNT = "/mnt/workspaces";
    expect(resolveWorkspaceStorageMount(ROOT)).toBe("/mnt/workspaces");
  });

  it("reads the free-space threshold in GiB with a 20 GiB default", () => {
    expect(resolveWorkspaceStorageMinFreeBytes()).toBe(20 * GIB);
    process.env.PAPERCLIP_WORKSPACE_STORAGE_MIN_FREE_GB = "50";
    expect(resolveWorkspaceStorageMinFreeBytes()).toBe(50 * GIB);
    process.env.PAPERCLIP_WORKSPACE_STORAGE_MIN_FREE_GB = "nonsense";
    expect(resolveWorkspaceStorageMinFreeBytes()).toBe(20 * GIB);
  });

  it("is a no-op until a storage root is configured, and only guards paths under it", async () => {
    await expect(assertWorkspaceStorageAvailable(path.join(home, "anything"))).resolves.toBeUndefined();
    process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = path.join(home, "missing-volume", "paperclip");
    await expect(assertWorkspaceStorageAvailable(path.join(home, "elsewhere"))).resolves.toBeUndefined();
    await expect(assertWorkspaceStorageAvailable(path.join(home, "missing-volume", "paperclip", "isolated-workspaces")))
      .rejects.toBeInstanceOf(WorkspaceStorageUnavailableError);
  });

  it("recognizes paths under the storage root and the old instance root", () => {
    const storage = path.join(home, "volume", "paperclip");
    process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = storage;
    const instance = path.join(home, "home", "instances", "default");
    expect(workspaceStorageRoots()).toEqual([storage, instance]);
    expect(classifyWorkspaceStoragePath(path.join(storage, "isolated-workspaces", "c", "i"), workspaceStorageRoots()))
      .toEqual({ root: storage, segments: ["isolated-workspaces", "c", "i"] });
    expect(classifyWorkspaceStoragePath(path.join(instance, "isolated-workspace-attempts", "c", "i", "r"), workspaceStorageRoots()))
      .toEqual({ root: instance, segments: ["isolated-workspace-attempts", "c", "i", "r"] });
    expect(classifyWorkspaceStoragePath(path.join(instance, "projects", "c", "p"), workspaceStorageRoots())).toBeNull();
    expect(classifyWorkspaceStoragePath(path.join(storage, "db"), workspaceStorageRoots())).toBeNull();
  });

  it("lists relocation roots from the environment plus the storage root", () => {
    process.env.PAPERCLIP_WORKSPACE_RELOCATED_ROOTS = ["/Volumes/Workspace/paperclip-isolated-cold", " ", "/tmp/other"].join(path.delimiter);
    process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = ROOT;
    expect(relocatedTaskDirectoryRoots()).toEqual(["/Volumes/Workspace/paperclip-isolated-cold", "/tmp/other", ROOT]);
  });

  it("creates new task directories under the configured root, not the instance root", async () => {
    const storage = path.join(home, "volume");
    await fs.mkdir(storage);
    process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = storage;
    process.env.PAPERCLIP_WORKSPACE_STORAGE_MIN_FREE_GB = "0";
    const companyId = randomUUID(), issueId = randomUUID();
    const cwd = await materializeIsolatedTaskDirectory({ companyId, issueId });
    expect(cwd).toBe(path.join(storage, "isolated-workspaces", companyId, issueId));
    expect(isIsolatedTaskDirectoryPath(cwd)).toBe(true);
    expect(await exists(path.join(home, "home", "instances", "default", "isolated-workspaces"))).toBe(false);
    const attempt = await materializeIsolatedTaskDirectory({ companyId, issueId, attemptId: randomUUID() });
    expect(path.relative(storage, attempt).split(path.sep)[0]).toBe("isolated-workspace-attempts");
    // The same directory is reusable through its recorded path.
    expect(await materializeIsolatedTaskDirectory({ companyId, issueId, reuseCwd: cwd })).toBe(cwd);
  });

  it("keeps reusing a directory created under the instance root before the move", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const legacy = await materializeIsolatedTaskDirectory({ companyId, issueId });
    const storage = path.join(home, "volume");
    await fs.mkdir(storage);
    process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = storage;
    expect(await materializeIsolatedTaskDirectory({ companyId, issueId, reuseCwd: legacy })).toBe(legacy);
    expect(isIsolatedTaskDirectoryPath(legacy)).toBe(true);
  });

  it("fails the workspace without creating anything when the volume is gone", async () => {
    const storage = path.join(home, "unmounted", "paperclip");
    process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = storage;
    await expect(materializeIsolatedTaskDirectory({ companyId: randomUUID(), issueId: randomUUID() }))
      .rejects.toMatchObject({ code: "workspace_storage_unavailable", reason: "root_missing" });
    expect(await exists(path.join(home, "unmounted"))).toBe(false);
    expect(await exists(path.join(home, "home", "instances", "default", "isolated-workspaces"))).toBe(false);
  });

  it("fails the workspace when the volume is nearly full", async () => {
    const storage = path.join(home, "volume");
    await fs.mkdir(storage);
    process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = storage;
    process.env.PAPERCLIP_WORKSPACE_STORAGE_MIN_FREE_GB = String(1024 * 1024 * 1024);
    await expect(materializeIsolatedTaskDirectory({ companyId: randomUUID(), issueId: randomUUID() }))
      .rejects.toMatchObject({ code: "workspace_storage_unavailable", reason: "insufficient_free_space" });
    expect(await fs.readdir(storage)).toEqual([]);
  });
});
