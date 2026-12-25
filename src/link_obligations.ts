import { marked } from "marked";
import { parseDocument } from "yaml";
import type { ParsedSection } from "./models.ts";

export const relationChecks = {
  refines: "Check that every allowed upstream input remains admissible and every projected downstream trace is allowed upstream. Try a rejection or extra outcome.",
  realizes: "Compare the operation signature, ownership, preconditions and success and failure postconditions. A matching signature alone cannot establish behavior.",
  bounds: "Align units, configuration and workload before comparing limits. Test the boundary and the direction of the inequality.",
  preserves: "Trace the named invariant across each applicable branch, including failure and intermediate publication. Look for an ordering violation hidden by equal final states.",
  observes: "Find two histories with identical projected observations but different required outcomes under the same continuation.",
  assumes: "Identify who supplies the precondition, when it holds and when it expires. Try invalidation between check and use.",
  discharges: "Match the exact proposition, assumptions, revision and coverage to the supplied evidence. A test name or a model result alone cannot prove implementation coverage.",
} as const;

export interface LinkObligation {
  readonly source: string;
  readonly relation: keyof typeof relationChecks;
  readonly target?: string;
  readonly scope?: string;
  readonly property?: string;
  readonly tests?: readonly string[];
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validate(value: unknown): asserts value is LinkObligation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("expected a JSON object");
  const fields = new Set(["source", "relation", "target", "scope", "property", "tests"]);
  for (const [key, field] of Object.entries(value)) {
    if (!fields.has(key)) throw Error("unknown field: " + key);
    if (key === "tests") {
      if (!Array.isArray(field) || !field.length || !field.every(nonempty)) throw Error("invalid tests");
    } else if (!nonempty(field)) throw Error("invalid " + key);
  }
  if (!("source" in value) || !nonempty(value.source)) throw Error("missing source");
  if (!("relation" in value) || !nonempty(value.relation) || !Object.hasOwn(relationChecks, value.relation)) {
    throw Error("missing or unknown relation");
  }
}

// Only standalone HTML comments are declarations. Fenced examples remain prose.
export function readObligations(section: ParsedSection) {
  const links = new Map<string, LinkObligation>();
  const errors: string[] = [];
  const text = section.bodyText;
  if (!/<!--\s*obligation\b/i.test(text)) return { links, errors, text };
  const visible: string[] = [];
  for (const token of marked.lexer(text)) {
    if (token.type !== "html" || !/^\s*<!--\s*obligation\b/i.test(token.raw)) {
      visible.push(token.raw);
      continue;
    }
    const match = /^\s*<!--\s*obligation:\s*(.*?)\s*-->\s*$/i.exec(token.raw);
    try {
      if (!match) throw Error("expected a single-line obligation comment");
      const link: unknown = JSON.parse(match[1]!);
      // JSON.parse silently takes the last duplicate key. Check uniqueness before using it.
      const [error] = parseDocument(match[1]!, { schema: "json", uniqueKeys: true }).errors;
      if (error) throw error;
      validate(link);
      if (!section.referenceKeywords.includes(link.source)) throw Error("unreferenced source: " + link.source);
      if (links.has(link.source)) throw Error("ambiguous obligation for " + link.source);
      links.set(link.source, link);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { links, errors, text: visible.join("") };
}
