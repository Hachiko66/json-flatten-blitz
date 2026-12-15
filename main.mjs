// JSON Flatten Blitz — revision entry.
//
// Two engines, chosen by sniffing the first 64 KiB of input:
//  - parseMain: JSON.parse + two-pass trie walk. Pass 1 discovers the
//    dotted columns; pass 2 scatters cells straight into the output
//    scratch (dense join, or tracked sparse emission past 120 columns),
//    so there are no per-leaf arrays. Discovery is staged: when the
//    column set stops growing after 64 rows, emission is speculative
//    and redone with full discovery only if a new column appears.
//  - scanMain: direct token scanner with no JSON.parse, used only for
//    deep/wide-sparse shapes with almost no escapes or leaf arrays
//    (backslashes <=16, '[' <=32, quotes <=102/KiB, '{' >=16/KiB in
//    the sample), where it beats parse+walk. It relies on the spec
//    guarantees that numbers are already in JSON.stringify form and
//    an array's text minus inter-token whitespace is its
//    JSON.stringify text; raw strings can hold no quote/LF/CR, so only
//    a comma can force CSV quoting for them.
// Column identity is the dotted name in both engines: {"user.name":1}
// and {"user":{"name":2}} share one column via the name registry.
import { readdirSync, readFileSync, openSync, writeSync, closeSync } from 'node:fs';
let inPath, outPath;
if (process.argv.length > 3) { inPath = process.argv[2]; outPath = process.argv[3]; }
else {
  const name = readdirSync('/input')[0];
  inPath = '/input/' + name;
  outPath = '/output/' + (name.endsWith('.in') ? name.slice(0, -3) + '.out' : name + '.out');
}
const NEED_QUOTE = /[",\n\r]/;
const ARRAY_COMPLEX = /[\[{" \t\n\r]/;
const CHUNK_FLUSH = 262144; // flush output once a chunk passes 256 KiB
function quoteCell(s) {
  if (!NEED_QUOTE.test(s)) return s;
  if (s.indexOf('"') !== -1) return '"' + s.replaceAll('"', '""') + '"';
  return '"' + s + '"';
}
function countUpTo(text, ch, limit, end) {
  let n = 0;
  let i = -1;
  while (n <= limit) {
    i = text.indexOf(ch, i + 1);
    if (i === -1 || i >= end) break;
    n++;
  }
  return n;
}
function useScanner(text) {
  const end = Math.min(text.length, 65536);
  if (countUpTo(text, '\\', 16, end) > 16) return false;
  if (countUpTo(text, '[', 32, end) > 32) return false;
  if (countUpTo(text, '"', end / 10, end) > end / 10) return false;
  if (countUpTo(text, '{', end / 64, end) * 64 < end) return false;
  return true;
}
function parseMain(text) {
  const rows = JSON.parse(text);
  // Resumable column discovery over a row range.
  function newState() {
    return { root: { kids: Object.create(null), name: '', id: -1, pos: -1 },
             nodeByName: Object.create(null), columns: [], names: null };
  }
  function discRange(state, from, to) {
    const { root, nodeByName, columns } = state;
    function disc(obj, node) {
      const kids = node.kids;
      for (const key in obj) {
        let child = kids[key];
        if (child === undefined) {
          const name = node.name === '' ? key : node.name + '.' + key;
          child = nodeByName[name];
          if (child === undefined) {
            child = { kids: Object.create(null), name, id: -1, pos: -1 };
            nodeByName[name] = child;
          }
          kids[key] = child;
        }
        const value = obj[key];
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) disc(value, child);
        else if (child.id === -1) { child.id = columns.length; columns.push(child); }
      }
    }
    for (let i = from; i < to; i++) disc(rows[i], root);
  }
  function finalize(state) {
    const names = state.columns.map((c) => c.name).sort();
    for (let i = 0; i < names.length; i++) state.nodeByName[names[i]].pos = i;
    state.names = names;
    return state;
  }
  const ABORT = {};
  function arrayCell(value) {
    const str = JSON.stringify(value);
    const r = str.replaceAll('"', '""');
    if (r.length !== str.length) return '"' + r + '"';
    return str.indexOf(',') !== -1 ? '"' + str + '"' : str;
  }
  // Emit all rows into chunk strings; throws ABORT if a leaf lands on a
  // column outside the (speculative) set.
  function emitAll(state) {
    const { root, nodeByName, names } = state;
    const nCols = names.length;
    const chunks = [];
    let out = names.map(quoteCell).join(',') + '\n';
    const scratch = new Array(nCols).fill('');
    function childOf(node, key) {
      let child = node.kids[key];
      if (child === undefined) {
        const name = node.name === '' ? key : node.name + '.' + key;
        child = nodeByName[name];
        if (child === undefined) {
          child = { kids: Object.create(null), name, id: -1, pos: -1 };
          nodeByName[name] = child;
        }
        node.kids[key] = child;
      }
      return child;
    }
    if (nCols <= 120) {
      function emit(obj, node) {
        const kids = node.kids;
        for (const key in obj) {
          let child = kids[key];
          if (child === undefined) child = childOf(node, key);
          const value = obj[key];
          const t = typeof value;
          if (t === 'object') {
            if (value === null) {
              if (child.pos === -1) throw ABORT;
              scratch[child.pos] = '';
            } else if (Array.isArray(value)) {
              if (child.pos === -1) throw ABORT;
              scratch[child.pos] = arrayCell(value);
            } else emit(value, child);
          } else if (t === 'string') {
            if (child.pos === -1) throw ABORT;
            scratch[child.pos] = quoteCell(value);
          } else {
            if (child.pos === -1) throw ABORT;
            scratch[child.pos] = value;
          }
        }
      }
      for (let r = 0; r < rows.length; r++) {
        scratch.fill('');
        emit(rows[r], root);
        out += scratch.join(',');
        out += '\n';
        if (out.length > CHUNK_FLUSH) { chunks.push(out); out = ''; }
      }
    } else {
      const commas = ','.repeat(nCols);
      const touched = [];
      function emit(obj, node) {
        const kids = node.kids;
        for (const key in obj) {
          let child = kids[key];
          if (child === undefined) child = childOf(node, key);
          const value = obj[key];
          const t = typeof value;
          if (t === 'object') {
            if (value === null) {
              if (child.pos === -1) throw ABORT;
            } else if (Array.isArray(value)) {
              if (child.pos === -1) throw ABORT;
              scratch[child.pos] = arrayCell(value);
              touched.push(child.pos);
            } else emit(value, child);
          } else if (t === 'string') {
            if (child.pos === -1) throw ABORT;
            if (value !== '') { scratch[child.pos] = quoteCell(value); touched.push(child.pos); }
          } else {
            if (child.pos === -1) throw ABORT;
            scratch[child.pos] = value;
            touched.push(child.pos);
          }
        }
      }
      for (let r = 0; r < rows.length; r++) {
        touched.length = 0;
        emit(rows[r], root);
        const count = touched.length;
        if (count === 0) {
          out += commas.slice(0, nCols - 1);
          out += '\n';
        } else if (count * 4 < nCols) {
          for (let i = 1; i < count; i++) {
            const p = touched[i];
            let j = i - 1;
            while (j >= 0 && touched[j] > p) { touched[j + 1] = touched[j]; j--; }
            touched[j + 1] = p;
          }
          let prev = -1;
          for (let i = 0; i < count; i++) {
            const p = touched[i];
            const run = prev === -1 ? p : p - prev;
            if (run > 0) out += commas.slice(0, run);
            out += scratch[p];
            prev = p;
          }
          if (prev < nCols - 1) out += commas.slice(0, nCols - 1 - prev);
          out += '\n';
        } else {
          out += scratch.join(',');
          out += '\n';
        }
        for (let i = 0; i < count; i++) scratch[touched[i]] = '';
        if (out.length > CHUNK_FLUSH) { chunks.push(out); out = ''; }
      }
    }
    if (out.length > 0) chunks.push(out);
    return chunks;
  }
  let chunks;
  if (rows.length > 64) {
    // Staged speculation: if the column set is still growing fast
    // between rows 16 and 64 (sparse/wide shapes), finish discovery
    // over all rows. Otherwise emit speculatively with the 64-row
    // column set and redo fully only if a new column appears.
    const state = newState();
    discRange(state, 0, 16);
    const cols16 = state.columns.length;
    discRange(state, 16, 64);
    if (state.columns.length - cols16 > 16) {
      discRange(state, 64, rows.length);
      chunks = emitAll(finalize(state));
    } else {
      try {
        chunks = emitAll(finalize(state));
      } catch (e) {
        if (e !== ABORT) throw e;
        const full = newState();
        discRange(full, 0, rows.length);
        chunks = emitAll(finalize(full));
      }
    }
  } else {
    const state = newState();
    discRange(state, 0, rows.length);
    chunks = emitAll(finalize(state));
  }
  const fd = openSync(outPath, 'w');
  for (const chunk of chunks) writeSync(fd, chunk);
  closeSync(fd);
}
function scanMain(text) {
  const len = text.length;
  const root = { kids: Object.create(null), name: '', id: -1 };
  const nodeByName = Object.create(null);
  const columns = [];
  const leafCol = [];
  const leafCell = [];
  const rowStart = [0];
  let decStr = '';
  function decodeEscaped(start) {
    const pieces = [];
    let seg = start;
    let i = start;
    for (;;) {
      const c = text.charCodeAt(i);
      if (c === 34) {
        pieces.push(text.slice(seg, i));
        decStr = pieces.join('');
        return i + 1;
      }
      if (c === 92) {
        if (seg < i) pieces.push(text.slice(seg, i));
        const e = text.charCodeAt(i + 1);
        if (e === 117) {
          let code = 0;
          for (let k = i + 2; k < i + 6; k++) {
            const h = text.charCodeAt(k);
            code = (code << 4) | (h <= 57 ? h - 48 : (h | 32) - 87);
          }
          pieces.push(String.fromCharCode(code));
          i += 6;
        } else {
          pieces.push(e === 110 ? '\n' : e === 114 ? '\r' : e === 116 ? '\t'
            : e === 98 ? '\b' : e === 102 ? '\f' : text[i + 1]);
          i += 2;
        }
        seg = i;
      } else i++;
    }
  }
  const stackNode = new Array(40);
  const stackKids = new Array(40);
  let depth = 0;
  let cur = null;
  let curKids = null;
  let pending = null;
  let pos = 0;
  while (pos < len) {
    const c = text.charCodeAt(pos);
    if (c === 34) { // string
      const start = pos + 1;
      const end = text.indexOf('"', start);
      let raw = text.slice(start, end);
      if (raw.indexOf('\\') !== -1) {
        pos = decodeEscaped(start);
        raw = decStr;
        if (pending === null) {
          let child = curKids[raw];
          if (child === undefined) {
            const name = cur.name === '' ? raw : cur.name + '.' + raw;
            child = nodeByName[name];
            if (child === undefined) {
              child = { kids: Object.create(null), name, id: -1 };
              nodeByName[name] = child;
            }
            curKids[raw] = child;
          }
          pending = child;
        } else {
          if (pending.id === -1) { pending.id = columns.length; columns.push(pending); }
          leafCol.push(pending.id);
          leafCell.push(quoteCell(raw));
          pending = null;
        }
      } else {
        pos = end + 1;
        if (pending === null) {
          let child = curKids[raw];
          if (child === undefined) {
            const name = cur.name === '' ? raw : cur.name + '.' + raw;
            child = nodeByName[name];
            if (child === undefined) {
              child = { kids: Object.create(null), name, id: -1 };
              nodeByName[name] = child;
            }
            curKids[raw] = child;
          }
          pending = child;
        } else {
          if (pending.id === -1) { pending.id = columns.length; columns.push(pending); }
          leafCol.push(pending.id);
          leafCell.push(raw.indexOf(',') === -1 ? raw : '"' + raw + '"');
          pending = null;
        }
      }
    } else if (c === 44 || c === 58) { // comma, colon
      pos++;
    } else if (c <= 32) { // whitespace run
      do { pos++; } while (pos < len && text.charCodeAt(pos) <= 32);
    } else if (c === 123) { // {
      pos++;
      stackNode[depth] = cur;
      stackKids[depth] = curKids;
      depth++;
      if (pending !== null) { cur = pending; pending = null; } else cur = root;
      curKids = cur.kids;
    } else if (c === 125) { // }
      pos++;
      depth--;
      cur = stackNode[depth];
      curKids = stackKids[depth];
      if (cur === null) rowStart.push(leafCell.length);
    } else if (c === 91) { // [
      if (pending === null) { pos++; continue; }
      const start = pos;
      // Flat fast path: first ']' closes it and the interior holds no
      // nested bracket, brace, string or whitespace.
      const close = text.indexOf(']', start + 1);
      let arrText = text.slice(start, close + 1);
      if (ARRAY_COMPLEX.test(arrText)) {
        // General scan: string jumps, bracket depth, strip whitespace
        // outside strings.
        let d = 0;
        let seg = start;
        let pieces = null;
        let i = pos;
        for (;;) {
          const ch = text.charCodeAt(i);
          if (ch === 34) {
            // Jump over the string, honouring escaped quotes (odd run
            // of backslashes before a quote means it is escaped).
            let end = text.indexOf('"', i + 1);
            while (text.charCodeAt(end - 1) === 92) {
              let bs = 0;
              let j = end - 1;
              while (text.charCodeAt(j) === 92) { bs++; j--; }
              if ((bs & 1) === 0) break;
              end = text.indexOf('"', end + 1);
            }
            i = end + 1;
            continue;
          }
          if (ch === 91 || ch === 123) d++;
          else if (ch === 93 || ch === 125) {
            d--;
            if (d === 0) { i++; break; }
          } else if (ch <= 32) {
            if (pieces === null) pieces = [];
            if (seg < i) pieces.push(text.slice(seg, i));
            seg = i + 1;
          }
          i++;
        }
        if (pieces === null) arrText = text.slice(start, i);
        else { if (seg < i) pieces.push(text.slice(seg, i)); arrText = pieces.join(''); }
        pos = i;
      } else {
        pos = close + 1;
      }
      if (pending.id === -1) { pending.id = columns.length; columns.push(pending); }
      leafCol.push(pending.id);
      leafCell.push(arrText.indexOf('"') !== -1
        ? '"' + arrText.replaceAll('"', '""') + '"'
        : arrText.indexOf(',') !== -1 ? '"' + arrText + '"' : arrText);
      pending = null;
    } else if (c === 45 || (c >= 48 && c <= 57)) { // number
      const start = pos;
      if (c === 45) pos++;
      while (pos < len) {
        const d = text.charCodeAt(pos);
        if (d >= 48 && d <= 57) pos++; else break;
      }
      if (text.charCodeAt(pos) === 46) {
        pos++;
        while (pos < len) {
          const d = text.charCodeAt(pos);
          if (d >= 48 && d <= 57) pos++; else break;
        }
      }
      const e = text.charCodeAt(pos);
      if (e === 101 || e === 69) {
        pos++;
        const s = text.charCodeAt(pos);
        if (s === 43 || s === 45) pos++;
        while (pos < len) {
          const d = text.charCodeAt(pos);
          if (d >= 48 && d <= 57) pos++; else break;
        }
      }
      const tok = text.slice(start, pos);
      if (pending.id === -1) { pending.id = columns.length; columns.push(pending); }
      leafCol.push(pending.id);
      leafCell.push(tok === '-0' ? '0' : tok);
      pending = null;
    } else if (c === 116) { // true
      pos += 4;
      if (pending.id === -1) { pending.id = columns.length; columns.push(pending); }
      leafCol.push(pending.id); leafCell.push(true); pending = null;
    } else if (c === 102) { // false
      pos += 5;
      if (pending.id === -1) { pending.id = columns.length; columns.push(pending); }
      leafCol.push(pending.id); leafCell.push(false); pending = null;
    } else if (c === 110) { // null
      pos += 4;
      if (pending.id === -1) { pending.id = columns.length; columns.push(pending); }
      leafCol.push(pending.id); leafCell.push(''); pending = null;
    } else {
      pos++; // top-level ]
    }
  }
  const nRows = rowStart.length - 1;
  const names = columns.map((col) => col.name).sort();
  const nCols = names.length;
  const posOfId = new Int32Array(nCols);
  for (let i = 0; i < nCols; i++) posOfId[nodeByName[names[i]].id] = i;
  const fd = openSync(outPath, 'w');
  let out = names.map(quoteCell).join(',') + '\n';
  const commas = ','.repeat(nCols);
  const emptyLine = (nCols > 1 ? commas.slice(0, nCols - 1) : '') + '\n';
  const scratch = new Array(nCols);
  for (let r = 0; r < nRows; r++) {
    const start = rowStart[r];
    const end = rowStart[r + 1];
    const count = end - start;
    if (count === 0) {
      out += emptyLine;
    } else if (count * 4 < nCols) {
      for (let i = start; i < end; i++) leafCol[i] = posOfId[leafCol[i]];
      for (let i = start + 1; i < end; i++) {
        const p = leafCol[i]; const cell = leafCell[i];
        let j = i - 1;
        while (j >= start && leafCol[j] > p) { leafCol[j + 1] = leafCol[j]; leafCell[j + 1] = leafCell[j]; j--; }
        leafCol[j + 1] = p; leafCell[j + 1] = cell;
      }
      let prev = -1;
      for (let i = start; i < end; i++) {
        const p = leafCol[i];
        const run = prev === -1 ? p : p - prev;
        if (run > 0) out += commas.slice(0, run);
        out += leafCell[i];
        prev = p;
      }
      if (prev < nCols - 1) out += commas.slice(0, nCols - 1 - prev);
      out += '\n';
    } else {
      scratch.fill('');
      for (let i = start; i < end; i++) scratch[posOfId[leafCol[i]]] = leafCell[i];
      out += scratch.join(',');
      out += '\n';
    }
    if (out.length > CHUNK_FLUSH) { writeSync(fd, out); out = ''; }
  }
  if (out.length > 0) writeSync(fd, out);
  closeSync(fd);
}
const text = readFileSync(inPath).toString('utf8');
if (useScanner(text)) scanMain(text);
else parseMain(text);
