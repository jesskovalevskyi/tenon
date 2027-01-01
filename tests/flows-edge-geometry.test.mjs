// Flows edge geometry (tsk_86f5976545eb): the edge SVG must be sized in px to its
// viewBox (no xMidYMid meet scaling on a wide canvas), anchored at the card
// vertical centre, in both the editor and the run view. A 7-step chain is the
// reported case: seven 264px cards at a 300px pitch -> 2152px canvas box.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLOWS_CARD_W,
  FLOWS_CARD_H,
  FLOWS_CARD_CENTRE_Y,
  flowsEdgeBox,
  flowsEdgeGeometry,
  buildRunDetailModel,
  renderRunDetailBody,
  FLOWS_CSS,
  FLOWS_UI_JS,
} from '../lib/flows-ui.mjs';

function chainFlow(n = 7) {
  const steps = [];
  const edges = [];
  for (let i = 0; i < n; i += 1) {
    steps.push({ id: `stp_${i + 1}`, agent_handle: 'jess', prompt: `Step ${i + 1}` });
    if (i > 0) edges.push({ from_step_id: `stp_${i}`, to_step_id: `stp_${i + 1}` });
  }
  return {
    id: 'flw_2471011e490b',
    name: 'Seven step chain',
    runner_agent: 'jess',
    definition: { steps, edges },
  };
}

test('edge geometry: anchors sit on the card vertical centre and the box covers the 7-step chain', () => {
  const positions = {};
  for (let i = 0; i < 7; i += 1) positions[`stp_${i + 1}`] = { x: 24 + i * 300, y: 64 };
  const box = flowsEdgeBox(positions);
  // 24 + 6*300 + 264 = 2088 content, + 64 padding = 2152; height min 560.
  assert.equal(box.width, 2152);
  assert.equal(box.height, 560);
  const g = flowsEdgeGeometry(positions.stp_1, positions.stp_2);
  assert.equal(g.x1, 24 + 264);
  assert.equal(g.x2, 324);
  assert.equal(g.y1, 64 + FLOWS_CARD_H / 2);
  assert.equal(g.y2, 64 + FLOWS_CARD_H / 2);
  assert.equal(g.y1, 120, 'card vertical centre (64 + 56)');
  assert.equal(FLOWS_CARD_CENTRE_Y, 56);
  assert.equal(FLOWS_CARD_W, 264);
  // Every edge of the chain keeps the same centre line.
  for (let i = 1; i < 7; i += 1) {
    const e = flowsEdgeGeometry(positions[`stp_${i}`], positions[`stp_${i + 1}`]);
    assert.equal(e.y1, 120);
    assert.equal(e.y2, 120);
  }
  // Bottom padding for a tall stack.
  const tall = flowsEdgeBox({ a: { x: 24, y: 64 }, b: { x: 24, y: 964 } });
  assert.equal(tall.height, 964 + 112 + 64);
});

test('run view SVG is sized in px to its viewBox and paths sit on the card centre (7-step chain)', () => {
  const flow = chainFlow(7);
  const detail = {
    execution: { id: 'flx_1', state: 'done', started_at: '2026-12-31T10:00:00.000Z', finished_at: '2026-12-31T10:01:00.000Z' },
    steps: flow.definition.steps.map((s) => ({ step_id: s.id, state: 'done', output: 'ok' })),
  };
  const model = buildRunDetailModel(flow, detail);
  assert.equal(model.positions.get('stp_7').x, 24 + 6 * 300);
  const html = renderRunDetailBody({ ctx: { base: '' }, flow, detail });
  // Run canvas min-height is 420px, so the box is 2152 x 420 (not 560).
  assert.match(html, /<svg class="flows-run-edges" aria-hidden="true" width="2152" height="420" viewBox="0 0 2152 420" preserveAspectRatio="none">/);
  // Six edges, each anchored at y = 120 (card centre), no scale transform.
  const paths = [...html.matchAll(/<path class="flows-run-edge[^"]*" d="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(paths.length, 6);
  for (const d of paths) {
    const m = /^M (\d+) (\d+) C (\d+) (\d+), (\d+) (\d+), (\d+) (\d+)$/.exec(d);
    assert.ok(m, `path shape: ${d}`);
    assert.equal(Number(m[2]), 120, `start y centre: ${d}`);
    assert.equal(Number(m[4]), 120, `control 1 y centre: ${d}`);
    assert.equal(Number(m[6]), 120, `control 2 y centre: ${d}`);
    assert.equal(Number(m[8]), 120, `end y centre: ${d}`);
  }
  assert.match(paths[0], /^M 288 120 C 328 120, 284 120, 324 120$/);
  assert.match(paths[5], /^M 1788 120 C 1828 120, 1784 120, 1824 120$/);
  assert.doesNotMatch(html, /scale\(|transform="scale/);
  // The run-view CSS no longer forces a 100%-wide SVG box (that is what scaled the viewBox).
  assert.doesNotMatch(FLOWS_CSS, /\.flows-run-edges \{[^}]*width: 100%/);
  assert.match(FLOWS_CSS, /\.flows-run-edges \{ position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; \}/);
  // The shell rule img, svg, video, canvas { max-width: 100%; height: auto; } would otherwise cap
  // the SVG at the canvas width and scale the viewBox (FLOWS-EDGE-01).
  assert.match(FLOWS_CSS, /\.flows-edges \{ position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; \}/);
  assert.doesNotMatch(FLOWS_CSS, /\.flows-(run-)?edges \{[^}]*height: 100%/);
});

test('editor edge renderer sizes the SVG in px to the canvas box and anchors at the card centre', () => {
  // The editor edge code is client-side: assert the exact sizing logic and anchors.
  assert.match(FLOWS_UI_JS, /edgesSvg\.setAttribute\('width', boxW\);/);
  assert.match(FLOWS_UI_JS, /edgesSvg\.setAttribute\('height', boxH\);/);
  assert.match(FLOWS_UI_JS, /edgesSvg\.setAttribute\('viewBox', '0 0 ' \+ boxW \+ ' ' \+ boxH\);/);
  assert.match(FLOWS_UI_JS, /edgesSvg\.setAttribute\('preserveAspectRatio', 'none'\);/);
  assert.match(FLOWS_UI_JS, /maxX = Math\.max\(maxX, positions\[pid\]\.x \+ 264\);/);
  assert.match(FLOWS_UI_JS, /maxY = Math\.max\(maxY, positions\[pid\]\.y \+ 112\);/);
  assert.match(FLOWS_UI_JS, /var boxW = Math\.max\(maxX \+ 64, 560\);/);
  assert.match(FLOWS_UI_JS, /var boxH = Math\.max\(maxY \+ 64, 560\);/);
  assert.match(FLOWS_UI_JS, /var y1 = a\.y \+ 56;/);
  assert.match(FLOWS_UI_JS, /var y2 = b\.y \+ 56;/);
  assert.doesNotMatch(FLOWS_UI_JS, /canvas\.scrollWidth/, 'no scroll-size viewBox that the 100% box would scale');
  assert.doesNotMatch(FLOWS_CSS, /\.flows-edges \{[^}]*width: 100%/);
  assert.match(FLOWS_CSS, /\.flows-edges \{ position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; \}/);
});
