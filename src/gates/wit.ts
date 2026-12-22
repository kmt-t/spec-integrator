import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.ts";
import { toPosix, walkFiles } from "../glob.ts";
import type { ParsedDocument, VerificationIssue, WITFileResult } from "../models.ts";

function validateWitSyntax(content: string): {
  error: { line: number; message: string } | null;
  interfaces: string[];
  worlds: string[];
} {
  const lines = content.split(/\r?\n/);
  const stack: Array<{ ch: string; line: number }> = [];
  const interfaces: string[] = [];
  const worlds: string[] = [];
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    let stripped = lines[i]!.trim();
    if (inBlockComment) {
      const endIdx = stripped.indexOf("*/");
      if (endIdx >= 0) {
        inBlockComment = false;
        stripped = stripped.slice(endIdx + 2).trim();
      } else {
        continue;
      }
    }
    if (stripped.includes("/*")) {
      if (stripped.includes("*/")) {
        stripped = stripped.replace(/\/\*.*?\*\//g, "").trim();
      } else {
        inBlockComment = true;
        stripped = stripped.slice(0, stripped.indexOf("/*")).trim();
      }
    }
    if (stripped.startsWith("//")) continue;
    const slashIdx = stripped.indexOf("//");
    if (slashIdx >= 0) stripped = stripped.slice(0, slashIdx).trim();
    if (!stripped) continue;

    const mIface = /^interface\s+([a-z0-9-]+)\s*\{?/.exec(stripped);
    if (mIface?.[1]) interfaces.push(mIface[1]);
    const mWorld = /^world\s+([a-z0-9-]+)\s*\{?/.exec(stripped);
    if (mWorld?.[1]) worlds.push(mWorld[1]);

    for (const ch of stripped) {
      if (ch === "{" || ch === "(") {
        stack.push({ ch, line: lineNo });
      } else if (ch === "}") {
        const top = stack[stack.length - 1];
        if (!top || top.ch !== "{") {
          return {
            error: { line: lineNo, message: `Mismatched closing brace '}' at line ${lineNo}` },
            interfaces,
            worlds,
          };
        }
        stack.pop();
      } else if (ch === ")") {
        const top = stack[stack.length - 1];
        if (!top || top.ch !== "(") {
          return {
            error: { line: lineNo, message: `Mismatched closing parenthesis ')' at line ${lineNo}` },
            interfaces,
            worlds,
          };
        }
        stack.pop();
      }
    }
  }

  if (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    return {
      error: { line: top.line, message: `Unclosed '${top.ch}' starting at line ${top.line}` },
      interfaces,
      worlds,
    };
  }
  return { error: null, interfaces, worlds };
}

function verifyWitFile(
  witPath: string,
  component: string,
  docsRoot: string,
): { result: WITFileResult; issues: VerificationIssue[] } {
  const relPath = toPosix(path.relative(docsRoot, witPath));
  const content = fs.readFileSync(witPath, "utf8");
  const { error, interfaces, worlds } = validateWitSyntax(content);
  if (error) {
    return {
      result: {
        component,
        witFile: relPath,
        status: "FAIL",
        details: error.message,
        definedInterfaces: interfaces,
        definedWorlds: worlds,
      },
      issues: [
        {
          gate: "WIT",
          severity: "ERROR",
          filePath: relPath,
          line: error.line,
          ruleCode: "WIT-SYNTAX-ERROR",
          message: error.message,
        },
      ],
    };
  }
  return {
    result: {
      component,
      witFile: relPath,
      status: "PASS",
      details: `Valid WIT specification (${interfaces.length} interface(s), ${worlds.length} world(s))`,
      definedInterfaces: interfaces,
      definedWorlds: worlds,
    },
    issues: [],
  };
}

export function runWitChecks(
  config: Config,
  documents: readonly ParsedDocument[],
  docsRoot: string,
): { issues: VerificationIssue[]; results: WITFileResult[] } {
  const issues: VerificationIssue[] = [];
  const results: WITFileResult[] = [];
  const seen = new Set<string>();
  const { tag: witTag, witDirName } = config.witVerification;

  for (const doc of documents) {
    if (!doc.allTags.includes(witTag)) continue;
    const witDir = path.join(path.dirname(doc.fullPath), witDirName);
    const witFiles = fs.existsSync(witDir)
      ? fs
          .readdirSync(witDir)
          .filter((name) => name.endsWith(".wit"))
          .sort()
          .map((name) => path.join(witDir, name))
      : [];
    if (witFiles.length === 0) {
      const relDir = toPosix(path.relative(docsRoot, witDir));
      issues.push({
        gate: "WIT",
        severity: "ERROR",
        filePath: doc.filePath,
        line: 1,
        ruleCode: "WIT-FILE-NOT-FOUND",
        message: `Document specifies '${witTag}', but no WIT definition files (*.wit) found in '${relDir}/'.`,
      });
      results.push({
        component: doc.component,
        witFile: relDir,
        status: "NOT_FOUND",
        details: "No *.wit file found in designated directory.",
        definedInterfaces: [],
        definedWorlds: [],
      });
      continue;
    }
    for (const wf of witFiles) {
      const { result, issues: fileIssues } = verifyWitFile(wf, doc.component, docsRoot);
      seen.add(result.witFile);
      results.push(result);
      issues.push(...fileIssues);
    }
  }

  for (const wf of walkFiles(docsRoot, (p) => p.endsWith(".wit"))) {
    const rel = toPosix(path.relative(docsRoot, wf));
    if (seen.has(rel)) continue;
    const parent = path.dirname(wf);
    const comp =
      path.basename(parent) === witDirName
        ? path.basename(path.dirname(parent))
        : path.basename(parent);
    const { result, issues: fileIssues } = verifyWitFile(wf, comp, docsRoot);
    seen.add(result.witFile);
    results.push(result);
    issues.push(...fileIssues);
  }

  return { issues, results };
}
