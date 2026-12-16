import { promises as fs } from "node:fs";
import path from "node:path";
import {
  isPaperclipWorkspaceStorageRootConfigured,
  PAPERCLIP_WORKSPACE_STORAGE_NAMESPACES,
  resolveHomeAwarePath,
  resolvePaperclipInstanceRoot,
  resolvePaperclipWorkspaceStorageRoot,
  type PaperclipWorkspaceStorageNamespace,
} from "@paperclipai/shared/home-paths";

export {
  isPaperclipWorkspaceStorageRootConfigured,
  PAPERCLIP_WORKSPACE_STORAGE_NAMESPACES,
  resolvePaperclipWorkspaceStorageRoot,
  type PaperclipWorkspaceStorageNamespace,
};

const GIB = 1024 ** 3;
export const DEFAULT_WORKSPACE_STORAGE_MIN_FREE_BYTES = 20 * GIB;

export function isWorkspaceStorageNamespace(value: string | undefined): value is PaperclipWorkspaceStorageNamespace {
  return (PAPERCLIP_WORKSPACE_STORAGE_NAMESPACES as readonly string[]).includes(value ?? "");
}

/**
 * Roots that may hold per-task workspaces, newest first: the configured storage root, then the
 * instance root that held them before. Creation only ever uses the first; recognition accepts
 * both so rows written before a migration keep working until they are moved.
 */
export function workspaceStorageRoots(): string[] {
  return [...new Set([resolvePaperclipWorkspaceStorageRoot(), resolvePaperclipInstanceRoot()].map(root => path.resolve(root)))];
}

/** {@link workspaceStorageRoots} plus their realpaths, since materialized paths are realpaths. */
export async function physicalWorkspaceStorageRoots(): Promise<string[]> {
  const roots: string[] = [];
  for (const root of workspaceStorageRoots()) {
    roots.push(root);
    const real = await fs.realpath(root).catch(() => null);
    if (real) roots.push(real);
  }
  return [...new Set(roots)];
}

/** Split `target` into `{ root, segments }` against the first storage root whose namespace holds it. */
export function classifyWorkspaceStoragePath(target: string, roots: string[]): { root: string; segments: string[] } | null {
  for (const root of roots) {
    const relative = path.relative(root, path.resolve(target));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const segments = relative.split(path.sep);
    if (isWorkspaceStorageNamespace(segments[0])) return { root, segments };
  }
  return null;
}

/** Explicit mount point, else the `/Volumes/<name>` volume that holds the configured root. */
export function resolveWorkspaceStorageMount(root = resolvePaperclipWorkspaceStorageRoot()): string | null {
  const raw = process.env.PAPERCLIP_WORKSPACE_STORAGE_MOUNT?.trim();
  if (raw) return resolveHomeAwarePath(raw);
  const segments = path.resolve(root).split(path.sep);
  return segments[1] === "Volumes" && segments[2] ? path.join(path.sep, "Volumes", segments[2]) : null;
}

export function resolveWorkspaceStorageMinFreeBytes(): number {
  const raw = process.env.PAPERCLIP_WORKSPACE_STORAGE_MIN_FREE_GB?.trim();
  const value = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(value) && value >= 0 ? Math.floor(value * GIB) : DEFAULT_WORKSPACE_STORAGE_MIN_FREE_BYTES;
}

/** Where an operator moved task directories by hand before the storage root existed. */
export function relocatedTaskDirectoryRoots(): string[] {
  const raw = process.env.PAPERCLIP_WORKSPACE_RELOCATED_ROOTS?.split(path.delimiter) ?? [];
  const roots = raw.map(value => value.trim()).filter(Boolean).map(resolveHomeAwarePath);
  if (isPaperclipWorkspaceStorageRootConfigured()) roots.push(resolvePaperclipWorkspaceStorageRoot());
  return [...new Set(roots)];
}

export type WorkspaceStorageFailure =
  | "mount_missing"
  | "not_a_mount_point"
  | "root_missing"
  | "root_not_on_mount"
  | "insufficient_free_space";

export class WorkspaceStorageUnavailableError extends Error {
  readonly code = "workspace_storage_unavailable";
  constructor(readonly reason: WorkspaceStorageFailure, readonly root: string, detail: string) {
    super(`Workspace storage at ${root} is unavailable (${reason}): ${detail}. `
      + "Paperclip will not create agent workspaces on the internal disk instead; reconnect the volume or fix PAPERCLIP_WORKSPACE_STORAGE_ROOT.");
    this.name = "WorkspaceStorageUnavailableError";
  }
}

export type WorkspaceStorageProbe = {
  stat: (target: string) => Promise<{ dev: number | bigint; isDirectory(): boolean }>;
  realpath: (target: string) => Promise<string>;
  availableBytes: (target: string) => Promise<number>;
};

const defaultProbe: WorkspaceStorageProbe = {
  stat: target => fs.stat(target),
  realpath: target => fs.realpath(target),
  availableBytes: async target => {
    const disk = await fs.statfs(target, { bigint: true });
    return Number(disk.bavail * disk.bsize);
  },
};

function within(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Prove the storage root is really on its volume before anything is created there. A missing
 * volume often leaves an empty `/Volumes/<name>` folder on the internal disk (or remounts as
 * `/Volumes/<name> 1`), so existence alone proves nothing: the mount must be on its own device and
 * the root must be on that same device, with enough free space. Never creates the root.
 */
export async function checkWorkspaceStorage(input: {
  root: string;
  mount: string | null;
  minFreeBytes: number;
  probe?: WorkspaceStorageProbe;
}): Promise<{ ok: true; availableBytes: number } | { ok: false; error: WorkspaceStorageUnavailableError }> {
  const probe = input.probe ?? defaultProbe;
  const root = path.resolve(input.root);
  const fail = (reason: WorkspaceStorageFailure, detail: string) => ({ ok: false as const, error: new WorkspaceStorageUnavailableError(reason, root, detail) });
  let mountDev: number | bigint | null = null;
  let realMount: string | null = null;
  if (input.mount && path.resolve(input.mount) !== path.parse(input.mount).root) {
    const mount = path.resolve(input.mount);
    const mountStat = await probe.stat(mount).catch(() => null);
    if (!mountStat?.isDirectory()) return fail("mount_missing", `${mount} does not exist`);
    const parentStat = await probe.stat(path.dirname(mount)).catch(() => null);
    if (!parentStat || parentStat.dev === mountStat.dev) {
      return fail("not_a_mount_point", `${mount} is a plain folder on the same disk as ${path.dirname(mount)}, not a mounted volume`);
    }
    mountDev = mountStat.dev;
    realMount = await probe.realpath(mount).catch(() => mount);
  }
  const rootStat = await probe.stat(root).catch(() => null);
  if (!rootStat?.isDirectory()) return fail("root_missing", `${root} does not exist; create it on the mounted volume first`);
  if (mountDev !== null) {
    const realRoot = await probe.realpath(root).catch(() => root);
    if (rootStat.dev !== mountDev || !within(realMount!, realRoot)) {
      return fail("root_not_on_mount", `${root} is not on the volume mounted at ${input.mount}`);
    }
  }
  const availableBytes = await probe.availableBytes(root);
  if (availableBytes < input.minFreeBytes) {
    return fail("insufficient_free_space", `${(availableBytes / GIB).toFixed(1)} GiB free, need at least ${(input.minFreeBytes / GIB).toFixed(1)} GiB`);
  }
  return { ok: true, availableBytes };
}

/** Throw before creating any workspace under `target` when its storage is not really there. */
export async function assertWorkspaceStorageAvailable(target?: string, probe?: WorkspaceStorageProbe): Promise<void> {
  if (!isPaperclipWorkspaceStorageRootConfigured()) return;
  const root = resolvePaperclipWorkspaceStorageRoot();
  if (target && !within(root, path.resolve(target))) return;
  const result = await checkWorkspaceStorage({ root, mount: resolveWorkspaceStorageMount(root),
    minFreeBytes: resolveWorkspaceStorageMinFreeBytes(), probe });
  if (!result.ok) throw result.error;
}
