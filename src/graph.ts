import path from "node:path";
import { isKeywordDefinition, type Config } from "./config.ts";
import { toPosix } from "./glob.ts";
import type { ItemSubgraph, KeywordGroup, ParsedDocument, Tier } from "./models.ts";

export type NodeType = "file" | "section" | "item";
export type EdgeRelation = "contains" | "defines" | "refers_to" | "links_to";

export interface GraphNode {
  readonly id: string;
  readonly label: string;
  readonly type: NodeType;
  readonly filePath: string;
  readonly line: number;
  readonly tier: Tier;
}

export interface GraphEdge {
  readonly source: string;
  readonly target: string;
  readonly relation: EdgeRelation;
  readonly metadata: Readonly<Record<string, string | number>>;
}

export class DocGraph {
  readonly nodes = new Map<string, GraphNode>();
  readonly edges: GraphEdge[] = [];
  private readonly edgeKeys = new Set<string>();

  addNode(node: GraphNode): void {
    if (!this.nodes.has(node.id)) {
      this.nodes.set(node.id, node);
    }
  }

  addEdge(edge: GraphEdge): void {
    const key = `${edge.source}\0${edge.target}\0${edge.relation}`;
    if (this.edgeKeys.has(key)) return;
    this.edgeKeys.add(key);
    this.edges.push(edge);
  }

  extractKeywordGroups(minSize = 1, maxGroupDocs = 6): KeywordGroup[] {
    const metaDocs = new Set(["architecture/document_structure.md", "requires/requirement_list.md"]);
    const keywordFiles = new Map<string, Set<string>>();
    const keywordSections = new Map<string, Set<string>>();

    for (const edge of this.edges) {
      if (edge.relation !== "defines" && edge.relation !== "refers_to") continue;
      const source = this.nodes.get(edge.source);
      if (!source || source.type !== "section" || !source.filePath) continue;
      const keyword = edge.target.startsWith("item:") ? edge.target.slice(5) : edge.target;
      if (!keyword) continue;
      let files = keywordFiles.get(keyword);
      if (!files) {
        files = new Set();
        keywordFiles.set(keyword, files);
      }
      files.add(source.filePath);
      let secs = keywordSections.get(keyword);
      if (!secs) {
        secs = new Set();
        keywordSections.set(keyword, secs);
      }
      secs.add(source.id);
    }

    const groups: KeywordGroup[] = [];
    for (const keyword of [...keywordFiles.keys()].sort()) {
      const files = [...(keywordFiles.get(keyword) ?? [])]
        .filter((f) => !metaDocs.has(f))
        .sort();
      if (files.length < Math.max(minSize, 2) || files.length > maxGroupDocs) continue;
      const fileSet = new Set(files);
      const sectionIds = [...(keywordSections.get(keyword) ?? [])]
        .filter((sid) => {
          const n = this.nodes.get(sid);
          return n !== undefined && fileSet.has(n.filePath);
        })
        .sort();
      if (sectionIds.length === 0) continue;
      groups.push({
        groupId: `keyword_group_${keyword}`,
        keyword,
        filePaths: files,
        sectionIds,
        totalSections: sectionIds.length,
        totalDocs: files.length,
      });
    }
    return groups;
  }

  extractItemSubgraphs(): ItemSubgraph[] {
    const items: ItemSubgraph[] = [];
    for (const node of this.nodes.values()) {
      if (node.type !== "item") continue;
      const definedIn: string[] = [];
      const referencedIn: string[] = [];
      for (const edge of this.edges) {
        if (edge.target !== node.id) continue;
        if (edge.relation === "defines") definedIn.push(edge.source);
        else if (edge.relation === "refers_to") referencedIn.push(edge.source);
      }
      items.push({
        itemId: node.id,
        itemLabel: node.label,
        definedIn,
        referencedIn,
        totalNodes: 1 + definedIn.length + referencedIn.length,
      });
    }
    items.sort((a, b) => b.referencedIn.length - a.referencedIn.length);
    return items;
  }

  toDict(): { nodes: GraphNode[]; edges: GraphEdge[] } {
    return {
      nodes: [...this.nodes.values()],
      edges: [...this.edges],
    };
  }

  toMermaid(maxNodes = 150): string {
    const lines: string[] = [
      "graph TD",
      "    classDef fileNode fill:#2d3748,stroke:#4a5568,color:#fff,stroke-width:2px;",
      "    classDef sectionNode fill:#2b6cb0,stroke:#3182ce,color:#fff;",
      "    classDef itemNode fill:#d69e2e,stroke:#b7791f,color:#fff,stroke-width:2px;",
    ];
    const safeId = new Map<string, string>();
    let idx = 0;
    for (const nid of this.nodes.keys()) {
      safeId.set(nid, `N${idx}`);
      idx += 1;
    }
    const displayed = [...this.nodes.entries()].slice(0, maxNodes);
    const displayedSet = new Set(displayed.map(([id]) => id));
    for (const [nid, node] of displayed) {
      const sId = safeId.get(nid)!;
      const esc = node.label.replaceAll('"', '\\"').replaceAll("[", "(").replaceAll("]", ")");
      if (node.type === "file") {
        lines.push(`    ${sId}["[Doc] ${esc}"]:::fileNode`);
      } else if (node.type === "section") {
        lines.push(`    ${sId}["[Sec] ${esc}"]:::sectionNode`);
      } else {
        lines.push(`    ${sId}["[Item] ${esc}"]:::itemNode`);
      }
    }
    const arrows: Record<EdgeRelation, string> = {
      contains: "-->",
      defines: "==>",
      refers_to: "-.->",
      links_to: "-->",
    };
    for (const edge of this.edges) {
      if (!displayedSet.has(edge.source) || !displayedSet.has(edge.target)) continue;
      const sSrc = safeId.get(edge.source)!;
      const sTgt = safeId.get(edge.target)!;
      const arrow = arrows[edge.relation];
      const label =
        edge.relation !== "contains" && edge.relation !== "defines" ? `|${edge.relation}|` : "";
      lines.push(`    ${sSrc} ${arrow}${label} ${sTgt}`);
    }
    return lines.join("\n");
  }
}

export function buildDocGraph(config: Config, documents: readonly ParsedDocument[]): DocGraph {
  const graph = new DocGraph();

  for (const doc of documents) {
    graph.addNode({
      id: `file:${doc.filePath}`,
      label: doc.filePath,
      type: "file",
      filePath: doc.filePath,
      line: 0,
      tier: doc.tier,
    });
  }

  for (const doc of documents) {
    const fileNodeId = `file:${doc.filePath}`;
    const stack: Array<{ level: number; id: string }> = [{ level: 0, id: fileNodeId }];
    for (const sec of doc.sections) {
      graph.addNode({
        id: sec.sectionId,
        label: sec.heading || "(Root)",
        type: "section",
        filePath: doc.filePath,
        line: sec.lineStart,
        tier: doc.tier,
      });
      while (stack.length > 0 && stack[stack.length - 1]!.level >= sec.level) {
        stack.pop();
      }
      const parentId = stack.length > 0 ? stack[stack.length - 1]!.id : fileNodeId;
      graph.addEdge({ source: parentId, target: sec.sectionId, relation: "contains", metadata: {} });
      stack.push({ level: sec.level, id: sec.sectionId });

      for (const kw of [...new Set(sec.keywords)].sort()) {
        const itemId = `item:${kw}`;
        const isDef = isKeywordDefinition(config, kw, doc.filePath, sec.canonicalDefinitionKeywords);
        graph.addNode({
          id: itemId,
          label: `{${kw}}`,
          type: "item",
          filePath: doc.filePath,
          line: sec.lineStart,
          tier: null,
        });
        graph.addEdge({
          source: sec.sectionId,
          target: itemId,
          relation: isDef ? "defines" : "refers_to",
          metadata: {},
        });
      }
    }
  }

  for (const doc of documents) {
    for (const link of doc.allLinks) {
      const sourceSec =
        doc.sections.find((s) => s.lineStart <= link.sourceLine && link.sourceLine <= s.lineEnd)
          ?.sectionId ?? `file:${doc.filePath}`;
      let targetFile: string;
      if (!link.targetPath) {
        targetFile = doc.filePath;
      } else {
        const normRoot = toPosix(path.posix.normalize(toPosix(link.targetPath)));
        const normWithoutDocs = normRoot.startsWith("docs/") ? normRoot.slice(5) : normRoot;
        if (graph.nodes.has(`file:${normRoot}`)) {
          targetFile = normRoot;
        } else if (graph.nodes.has(`file:${normWithoutDocs}`)) {
          targetFile = normWithoutDocs;
        } else {
          const srcDir = path.posix.dirname(doc.filePath);
          targetFile = toPosix(path.posix.normalize(path.posix.join(srcDir, toPosix(link.targetPath))));
        }
      }
      const targetFileId = `file:${targetFile}`;
      if (!graph.nodes.has(targetFileId)) continue;
      let targetNodeId = targetFileId;
      if (link.targetAnchor) {
        const targetSecId = `sec:${targetFile}#${link.targetAnchor}`;
        if (graph.nodes.has(targetSecId)) {
          targetNodeId = targetSecId;
        }
      }
      graph.addEdge({
        source: sourceSec,
        target: targetNodeId,
        relation: "links_to",
        metadata: { line: link.sourceLine, text: link.text },
      });
    }
  }

  return graph;
}
