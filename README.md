# spec-integrator

`spec-integrator` is a strict TypeScript CLI (executed natively on Node.js 24+) for specification-driven projects. It validates document structure, Markdown links and heading anchors, Mermaid diagrams (`mermaid` + `jsdom`), requirement traceability, tier dependencies, WIT interfaces, evidence references, verification obligations, consistency rules, identifiers, and optional LLM-as-a-Judge workflows via HTTP APIs.

Source-code linting, complexity checks (`lizard`), formatting, and formal model checking live in repository-local shell scripts rather than inside `spec-integrator`.

---

## Requirements

- **Node.js `>=24`** (uses native `.ts` execution, `node:sqlite`, and global `fetch`; verified on `v26.15.1`)
- npm dependencies in `package.json`: `jsdom`, `marked`, `mermaid`, `yaml`

Install dependencies:

```bash
npm ci --prefix tools/spec-integrator
```

Verify types and unit tests:

```bash
npm --prefix tools/spec-integrator run typecheck
npm --prefix tools/spec-integrator test
```

---

## Main Features

- **Configuration-driven:** `spec-integrator.yaml` declares document tiers (Tier 0–3 / `meta`), keyword sources, identifier families, consistency rules, and LLM backends.
- **Topological document graph (DocGraph):** Models files, heading sections, and requirement keywords as a directed graph and extracts traceability views and local subgraphs.
- **Eight document quality gates (`check-doc`):**
  1. **Format:** Markdown links, heading anchors, project-root-relative file-link style, Levenshtein typo warnings, and Mermaid syntax validation via official `mermaid` + `jsdom`.
  2. **Traceability:** Undefined keyword references and unreferenced requirements.
  3. **Hierarchy:** Reverse dependencies from upper tiers back into lower tiers.
  4. **WIT:** Built-in syntax and reference checks for WIT files under `{VERIFY_WIT}` documents.
  5. **Evidence:** Existence of declared and referenced artifacts.
  6. **Obligation:** Risk assessment and `{VERIFY_LLM}` judge coverage (missing/stale/unanchored LLM work warns; recorded `FAIL` or missing `{VERIFY_LLM}` tags on high-risk keywords error).
  7. **Consistency:** Duplicate keyword definitions, symbol value drift, and configured stale values.
  8. **Identifier:** Rebuilds definitions and references from configured source globs and checks syntax, ranges, duplicates, unresolved references, unreferenced definitions (warning), and serial gaps (info).
- **SQLite audit cache (`DocAuditDB`):** Uses `node:sqlite` (`DatabaseSync` with `PRAGMA foreign_keys = OFF;`) to stay schema-compatible with `.spec-integrator/doc_cache.db`.
- **LLM HTTP reviews (`risk`, `llm-single-review`, `llm-keyword-review`, `llm-judge`, `llm-findings`):**
  - Supports `system_one` (`cloud_decision`, `local`) and `openai_chat` (e.g., `cloud_chat`, `strata`) over native `fetch`.
  - `system_one` backends store an empty `reason` (`""`); `openai_chat` backends validate and persist a required `reason` per decision.
  - Set `SPEC_INTEGRATOR_DB_PATH` to override the SQLite cache path.

---

## Commands

Run directly via `node src/cli.ts <command> ...` (or via a repository's shell wrappers):

```bash
node src/cli.ts init
# --clean deletes all rows in the selected database, including saved audit records.
node src/cli.ts build --config spec-integrator.yaml [--clean]
node src/cli.ts format-doc --config spec-integrator.yaml [files...]
node src/cli.ts next-id <prefix> --config spec-integrator.yaml
node src/cli.ts check-doc --config spec-integrator.yaml --report reports/doc_report.md [--clean] [files...]
node src/cli.ts graph --config spec-integrator.yaml [-f mermaid|json] [-o out]
node src/cli.ts risk --config spec-integrator.yaml [--backend <name>] [--exhaustive]
node src/cli.ts llm-single-review --config spec-integrator.yaml --file <path>|--tagged|--all [--list-checks] [--dry-run]
node src/cli.ts llm-keyword-review --config spec-integrator.yaml [--keyword <name>] [--min-risk <n>] [--list-checks] [--dry-run]
node src/cli.ts llm-judge --config spec-integrator.yaml [--backend <name>] [--exhaustive] [--list-checks] [--dry-run]
node src/cli.ts llm-findings --config spec-integrator.yaml [--backend <name>] [--min-confidence 0.70] [--all-outcomes] [--limit 200]
```

Prompts for checks live under `prompts/checks/`.

---

## License

Simplified BSD License — see [LICENSE](LICENSE).
