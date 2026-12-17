import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getActivePacks,
  getDefaultPack,
  getPackForJurisdiction,
  initPacks,
  isShell,
  loadPacks,
  parsePacksEnv,
  resetPacksForTest,
  resolvePacksDir,
} from "./loader.js";
import { parsePackManifest, satisfiesRange } from "./manifest.js";
import { calculateBmi } from "../clinicalCalculators.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const PACKS_DIR = path.join(REPO_ROOT, "packs");

function tmpPacks(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packs-"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const MINI = (id: string, jurisdiction = "XX"): string => `id: ${id}\nname: Test\njurisdiction: ${jurisdiction}\nversion: 0.0.1\n`;

test("PACKS unset or blank defaults to tw; explicit lists are trimmed, lower-cased, de-duplicated", () => {
  assert.deepEqual(parsePacksEnv(undefined), { ids: ["tw"], defaulted: true });
  assert.deepEqual(parsePacksEnv("  "), { ids: ["tw"], defaulted: true });
  assert.deepEqual(parsePacksEnv("TW, intl ,tw"), { ids: ["tw", "intl"], defaulted: false });
});

test("the repo's packs/ folder is found from the source tree", () => {
  assert.equal(resolvePacksDir({}), PACKS_DIR);
  assert.equal(resolvePacksDir({ PACKS_DIR: "/x/y" }), "/x/y");
});

test("packs/tw/pack.yaml loads with no errors and every referenced file exists", () => {
  const r = loadPacks({ packsDir: PACKS_DIR, ids: ["tw"], repoRoot: REPO_ROOT });
  assert.deepEqual(r.errors, []);
  assert.equal(r.packs.length, 1);
  const tw = r.packs[0];
  assert.deepEqual(tw.warnings, []);
  assert.equal(tw.manifest.jurisdiction, "TW");
  // Phase 2: the Taiwan pack is a shell — the core must not take behaviour from it yet.
  assert.equal(isShell(tw.manifest), true);
});

test("tw shell documents today's core behaviour (BMI cutoffs match calculateBmi)", () => {
  const tw = loadPacks({ packsDir: PACKS_DIR, ids: ["tw"], repoRoot: REPO_ROOT }).packs[0].manifest;
  const cut = tw.clinical?.bmi_cutoffs;
  assert.ok(cut);
  // weight for a target BMI at 170 cm
  const kg = (bmi: number): number => bmi * 1.7 * 1.7;
  assert.equal(calculateBmi({ weight_kg: kg(cut.overweight - 0.2), height_cm: 170 }).category, "正常");
  assert.equal(calculateBmi({ weight_kg: kg(cut.overweight + 0.1), height_cm: 170 }).category, "過重");
  assert.equal(calculateBmi({ weight_kg: kg(cut.obese - 0.2), height_cm: 170 }).category, "過重");
  assert.equal(calculateBmi({ weight_kg: kg(cut.obese + 0.1), height_cm: 170 }).category, "肥胖");
  assert.equal(tw.clinical?.egfr_equation, "ckd-epi-2021");
});

test("every tool a tw provider claims is a tool registered in mcp.ts", () => {
  const tw = loadPacks({ packsDir: PACKS_DIR, ids: ["tw"], repoRoot: REPO_ROOT }).packs[0].manifest;
  const mcpSource = fs.readFileSync(path.join(REPO_ROOT, "node-server", "src", "mcp.ts"), "utf8");
  const tools = Object.values(tw.providers).flatMap((p) => p.tools);
  assert.equal(tools.length, 10, "the planning doc counts 10 pack-only tools");
  for (const t of tools) assert.ok(mcpSource.includes(`"${t}"`), `${t} not found in mcp.ts`);
});

test("manifest validation: id must match folder, unknown keys rejected, jurisdiction format", () => {
  assert.throws(() => parsePackManifest(MINI("au"), "tw"), /does not match its folder/);
  assert.throws(() => parsePackManifest(MINI("tw") + "colour: red\n", "tw"), /invalid pack.yaml/);
  assert.throws(() => parsePackManifest(MINI("tw", "tw"), "tw"), /jurisdiction/);
  assert.throws(() => parsePackManifest("id: [", "tw"), /not valid YAML/);
  assert.equal(parsePackManifest(MINI("intl", "INTL"), "intl").jurisdiction, "INTL");
});

test("core range, missing pack and duplicate jurisdiction are errors; missing impl files are warnings", () => {
  const dir = tmpPacks({
    "aa/pack.yaml": MINI("aa", "AA") + 'core: ">=9.0.0"\n',
    "bb/pack.yaml": MINI("bb", "BB") + "rules:\n  lexicon: { impl: nope/missing.ts }\n",
    "cc/pack.yaml": MINI("cc", "BB"),
  });
  const r = loadPacks({ packsDir: dir, ids: ["aa", "bb", "cc", "zz"], serverVersion: "1.1.0", repoRoot: dir });
  assert.deepEqual(
    r.packs.map((p) => p.manifest.id),
    ["bb"],
  );
  assert.equal(r.errors.length, 3);
  assert.match(r.errors.join("\n"), /requires core >=9\.0\.0/);
  assert.match(r.errors.join("\n"), /already served by pack 'bb'/);
  assert.match(r.errors.join("\n"), /'zz'.*not found/);
  assert.deepEqual(r.packs[0].warnings, ["rules.lexicon.impl: nope/missing.ts does not exist"]);
});

test("satisfiesRange", () => {
  assert.equal(satisfiesRange("1.1.0", ">=1.1.0 <2.0.0"), true);
  assert.equal(satisfiesRange("2.0.0", ">=1.1.0 <2.0.0"), false);
  assert.equal(satisfiesRange("1.0.9", ">=1.1.0"), false);
  assert.equal(satisfiesRange("1.2.3", "1.2.3"), true);
  assert.throws(() => satisfiesRange("1.0.0", "~1.0"), /malformed/);
});

test("initPacks: default tw loads into the registry", () => {
  resetPacksForTest();
  const r = initPacks({ PACKS_DIR });
  assert.equal(r.defaulted, true);
  assert.equal(getDefaultPack()?.manifest.id, "tw");
  assert.equal(getPackForJurisdiction("tw")?.manifest.id, "tw");
  assert.equal(getActivePacks().length, 1);
  resetPacksForTest();
});

test("initPacks: a missing default pack is a warning (today's behaviour), an explicit one is fatal", () => {
  resetPacksForTest();
  const empty = tmpPacks({ "README.txt": "" });
  const r = initPacks({ PACKS_DIR: empty });
  assert.equal(r.packs.length, 0);
  assert.equal(getDefaultPack(), null);
  assert.throws(() => initPacks({ PACKS_DIR: empty, PACKS: "tw" }), /PACKS=tw/);
  resetPacksForTest();
});
