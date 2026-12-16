import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tools, counts, CATEGORIES } from "../js/registry.js";
import { getCalculator } from "../js/calc/catalog.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(ROOT, "data"), { recursive: true });

const inventory = tools().map((tool, index) => {
  const category = CATEGORIES.find((item) => item.id === tool.category);
  const calculator = tool.type === "calculator" ? getCalculator(tool.id) : null;
  return {
    position: index + 1,
    id: tool.id,
    title: tool.title,
    href: tool.href,
    type: tool.type,
    category: category ? category.name : tool.category,
    categoryId: tool.category,
    description: tool.description,
    tags: tool.tags,
    family: tool.family,
    parent: tool.parent,
    formula: calculator?.formula || null,
    inputs: calculator?.inputs?.map((input) => ({
      key: input.key,
      label: input.label,
      type: input.type,
      unit: input.unit || null,
      default: input.default ?? null,
      min: input.min ?? null,
      max: input.max ?? null,
    })) || null,
  };
});

const report = {
  generatedAt: new Date().toISOString(),
  summary: counts(),
  tools: inventory,
};

writeFileSync(join(ROOT, "data", "tool-inventory.json"), JSON.stringify(report, null, 2) + "\n");

const csvEscape = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
const headers = ["position", "id", "title", "href", "type", "category", "description", "formula"];
const lines = [
  headers.join(","),
  ...inventory.map((tool) => [
    tool.position,
    tool.id,
    tool.title,
    tool.href,
    tool.type,
    tool.category,
    tool.description,
    tool.formula,
  ].map(csvEscape).join(",")),
];
writeFileSync(join(ROOT, "tool-inventory.csv"), lines.join("\n") + "\n");

console.log(`Exported ${inventory.length} tools to data/tool-inventory.json and tool-inventory.csv`);
