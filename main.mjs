// Fastest Nested JSON Flattener to Dotted CSV (make.fun speed bounty).
//
// main.ts is a one-line import of this file: Node's TypeScript type
// stripping charges a fixed startup cost for a .ts entry, and keeping
// the program in a .mjs behind that line keeps the stripped file tiny.
//
// Design:
//  - JSON.parse does the decoding (it is native and hard to beat in JS;
//    hand-written scanners and recovering array text from the source
//    both measured slower than JSON.parse + JSON.stringify).
//  - Flattening walks each row once, following a trie of key paths. Each
//    trie node caches its full dotted column name, so the dotted string
//    for a path is built once ever, not once per row, and a leaf needs
//    no column-set insertion after its first sighting: the node itself
//    is the column record. Children live in null-prototype objects, so
//    keys like "__proto__" and "constructor" are ordinary entries.
//  - Column identity is the dotted name, not the path: {"user.name": 1}
//    and {"user": {"name": 2}} name the same column, so nodes are
//    registered by full name and a newly met (parent, key) pair reuses
//    the existing node for its dotted name when there is one. The
//    registry is only consulted on the first sighting of a pair.
//  - Leaves are stored in two flat arrays (column id, finished CSV cell
//    text) with a row-start index, instead of one map per row. Cells are
//    converted and CSV-quoted at flatten time; array cells are deferred
//    (the array object is stored) so their JSON.stringify text is
//    produced in one pass afterwards.
//  - After the walk, columns are sorted once (default string order, i.e.
//    UTF-16 code units). Each row is then emitted either densely (place
//    cells into a reused array and join) or, when the row fills only a
//    small fraction of the columns, sparsely (sort its few cells by
//    column position and emit the empty runs as comma runs). Output is
//    flushed in large chunks.

import { readdirSync, readFileSync, openSync, writeSync, closeSync } from 'node:fs';

// Grading runs `node main.ts` with the case in /input and expects the
// answer in /output. Explicit path arguments are accepted for local runs.
let inPath;
let outPath;
if (process.argv.length > 3) {
  inPath = process.argv[2];
  outPath = process.argv[3];
} else {
  const name = readdirSync('/input')[0];
  inPath = '/input/' + name;
  outPath = '/output/' + (name.endsWith('.in') ? name.slice(0, -3) + '.out' : name + '.out');
}

const text = readFileSync(inPath, 'utf8');
const rows = JSON.parse(text);

// Quote a field exactly when it holds a comma, a double quote, LF or CR,
// doubling any double quotes inside it.
function quoteCell(s) {
  if (s.indexOf('"') !== -1) return '"' + s.replaceAll('"', '""') + '"';
  if (s.indexOf(',') !== -1 || s.indexOf('\n') !== -1 || s.indexOf('\r') !== -1) {
    return '"' + s + '"';
  }
  return s;
}

// An array's JSON.stringify text holds no raw LF or CR (they are escaped
// inside its strings), so only a comma or a quote can force CSV quoting.
function quoteArrayText(t) {
  if (t.indexOf('"') !== -1) return '"' + t.replaceAll('"', '""') + '"';
  if (t.indexOf(',') !== -1) return '"' + t + '"';
  return t;
}

// Trie of key paths. The root's name is ''; every other node's name is
// the dotted column name for its path. A node becomes a column the first
// time a leaf value lands on it (id >= 0); a node can be both a column
// (scalar in some rows) and an interior path (object in others).
const root = { kids: Object.create(null), name: '', id: -1 };
const nodeByName = Object.create(null);
const columns = []; // column nodes in discovery order
const leafCol = []; // column id per leaf
const leafCell = []; // finished cell text per leaf (array object while deferred)
const rowStart = [0]; // leaf index where each row begins
const arrayLeaves = []; // leaf indexes whose cell is still an array object

function addLeaf(node, cell) {
  if (node.id === -1) {
    node.id = columns.length;
    columns.push(node);
  }
  leafCol.push(node.id);
  leafCell.push(cell);
}

function walk(obj, node) {
  const kids = node.kids;
  for (const key in obj) {
    let child = kids[key];
    if (child === undefined) {
      const name = node.name === '' ? key : node.name + '.' + key;
      child = nodeByName[name];
      if (child === undefined) {
        child = { kids: Object.create(null), name, id: -1 };
        nodeByName[name] = child;
      }
      kids[key] = child;
    }
    const value = obj[key];
    // One typeof per value, reused across the dispatch: this runs for
    // every leaf in every row, so re-evaluating typeof in each branch
    // (and a separate null test after the object test) is wasted work.
    // JSON.parse yields only object/array/string/number/boolean/null,
    // so the final else is exactly the boolean case.
    const t = typeof value;
    if (t === 'object') {
      if (value === null) {
        addLeaf(child, '');
      } else if (Array.isArray(value)) {
        arrayLeaves.push(leafCell.length);
        addLeaf(child, value);
      } else {
        walk(value, child);
      }
    } else if (t === 'string') {
      addLeaf(child, quoteCell(value));
    } else if (t === 'number') {
      addLeaf(child, String(value));
    } else {
      addLeaf(child, value ? 'true' : 'false');
    }
  }
}

for (let i = 0; i < rows.length; i++) {
  walk(rows[i], root);
  rowStart.push(leafCell.length);
}

// Produce the deferred array cells.
for (let i = 0; i < arrayLeaves.length; i++) {
  const at = arrayLeaves[i];
  leafCell[at] = quoteArrayText(JSON.stringify(leafCell[at]));
}

// Sort the columns by name in JavaScript's default string order and
// record each column's output position. Names are unique, and string
// comparison with < is by UTF-16 code units, the same order.
columns.sort((a, b) => (a.name < b.name ? -1 : 1));
const nCols = columns.length;
const posOfId = new Int32Array(nCols);
for (let i = 0; i < nCols; i++) posOfId[columns[i].id] = i;

const fd = openSync(outPath, 'w');
let out = '';
for (let i = 0; i < nCols; i++) {
  if (i > 0) out += ',';
  out += quoteCell(columns[i].name);
}
out += '\n';

const scratch = new Array(nCols);
for (let r = 0; r < rows.length; r++) {
  const start = rowStart[r];
  const end = rowStart[r + 1];
  const count = end - start;
  if (count === 0) {
    // A row with no leaf fields is a line of empty cells (or an empty
    // line when the table has no columns at all).
    if (nCols > 1) out += ','.repeat(nCols - 1);
    out += '\n';
  } else if (count * 4 < nCols) {
    // Sparse row: convert ids to positions, insertion-sort the few
    // leaves by position, then emit empty runs as comma runs.
    for (let i = start; i < end; i++) leafCol[i] = posOfId[leafCol[i]];
    for (let i = start + 1; i < end; i++) {
      const p = leafCol[i];
      const c = leafCell[i];
      let j = i - 1;
      while (j >= start && leafCol[j] > p) {
        leafCol[j + 1] = leafCol[j];
        leafCell[j + 1] = leafCell[j];
        j--;
      }
      leafCol[j + 1] = p;
      leafCell[j + 1] = c;
    }
    let prev = -1;
    for (let i = start; i < end; i++) {
      const p = leafCol[i];
      // Commas before this cell: one after each preceding cell. Before
      // the first cell that is p commas; between cells it is p - prev.
      const commas = prev === -1 ? p : p - prev;
      if (commas > 0) out += ','.repeat(commas);
      out += leafCell[i];
      prev = p;
    }
    if (prev < nCols - 1) out += ','.repeat(nCols - 1 - prev);
    out += '\n';
  } else {
    scratch.fill('');
    for (let i = start; i < end; i++) scratch[posOfId[leafCol[i]]] = leafCell[i];
    out += scratch.join(',');
    out += '\n';
  }
  if (out.length > 262144) {
    writeSync(fd, out);
    out = '';
  }
}
if (out.length > 0) writeSync(fd, out);
closeSync(fd);
