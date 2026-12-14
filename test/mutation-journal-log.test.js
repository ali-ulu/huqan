'use strict';

/**
 * #4661: the JSON journal is a base file plus an append-only log. These tests
 * pin the two properties the change exists for -- a commit writes only its own
 * record, and reading/folding the log stays correct across crashes and
 * compaction -- plus the recovery path that appends the entry exactly once.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Graph = require('../graph');
const { journalLogPath, readMutationJournal } = require('../lib/mutation-journal');
const {
  appendJournalEntry,
  compactMutationJournal,
  maybeCompactMutationJournal,
} = require('../lib/mutation-journal-log');
const { recoverJsonTransaction, redoPathFor } = require('../lib/graph-json-transaction');

function tmpDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `huqan-journal-log-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGraph(dir) {
  return new Graph({ noLoad: true, useSQLite: false, memoryPath: path.join(dir, 'memory.json') });
}

const committedAt = '2026-01-01T00:00:00.000Z';
const entry = id => ({
  operations: { [id]: { status: 'completed', result: { id }, receiptId: null, committedAt } },
});

const json = value => JSON.parse(JSON.stringify(value));
const logLines = journalPath => fs.readFileSync(journalLogPath(journalPath), 'utf8').trim().split('\n');

test('a commit appends one record instead of rewriting the journal', t => {
  const graph = makeGraph(tmpDir(t, 'append'));
  graph.runMutationOnce('op-1', () => ({ ok: true }));
  const journalPath = graph.jsonJournalPath();
  const baseBytes = fs.readFileSync(journalPath);

  for (let index = 2; index <= 60; index += 1) graph.runMutationOnce(`op-${index}`, () => ({ ok: true }));

  assert.deepEqual(fs.readFileSync(journalPath), baseBytes, 'the base file is not rewritten by commits');
  assert.equal(logLines(journalPath).length, 60, 'every commit adds exactly one log record');
  assert.equal(readMutationJournal(journalPath).operations['op-60'].status, 'completed');
});

test('each commit writes the same number of bytes whatever the history', t => {
  const graph = makeGraph(tmpDir(t, 'constant'));
  const journalPath = graph.jsonJournalPath();
  const sizes = [];
  for (let index = 1; index <= 20; index += 1) {
    graph.runMutationOnce(`op-${String(index).padStart(2, '0')}`, () => ({ ok: true }));
    sizes.push(fs.statSync(journalLogPath(journalPath)).size);
  }
  const deltas = sizes.map((size, index) => (index === 0 ? size : size - sizes[index - 1]));
  assert.equal(new Set(deltas).size, 1, 'identical results append identical bytes, so the cost does not grow');
});

test('a torn log tail is dropped and the next append repairs it', t => {
  const dir = tmpDir(t, 'torn');
  const journalPath = path.join(dir, 'memory.mutations.json');
  appendJournalEntry(journalPath, 'op-1', entry('op-1'));
  const logPath = journalLogPath(journalPath);
  fs.appendFileSync(logPath, '{"t":"entry","op":"op-2","entry":{"operations":{"op-2":{"stat');

  assert.deepEqual(Object.keys(readMutationJournal(journalPath).operations), ['op-1'],
    'an unterminated record is not trusted');

  appendJournalEntry(journalPath, 'op-2', entry('op-2'));
  assert.deepEqual(Object.keys(readMutationJournal(journalPath).operations).sort(), ['op-1', 'op-2']);
  for (const line of logLines(journalPath)) JSON.parse(line);
  assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /"stat\n/, 'the partial record is truncated, not buried');
});

test('a malformed record before the tail fails closed', t => {
  const dir = tmpDir(t, 'corrupt');
  const journalPath = path.join(dir, 'memory.mutations.json');
  fs.writeFileSync(journalPath, JSON.stringify({ operations: {} }));
  fs.writeFileSync(journalLogPath(journalPath),
    `${JSON.stringify({ t: 'entry', op: 'a', entry: {} })}\nnot-json\n${JSON.stringify({ t: 'entry', op: 'b', entry: {} })}\n`);

  assert.throws(() => readMutationJournal(journalPath), error => error.code === 'MUTATION_JOURNAL_CORRUPT');
});

test('a journal made only of a log still reads', t => {
  const dir = tmpDir(t, 'log-only');
  const journalPath = path.join(dir, 'memory.mutations.json');
  appendJournalEntry(journalPath, 'op-1', entry('op-1'));
  fs.rmSync(journalPath);
  assert.equal(readMutationJournal(journalPath).operations['op-1'].status, 'completed');
});

test('compaction folds the log into the base and retires it', t => {
  const graph = makeGraph(tmpDir(t, 'compact'));
  for (const id of ['op-1', 'op-2', 'op-3']) graph.runMutationOnce(id, () => ({ ok: true }));
  const journalPath = graph.jsonJournalPath();
  const folded = json(readMutationJournal(journalPath));
  assert.equal(fs.existsSync(journalLogPath(journalPath)), true);

  compactMutationJournal(journalPath);

  assert.equal(fs.existsSync(journalLogPath(journalPath)), false, 'the log is gone');
  assert.deepEqual(json(JSON.parse(fs.readFileSync(journalPath, 'utf8'))), folded,
    'the base now carries exactly the folded journal');
  assert.deepEqual(json(readMutationJournal(journalPath)), folded);
});

test('re-folding the same log over a compacted base is idempotent', t => {
  const graph = makeGraph(tmpDir(t, 'idempotent'));
  for (const id of ['op-1', 'op-2']) graph.runMutationOnce(id, () => ({ ok: true }));
  const journalPath = graph.jsonJournalPath();
  const before = readMutationJournal(journalPath);
  const folded = json(before);

  // A crash after the base write but before the log is retired leaves both.
  compactMutationJournal(journalPath);
  for (const id of ['op-1', 'op-2']) {
    appendJournalEntry(journalPath, id, { operations: { [id]: before.operations[id] } });
  }

  assert.deepEqual(json(readMutationJournal(journalPath)), folded);
});

test('compaction runs only when the log outgrows its bound', t => {
  const graph = makeGraph(tmpDir(t, 'threshold'));
  graph.runMutationOnce('op-1', () => ({ ok: true }));
  const journalPath = graph.jsonJournalPath();

  assert.equal(maybeCompactMutationJournal(journalPath, { maxBytes: 1024 * 1024 }), false);
  assert.equal(fs.existsSync(journalLogPath(journalPath)), true);
  assert.equal(maybeCompactMutationJournal(journalPath, { maxBytes: 0 }), true);
  assert.equal(fs.existsSync(journalLogPath(journalPath)), false);
});

test('recovery appends a crashed commit entry once, not twice', t => {
  const graph = makeGraph(tmpDir(t, 'recovery'));
  graph.runMutationOnce('op-seed', () => ({ ok: true }));
  const journalPath = graph.jsonJournalPath();

  graph._jsonTransactionFault = point => { if (point === 'after-journal-publish') throw new Error('process died'); };
  // The entry landed before the fault, so the caller sees a replay rather than
  // a second execution; the record stays for recovery to finish.
  assert.equal(graph.runMutationOnce('op-die', () => ({ ok: true })).replayed, true);
  graph._jsonTransactionFault = null;
  assert.equal(fs.existsSync(redoPathFor(journalPath)), true, 'the record survives for recovery');
  assert.equal(readMutationJournal(journalPath).operations['op-die'].status, 'completed');

  assert.equal(recoverJsonTransaction(graph), true);
  const records = logLines(journalPath).filter(line => line.includes('"op":"op-die"'));
  assert.equal(records.length, 1, 'the entry is appended exactly once');
  assert.equal(fs.existsSync(redoPathFor(journalPath)), false);
});

test('the in-session cache notices a log another writer appended to', t => {
  const graph = makeGraph(tmpDir(t, 'external'));
  graph.runMutationOnce('op-a', () => ({ ok: true }));
  assert.equal(graph.readJsonJournal().operations['op-b'], undefined);

  appendJournalEntry(graph.jsonJournalPath(), 'op-b', entry('op-b'));

  assert.equal(graph.readJsonJournal().operations['op-b'].status, 'completed');
});

test('a log line that cannot be trusted fails the read closed', t => {
  const journalPath = path.join(tmpDir(t, 'corrupt'), 'memory.mutations.json');
  fs.writeFileSync(journalPath, JSON.stringify({ operations: {}, receipts: {}, chainTips: {}, receiptsById: {}, seals: {} }));
  const logPath = journalLogPath(journalPath);
  const cases = [
    ['{"t":"entry","op":"op-1","entry":{}}\nnot json\n', /not valid JSON/u],
    ['{"t":"entry","op":"op-1","entry":{}}\n{"t":"other","op":"op-2"}\n', /not a commit entry/u],
    ['{"t":"entry","op":"op-1","entry":{"operations":5}}\n', /operations is not an object/u],
  ];
  for (const [text, expected] of cases) {
    fs.writeFileSync(logPath, text);
    assert.throws(() => readMutationJournal(journalPath), expected);
  }
  fs.rmSync(logPath);
  fs.mkdirSync(logPath);
  assert.throws(() => readMutationJournal(journalPath), /journal log could not be read/u);
});

test('a short write is completed instead of truncating the record', t => {
  const dir = tmpDir(t, 'short-write');
  const journalPath = path.join(dir, 'memory.mutations.json');
  const partial = { ...fs, writeSync: (fd, buffer, offset, length, position) => fs.writeSync(fd, buffer, offset, Math.min(length, 5), position) };
  appendJournalEntry(journalPath, 'op-short', entry('op-short'), partial);
  const journal = readMutationJournal(journalPath);
  assert.equal(journal.operations['op-short'].status, 'completed', 'the record must land whole');
});

test('the log is created as private as the base journal', { skip: process.platform === 'win32' }, t => {
  const journalPath = path.join(tmpDir(t, 'log-mode'), 'memory.mutations.json');
  appendJournalEntry(journalPath, 'op-mode', entry('op-mode'));
  assert.equal(fs.statSync(journalLogPath(journalPath)).mode & 0o777, 0o600);
});

test('a corrupt base record is not masked by the log that replaces it', t => {
  const journalPath = path.join(tmpDir(t, 'masked-base'), 'memory.mutations.json');
  fs.writeFileSync(journalPath, JSON.stringify({ operations: { bad: null }, receipts: {}, chainTips: {}, receiptsById: {}, seals: {} }));
  fs.writeFileSync(journalLogPath(journalPath), '{"t":"entry","op":"bad","entry":{"operations":{"bad":{"status":"completed"}}}}\n');
  assert.throws(() => readMutationJournal(journalPath), /operation bad is not an object/u);
});

test('compaction retires the log without leaving a marker behind', t => {
  const journalPath = path.join(tmpDir(t, 'compact-marker'), 'memory.mutations.json');
  appendJournalEntry(journalPath, 'op-compact', entry('op-compact'));
  compactMutationJournal(journalPath);
  assert.equal(fs.existsSync(journalLogPath(journalPath)), false);
  assert.equal(fs.existsSync(`${journalPath}.log.done`), false);
});

test('a corrupt log record is not repaired by the record that overwrites it', t => {
  const journalPath = path.join(tmpDir(t, 'masked-record'), 'memory.mutations.json');
  fs.writeFileSync(journalPath, JSON.stringify({ operations: {}, receipts: {}, chainTips: {}, receiptsById: {}, seals: {} }));
  fs.writeFileSync(journalLogPath(journalPath), [
    '{"t":"entry","op":"bad","entry":{"operations":{"bad":null}}}',
    '{"t":"entry","op":"bad","entry":{"operations":{"bad":{"status":"completed"}}}}',
    '',
  ].join('\n'));
  assert.throws(() => readMutationJournal(journalPath), /operation bad is not an object/u);
});
