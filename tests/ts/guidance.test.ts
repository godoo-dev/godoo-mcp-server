import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { guidance, guidanceIndex, guidanceSearch, topics } from "../../src/ts/guidance.js";
import { buildSearch, parseSections } from "../../src/ts/guidance-search.js";
import contracts from "../../src/ts/tool-contracts.json" with { type: "json" };

describe("section search", () => {
  it("keeps physical lines and active headings across comments and fenced examples", () => {
    const source = [
      "---",
      "name: hidden",
      "---",
      "# Parent",
      "## Child",
      "<!-- hidden",
      "# Hidden -->",
      "### Example",
      "```py",
      "# Not a heading",
      "sale.order/analyticDistribution = café_total",
      "```",
      "## Sibling",
      "~~~",
      "# Still code",
      "invoice <!-- hidden --> amount",
      "~~~",
    ].join("\r\n");
    const sections = parseSections("test.md", source);
    expect(sections.map((s) => s.line)).toEqual([4, 5, 8, 13]);
    const search = buildSearch(sections);
    expect(search("hidden")).toEqual([]);
    expect(search("heading")).toEqual([]);
    expect(search("SALE order analytic_distribution cafeTotal")).toEqual([
      {
        path: "test.md",
        line: 11,
        headings: ["Parent", "Child", "Example"],
        snippet: "sale.order/analyticDistribution = café_total",
      },
    ]);
    expect(search("invoice")[0]).toMatchObject({ line: 16, headings: ["Parent", "Sibling"] });
    expect(search("invoice")[0].snippet).not.toContain("hidden");
  });

  it("ranks coverage, heading matches and adjacent terms, then path and line", () => {
    const search = buildSearch([
      ...parseSections("z", "# Other\nred blue green"),
      ...parseSections("a", "# Other\nred blue green\n# Other\nred blue green"),
      ...parseSections("b", "# Other\nred green blue"),
      ...parseSections("c", "# Red blue\ngreen other"),
      ...parseSections("d", "# Red red red"),
    ]);
    expect(search("red blue", 6).map((r) => [r.path, r.line])).toEqual([
      ["c", 1],
      ["a", 2],
      ["a", 4],
      ["z", 2],
      ["b", 2],
      ["d", 1],
    ]);
  });

  it("matches plural queries to singular terms", () => {
    const search = buildSearch(parseSections("a", "# Journal entry\n## Journal"));
    expect(search("journal entries")[0].line).toBe(1);
    expect(search("journals")).toHaveLength(2);
    expect(search("entries")).toHaveLength(1);
  });

  it("finds stems and prefixes and keeps a late hit inside a bounded snippet", () => {
    const search = buildSearch(
      parseSections(
        "a",
        "# Allocate\n## Allocates\n## Other\n" +
          "🟢 ".repeat(220) +
          "configuration " +
          "x".repeat(220),
      ),
    );
    expect(search("allocation").map((r) => r.line)).toEqual([1, 2]);
    const [hit] = search("config");
    expect(hit.snippet).toContain("configuration");
    expect(Array.from(hit.snippet)).toHaveLength(200);
  });

  it("finds the quotation allocation line and its corresponding TOC entry", () => {
    const headings = [
      "Documents",
      "Leads, quotations, projects and tasks",
      "Allocate a quotation line",
    ];
    const [hit] = guidanceSearch("analytic allocation").results;
    expect(hit).toEqual({
      path: "concerns/documents.md",
      line: 61,
      headings,
      snippet: "Here the line allocates 100 percent to analytic account 56. Use the account",
    });
    expect(guidanceIndex().topics.find((t) => t.path === hit.path)?.sections).toContainEqual({
      line: 44,
      headings,
    });
  });
});

describe("guidance bundle", () => {
  const legacy = "modules/workflows.md";
  it("advertises every readable path but only discovers and searches canonical topics", () => {
    const paths = guidanceIndex().topics.map((t) => t.path);
    expect(paths).not.toContain(legacy);
    expect([...guidance.keys()]).toEqual([...paths, legacy]);
    expect(contracts.guidance_get.inputSchema.properties.path.enum).toEqual([...guidance.keys()]);
    expect(guidanceSearch("module workflows", 20).results.map((r) => r.path)).not.toContain(legacy);
    const replacements = paths.filter((path) => path.startsWith("concerns/"));
    expect(replacements).toHaveLength(6);
    for (const path of replacements)
      expect(guidance.get(legacy)).toContain(`(skill://odoo/${path})`);
  });

  it("connects every topic to the entrypoint and resolves topic links and anchors", () => {
    for (const [path, , , text] of topics) {
      if (path !== "SKILL.md") expect(guidance.get("SKILL.md")).toContain(`(${path})`);
      for (const [, target] of text.matchAll(/\]\(([^)]+)\)/g)) {
        const [file, anchor] = target.split("#");
        const linked = guidance.get(posix.join(posix.dirname(path), file));
        expect(linked, target).toBeDefined();
        if (anchor) expect(linked?.toLowerCase().replaceAll(" ", "-")).toContain(`#-${anchor}`);
      }
    }
  });

  it("preserves all 84 markers, including repeated dependencies", () => {
    const markers = topics.flatMap(([, , , text]) =>
      Array.from(text.matchAll(/<!-- atlas: (\S+) -->/g), (m) => m[1]),
    );
    expect(markers).toHaveLength(84);
    expect(markers.filter((id, i) => markers.indexOf(id) !== i).sort()).toEqual([
      "base/field-types-many2one-asymmetry",
      "base/field-types-many2one-asymmetry",
      "base/field-types-taxonomy",
      "base/introspect-fields-get",
      "base/introspect-list-models",
      "base/properties-full-replacement-danger",
      "base/properties-full-replacement-danger",
      "base/properties-type-taxonomy",
      "base/relations-rpc-commands",
      "base/search-active-domain-override",
      "base/search-ordering-basic",
      "mail/activities-schedule-basic",
      "mail/chatter-follower-notifications",
    ]);
  });
});
