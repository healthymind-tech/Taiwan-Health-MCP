/**
 * Country-pack manifest (`packs/<id>/pack.yaml`) — schema and parser.
 *
 * Phase 2 of the core / country-pack split: the manifest is read and validated,
 * but the core does not take behaviour from it yet. Every section may carry
 * `status: shell` (the value documents what the core still hard-codes) or
 * `status: active` (the core reads the value — no section does today).
 */
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const PACK_ID = /^[a-z][a-z0-9-]{0,31}$/;

const status = z.enum(["shell", "active"]).default("shell");

/** A repo-relative path the loader checks for existence (warning only). */
const repoPath = z.string().min(1);

const binding = z
  .object({
    status,
    impl: repoPath.optional(),
    source: repoPath.optional(),
  })
  .passthrough();

const provider = binding.extend({
  tools: z.array(z.string().min(1)).default([]),
});

export const packManifestSchema = z
  .object({
    id: z.string().regex(PACK_ID, "lowercase letters, digits and '-', starting with a letter"),
    name: z.string().min(1),
    jurisdiction: z.string().regex(/^[A-Z]{2}$|^INTL$/, "ISO 3166-1 alpha-2 code, or INTL"),
    version: z.string().min(1),
    core: z.string().min(1).optional(),
    locales: z.array(z.string().min(1)).default([]),
    fhir_packages: z.array(z.string().min(1)).default([]),
    defaults: binding
      .extend({
        base_ig: z.string().min(1).optional(),
        profiles: z.record(z.string()).default({}),
        ig_aliases: z.record(z.string()).default({}),
      })
      .optional(),
    terminology: z.record(binding).default({}),
    clinical: binding
      .extend({
        bmi_cutoffs: z.object({ overweight: z.number(), obese: z.number() }).optional(),
        egfr_equation: z.string().min(1).optional(),
      })
      .optional(),
    rules: z.record(binding).default({}),
    providers: z.record(provider).default({}),
    license: z.object({ redistributable: z.boolean() }).optional(),
  })
  .strict();

export type PackManifest = z.infer<typeof packManifestSchema>;

export class PackManifestError extends Error {
  constructor(
    message: string,
    readonly packId: string,
  ) {
    super(message);
    this.name = "PackManifestError";
  }
}

/** Parse and validate one manifest's YAML text. `dirName` is the folder it came from. */
export function parsePackManifest(text: string, dirName: string): PackManifest {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new PackManifestError(`pack '${dirName}': pack.yaml is not valid YAML: ${(err as Error).message}`, dirName);
  }
  const parsed = packManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new PackManifestError(`pack '${dirName}': invalid pack.yaml: ${issues}`, dirName);
  }
  if (parsed.data.id !== dirName) {
    throw new PackManifestError(`pack '${dirName}': id '${parsed.data.id}' does not match its folder name`, dirName);
  }
  return parsed.data;
}

/** Every repo-relative path a manifest points at, with where it was declared. */
export function manifestPaths(m: PackManifest): Array<{ at: string; path: string }> {
  const out: Array<{ at: string; path: string }> = [];
  const add = (at: string, b: { impl?: string; source?: string } | undefined): void => {
    if (!b) return;
    if (b.impl) out.push({ at: `${at}.impl`, path: b.impl });
    if (b.source) out.push({ at: `${at}.source`, path: b.source });
  };
  add("defaults", m.defaults);
  add("clinical", m.clinical);
  for (const [k, b] of Object.entries(m.terminology)) add(`terminology.${k}`, b);
  for (const [k, b] of Object.entries(m.rules)) add(`rules.${k}`, b);
  for (const [k, b] of Object.entries(m.providers)) add(`providers.${k}`, b);
  return out;
}

// ── Minimal semver range check ("core" field) ──────────────────────────────────

function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmp(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * Whether `version` satisfies a space-separated list of comparators
 * (`>=1.1.0 <2.0.0`; operators >=, >, <=, <, =). Throws on a malformed range.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) throw new Error(`not a version: ${version}`);
  const parts = range.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) throw new Error("empty version range");
  return parts.every((part) => {
    const m = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(part);
    if (!m) throw new Error(`malformed comparator: ${part}`);
    const c = cmp(v, parseVersion(m[2])!);
    switch (m[1] ?? "=") {
      case ">=":
        return c >= 0;
      case ">":
        return c > 0;
      case "<=":
        return c <= 0;
      case "<":
        return c < 0;
      default:
        return c === 0;
    }
  });
}
