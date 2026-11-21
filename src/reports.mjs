import { createHash } from 'node:crypto';
import { localRaceStory, raceIsolations, rawRaceOrder, storyText } from './race-story.mjs';

const safeCount = value => Number.isSafeInteger(value) && value >= 0;
const sha = value => createHash('sha256').update(value).digest('hex');
const recordUrl = /^https:\/\/viberaven\.dev\/p\/pr_[a-zA-Z0-9]{12}$/;
const prPrefix = 'Add this line to your PR description: ';
const proofLabels = ['Proven by VibeRaven, every order holds: ', 'VibeRaven bounded proof: '];

function readJson(stdout) {
  try { return JSON.parse(stdout); }
  catch { return null; }
}

export function checkReport(result) {
  const report = readJson(result?.stdout);
  if (![0, 1].includes(result?.status) || report?.version !== '2.1.0' || !report.runs?.length ||
      !Array.isArray(report.runs) || !report.runs.every(run => Array.isArray(run?.results))) return;

  let found = 0;
  let located = 0;
  const runs = report.runs.map(run => {
    found += run.results.length;
    const results = run.results.filter(result => {
      const uri = result?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      return typeof uri === 'string' && uri.trim().length > 0;
    });
    located += results.length;
    return { ...run, results };
  });
  return { found, located, raw: report, sarif: { ...report, runs } };
}

function readWitness(report, { specBytes, readRecords }) {
  const witness = report.shortestBroken;
  if (!raceIsolations.includes(witness?.iso)) return;
  const order = rawRaceOrder(witness.order);
  if (!order) return;
  const heading = witness.provedShortest === true ? 'Shortest broken order' : 'Observed broken order';
  const evidence = { heading, isolation: witness.iso, order };
  if (!specBytes || sha(specBytes) !== report.specSHA256) return evidence;
  const spec = readJson(specBytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(spec?.requests) || spec.requests.length < 2 || spec.requests.length > 4 ||
      !spec.requests.every(request => Array.isArray(request?.statements))) return evidence;

  let row;
  let bytes;
  if (report.recordSHA256 && safeCount(witness.k)) {
    try { bytes = readRecords?.(); }
    catch { /* The schedule alone can still tell the statement-level story. */ }
  }
  if (bytes && sha(bytes) === report.recordSHA256) {
    for (const line of bytes.toString('utf8').split('\n')) {
      const entry = readJson(line);
      if (entry?.k === witness.k) { row = entry; break; }
    }
    if (row?.iso !== witness.iso || row.ruleHolds !== false || rawRaceOrder(row.order) !== order) row = undefined;
  }
  return { ...evidence, story: localRaceStory(spec, row ?? witness, report.footprints) };
}

export function loadReport(result) {
  const report = readJson(result?.stdout);
  return result?.status === 0 && report?.loads === true && report?.status === 'loaded' &&
    report.schemaConfidence !== 'conditional' && !report.skippedMigrations?.length;
}

function inferredOrdersCommitted(report, readRecords) {
  const bytes = readRecords?.();
  if (!bytes || sha(bytes) !== report.recordSHA256) return false;
  const rows = bytes.toString('utf8').trimEnd().split('\n').map(readJson);
  return rows.length === report.tested && rows.every(row =>
    row?.iso === 'read committed' && row.committed?.length === 2 && row.committed.every(value => value === true));
}

export function raceReport(result, requestProof, sources = {}) {
  const report = readJson(result?.stdout);
  if (report?.schemaConfidence === 'conditional' || report?.skippedMigrations?.length) {
    return { verdict: 'No verdict', detail: 'The run could not test the full migration schema.' };
  }
  if (report?.mode !== 'deep' || report.complete !== true || !safeCount(report.tested) || !report.tested ||
      !safeCount(report.broken) || report.broken > report.tested) return { verdict: 'No verdict' };
  if (sources.inferred && !inferredOrdersCommitted(report, sources.readRecords)) {
    return { verdict: 'No verdict', detail: 'Could not confirm that both inferred calls committed in every tested order.' };
  }
  if (result.status === 1 && report.status === 'broken' && report.broken > 0) {
    return { verdict: 'Broken', rule: storyText(report.rule), tested: report.tested, broken: report.broken,
      witness: readWitness(report, sources) };
  }
  if (result.status !== 0 || report.status !== 'passed' || report.broken !== 0 || report.exhausted !== true) {
    return { verdict: 'No verdict' };
  }

  const proof = report.proof?.url;
  const prLine = requestProof && typeof proof === 'string' && recordUrl.test(proof)
    ? result.stderr?.split(/\r?\n/).find(line => proofLabels.some(label => line === prPrefix + label + proof))?.slice(prPrefix.length)
    : undefined;
  const total = safeCount(report.totalInterleavings) && report.totalInterleavings > 0
    ? report.totalInterleavings
    : typeof report.totalInterleavings === 'string' && /^[1-9][0-9]{0,127}$/.test(report.totalInterleavings)
      ? report.totalInterleavings
      : undefined;
  return { verdict: 'Holds', rule: storyText(report.rule), total, tested: report.tested, broken: 0,
    proofUrl: prLine ? proof : undefined };
}
