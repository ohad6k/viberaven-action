// A closed grammar for one changed RPC. Other shapes need reviewed intent.
const id = '([a-z_][a-z_0-9]{0,62})';
const integer = '(?:int|integer|int4)';
const digits = '([1-9][0-9]{0,2})';
const qualified = '(public\\.[a-z_][a-z_0-9]{0,62})';
const target = 'WHERE\\s+' + id + '\\s*=\\s*' + digits;
const ddl = new RegExp(
  '^\\s*(?:--[^\\n]*\\n\\s*)*CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+' + qualified +
  '\\s*\\(\\s*(?:' + id + '\\s+' + integer + '\\s*)?\\)\\s+RETURNS\\s+void\\s+LANGUAGE\\s+' +
  '(plpgsql|sql)\\s+AS\\s+(\\$[a-z_0-9]*\\$)([\\s\\S]*?)\\4\\s*;?\\s*$', 'i');
const update = 'UPDATE\\s+' + qualified + '\\s+SET\\s+' + id + '\\s*=\\s*' + id +
  '\\s*([+-])\\s*([a-z_][a-z_0-9]{0,62}|[1-9][0-9]{0,2})\\s+' + target;
const atomicSql = new RegExp('^\\s*' + update + '\\s*;?\\s*$', 'i');
const atomicPlpgsql = new RegExp('^\\s*BEGIN\\s+' + update + '\\s*;\\s*END\\s*;?\\s*$', 'i');
const splitPlpgsql = new RegExp('^\\s*DECLARE\\s+' + id + '\\s+' + integer + '\\s*;\\s*BEGIN\\s+SELECT\\s+' +
  id + '\\s+INTO\\s+' + id + '\\s+FROM\\s+' + qualified + '\\s+' + target +
  '\\s*;\\s*' + update + '\\s*;\\s*END\\s*;?\\s*$', 'i');

function counterBody(language, body) {
  const atomic = (language === 'sql' ? atomicSql : atomicPlpgsql).exec(body);
  if (atomic) {
    const [, table, column, from, operator, step, key, row] = atomic;
    if (column === from) return { table, column, operator, step, key, row };
    return;
  }
  if (language !== 'plpgsql') return;
  const split = splitPlpgsql.exec(body);
  if (!split) return;
  const [, variable, readColumn, into, readTable, readKey, readRow,
    table, column, from, operator, step, key, row] = split;
  if (variable === into && variable === from && readColumn === column &&
      readTable === table && readKey === key && readRow === row) {
    return { table, column, operator, step, key, row };
  }
}

export function inferCounterRace(sql) {
  const match = ddl.exec(sql);
  if (!match) return;
  const [, functionName, parameter, language, , originalBody] = match;
  const rpc = functionName.toLowerCase();
  const lang = language.toLowerCase();
  const shape = counterBody(lang, originalBody.toLowerCase());
  if (!shape) return;
  const { table, column, operator, step, key, row } = shape;
  if (key === column || parameter && [key, column].includes(parameter.toLowerCase())) return;
  const integerArg = Boolean(parameter);
  const amount = /^\d+$/.test(step) ? Number(step) : step === parameter?.toLowerCase() ? 1 : 0;
  if (!amount) return;
  const start = 2000;
  const expected = start + (operator === '+' ? 2 : -2) * amount;
  const statement = 'SELECT ' + rpc + '(' + (integerArg ? '1::integer' : '') + ')';
  const predicate = ' FROM ' + table + ' WHERE ' + key + ' = ' + row;
  const signature = rpc + '(' + (integerArg ? 'integer' : '') + ')';
  // An unqualified parameter can resolve to a relation column in a SQL
  // function. Require it to be unambiguous before claiming both calls ran.
  const collision = step === parameter?.toLowerCase() ? `
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = '${table}'::regclass AND attnum > 0 AND NOT attisdropped AND attname = '${step}'
  ) THEN RAISE EXCEPTION 'The race amount also names a target column'; END IF;` : '';
  // Recheck the loaded function and table before seeding an isolated row.
  const setup = `DO $viberaven$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE p.oid = pg_catalog.to_regprocedure('${signature}') AND l.lanname = '${lang}'
      AND NOT p.prosecdef AND p.proconfig IS NULL AND p.prosrc = '${originalBody}'
  ) THEN RAISE EXCEPTION 'The race function changed during migration replay'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_index i ON i.indrelid = c.oid
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
    WHERE c.oid = '${table}'::regclass AND c.relkind = 'r' AND NOT c.relhasrules AND NOT c.relispartition
      AND i.indisprimary AND i.indnkeyatts = 1 AND a.attname = '${key}'
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = '${table}'::regclass AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'The race target is not a plain keyed row'; END IF;${collision}
  INSERT INTO ${table} (${key}, ${column}) VALUES (${row}, ${start})
    ON CONFLICT (${key}) DO UPDATE SET ${column} = ${start};
END
$viberaven$`;
  return {
    target: table + '.' + column,
    impact: 'Two callers of ' + rpc + ' can lose one change to ' + table + '.' + column + '.',
    fix: 'Use one UPDATE that sets ' + column + ' = ' + column + ' ' + operator + ' ' + step + ' inside ' + rpc + '.',
    spec: {
      rule: 'Two committed calls to ' + rpc + ' must both change ' + table + '.' + column + '.',
      setup,
      requests: ['A', 'B'].map(request => ({ id: request, statements: [statement] })),
      invariant: 'SELECT ' + column + ' IN (' + start + ', ' + expected + ')' + predicate,
      isolation: ['read committed'],
      uncertain: true,
      notes: 'Inferred one counter update on a synthetic row at read committed. Requests run as postgres.',
    },
  };
}
