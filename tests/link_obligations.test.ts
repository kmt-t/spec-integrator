import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig, type Config } from "../src/config.ts";
import { runTraceabilityChecks } from "../src/gates/traceability.ts";
import { reviewKeywordLinkPairs } from "../src/judge/reviewer.ts";
import { readObligations } from "../src/link_obligations.ts";
import { parseDocumentFile } from "../src/parser.ts";

const base = defaultConfig();
const config: Config = {
  ...base,
  llmJudge: {
    ...base.llmJudge, sectionCharBudget: 180,
    checks: [{ id: "check", mode: ["link_pair"], name: "Check", prompt: "Inspect.",
      severity: "ERROR", enabled: true, promptFile: "" }],
  },
};
const examples = [
  ["refines", "admissible"], ["realizes", "ownership"], ["bounds", "units"],
  ["preserves", "ordering"], ["observes", "histories"], ["assumes", "expires"],
  ["discharges", "revision"],
] as const;
const names = examples.map(([name]) => name.toUpperCase()).concat("Plain");
const keys = names.map(name => "{" + name + "}").join(" ");
const comment = (json: string) => "<!-- obligation: " + json + " -->";

function fixture(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "link-pair-"));
  try {
    const file = path.join(dir, "pairs.md");
    fs.writeFileSync(file, [
      "# Contract", keys, "<!-- definition: " + keys + " -->",
      "# Usage", "<!-- traceability: " + keys + " -->", body, "Usage ends.",
    ].join("\n"));
    return parseDocumentFile(config, file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function review(doc: ReturnType<typeof fixture>, keyword: string, backend: string) {
  const group = { groupId: keyword, keyword, filePaths: [doc.filePath],
    sectionIds: doc.sections.map(s => s.sectionId), totalSections: doc.sections.length, totalDocs: 1 };
  return reviewKeywordLinkPairs({ config, group, documents: [doc], dryRun: true, backend });
}

test("pair metadata is selected before truncation, without cross-talk on plain links", async t => {
  const log = t.mock.method(console, "log", () => {});
  const declarations = examples.map(([relation]) => ({
    source: relation.toUpperCase(), relation, scope: "scope-" + relation, target: "operation",
  }));
  const doc = fixture(declarations.map(link => comment(JSON.stringify(link))).join("\n"));
  for (const backend of ["local", "cloud_decision"]) {
    for (const keyword of names) {
      log.mock.resetCalls();
      const result = await review(doc, keyword, backend);
      assert.equal(result[0]?.coveredFiles.length, 1);
      const raw: unknown = log.mock.calls[1]?.arguments[0];
      assert.equal(typeof raw, "string");
      const sheet = JSON.parse(String(raw));
      const expected = declarations.find(link => link.source === keyword);
      assert.deepEqual(sheet.state.link_obligation, expected);
      assert.doesNotMatch(sheet.state.specification_content, /scope-|obligation:/);
      const instructions = sheet.questions.check.instructions;
      if (expected) {
        const [, cue] = examples.find(([name]) => name === expected.relation)!;
        assert.ok(instructions.includes(cue), expected.relation);
      } else {
        assert.doesNotMatch(instructions, /link_obligation/);
      }
    }
  }
});

test("invalid, ambiguous and unrelated declarations block the gate and review", async () => {
  const valid = comment('{"source":"Plain","relation":"bounds"}');
  for (const declaration of [
    valid + "\n" + valid, comment("{bad}"),
    comment('{"source":"Plain","relation":"bounds","relation":"observes"}'), comment('{"source":"Plain","relation":"constructor"}'),
    comment('{"source":"Other","relation":"assumes"}'),
    comment('{"source":"Plain","relation":"observes","tests":[1]}'),
  ]) {
    const doc = fixture(declaration);
    assert.ok(runTraceabilityChecks(config, [doc]).some(i => i.ruleCode === "TRACE-INVALID-OBLIGATION"));
    await assert.rejects(review(doc, "Plain", "local"), /pairs.md#Usage/);
  }
});

test("fenced documentation examples do not declare obligations", () => {
  const doc = fixture(["~~~html", comment("{invalid}"), "~~~"].join("\n"));
  const section = doc.sections.at(-1)!;
  const parsed = readObligations(section);
  assert.equal(parsed.links.size, 0);
  assert.deepEqual(parsed.errors, []);
  assert.match(parsed.text, /invalid/);
});
