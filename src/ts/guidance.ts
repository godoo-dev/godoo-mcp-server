import dynamic from "../godoo_mcp_server/skills/base/dynamic-properties.md";
import fields from "../godoo_mcp_server/skills/base/field-types.md";
import schema from "../godoo_mcp_server/skills/base/properties.md";
import queries from "../godoo_mcp_server/skills/base/queries.md";
import changes from "../godoo_mcp_server/skills/base/record-changes.md";
import clockInOut from "../godoo_mcp_server/skills/concerns/clock-in-out.md";
import documents from "../godoo_mcp_server/skills/concerns/documents.md";
import postedEntries from "../godoo_mcp_server/skills/concerns/posted-entries.md";
import productVariants from "../godoo_mcp_server/skills/concerns/product-variants.md";
import recurringBilling from "../godoo_mcp_server/skills/concerns/recurring-billing.md";
import timeEntries from "../godoo_mcp_server/skills/concerns/time-entries.md";
import activities from "../godoo_mcp_server/skills/mail/activities.md";
import chatter from "../godoo_mcp_server/skills/mail/chatter.md";
import discuss from "../godoo_mcp_server/skills/mail/discuss.md";
import misBuilder from "../godoo_mcp_server/skills/oca/mis-builder.md";
import root from "../godoo_mcp_server/skills/SKILL.md";
import { buildSearch, parseSections } from "./guidance-search.js";

export const topics = [
  ["SKILL.md", "Odoo", "Start here: select a workflow for the current Odoo target.", root],
  ["base/properties.md", "Schema discovery", "Inspect models and field metadata.", schema],
  ["base/field-types.md", "Field formats", "Relations, selections and date formats.", fields],
  ["base/queries.md", "Queries", "Bounded searches, domains and stage semantics.", queries],
  ["base/record-changes.md", "Record changes", "CRUD, relation commands and readback.", changes],
  [
    "base/dynamic-properties.md",
    "Dynamic properties",
    "Discover, read, patch and search friendly property names and choices.",
    dynamic,
  ],
  ["mail/chatter.md", "Chatter", "Messages, internal notes, recipients and mentions.", chatter],
  ["mail/activities.md", "Activities", "Type discovery, scheduling and completion.", activities],
  [
    "mail/discuss.md",
    "Discuss",
    "Discover channels, inspect membership and post with readback.",
    discuss,
  ],
  [
    "concerns/documents.md",
    "Documents",
    "Read and save leads, quotations, projects and tasks.",
    documents,
  ],
  [
    "concerns/posted-entries.md",
    "Posted entries",
    "Find journals and check company scope.",
    postedEntries,
  ],
  [
    "concerns/clock-in-out.md",
    "Clock in and out",
    "Check open attendance records and timestamps.",
    clockInOut,
  ],
  [
    "concerns/recurring-billing.md",
    "Recurring billing",
    "Find contracts and check billing cycles.",
    recurringBilling,
  ],
  [
    "concerns/product-variants.md",
    "Product variants",
    "Check configuration and creation restrictions.",
    productVariants,
  ],
  [
    "concerns/time-entries.md",
    "Time entries",
    "Verify timesheet hours, associations and computed costs.",
    timeEntries,
  ],
  [
    "oca/mis-builder.md",
    "MIS Builder",
    "Inspect reports and templates, compute and read back results.",
    misBuilder,
  ],
] as const;
export const guidance = new Map<string, string>(topics.map(([path, , , text]) => [path, text]));
guidance.set(
  "modules/workflows.md",
  [
    "# Module workflows",
    "",
    "Choose the topic for your task. Pass its path to `guidance_get` or follow the resource link.",
    "",
    ...topics
      .filter(([path]) => path.startsWith("concerns/"))
      .map(([path, title]) => `- [${title}](skill://odoo/${path}) (${path})`),
    "",
  ].join("\n"),
);

function parseTopics() {
  return topics.map(([path, title, description, text]) => ({
    path,
    title,
    description,
    sections: parseSections(path, text),
  }));
}
let parsed: ReturnType<typeof parseTopics> | undefined;
let search: ReturnType<typeof buildSearch> | undefined;

export function guidanceSearch(query: string, limit = 5) {
  parsed ??= parseTopics();
  search ??= buildSearch(parsed.flatMap((topic) => topic.sections));
  return { results: search(query, limit) };
}

export function guidanceIndex() {
  parsed ??= parseTopics();
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [
      {
        type: "skill-md",
        name: "odoo",
        description: "Odoo ERP integration over MCP.",
        url: "skill://odoo/SKILL.md",
      },
    ],
    topics: parsed.map(({ path, title, description, sections }) => ({
      path,
      title,
      description,
      url: `skill://odoo/${path}`,
      sections: sections.map(({ line, headings }) => ({ line, headings })),
    })),
  };
}
