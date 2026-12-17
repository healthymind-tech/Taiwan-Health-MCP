/**
 * Country-pack loader (phase 2 of the core / country-pack split).
 *
 * Reads `PACKS` (comma-separated pack ids; unset or empty → `tw`), loads
 * `<packsDir>/<id>/pack.yaml` for each, validates it and keeps the result in a
 * process-wide registry. Nothing in the core reads the registry for behaviour
 * yet — the Taiwan pack is a shell that points at existing code — so loading a
 * pack, or failing to, never changes a tool's output.
 *
 * Failure policy:
 *  - `PACKS` set explicitly and a pack cannot be loaded → throw (startup error):
 *    an operator who asked for a pack must not get a silently different server.
 *  - `PACKS` unset (default `tw`) and the pack is missing / invalid → warn and
 *    continue with no packs, which is exactly today's behaviour.
 */
import fs from "node:fs";
import path from "node:path";
import { logInfo, logWarning } from "../logger.js";
import { SERVER_VERSION } from "../toolVersions.js";
import { manifestPaths, parsePackManifest, satisfiesRange, type PackManifest } from "./manifest.js";

export const DEFAULT_PACKS: readonly string[] = ["tw"];

export interface LoadedPack {
  manifest: PackManifest;
  /** Absolute folder of the pack. */
  dir: string;
  /** Non-fatal findings (missing referenced files, …). */
  warnings: string[];
}

export interface PackLoadResult {
  requested: string[];
  /** True when `PACKS` was unset / empty and the default list was used. */
  defaulted: boolean;
  packsDir: string | null;
  packs: LoadedPack[];
  errors: string[];
}

/** `PACKS` → ids. Unset / blank → the default list. Duplicates dropped, order kept. */
export function parsePacksEnv(value: string | undefined): { ids: string[]; defaulted: boolean } {
  const ids = (value ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (ids.length === 0) return { ids: [...DEFAULT_PACKS], defaulted: true };
  return { ids: [...new Set(ids)], defaulted: false };
}

/**
 * The `packs/` folder: `PACKS_DIR`, else the first existing of
 * `dist/../packs` (app image: /app/packs) and `dist/../../packs`
 * (repo checkout: <repo>/packs; worker image: /app/packs).
 */
export function resolvePacksDir(env: NodeJS.ProcessEnv = process.env, here: string = import.meta.dirname): string | null {
  if (env.PACKS_DIR) return path.resolve(env.PACKS_DIR);
  const candidates = [path.resolve(here, "..", "..", "packs"), path.resolve(here, "..", "..", "..", "packs")];
  for (const c of candidates) {
    if (isDir(c)) return c;
  }
  return null;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export interface LoadOptions {
  packsDir: string | null;
  ids: string[];
  serverVersion?: string;
  /**
   * Repo root used to check `impl` / `source` paths. Defaults to the parent of
   * `packsDir` when it holds `node-server/src` (a repo checkout); in an image the
   * core source is not shipped, so the check is skipped.
   */
  repoRoot?: string | null;
}

/** Load the given packs. Never throws: every problem lands in `errors` / `warnings`. */
export function loadPacks(opts: LoadOptions): Omit<PackLoadResult, "requested" | "defaulted"> {
  const errors: string[] = [];
  const packs: LoadedPack[] = [];
  const { packsDir, ids } = opts;
  if (!packsDir) {
    return { packsDir: null, packs, errors: ids.length ? ["no packs/ folder found (set PACKS_DIR)"] : [] };
  }
  const repoRoot =
    opts.repoRoot !== undefined
      ? opts.repoRoot
      : isDir(path.join(packsDir, "..", "node-server", "src"))
        ? path.resolve(packsDir, "..")
        : null;
  const serverVersion = opts.serverVersion ?? SERVER_VERSION;
  const seenJurisdiction = new Map<string, string>();

  for (const id of ids) {
    const dir = path.join(packsDir, id);
    const file = path.join(dir, "pack.yaml");
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      errors.push(`pack '${id}': ${path.relative(packsDir, file)} not found in ${packsDir}`);
      continue;
    }
    let manifest: PackManifest;
    try {
      manifest = parsePackManifest(text, id);
    } catch (err) {
      errors.push((err as Error).message);
      continue;
    }
    if (manifest.core) {
      try {
        if (!satisfiesRange(serverVersion, manifest.core)) {
          errors.push(`pack '${id}': requires core ${manifest.core}, server is ${serverVersion}`);
          continue;
        }
      } catch (err) {
        errors.push(`pack '${id}': bad core range '${manifest.core}': ${(err as Error).message}`);
        continue;
      }
    }
    const other = seenJurisdiction.get(manifest.jurisdiction);
    if (other) {
      errors.push(`pack '${id}': jurisdiction ${manifest.jurisdiction} is already served by pack '${other}'`);
      continue;
    }
    seenJurisdiction.set(manifest.jurisdiction, id);

    const warnings: string[] = [];
    if (repoRoot) {
      for (const { at, path: rel } of manifestPaths(manifest)) {
        // `source` files under fhir-code/ are local, untracked data: absence is normal.
        if (at.endsWith(".source") && rel.startsWith("fhir-code/")) continue;
        if (!fs.existsSync(path.resolve(repoRoot, rel))) warnings.push(`${at}: ${rel} does not exist`);
      }
    }
    packs.push({ manifest, dir, warnings });
  }
  return { packsDir, packs, errors };
}

// ── Process-wide registry ──────────────────────────────────────────────────────

let active: PackLoadResult | null = null;

/**
 * Load the packs named by `PACKS` into the registry and log the result.
 * Throws only when `PACKS` was set explicitly and something failed.
 */
export function initPacks(env: NodeJS.ProcessEnv = process.env): PackLoadResult {
  const { ids, defaulted } = parsePacksEnv(env.PACKS);
  const loaded = loadPacks({ packsDir: resolvePacksDir(env), ids });
  const result: PackLoadResult = { requested: ids, defaulted, ...loaded };

  if (result.errors.length && !defaulted) {
    throw new Error(`PACKS=${env.PACKS}: ${result.errors.join("; ")}`);
  }
  active = result;
  for (const e of result.errors) logWarning("Country pack not loaded — continuing without it", { error: e });
  for (const p of result.packs) {
    logInfo("Country pack loaded", {
      pack: p.manifest.id,
      version: p.manifest.version,
      jurisdiction: p.manifest.jurisdiction,
      shell: isShell(p.manifest),
      fhir_packages: p.manifest.fhir_packages,
      providers: Object.keys(p.manifest.providers),
    });
    for (const w of p.warnings) logWarning("Country pack manifest points at a missing file", { pack: p.manifest.id, warning: w });
  }
  return result;
}

/** True when no section of the manifest is `active` (the core still drives everything). */
export function isShell(m: PackManifest): boolean {
  const sections: Array<{ status?: string } | undefined> = [
    m.defaults,
    m.clinical,
    ...Object.values(m.terminology),
    ...Object.values(m.rules),
    ...Object.values(m.providers),
  ];
  return sections.every((s) => !s || s.status !== "active");
}

/** The loaded packs, in `PACKS` order (empty before `initPacks` or when none loaded). */
export function getActivePacks(): readonly LoadedPack[] {
  return active?.packs ?? [];
}

/** The deployment's default pack: the first one in `PACKS`. */
export function getDefaultPack(): LoadedPack | null {
  return active?.packs[0] ?? null;
}

/** The pack serving an ISO 3166 jurisdiction (case-insensitive), if loaded. */
export function getPackForJurisdiction(jurisdiction: string): LoadedPack | null {
  const j = jurisdiction.toUpperCase();
  return active?.packs.find((p) => p.manifest.jurisdiction === j) ?? null;
}

/** Test hook. */
export function resetPacksForTest(): void {
  active = null;
}
