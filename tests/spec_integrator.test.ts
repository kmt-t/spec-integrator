import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../src/cli.ts";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { DocAuditDB } from "../src/db.ts";
import {
  checkMermaidSyntax,
  levenshteinDistance,
  normalizeAnchor,
  normalizeValue,
} from "../src/gates/index.ts";
import { nextIdentifier } from "../src/identifiers.ts";
import { submitChecksheet } from "../src/judge/llm_backend.ts";
import { reviewSingleDocument } from "../src/judge/reviewer.ts";
import { parseDocumentFile } from "../src/parser.ts";
import { checkDocuments, loadWorkspace } from "../src/service.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-int-ts-"));
  return Promise.resolve(fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("normalizeValue collapses hex, units, and numeric suffixes", () => {
  assert.equal(normalizeValue("0x1000"), "4096");
  assert.equal(normalizeValue("4 KB"), "4096");
  assert.equal(normalizeValue("4096バイト"), "4096");
  assert.equal(normalizeValue("4096U"), "4096");
  assert.equal(normalizeValue("2 MB"), "2097152");
});

test("levenshteinDistance and normalizeAnchor handle Japanese and ASCII", () => {
  assert.equal(levenshteinDistance("ハイパーバイザー", "ハイパーバイザ"), 1);
  assert.equal(levenshteinDistance("kitten", "sitting"), 3);
  assert.equal(normalizeAnchor("モジュールビュー `module_view`"), "モジュールビュー-module_view");
});

test("mermaid syntax check accepts valid diagrams and catches broken ones", async () => {
  await withTempDir(async (dir) => {
    const docsRoot = path.join(dir, "docs");
    fs.mkdirSync(docsRoot, { recursive: true });
    const validPath = path.join(docsRoot, "valid.md");
    fs.writeFileSync(
      validPath,
      "# Valid\n```mermaid\nflowchart TD\n  A[\"Start (1)\"] --> B[End]\n```\n",
      "utf8",
    );
    const brokenPath = path.join(docsRoot, "broken.md");
    fs.writeFileSync(
      brokenPath,
      "# Broken\n```mermaid\ngraph TB\n  Node[Label (unquoted)]\n```\n",
      "utf8",
    );
    const cfg = defaultConfig(dir);
    const validDoc = parseDocumentFile(cfg, validPath, docsRoot);
    const brokenDoc = parseDocumentFile(cfg, brokenPath, docsRoot);
    const okIssues = await checkMermaidSyntax([validDoc]);
    assert.equal(okIssues.length, 0);
    const badIssues = await checkMermaidSyntax([brokenDoc]);
    assert.equal(badIssues.length, 1);
    assert.equal(badIssues[0]!.ruleCode, "FMT-INVALID-MERMAID");
    assert.equal(badIssues[0]!.severity, "ERROR");
  });
});

test("end-to-end check-doc catches format, traceability, hierarchy, consistency, and WIT errors", async () => {
  await withTempDir(async (dir) => {
    const docsRoot = path.join(dir, "docs");
    fs.mkdirSync(path.join(docsRoot, "requires"), { recursive: true });
    fs.mkdirSync(path.join(docsRoot, "components/tier1_core"), { recursive: true });
    fs.mkdirSync(path.join(docsRoot, "components/tier2_runtime"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "spec-integrator.yaml"),
      `version: "1.0"
project:
  name: "Test"
  docs_root: "docs"
  cache_db: "cache.db"
tiers:
  - tier: 0
    path_pattern: 'requires/.*\\.md'
  - tier: 1
    path_pattern: 'components/tier1_.*\\.md'
  - tier: 2
    path_pattern: 'components/tier2_.*\\.md'
obligation:
  require_assessment: false
  require_judge: false
`,
      "utf8",
    );

    fs.writeFileSync(
      path.join(docsRoot, "requires/req.md"),
      `# Req
## R1
<!-- definition: {REQ_USED} -->
{REQ_USED}: Used.
<!-- definition: {REQ_UNUSED} -->
{REQ_UNUSED}: Unused.
See [loader.md](docs/components/tier2_runtime/loader.md).
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(docsRoot, "components/tier1_core/sched.md"),
      `# Sched {VERIFY_WIT}
## S1
<!-- traceability: {REQ_USED} {REQ_MISSING} -->
FB_CONF_SIZE = 1024
Broken [missing.md](docs/components/tier1_core/missing.md).
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(docsRoot, "components/tier2_runtime/loader.md"),
      `# Loader
## L1
FB_CONF_SIZE = 2048
`,
      "utf8",
    );

    const cfg = loadConfig(path.join(dir, "spec-integrator.yaml"));
    const ws = loadWorkspace(cfg, { clean: true });
    const result = await checkDocuments(cfg, ws, path.join(dir, "report.md"));
    ws.db.close();

    const codes = new Set(result.issues.map((i) => i.ruleCode));
    assert.ok(codes.has("FMT-BROKEN-LINK"));
    assert.ok(codes.has("TRACE-UNDEFINED-KEYWORD"));
    assert.ok(codes.has("TRACE-UNREFERENCED-REQUIREMENT"));
    assert.ok(codes.has("HIERARCHY-REVERSE-DEPENDENCY"));
    assert.ok(codes.has("WIT-FILE-NOT-FOUND"));
    assert.ok(codes.has("EVID-WIT-UNDECLARED"));
    assert.ok(codes.has("CONSIST-SYMBOL-DRIFT"));
    assert.ok(fs.existsSync(path.join(dir, "report.md")));
  });
});

test("identifier scan detects Japanese boundary references and computes nextIdentifier", async () => {
  await withTempDir(async (dir) => {
    const docsRoot = path.join(dir, "docs");
    fs.mkdirSync(path.join(docsRoot, "qa"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "spec-integrator.yaml"),
      `version: "1.0"
project:
  name: "IDTest"
  docs_root: "docs"
  cache_db: "cache.db"
identifiers:
  enabled: true
  patterns:
    TEST: '^TEST-(?P<comp>[A-Z][A-Z0-9]*)-(?P<serial>[0-9]{2,3})(?P<variant>[a-z]?)$'
    GOTCHA: '^GOTCHA-(?P<comp>[A-Z][A-Z0-9]*)-(?P<serial>[0-9]{2})$'
    BENCHMARK: '^BENCHMARK-(?P<comp>[A-Z][A-Z0-9]*)-(?P<serial>[0-9]{2})$'
    FORMAL: '^FORMAL-(?P<comp>[A-Z][A-Z0-9]*)-(?P<serial>[0-9]{2})$'
    ADR: '^ADR-(?P<name>[A-Z][A-Z0-9]*)-(?P<serial>[0-9]{2})$'
  candidate_pattern: '(?i:\\b(?:TEST|GOTCHA|BENCHMARK|FORMAL|ADR)(?:-[A-Z0-9]+){2,}\\b)'
  scan_globs: ["docs/**/*.md"]
  test_definition_globs: ["docs/qa/*_test_spec.md"]
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(docsRoot, "qa/sample_test_spec.md"),
      `# Sample
## 2. Cases
| ID | Summary |
| :--- | :--- |
| TEST-ABC-01 | Case 1 |
| TEST-ABC-02 | Case 2 |

## 3. Notes
TEST-ABC-01..TEST-ABC-02は正常動作を検査する。
`,
      "utf8",
    );
    const cfg = loadConfig(path.join(dir, "spec-integrator.yaml"));
    assert.equal(nextIdentifier(cfg, "TEST-ABC"), "TEST-ABC-03");
    const ws = loadWorkspace(cfg, { clean: true });
    const refs = ws.db.getIdentifierReferences();
    assert.equal(refs.length, 1);
    assert.equal(refs[0]!.rawText, "TEST-ABC-01..TEST-ABC-02");
    assert.deepEqual(refs[0]!.expandedIds, ["TEST-ABC-01", "TEST-ABC-02"]);
    ws.db.close();
  });
});

test("DocAuditDB persists and queries judge evaluations cleanly", () => {
  const db = new DocAuditDB(":memory:");
  db.saveJudgeEvaluations(
    "llm-single-review",
    [
      {
        itemId: "doc.md#s1",
        itemLabel: "doc.md#s1",
        status: "WARN",
        summary: "warn",
        issues: [],
        coveredFiles: ["doc.md"],
        reason: "Missing bound check",
        evaluations: [
          {
            checkId: "clarity",
            classification: "possible_violation",
            confidence: 0.88,
            location: "doc.md#s1",
            severity: "WARNING",
            reason: "Missing bound check",
          },
        ],
      },
    ],
    "strata",
  );
  const rows = db.getJudgeEvaluations({ minConfidence: 0.7, backend: "strata" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.reason, "Missing bound check");
  db.close();
});

test("openai_chat backend strips think/fence wrappers and validates required reason", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                '<think>reasoning</think>\n```json\n{"answers":{"c1":{"choice":"confirmed_violation","confidence":0.91,"reason":"Contradiction found."}}}\n```',
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  try {
    const base = defaultConfig();
    const cfg = {
      ...base,
      llmJudge: {
        ...base.llmJudge,
        backends: {
          strata: {
            apiKeyEnv: "",
            endpoint: "http://127.0.0.1:8080/v1/chat/completions",
            model: "test-model",
            requiresApiKey: false,
            contextWindowTokens: 131072,
            protocol: "openai_chat" as const,
            timeoutSeconds: 30,
            extraBody: {},
          },
        },
        checks: [
          {
            id: "c1",
            name: "Check 1",
            mode: ["single"],
            enabled: true,
            severity: "ERROR",
            prompt: "Inspect.",
            promptFile: "",
          },
        ],
      },
    };
    const answers = await submitChecksheet(
      cfg,
      {
        name: "test",
        state: { text: "hello" },
        questions: {
          c1: { type: "choice", instructions: "classify", criteria: { confirmed_violation: "bad", no_issue: "ok" } },
        },
      },
      "strata",
    );
    assert.deepEqual(answers.c1, {
      type: "choice",
      choice: "confirmed_violation",
      confidence: 0.91,
      reason: "Contradiction found.",
    });

    const doc = {
      filePath: "sample.md",
      fullPath: "/tmp/sample.md",
      tier: 1 as const,
      component: "sample",
      content: "## S\nBody",
      contentHash: "h1",
      sections: [
        {
          sectionId: "sec:sample.md#S",
          filePath: "sample.md",
          heading: "S",
          level: 2,
          lineStart: 1,
          lineEnd: 2,
          bodyText: "## S\nBody",
          keywords: [],
          tags: [],
          links: [],
          definitionKeywords: [],
          canonicalDefinitionKeywords: [],
          referenceKeywords: [],
        },
      ],
      allKeywords: [],
      allTags: [],
      allLinks: [],
      evidence: {},
    };
    const res = await reviewSingleDocument({ config: cfg, doc, backend: "strata" });
    assert.equal(res.status, "FAIL");
    assert.equal(res.evaluations[0]!.reason, "Contradiction found.");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("cli init and check-doc work on a minimal project", async () => {
  await withTempDir(async (dir) => {
    const prev = process.cwd();
    process.chdir(dir);
    try {
      assert.equal(await main(["init"]), 0);
      assert.ok(fs.existsSync(path.join(dir, "spec-integrator.yaml")));
      fs.mkdirSync(path.join(dir, "docs/requires"), { recursive: true });
      fs.writeFileSync(path.join(dir, "docs/requires/a.md"), "# A\n## S\nClean.\n", "utf8");
      const code = await main(["check-doc", "--report", "out.md"]);
      assert.equal(code, 0);
      assert.ok(fs.existsSync(path.join(dir, "out.md")));
    } finally {
      process.chdir(prev);
    }
  });
});

test("repeated evidence is checked in full across blocks and path bases", async () => {
  await withTempDir(async dir => {
    const { runEvidenceChecks } = await import("../src/gates/evidence.ts");
    const config = defaultConfig(dir);
    const root = path.join(dir, "docs");
    const folder = path.join(root, "components");
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "sample.md");
    fs.writeFileSync(file, [
      "# Sample", "<!-- evidence:", "concept: missing.py", "concept: local.py",
      "formal: bad.lean", "formal: good.lean", "-->",
      "<!-- evidence: concept: docs/components/local.py -->",
    ].join("\n"));
    fs.writeFileSync(path.join(folder, "local.py"), "");
    fs.writeFileSync(path.join(root, "bad.lean"), "axiom invalid : False");
    fs.writeFileSync(path.join(dir, "good.lean"), "theorem good : True := True.intro");
    const doc = parseDocumentFile(config, file, root);
    assert.deepEqual(doc.evidence.concept, ["missing.py", "local.py", "docs/components/local.py"]);
    const issues = runEvidenceChecks(config, [doc], root);
    assert.deepEqual(issues.filter(i => i.ruleCode === "EVID-DECLARED-FILE-MISSING")
      .map(i => i.message.includes("missing.py")), [true]);
    assert.ok(issues.some(i => i.ruleCode === "EVID-LEAN-FORBIDDEN-AXIOM"));
  });
});

test("placeholder Keyword tokens are ignored without hiding undefined real keywords", async () => {
  await withTempDir(async dir => {
    const { runTraceabilityChecks } = await import("../src/gates/traceability.ts");
    const config = defaultConfig(dir);
    const docsRoot = path.join(dir, "docs");
    fs.mkdirSync(path.join(docsRoot, "architecture"), { recursive: true });
    const file = path.join(docsRoot, "architecture/guide.md");
    fs.writeFileSync(
      file,
      [
        "# Guide",
        "Use `{Keyword}` with `<!-- definition: {Keyword} -->`.",
        "Reference with `<!-- traceability: {Keyword1} {Keyword2} -->`.",
        "Real undefined: `{KeywordMissing}`.",
      ].join("\n"),
      "utf8",
    );
    const doc = parseDocumentFile(config, file, docsRoot);
    assert.deepEqual(doc.allKeywords, ["KeywordMissing"]);
    const issues = runTraceabilityChecks(config, [doc]);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.ruleCode, "TRACE-UNDEFINED-KEYWORD");
    assert.ok(issues[0]!.message.includes("{KeywordMissing}"));
  });
});
