import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { marked, type Token, type Tokens } from "marked";
import { getTierForPath, type Config } from "./config.ts";
import { toPosix } from "./glob.ts";
import type { ParsedDocument, ParsedLink, ParsedSection } from "./models.ts";

const KEYWORD_RE = /\{([A-Za-z0-9_-]+)\}/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const DEFINITION_COMMENT_RE = /<!--\s*definition:\s*([\s\S]*?)\s*-->/gi;
const TRACEABILITY_COMMENT_RE = /<!--\s*traceability:\s*([\s\S]*?)\s*-->/gi;
const EVIDENCE_BLOCK_RE = /<!--\s*evidence:\s*([\s\S]*?)\s*-->/gi;

const TEMPLATE_PREFIXES = [
  "Decision_",
  "Strategy_",
  "Requirement_",
  "req_",
  "concept",
  "Constraint_",
] as const;

export function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function isTemplateKeyword(kw: string): boolean {
  return kw === "concept" || TEMPLATE_PREFIXES.some((prefix) => kw.startsWith(prefix));
}

function parseEvidence(content: string): Record<string, string> {
  const evidence: Record<string, string> = {};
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
          evidence[key] = val;
        }
      } else {
        for (const km of line.matchAll(/([a-zA-Z0-9_-]+)=["']?([^"'\s]+)["']?/g)) {
          if (km[1] && km[2]) {
            evidence[km[1].toLowerCase()] = km[2];
          }
        }
      }
    }
  }
  return evidence;
}

function extractComponent(relPath: string): string {
  const parts = relPath.split("/");
  if (parts.length >= 2 && parts[0] === "components") return parts[1]!;
  if (parts.length >= 1 && parts[0]) return parts[0];
  return "unknown";
}

function extractLinksFromTokens(tokens: readonly Token[]): Array<{ text: string; url: string }> {
  const links: Array<{ text: string; url: string }> = [];
  const walk = (list: readonly Token[]): void => {
    for (const tok of list) {
      if (tok.type === "link") {
        const linkTok = tok as Tokens.Link;
        const url = linkTok.href ?? "";
        if (url && !/^(?:https?:\/\/|mailto:)/.test(url)) {
          const text = extractPlainText(linkTok.tokens ?? []) || linkTok.text || "";
          links.push({ text, url });
        }
      }
      if (tok.type === "table") {
        const tableTok = tok as Tokens.Table;
        for (const cell of tableTok.header) {
          walk(cell.tokens);
        }
        for (const row of tableTok.rows) {
          for (const cell of row) {
            walk(cell.tokens);
          }
        }
      } else if (tok.type === "list") {
        const listTok = tok as Tokens.List;
        for (const item of listTok.items) {
          walk(item.tokens);
        }
      } else if ("tokens" in tok && Array.isArray(tok.tokens)) {
        walk(tok.tokens);
      }
    }
  };
  walk(tokens);
  return links;
}

function extractPlainText(tokens: readonly Token[]): string {
  let out = "";
  for (const tok of tokens) {
    if ("tokens" in tok && Array.isArray(tok.tokens)) {
      out += extractPlainText(tok.tokens);
    } else if ("text" in tok && typeof tok.text === "string") {
      out += tok.text;
    } else if ("raw" in tok && typeof tok.raw === "string") {
      out += tok.raw;
    }
  }
  return out;
}

function splitLinkTarget(url: string): { targetPath: string; targetAnchor: string } {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    decoded = url;
  }
  const hashIdx = decoded.indexOf("#");
  if (hashIdx >= 0) {
    return {
      targetPath: decoded.slice(0, hashIdx),
      targetAnchor: decoded.slice(hashIdx + 1),
    };
  }
  return { targetPath: decoded, targetAnchor: "" };
}

function findHeadingLines(
  lines: readonly string[],
  tokens: readonly Token[],
): Array<{ lineStart: number; level: number; heading: string }> {
  const astHeadings: number[] = [];
  for (const tok of tokens) {
    if (tok.type === "heading") {
      astHeadings.push((tok as Tokens.Heading).depth);
    }
  }
  const result: Array<{ lineStart: number; level: number; heading: string }> = [];
  let lineIdx = 0;
  for (const level of astHeadings) {
    while (lineIdx < lines.length) {
      const line = lines[lineIdx]!;
      const m = /^(#{1,6})\s+(.+)$/.exec(line);
      if (m && m[1]!.length === level) {
        result.push({
          lineStart: lineIdx + 1,
          level,
          heading: m[2]!.trim(),
        });
        lineIdx += 1;
        break;
      }
      lineIdx += 1;
    }
  }
  return result;
}

function extractDefinitionKeywords(bodyText: string): string[] {
  const out: string[] = [];
  let inCode = false;
  for (const line of bodyText.replace(HTML_COMMENT_RE, "").split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    for (const m of line.matchAll(KEYWORD_RE)) {
      const kw = m[1]!;
      if (kw.startsWith("VERIFY_") || isTemplateKeyword(kw)) continue;
      out.push(kw);
    }
  }
  return out;
}

function extractCanonicalDefinitionKeywords(bodyText: string): string[] {
  const out: string[] = [];
  let inCode = false;
  for (const line of bodyText.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    for (const comment of line.matchAll(DEFINITION_COMMENT_RE)) {
      for (const m of (comment[1] ?? "").matchAll(KEYWORD_RE)) {
        const kw = m[1]!;
        if (kw.startsWith("VERIFY_") || isTemplateKeyword(kw)) continue;
        out.push(kw);
      }
    }
  }
  return out;
}

function extractReferenceKeywords(bodyText: string): string[] {
  const out: string[] = [];
  for (const comment of bodyText.matchAll(TRACEABILITY_COMMENT_RE)) {
    for (const m of (comment[1] ?? "").matchAll(KEYWORD_RE)) {
      const kw = m[1]!;
      if (kw.startsWith("VERIFY_") || isTemplateKeyword(kw)) continue;
      out.push(kw);
    }
  }
  return out;
}

function buildSection(
  relPath: string,
  heading: string,
  level: number,
  lineStart: number,
  lineEnd: number,
  lines: readonly string[],
): ParsedSection {
  const bodyText = lines.join("\n");
  const sectionId = heading ? `sec:${relPath}#${heading}` : `sec:${relPath}`;
  const keywords: string[] = [];
  const tags: string[] = [];
  const links: ParsedLink[] = [];
  const seenLinks = new Set<string>();

  const secTokens = marked.lexer(bodyText);
  const extractedLinks = extractLinksFromTokens(secTokens);

  let inCode = false;
  for (let offset = 0; offset < lines.length; offset += 1) {
    const currLine = lineStart + offset;
    const line = lines[offset]!;
    if (line.trimStart().startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (!inCode) {
      for (const m of line.matchAll(KEYWORD_RE)) {
        const kwVal = m[1]!;
        if (kwVal.startsWith("VERIFY_")) {
          tags.push(`{${kwVal}}`);
        } else if (!isTemplateKeyword(kwVal)) {
          keywords.push(kwVal);
        }
      }
    }
    for (const { text, url } of extractedLinks) {
      const { targetPath, targetAnchor } = splitLinkTarget(url);
      const matched =
        (url !== "" && line.includes(`](${url})`)) ||
        (url !== "" && line.includes(url) && line.includes(`[${text}]`)) ||
        (line.includes(`[${text}]`) &&
          ((targetPath !== "" && line.includes(targetPath)) ||
            (targetAnchor !== "" && line.includes(targetAnchor))));
      if (matched) {
        const key = `${currLine}\0${text}\0${targetPath}\0${targetAnchor}`;
        if (!seenLinks.has(key)) {
          seenLinks.add(key);
          links.push({
            sourceFile: relPath,
            sourceLine: currLine,
            text,
            targetPath,
            targetAnchor,
          });
        }
      }
    }
  }

  return {
    sectionId,
    filePath: relPath,
    heading,
    level,
    lineStart,
    lineEnd,
    bodyText,
    keywords,
    tags,
    links,
    definitionKeywords: extractDefinitionKeywords(bodyText),
    canonicalDefinitionKeywords: extractCanonicalDefinitionKeywords(bodyText),
    referenceKeywords: extractReferenceKeywords(bodyText),
  };
}

export function parseDocumentFile(
  config: Config,
  filePath: string,
  docsRoot: string,
): ParsedDocument {
  const fullPath = path.resolve(filePath);
  const relPath = toPosix(path.relative(docsRoot, fullPath));
  const content = fs.readFileSync(fullPath, "utf8");
  const contentHash = sha256(content);
  const tier = getTierForPath(config, relPath);
  const component = extractComponent(relPath);
  const evidence = parseEvidence(content);
  const lines = content.split(/\r?\n/);
  // Remove a single trailing empty element produced by final newline, matching Python splitlines()
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const tokens = marked.lexer(content);
  const headings = findHeadingLines(lines, tokens);
  const sections: ParsedSection[] = [];
  if (headings.length === 0) {
    sections.push(buildSection(relPath, "", 1, 1, Math.max(lines.length, 1), lines));
  } else {
    const first = headings[0]!;
    if (first.lineStart > 1) {
      sections.push(
        buildSection(relPath, "(Overview)", 1, 1, first.lineStart - 1, lines.slice(0, first.lineStart - 1)),
      );
    }
    for (let i = 0; i < headings.length; i += 1) {
      const curr = headings[i]!;
      const next = headings[i + 1];
      const lineEnd = next ? next.lineStart - 1 : lines.length;
      sections.push(
        buildSection(relPath, curr.heading, curr.level, curr.lineStart, lineEnd, lines.slice(curr.lineStart - 1, lineEnd)),
      );
    }
  }

  const allKeywords = new Set<string>();
  const allTags = new Set<string>();
  const allLinks: ParsedLink[] = [];
  for (const s of sections) {
    for (const kw of s.keywords) allKeywords.add(kw);
    for (const tag of s.tags) allTags.add(tag);
    allLinks.push(...s.links);
  }

  return {
    filePath: relPath,
    fullPath,
    tier,
    component,
    content,
    contentHash,
    sections,
    allKeywords: [...allKeywords],
    allTags: [...allTags],
    allLinks,
    evidence,
  };
}
