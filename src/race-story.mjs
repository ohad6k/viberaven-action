const letters = 'ABCD';
const index = value => Number.isSafeInteger(value) && value >= 0;
export const raceIsolations = ['read committed', 'repeatable read', 'serializable'];

export function storyText(value, limit = 300) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length <= limit ? clean : chars.slice(0, limit - 1).join('') + '…';
}

export function rawRaceOrder(order) {
  if (typeof order === 'string') return /^[01]{1,1024}$/.test(order) ? order : undefined;
  if (!Array.isArray(order) || !order.length || order.length > 1024) return;
  const steps = [];
  for (const action of order) {
    const { session, kind, step, inner } = action ?? {};
    if (!index(session) || session >= letters.length || !['issue', 'resume', 'detect'].includes(kind) ||
        !index(step) || (inner !== undefined && !index(inner))) return;
    steps.push(letters[session] + ':' + kind + step + (inner === undefined ? '' : '.' + inner));
  }
  return steps.join(' ');
}

export function raceCoverage({ tested, broken, total = tested, complete = true }) {
  if (broken) return broken + ' of ' + tested + ' orders tried broke the rule.';
  if (!complete) return '0 broken in ' + tested + ' orders tried.';
  const count = String(tested) === String(total) ? ' (0 broken)' : ' (' + tested + ' executed, 0 broken)';
  return 'Held in ' + total + ' of ' + total + ' orders' + count + '.';
}

const identifier = '(?:"[\\p{L}\\p{N}_$]+"|[\\p{L}_][\\p{L}\\p{N}_$]*)';
const qualified = identifier + '(?:\\s*\\.\\s*' + identifier + ')?';
const rpc = new RegExp('^SELECT\\s+(?:\\*\\s+FROM\\s+)?(' + qualified + ')\\s*\\((.*)\\)$', 'iu');
const read = new RegExp('^SELECT\\s+(COUNT\\(\\s*(?:\\*|' + identifier + ')\\s*\\)|\\*|' + qualified +
  ')\\s+FROM\\s+(' + qualified + ')(?=\\s|$)', 'iu');
const write = new RegExp('^(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(' + qualified + ')(?=\\s|\\(|$)', 'iu');
const countLimit = new RegExp('^SELECT\\s+COUNT\\(\\s*\\*\\s*\\)\\s*(?:<|<=)\\s*\\d+\\s+FROM\\s+(' +
  qualified + ')(?=\\s|$)', 'iu');
const relationKey = name => name.replace(/[\s"]/g, '').replace(/^public\./i, '').toLowerCase();
const tableName = name => name.replace(/^public\s*\.\s*/i, '').replaceAll('"', '');
const words = name => name.split('.').at(-1).replaceAll('"', '').replace(/_/g, ' ');

function describe(sql) {
  const brief = storyText(sql, 160).replace(/;$/, '');
  const call = rpc.exec(brief);
  if (call) return { kind: 'call', target: call[1], text: 'calls ' + call[1] + '(' + call[2] + ')' };
  const query = read.exec(brief);
  if (query) {
    const [, field, target] = query;
    const count = /^count/i.test(field) && field.includes('(');
    const subject = count ? 'the row count' : field === '*' ? 'rows' : words(field);
    return { kind: 'read', target, count, text: 'reads ' + subject + ' from ' + tableName(target) };
  }
  const mutation = write.exec(brief);
  if (mutation) {
    const [, verb, target] = mutation;
    const kind = verb.toUpperCase().split(' ')[0];
    const text = { INSERT: 'inserts into ', UPDATE: 'runs an update on ', DELETE: 'runs a delete on ' };
    return { kind, target, text: text[kind] + tableName(target) };
  }
  return { kind: 'sql', text: 'runs ' + brief };
}

// Every read of this relation in the broken order returned no rows, so there was no row for FOR UPDATE to lock.
function emptyReads(reads, read) {
  const same = reads.filter(other => relationKey(other.target) === relationKey(read.target));
  return same.length > 0 && same.every(other => other.rows === 0);
}

const phantom = table => 'The read on ' + table + ' returned no rows, so SELECT … FOR UPDATE would lock nothing and both requests pass the check. ' +
  'Enforce the rule in ' + table + ' with a unique index or an exclusion constraint, or serialize the requests with ' +
  'pg_advisory_xact_lock on the shared key (or by locking a parent row) before the read.';

function hint(actions, sharedRelations, invariant) {
  const reads = actions.filter(action => action.kind === 'read');
  const writes = actions.filter(action => ['INSERT', 'UPDATE', 'DELETE'].includes(action.kind));
  const overlaps = (read, write) => read.request !== write.request && read.position < write.position;
  const staleRead = reads.find(read => writes.some(write => overlaps(read, write) &&
    relationKey(read.target) === relationKey(write.target)));
  if (staleRead) {
    const update = writes.find(action => action.kind === 'UPDATE' && relationKey(action.target) === relationKey(staleRead.target));
    const table = tableName(staleRead.target);
    if (!update && !staleRead.count && emptyReads(reads, staleRead)) return { statement: storyText(staleRead.sql), guidance: phantom(table) };
    if (staleRead.count) return { statement: storyText(staleRead.sql), guidance:
      'Before counting rows in ' + table + ', lock the shared parent or quota row with SELECT … FOR UPDATE. Keep the count and write in that transaction.' };
    return { statement: storyText(update?.sql ?? staleRead.sql), guidance: update
      ? 'Use one atomic UPDATE on ' + table + ' that computes the new value from the current row. If the read stays separate, lock that row with SELECT … FOR UPDATE before reading it.'
      : 'Lock the shared row in ' + table + ' with SELECT … FOR UPDATE before reading it, and keep the write in the same transaction.' };
  }
  const insert = writes.find(action => action.kind === 'INSERT');
  const precheck = reads.find(read => insert && overlaps(read, insert) && reads.some(other =>
    other.request === insert.request && other.position < insert.position && relationKey(other.target) === relationKey(read.target)) &&
    writes.some(other => other.request === read.request && other.kind === 'INSERT' && relationKey(other.target) === relationKey(insert.target)));
  if (precheck && !precheck.count && emptyReads(reads, precheck)) return { statement: storyText(precheck.sql), guidance: phantom(tableName(precheck.target)) };
  if (precheck) return { statement: storyText(precheck.sql), guidance:
    (precheck.count ? 'Lock the shared parent or quota row' : 'Lock the shared row in ' + tableName(precheck.target)) +
    ' with SELECT … FOR UPDATE before the read, or reserve capacity with one conditional UPDATE. Keep the insert in that transaction.' };

  const countedTable = countLimit.exec(storyText(invariant))?.[1];
  if (insert && countedTable && relationKey(countedTable) === relationKey(insert.target)) return {
    statement: storyText(insert.sql),
    guidance: 'Lock a shared parent or quota row before counting rows in ' + tableName(countedTable) +
      '. Keep that lock through the insert, or use one conditional UPDATE to reserve capacity before inserting.',
  };
  const call = sharedRelations.length && actions.find(action => action.kind === 'call' &&
    actions.some(other => other.kind === 'call' && other.target === action.target && other.request !== action.request));
  if (call) return { statement: storyText(call.sql), guidance:
    'Inside ' + call.target + ', combine the read and write on ' + sharedRelations[0] +
    ' into one atomic UPDATE, or lock the row with SELECT … FOR UPDATE before reading it.' };
  const statement = (writes[0] ?? actions.find(action => action.kind === 'call') ?? actions[0])?.sql;
  return { statement: storyText(statement), guidance: statement
    ? 'Review this statement and the earlier steps for the shared row or constraint that enforces the rule.'
    : 'Review the SQL requests and the recorded order to find where the rule can fail.' };
}

function evidenceText(result) {
  if (result?.truncated || result?.rows?.length !== 1 || !Array.isArray(result.columns) ||
      !result.columns.length || result.columns.length > 4) return '';
  const row = result.rows[0];
  if (!Array.isArray(row) || row.length !== result.columns.length) return '';
  const values = result.columns.map((column, i) => typeof row[i] === 'string' && /^-?\d{1,18}$/.test(row[i]) &&
    typeof column === 'string' && /^[\p{L}_][\p{L}\p{N}_ ]{0,39}$/u.test(column) ? words(column) + ' = ' + row[i] : '');
  return values.every(Boolean) ? ' Observed: ' + values.join(', ') + '.' : '';
}

export function formatRaceStory({ requests, events, committed, sharedRelations = [], finalRows, invariant }) {
  const label = request => {
    const id = storyText(requests[request]?.id ?? requests[request]?.label, 50);
    return !id || id === letters[request] ? 'Request ' + letters[request] : id;
  };
  const active = new Set();
  const steps = [];
  const actions = [];
  for (const { request, statement, value, rows, failed, commit } of events) {
    if (commit !== undefined) {
      active.delete(request);
      if (typeof commit === 'boolean' && actions.length && actions.every(action => action.kind === 'call')) {
        steps.push(label(request) + (commit ? ' commits.' : ' does not commit.'));
      }
      continue;
    }
    const sql = requests[request]?.statements?.[statement];
    if (typeof sql !== 'string' || !sql.trim()) continue;
    const action = describe(sql);
    const overlapping = action.kind === 'call' && !active.has(request) ? active.values().next().value : undefined;
    const timing = overlapping === undefined ? '' : ' while ' + label(overlapping) + '’s transaction is still open';
    const result = failed ? ' (failed)' : action.kind === 'read' && /^-?\d{1,18}$/.test(value ?? '') ? ' (returned ' + value + ')' : '';
    steps.push(label(request) + ' ' + action.text + timing + result + '.');
    actions.push({ ...action, sql, request, position: actions.length, ...(Number.isInteger(rows) && { rows }) });
    active.add(request);
  }
  const outcome = committed?.length === requests.length && committed.every(value => value === true)
    ? (requests.length === 2 ? 'Both requests' : 'All requests') + ' committed. The final state broke the rule.'
    : 'The rule failed after the requests ran.';
  return {
    steps: steps.length > 12 ? [...steps.slice(0, 12), (steps.length - 12) + ' more steps in the recorded order.'] : steps,
    outcome: outcome + evidenceText(finalRows),
    fix: hint(actions, sharedRelations, invariant),
  };
}

// Count the DataRows of a query that returned a row description; undefined for
// any other response or malformed bytes.
function rowsFromWire(hex) {
  if (typeof hex !== 'string' || hex.length > 1 << 20 || !/^(?:[a-f0-9]{2})+$/i.test(hex)) return;
  const wire = Buffer.from(hex, 'hex');
  let described = false, rows = 0;
  for (let offset = 0; offset + 5 <= wire.length;) {
    const length = wire.readUInt32BE(offset + 1);
    if (length < 4 || offset + 1 + length > wire.length) return;
    if (wire[offset] === 84) described = true;
    else if (wire[offset] === 68) rows++;
    else if (wire[offset] === 69) return;
    offset += 1 + length;
  }
  return described ? rows : undefined;
}

// Read a small text-mode Postgres DataRow. Arbitrary rows and protocol bytes
// stay in the raw record.
function integerFromWire(hex) {
  if (typeof hex !== 'string' || hex.length > 4096 || !/^(?:[a-f0-9]{2})+$/i.test(hex)) return;
  const wire = Buffer.from(hex, 'hex');
  let value;
  for (let offset = 0; offset + 5 <= wire.length;) {
    const length = wire.readUInt32BE(offset + 1);
    const end = offset + 1 + length;
    if (length < 4 || end > wire.length) return;
    if (wire[offset] === 68) {
      if (value !== undefined || length < 11 || wire.readUInt16BE(offset + 5) !== 1 ||
          wire.readInt32BE(offset + 7) !== length - 10) return;
      value = wire.toString('utf8', offset + 11, end);
      if (!/^-?\d{1,18}$/.test(value)) return;
    }
    offset = end;
  }
  return value;
}

export function localRaceStory(spec, row, footprints = []) {
  const requests = spec.requests;
  const start = requests.map(r => spec.format === 1 || r.role || r.claims ? 2 : 1);
  const trace = Array.isArray(row.trace) ? row.trace : [];
  const completions = new Map(trace.filter(t => t.event === 'complete').map(t => [t.session + ':' + t.step, t]));
  const issues = trace.length ? trace : Array.isArray(row.order) ? row.order.filter(t => t.kind === 'issue') : [];
  const events = [];
  for (const { event, session, step } of issues) {
    if (!index(session) || !index(step) || !Array.isArray(requests[session]?.statements)) continue;
    const statement = step - start[session];
    const commit = statement === requests[session].statements.length;
    if (commit && (event === 'complete' || !trace.length)) {
      events.push({ request: session, commit: row.committed?.[session] ?? null });
    } else if (!commit && (event === 'issue' || !trace.length)) {
      const result = completions.get(session + ':' + step);
      events.push({ request: session, statement, value: integerFromWire(result?.wireHex), rows: rowsFromWire(result?.wireHex),
        failed: Boolean(result?.code || result?.codes?.length || result?.tag === 'ERROR' || result?.tag === 'ERR') });
    }
  }
  // A single-statement request lets us tie a certified read/write footprint
  // to the RPC that issued it.
  const programs = footprints.find(cell => cell.iso === row.iso)?.programs ?? [];
  const touches = (program, table) => !program.global && program.reads?.some(read => read.table === table) &&
    program.writes?.some(write => write.table === table);
  const sharedRelations = requests.every(r => r.statements?.length === 1) ? [...new Set(programs.flatMap((program, i) =>
    (program.reads ?? []).filter(({ table }) => touches(program, table) &&
      programs.some((other, j) => i !== j && touches(other, table))).map(read => storyText(read.table, 120))))].filter(Boolean) : [];
  return formatRaceStory({ requests, events, committed: row.committed, sharedRelations, invariant: spec.invariant });
}
