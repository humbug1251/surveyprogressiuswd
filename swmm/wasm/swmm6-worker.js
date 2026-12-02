/* OpenSWMM 6 WebAssembly worker.
 *
 * Runs an .inp entirely in the browser, reads the generated .out through
 * swmm-io, and posts a compact result payload back to the viewer.
 */

import createOpenSwmmModule from './openswmm/openswmm_engine.js';
import { Solver } from './openswmm/index.js';
import { MemorySource, OutReader } from './swmm-io/index.js';

let modulePromise = null;

function getModule() {
  if (!modulePromise) modulePromise = createOpenSwmmModule();
  return modulePromise;
}

function post(type, payload) {
  self.postMessage({ type, ...payload });
}

function parseWarnings(rpt) {
  const seen = new Set();
  for (const line of rpt.split(/\r?\n/)) {
    const s = line.trim();
    if (s.startsWith('WARNING') || s.startsWith('ERROR')) seen.add(s);
  }
  return [...seen];
}

async function run(msg) {
  const started = performance.now();
  post('progress', { phase: 'Loading OpenSWMM 6 engine', steps: 0 });
  const mod = await getModule();
  const solver = new Solver(mod);

  post('progress', { phase: 'Opening model', steps: 0 });
  solver.writeFile('/model.inp', msg.inpText);
  solver.open('/model.inp', '/model.rpt', '/model.out');
  solver.initialize();

  const nodeIdsSolver = solver.nodes.ids;
  const linkIdsSolver = solver.links.ids;
  const subIdsSolver = solver.subcatchments.ids;
  const nodeFullById = {};
  for (const id of nodeIdsSolver) {
    nodeFullById[id] = solver.nodes.get(id).maxDepth;
  }

  solver.start(true);

  const initial = {
    nodeDepth: Array.from(solver.nodes.depths),
    nodeFlood: Array.from(solver.nodes.overflows),
    linkFlow: Array.from(solver.links.flows),
    linkDepth: Array.from(solver.links.depths),
    subRunoff: Array.from(solver.subcatchments.runoffs),
  };

  let steps = 0;
  let lastReport = 0;
  while (solver.step() > 0) {
    steps += 1;
    if (steps - lastReport >= 2000) {
      lastReport = steps;
      post('progress', { phase: 'Routing', steps });
    }
  }

  let routingErrorPct = null;
  let runoffErrorPct = null;
  try {
    const mb = solver.massBalance;
    routingErrorPct = Number((mb.routingContinuityError * 100).toFixed(3));
    runoffErrorPct = Number((mb.runoffContinuityError * 100).toFixed(3));
  } catch (error) {
    // Continuity is optional; the result remains usable.
  }

  solver.end();
  solver.report();
  solver.close();

  const rptText = solver.readFile('/model.rpt', 'utf8');
  const outBytes = new Uint8Array(solver.readFile('/model.out'));
  solver.destroy();

  post('progress', { phase: 'Reading results', steps });
  const reader = await OutReader.open(new MemorySource(outBytes));
  try {
    const nodeIds = await reader.ids('node');
    const linkIds = await reader.ids('link');
    const subIds = await reader.ids('subcatch');
    const reportStep = reader.info.reportStepSeconds;
    const periods = reader.info.periods;

    const reorder = (values, fromIds, toIds) => {
      if (fromIds.join('|') === toIds.join('|')) return values;
      const index = new Map(fromIds.map((id, i) => [id, i]));
      return toIds.map((id) => values[index.get(id)] ?? 0);
    };

    const nodeDepth = [reorder(initial.nodeDepth, nodeIdsSolver, nodeIds)];
    const nodeFlood = [reorder(initial.nodeFlood, nodeIdsSolver, nodeIds)];
    const linkFlow = [reorder(initial.linkFlow, linkIdsSolver, linkIds)];
    const linkDepth = [reorder(initial.linkDepth, linkIdsSolver, linkIds)];
    const subRunoff = [reorder(initial.subRunoff, subIdsSolver, subIds)];

    for (let p = 0; p < periods; p += 1) {
      nodeDepth.push(Array.from(await reader.snapshot('node', 'depth', p)));
      nodeFlood.push(Array.from(await reader.snapshot('node', 'flooding', p)));
      linkFlow.push(Array.from(await reader.snapshot('link', 'flow', p)));
      linkDepth.push(Array.from(await reader.snapshot('link', 'depth', p)));
      subRunoff.push(Array.from(await reader.snapshot('subcatch', 'runoff', p)));
      if (p % 16 === 0) {
        post('progress', { phase: 'Reading results', steps, periods, current: p + 1 });
      }
    }

    const times = Array.from({ length: periods + 1 }, (_, i) => Math.round(i * reportStep * 10) / 10);
    const warnings = parseWarnings(rptText);
    const result = {
      times,
      reportStep,
      nodeIds,
      linkIds,
      subIds,
      nodeFullById,
      linkIdsSolver,
      nodeDepth,
      nodeFlood,
      linkFlow,
      linkDepth,
      subRunoff,
      warnings,
      steps,
      elapsedMs: performance.now() - started,
      routingErrorPct,
      runoffErrorPct,
    };

    const outCopy = new Uint8Array(outBytes);
    post('progress', { phase: 'Complete', steps, periods, current: periods });
    self.postMessage(
      { type: 'done', result, rptText, outBuffer: outCopy.buffer },
      [outCopy.buffer],
    );
  } finally {
    await reader.close();
  }
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'run') return;
  try {
    await run(msg);
  } catch (error) {
    post('error', {
      message: error && error.message ? error.message : String(error),
      stack: error && error.stack ? error.stack : '',
    });
  }
};
