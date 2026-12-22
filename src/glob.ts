import fs from "node:fs";
import path from "node:path";

export function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

export function normalizeRelPath(p: string): string {
  return toPosix(p).replace(/^(?:\.\/)+/, "");
}

/** Converts a glob pattern (`**`, `*`, `?`, character classes) into a RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const norm = toPosix(pattern);
  let out = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function matchGlob(relPath: string, pattern: string): boolean {
  const normPath = normalizeRelPath(relPath);
  const re = globToRegExp(pattern);
  if (re.test(normPath)) {
    return true;
  }
  if (pattern.includes("**/")) {
    return globToRegExp(pattern.replaceAll("**/", "")).test(normPath);
  }
  return false;
}

export function walkFiles(dir: string, predicate?: (absPath: string) => boolean): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "__pycache__") {
          continue;
        }
        stack.push(full);
      } else if (entry.isFile()) {
        if (!predicate || predicate(full)) {
          results.push(full);
        }
      }
    }
  }
  results.sort();
  return results;
}

/** Collects files matching a glob pattern relative to `baseDir` without external deps. */
export function expandGlob(baseDir: string, pattern: string): string[] {
  const normPattern = toPosix(pattern);
  const staticPrefix = normPattern.split(/[*?[]/, 1)[0] ?? "";
  const slashIdx = staticPrefix.lastIndexOf("/");
  const searchSub = slashIdx >= 0 ? staticPrefix.slice(0, slashIdx) : "";
  const searchRoot = searchSub ? path.join(baseDir, searchSub) : baseDir;
  if (!fs.existsSync(searchRoot)) {
    return [];
  }
  const re = globToRegExp(normPattern);
  const hits: string[] = [];
  for (const absPath of walkFiles(searchRoot)) {
    const rel = toPosix(path.relative(baseDir, absPath));
    if (re.test(rel)) {
      hits.push(path.resolve(absPath));
    }
  }
  return hits;
}

export function isSubPath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
