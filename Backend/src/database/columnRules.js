'use strict';

// What a table's columns accept, read from schema.sql, so a row can be checked before it is
// written: a value MySQL would refuse in strict mode (WARN_DATA_TRUNCATED, ER_DATA_TOO_LONG,
// ER_TRUNCATED_WRONG_VALUE_FOR_FIELD) is fixed or left out here, and the log names the column and
// the reason instead of losing the whole row. Values themselves are never logged.

const INTEGER_RANGES = Object.freeze({
  TINYINT: [-128n, 127n, 255n],
  SMALLINT: [-32768n, 32767n, 65535n],
  MEDIUMINT: [-8388608n, 8388607n, 16777215n],
  INT: [-2147483648n, 2147483647n, 4294967295n],
  BIGINT: [-9223372036854775808n, 9223372036854775807n, 18446744073709551615n]
});
const TEXT_BYTES = Object.freeze({ TINYTEXT: 255, TEXT: 65535, MEDIUMTEXT: 16777215, LONGTEXT: 4294967295 });

// The column lines of one CREATE TABLE in schema.sql, as rules keyed by column name.
function parseTableColumns(schemaSql, tableName) {
  const start = schemaSql.indexOf(`CREATE TABLE \`atlasai\`.\`${tableName}\``);
  if (start === -1) throw new Error(`Table ${tableName} is not in the schema.`);
  const end = schemaSql.indexOf('\n) ENGINE=', start);
  const block = schemaSql.slice(start, end === -1 ? undefined : end);
  const rules = new Map();
  for (const line of block.split('\n')) {
    const match = line.match(/^\s*`([^`]+)`\s+([A-Z]+)(?:\(([^)]*)\))?(\s+UNSIGNED)?(.*)$/);
    if (!match) continue;
    const [, name, type, args, unsigned, rest] = match;
    if (/\bGENERATED\b/i.test(rest)) continue;
    const rule = {
      name,
      type,
      unsigned: Boolean(unsigned),
      nullable: !/\bNOT NULL\b/i.test(rest),
      ascii: /CHARACTER SET ascii/i.test(rest)
    };
    if (type === 'ENUM') {
      rule.values = [...String(args || '').matchAll(/'((?:[^']|'')*)'/g)].map(m => m[1].replace(/''/g, "'"));
    } else if (type === 'VARCHAR' || type === 'CHAR') {
      rule.length = Number.parseInt(args, 10);
    } else if (type === 'DECIMAL') {
      const [precision, scale] = String(args || '10,0').split(',').map(n => Number.parseInt(n, 10));
      rule.precision = precision;
      rule.scale = scale || 0;
    }
    rules.set(name, rule);
  }
  return rules;
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function cutToBytes(text, limit) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= limit) return text;
  // Drop a partly cut character at the end.
  return buffer.subarray(0, limit).toString('utf8').replace(/�$/, '');
}

function integerValue(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

// One value against one rule: { value } when it can be written as it is or fixed, with `reason`
// when it was changed; { blocked: reason } when the column cannot take anything sensible.
function checkValue(rule, value) {
  if (value === null || value === undefined) return { value: null };
  const unfit = reason => (rule.nullable ? { value: null, reason } : { blocked: reason });

  switch (rule.type) {
    case 'ENUM': {
      const text = String(value);
      const found = rule.values.find(option => option.toLowerCase() === text.toLowerCase());
      if (found === undefined) return unfit('not_an_allowed_value');
      return found === text ? { value: text } : { value: found, reason: 'case_normalized' };
    }
    case 'VARCHAR':
    case 'CHAR': {
      let text = String(value);
      let reason;
      if (rule.ascii && /[^\x00-\x7F]/.test(text)) {
        text = text.replace(/[^\x00-\x7F]/g, '?');
        reason = 'non_ascii_replaced';
      }
      if (text.length > rule.length) {
        // A fixed code (CHAR) that is too long is not the code at all; a free text is cut.
        if (rule.type === 'CHAR') return unfit('too_long');
        text = text.slice(0, rule.length);
        reason = reason ? `${reason},cut_to_${rule.length}_chars` : `cut_to_${rule.length}_chars`;
      }
      return reason ? { value: text, reason } : { value: text };
    }
    case 'TINYTEXT':
    case 'TEXT':
    case 'MEDIUMTEXT':
    case 'LONGTEXT': {
      const text = String(value);
      const limit = TEXT_BYTES[rule.type];
      return utf8Bytes(text) > limit ? { value: cutToBytes(text, limit), reason: `cut_to_${limit}_bytes` } : { value: text };
    }
    case 'TINYINT':
    case 'SMALLINT':
    case 'MEDIUMINT':
    case 'INT':
    case 'BIGINT': {
      const number = integerValue(value);
      if (number === null) return unfit('not_an_integer');
      const [signedMin, signedMax, unsignedMax] = INTEGER_RANGES[rule.type];
      const min = rule.unsigned ? 0n : signedMin;
      const max = rule.unsigned ? unsignedMax : signedMax;
      if (number < min || number > max) {
        if (rule.nullable) return { value: null, reason: 'out_of_range' };
        const clamped = number < min ? min : max;
        return { value: clamped <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(clamped) : clamped.toString(), reason: 'clamped_to_range' };
      }
      return { value: typeof value === 'number' ? value : (number <= BigInt(Number.MAX_SAFE_INTEGER) && number >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(number) : number.toString()) };
    }
    case 'DECIMAL': {
      const number = Number(value);
      if (!Number.isFinite(number)) return unfit('not_a_number');
      const limit = 10 ** (rule.precision - rule.scale);
      if (Math.abs(number) >= limit || (rule.unsigned && number < 0)) return unfit('out_of_range');
      return { value: number };
    }
    default:
      return { value };
  }
}

// A row checked column by column. Columns the table does not have are left alone (MySQL names
// them itself); `adjustments` and `blocked` list { column, reason } and never the values.
function checkRow(rules, row) {
  const values = {};
  const adjustments = [];
  const blocked = [];
  for (const [column, value] of Object.entries(row)) {
    const rule = rules.get(column);
    if (!rule) {
      values[column] = value;
      continue;
    }
    const result = checkValue(rule, value);
    if (result.blocked) {
      blocked.push({ column, reason: result.blocked });
      continue;
    }
    values[column] = result.value;
    if (result.reason) adjustments.push({ column, reason: result.reason });
  }
  return { values, adjustments, blocked };
}

module.exports = { checkRow, checkValue, parseTableColumns };
