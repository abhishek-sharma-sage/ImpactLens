import test from "node:test";
import assert from "node:assert/strict";
import { blastRadiusMarkup, radialLayout, dependencyMapMarkup } from "../public/graphs.js";

test("dependency layout retains all nodes, preserves direction and does not invent edges", () => {
  const nodes = Array.from({ length: 25 }, (_, index) => ({ id: `repository-${index}` }));
  const edges = [
    { source: "repository-0", target: "repository-1" },
    { source: "repository-1", target: "repository-0" },
    { source: "repository-1", target: "repository-2" },
    { source: "repository-3", target: "missing" }
  ];
  const layout = radialLayout(nodes, "repository-0");
  assert.equal(layout.nodes.length, 25);
  assert.equal(new Set(layout.nodes.map((node) => `${node.x}:${node.y}`)).size, 25);
  const markup = dependencyMapMarkup(nodes, edges);
  assert.equal((markup.match(/data-link-source=/g) || []).length, 3);
  assert.ok(markup.includes('data-link-source="0" data-link-target="1"'));
  assert.ok(markup.includes('data-link-source="1" data-link-target="0"'));
  assert.ok(markup.includes("repository-24"));
  for (const [index, node] of layout.nodes.entries()) {
    for (const other of layout.nodes.slice(index + 1)) assert.ok(Math.hypot(node.x - other.x, node.y - other.y) > 290, "Labels must have sufficient space.");
  }
});

test("blast radius shows full labels, separates unaffected components and never connects arbitrary parents", () => {
  const label = "A very long component label that previously overflowed the graph circles";
  const analysis = {
    blastRadius: [
      { id: "s", label: "Source", directness: "source" },
      ...Array.from({ length: 20 }, (_, index) => ({ id: `d${index}`, label: `${label} ${index}`, directness: "direct", impact: "critical" })),
      { id: "i", label: "Indirect component", directness: "indirect" },
      { id: "u", label: "Unaffected component", directness: "unaffected" }
    ]
  };
  const all = blastRadiusMarkup(analysis);
  assert.ok(all.includes(`${label} 19`));
  assert.ok(all.includes(">Unaffected component<"));
  assert.equal((all.match(/data-graph-node=/g) || []).length, 23);
  assert.ok(!all.includes("<path"));
  const filtered = blastRadiusMarkup(analysis, "indirect");
  assert.ok(filtered.includes(">Source<"));
  assert.ok(filtered.includes(">Indirect component<"));
  assert.ok(!filtered.includes(">Unaffected component<"));
  assert.ok(!filtered.includes(label));
  assert.equal((filtered.match(/data-graph-node=/g) || []).length, 2);
  const direct = blastRadiusMarkup(analysis, "direct");
  assert.equal((direct.match(/data-graph-node=/g) || []).length, 21);
  const unaffected = blastRadiusMarkup(analysis, "unaffected");
  assert.equal((unaffected.match(/data-graph-node=/g) || []).length, 2);
  assert.ok(unaffected.includes("severity-unaffected"));
  assert.ok(blastRadiusMarkup({ blastRadius: [analysis.blastRadius[0]] }, "indirect").includes("No indirect components"));
});

test("graph labels and relationship details escape untrusted repository content", () => {
  const name = '<script>alert("repository")</script>';
  const markup = dependencyMapMarkup([{ id: name }, { id: "consumer" }], [{ source: name, target: "consumer", contract: '"><img src=x>' }]);
  assert.ok(!markup.includes("<script>"));
  assert.ok(!markup.includes("<img"));
  assert.ok(markup.includes("&lt;script&gt;"));
  const components = blastRadiusMarkup({ blastRadius: [{ label: name, reason: name, directness: "direct" }] });
  assert.ok(!components.includes("<script>"));
});
