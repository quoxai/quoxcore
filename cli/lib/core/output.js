/**
 * Output formatter for QuoxCLI
 *
 * All commands pass results through this module.
 * Supports: table, json, csv, quiet output modes.
 */

import chalk from 'chalk';
import Table from 'cli-table3';

/**
 * Format and print tabular data
 *
 * @param {Object} result - { columns, headers, rows } or array of objects
 * @param {Object} options - { format, title, emptyMessage, full, fit } (full: no 60-char cell truncation in table mode;
 *   fit: { width, flex } opt-in, shortens the `flex` column with an ellipsis so each table line fits `width`)
 */
export function formatOutput(result, options = {}) {
  const format = options.format || getOutputFormat();
  const rows = result.rows || result;
  const columns = result.columns || (rows.length > 0 ? Object.keys(rows[0]) : []);
  const headers = result.headers || columns;

  // options.raw: the untransformed API records behind the display rows.
  // --json exists for scripting, and scripts want DATA keys (name, state,
  // holder_session), not the humanised table cells (NAME, HOLDER, "2d") the
  // display rows carry -- `quox --json slot list` emitting NAME/STATE bit a
  // live harness on 2026-08-20. Table/csv/quiet still render the display
  // rows; json prefers raw when the caller provides it.
  // A non-array payload (e.g. `quox awareness summary --json`, which returns
  // { text, entries, ... }) is a document, not an empty table: --json must
  // print it whole rather than collapsing it to [].
  if (format === 'json' && !Array.isArray(rows)) {
    const doc = options.raw !== undefined ? options.raw : result;
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
      console.log(JSON.stringify(doc, null, 2));
      return;
    }
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    if (format === 'json') {
      console.log(JSON.stringify(Array.isArray(options.raw) ? options.raw : []));
    } else if (format === 'csv') {
      console.log(headers.join(','));
    } else if (format !== 'quiet') {
      console.log(chalk.dim(options.emptyMessage || 'No results.'));
    }
    return;
  }

  switch (format) {
    case 'json':
      console.log(JSON.stringify(Array.isArray(options.raw) ? options.raw : rows, null, 2));
      break;
    case 'csv':
      formatCsv(rows, columns, headers);
      break;
    case 'quiet':
      formatQuiet(rows, options.quietColumn ? [options.quietColumn] : columns);
      break;
    default:
      formatTable(rows, columns, headers, options);
  }
}

/**
 * Format and print a single object (detail view)
 */
export function formatDetail(obj, options = {}) {
  const format = options.format || getOutputFormat();

  if (format === 'json') {
    console.log(JSON.stringify(obj, null, 2));
    return;
  }

  if (format === 'quiet') {
    console.log(obj.id || obj.name || '');
    return;
  }

  // Key-value display
  const fields = options.fields || Object.keys(obj);
  const labels = options.labels || {};

  if (options.title) {
    console.log(chalk.bold(options.title));
    console.log(chalk.dim('─'.repeat(Math.min(options.title.length + 10, 60))));
  }

  const maxLabel = Math.max(...fields.map(f => (labels[f] || f).length));

  for (const field of fields) {
    const label = (labels[field] || field).padEnd(maxLabel + 2);
    const raw = obj[field];
    if (raw !== null && typeof raw === 'object') {
      console.log(`  ${chalk.dim(label)}${formatNestedValue(raw, 4, options.full === true)}`);
    } else {
      const value = formatValue(raw, options.full === true);
      console.log(`  ${chalk.dim(label)} ${value}`);
    }
  }
}

/**
 * Recursively render a nested object/array value for formatDetail, instead
 * of falling through to formatValue's String(value) -> "[object Object]".
 * Kept local to formatDetail (not folded into formatValue) so formatTable /
 * formatCsv output is unchanged.
 */
function formatNestedValue(value, indent = 4, full = false) {
  if (value == null) return ` ${chalk.dim('-')}`;

  if (Array.isArray(value)) {
    if (value.length === 0) return ` ${chalk.dim('[]')}`;
    const allPrimitive = value.every(v => v === null || typeof v !== 'object');
    if (allPrimitive) return ` ${value.map(v => formatValue(v, full)).join(', ')}`;
    return '\n' + value
      .map(v => `${' '.repeat(indent)}- ${typeof v === 'object' && v !== null ? formatNestedValue(v, indent + 2, full).trimStart() : formatValue(v, full)}`)
      .join('\n');
  }

  const keys = Object.keys(value);
  if (keys.length === 0) return ` ${chalk.dim('{}')}`;
  return '\n' + keys
    .map(k => {
      const v = value[k];
      if (v !== null && typeof v === 'object') {
        return `${' '.repeat(indent)}${chalk.dim(k + ':')}${formatNestedValue(v, indent + 2, full)}`;
      }
      return `${' '.repeat(indent)}${chalk.dim(k + ':')} ${formatValue(v, full)}`;
    })
    .join('\n');
}

/**
 * Print a success message
 */
export function printSuccess(message) {
  const format = getOutputFormat();
  if (format === 'json') {
    console.log(JSON.stringify({ success: true, message }));
  } else if (format !== 'quiet') {
    console.log(chalk.green(message));
  }
}

/**
 * Print a warning message
 */
export function printWarning(message) {
  if (getOutputFormat() !== 'quiet') {
    console.error(chalk.yellow(message));
  }
}

/**
 * Print info message (suppressed in quiet/json mode)
 */
export function printInfo(message) {
  const format = getOutputFormat();
  if (format !== 'quiet' && format !== 'json') {
    console.log(chalk.dim(message));
  }
}

// -- Internal helpers --

function formatTable(rows, columns, headers, options) {
  const table = new Table({
    head: headers.map(h => chalk.bold(h)),
    style: { head: [], border: [] },
    chars: {
      'top': '', 'top-mid': '', 'top-left': '', 'top-right': '',
      'bottom': '', 'bottom-mid': '', 'bottom-left': '', 'bottom-right': '',
      'left': '', 'left-mid': '', 'mid': '', 'mid-mid': '',
      'right': '', 'right-mid': '', 'middle': '  ',
    },
  });

  const cells = rows.map(row => columns.map(col => formatValue(row[col], options.full === true)));
  if (options.fit) fitCells(cells, columns, headers, options.fit);
  for (const r of cells) table.push(r);

  console.log(table.toString());

  // Show count
  if (rows.length > 10) {
    console.log(chalk.dim(`\n${rows.length} items`));
  }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const visibleLength = (s) => [...String(s).replace(ANSI, '')].length;

/**
 * Opt-in width fitting (fit: { width, flex }). cli-table3 here pads each cell by 1 on both sides and joins
 * cells with a 2-space middle, so a line is sum(w + 2) + 2 * (n - 1). When that passes `width`, the `flex`
 * column is cut to the remaining room with an ellipsis instead of letting the terminal wrap the row
 * (owner 2026-11-07: wrapped `quox actions list` rows in the 73-column TUI).
 */
function fitCells(cells, columns, headers, { width, flex } = {}) {
  const w = Number(width);
  const fi = columns.indexOf(flex);
  if (!(w > 0) || fi < 0) return;
  const widths = columns.map((_, i) => Math.max(visibleLength(headers[i] ?? ''), ...cells.map(r => visibleLength(r[i]))));
  const total = widths.reduce((a, b) => a + b + 2, 0) + 2 * (columns.length - 1);
  if (total <= w) return;
  const room = Math.max(visibleLength(headers[fi] ?? ''), 8, widths[fi] - (total - w));
  for (const r of cells) {
    const plain = String(r[fi]).replace(ANSI, '');
    if ([...plain].length > room) r[fi] = [...plain].slice(0, room - 1).join('').trimEnd() + '…';
  }
}

function formatCsv(rows, columns, headers) {
  console.log(headers.map(csvEscape).join(','));
  for (const row of rows) {
    console.log(columns.map(col => csvEscape(row[col])).join(','));
  }
}

function formatQuiet(rows, columns) {
  // Print first column (usually ID) of each row
  const idCol = columns[0];
  for (const row of rows) {
    console.log(row[idCol] ?? '');
  }
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatValue(value, full = false) {
  if (value == null) return chalk.dim('-');
  if (typeof value === 'boolean') return value ? chalk.green('yes') : chalk.dim('no');

  const str = String(value);

  // Color status values
  const lower = str.toLowerCase();
  if (['active', 'healthy', 'operational', 'approved', 'online', 'success'].includes(lower)) {
    return chalk.green(str);
  }
  if (['degraded', 'warning', 'pending', 'in_progress', 'draft', 'stale'].includes(lower)) {
    return chalk.yellow(str);
  }
  if (['error', 'down', 'failed', 'rejected', 'retired', 'offline', 'suspended', 'dead'].includes(lower)) {
    return chalk.red(str);
  }

  // Truncate long values in table mode
  if (!full && str.length > 60) return str.slice(0, 57) + '...';

  return str;
}

/**
 * QUOXON-OUTPUT (owner 2026-11-20, "think for the poor human's eyes"): true for a person at a terminal who asked for
 * no particular format. Lists may then print a reader's view (whole messages, relative ages, no long ids); an explicit
 * -o table, --json, -q, or piped output (scripts, chat tools) keeps the machine view exactly as it was.
 */
export function wantsHumanView(program) {
  const o = program.opts();
  const src = typeof program.getOptionValueSource === 'function' ? program.getOptionValueSource('output') : 'default';
  return Boolean(process.stdout.isTTY) && (o.output || 'table') === 'table' && src === 'default' && !o.json && !o.quiet;
}

/** '12m ago', '3h ago', '2d ago' for an ISO time; '' when it is not a time. */
export function ageText(iso, now = Date.now()) {
  const t = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((now - t) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

/** Clip at a word boundary to n characters, ending in … (a word longer than half of n is hard-cut). */
export function clipWords(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  let cut = t.slice(0, Math.max(0, n - 1));
  const sp = cut.lastIndexOf(' ');
  if (sp >= Math.floor(n / 2)) cut = cut.slice(0, sp);
  return `${cut.replace(/[\s,;:·]+$/, '')}…`;
}

export function getOutputFormat() {
  if (process.argv.includes('--json')) return 'json';
  if (process.argv.includes('-q') || process.argv.includes('--quiet')) return 'quiet';

  const idx = process.argv.indexOf('-o');
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  const idx2 = process.argv.indexOf('--output');
  if (idx2 !== -1 && process.argv[idx2 + 1]) return process.argv[idx2 + 1];

  return 'table';
}
