[![make.fun · u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/Hachiko66/json-flatten-blitz/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/Hachiko66/json-flatten-blitz/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

# Fastest Nested JSON Flattener to Dotted CSV

Entry for the make.fun speed bounty
`u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce`:
flatten a JSON array of nested objects into a CSV table whose columns
are the dotted field paths, sorted in JavaScript's default string
order, with arrays kept as compact JSON text and fields quoted only
when they contain a comma, a double quote, LF or CR.

`main.ts` is a one-line import of `main.mjs`, where the program lives
(Node's TypeScript type stripping charges a fixed startup cost for a
`.ts` entry, so the stripped file is kept tiny). The program reads the
only file in `/input` and writes the matching `.out` file in
`/output`; explicit input/output path arguments are accepted for
local runs.

Approach: `JSON.parse` for decoding, then a single flattening walk
that follows a trie of key paths. Each trie node caches its full
dotted column name (built once ever, not once per row) and doubles as
the column record, so leaves need no column-set insertion after their
first sighting. Nodes are registered by dotted name, so a dotted key
and the same nested path share one column. Leaves are stored in flat
arrays rather than per-row maps, cells are CSV-quoted at flatten time,
array cells are stringified in one deferred pass, and rows are
emitted densely (reused array + join) or sparsely (sorted cells +
comma runs) depending on how much of the table they fill.

## License

MIT — see `LICENSE`.
