import fs from "node:fs";
import path from "node:path";

const EVIDENCE_BLOCK_RE = /<!--\s*evidence:\s*([\s\S]*?)\s*-->/gi;

export function parseEvidence(content: string): Record<string, string[]> {
  const evidence: Record<string, string[]> = Object.create(null);
  for (const m of content.matchAll(EVIDENCE_BLOCK_RE)) {
    const block = m[1] ?? "";
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const colonIdx = line.indexOf(":");
      if (colonIdx >= 0) {
        const key = line.slice(0, colonIdx).trim().toLowerCase();
        const val = line.slice(colonIdx + 1).trim().replace(/^["']+|["']+$/g, "");
        if (key && val) {
          (evidence[key] ??= []).push(val);
        }
      } else {
        for (const km of line.matchAll(/([a-zA-Z0-9_-]+)=["']?([^"'\s]+)["']?/g)) {
          if (km[1] && km[2]) {
            (evidence[km[1].toLowerCase()] ??= []).push(km[2]);
          }
        }
      }
    }
  }
  return evidence;
}

/** Resolve explicit evidence in the same order for the gate and its consumers. */
export function resolveEvidence(ref: string, docDir: string, docsRoot: string, repoRoot: string) {
  return [docDir, docsRoot, repoRoot].map(base => path.resolve(base, ref))
    .find(candidate => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
}
