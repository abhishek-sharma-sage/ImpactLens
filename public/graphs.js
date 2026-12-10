function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#039;", '"': "&quot;" }[character]));
}

function impactClass(value) {
  return ["low", "medium", "high", "critical", "unaffected"].includes(value) ? value : "unknown";
}

export function radialLayout(nodes, centerId) {
  const unique = [...new Map(nodes.map((node) => [node.id, node])).values()];
  const source = unique.find((node) => node.id === centerId);
  const remaining = unique.filter((node) => node !== source);
  const positioned = [];
  let index = 0, ring = 1;
  while (index < remaining.length) {
    const count = Math.min(6 * ring, remaining.length - index);
    const radius = (remaining.length <= 6 ? 260 : 320) * ring;
    for (let item = 0; item < count; item++) {
      const angle = item / count * Math.PI * 2 - Math.PI / 2;
      positioned.push({ ...remaining[index++], x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
    }
    ring++;
  }
  if (source) positioned.unshift({ ...source, x: 0, y: 0 });
  const extent = Math.max(0, ...positioned.flatMap((node) => [Math.abs(node.x), Math.abs(node.y)]));
  const center = extent + 160;
  return { size: center * 2, nodes: positioned.map((node) => ({ ...node, x: node.x + center, y: node.y + center })) };
}

function radialMarkup(nodes, edges, centerId, label, help) {
  if (!nodes.length) return `<div class="history-empty">No nodes recorded for this graph.</div>`;
  const layout = radialLayout(nodes, centerId);
  const indices = new Map(layout.nodes.map((node, index) => [node.id, index]));
  const links = edges.filter((edge) => indices.has(edge.source) && indices.has(edge.target));
  return `<div class="radial-scroll" tabindex="0" role="region" aria-label="${escapeHTML(label)}">
    <div class="radial-board" style="width:${layout.size}px;height:${layout.size}px">
      <svg class="radial-wires" viewBox="0 0 ${layout.size} ${layout.size}" aria-hidden="true"></svg>
      ${layout.nodes.map((node, index) => `<article class="radial-node severity-${impactClass(node.impact)} ${node.id === centerId ? "radial-source" : ""}" tabindex="0" data-graph-node="${index}" style="left:${node.x}px;top:${node.y}px">
        <div class="radial-circle">${escapeHTML(node.badge || String(index + 1).padStart(2, "0"))}</div>
        <strong>${escapeHTML(node.label || node.id)}</strong>
        <small>${escapeHTML(node.detail || "")}</small>
        ${node.impact ? `<span class="graph-severity">${escapeHTML(node.impact)}</span>` : ""}
        <div class="radial-detail">${escapeHTML(node.reason || "")}</div>
      </article>`).join("")}
      <div hidden>${links.map((edge) => `<span data-link-source="${indices.get(edge.source)}" data-link-target="${indices.get(edge.target)}" data-link-label="${escapeHTML(edge.contract || edge.type || "")}"></span>`).join("")}</div>
    </div>
  </div><p class="graph-help">${help}</p>`;
}

export function dependencyMapMarkup(nodes, edges) {
  const center = nodes.find((node) => node.primary)?.id || nodes[0]?.id;
  return radialMarkup(nodes.map((node) => ({
    ...node, label: node.id, detail: node.detail || `${node.analyses || 0} analyses · ${node.affected || 0} predicted affected`
  })), edges, center, "Circular repository dependency graph. Scroll to explore.",
  edges.length ? "Arrows show only cited repository dependencies in the report's from → to direction. Full names appear below each circle. Scroll to explore; focus or hover a node for details." : "No cross-repository dependency was established by the retained evidence. Examining two repositories does not imply a connection.");
}

export function blastRadiusMarkup(analysis, filter = "all") {
  const all = analysis.blastRadius || [];
  const sources = all.filter((node) => node.directness === "source");
  const selected = all.filter((node) => node.directness !== "source" && (filter === "all" || node.directness === filter));
  const nodes = [...sources, ...selected].map((node, index) => ({
    ...node, id: `component-${index}`, impact: node.directness === "unaffected" ? "unaffected" : node.impact,
    badge: node.directness === "source" ? "SRC" : "",
    detail: `${node.directness} · ${node.repository || "Repository not specified"}`,
    reason: [node.path, node.reason, (node.evidenceIds || []).join(", ")].filter(Boolean).join(" · ")
  }));
  const centerId = sources.length ? nodes[0]?.id : undefined;
  const empty = filter !== "all" && !selected.length ? `<p class="graph-filter-empty" role="status">No ${escapeHTML(filter)} components were recorded. Only the change source remains.</p>` : "";
  return `${empty}${radialMarkup(nodes, [], centerId, "Circular blast-radius graph. Scroll to explore.",
    `${selected.length} ${filter === "all" ? "non-source" : escapeHTML(filter)} components shown. Filters change the visible circles. Components are classified by predicted impact; no component dependency arrows are invented.`)}`;
}

export function initializeDependencyMaps(root) {
  const board = root.querySelector(".radial-board");
  if (!board) return () => {};
  const scroll = root.querySelector(".radial-scroll");
  const svg = board.querySelector("svg");
  const marker = `radial-arrow-${++diagramSequence}`;
  const links = [...board.querySelectorAll("[data-link-source]")];
  const draw = () => {
    const paths = links.map((link) => {
      const a = board.querySelector(`[data-graph-node="${link.dataset.linkSource}"]`);
      const b = board.querySelector(`[data-graph-node="${link.dataset.linkTarget}"]`);
      const x1 = parseFloat(a.style.left), y1 = parseFloat(a.style.top) - 48;
      const x2 = parseFloat(b.style.left), y2 = parseFloat(b.style.top) - 48;
      const angle = Math.atan2(y2 - y1, x2 - x1), radius = 38;
      return `<path class="radial-wire" data-wire-source="${link.dataset.linkSource}" data-wire-target="${link.dataset.linkTarget}" d="M${x1 + Math.cos(angle) * radius},${y1 + Math.sin(angle) * radius} L${x2 - Math.cos(angle) * (radius + 7)},${y2 - Math.sin(angle) * (radius + 7)}" marker-end="url(#${marker})"><title>${escapeHTML(link.dataset.linkLabel)}</title></path>`;
    }).join("");
    svg.innerHTML = `<defs><marker id="${marker}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10Z" fill="#52677f"/></marker></defs>${paths}`;
    scroll.scrollLeft = Math.max(0, (board.offsetWidth - scroll.clientWidth) / 2);
    scroll.scrollTop = Math.max(0, (board.offsetHeight - scroll.clientHeight) / 2);
  };
  const highlight = (event) => {
    const node = event.target.closest("[data-graph-node]");
    for (const item of board.querySelectorAll(".radial-node")) item.classList.toggle("selected", item === node);
  };
  board.addEventListener("pointerover", highlight);
  board.addEventListener("focusin", highlight);
  const observer = new ResizeObserver(draw);
  observer.observe(scroll);
  return () => observer.disconnect();
}

let diagramSequence = 0;
