'use strict';

/**
 * The JSON commit records the snapshot revision from the bytes it published
 * instead of reading and re-hashing both files again. These two cases pin the
 * halves of that claim: the recorded revision must be the revision on disk, and
 * skipping the re-read must not weaken external-write detection.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const crypto = require('node:crypto');

const Graph = require('../graph');
const { revision, snapshotHashes } = require('../lib/graph-json-snapshot');
const { commitJsonTransaction, journalDelta, recoverJsonTransaction, redoPathFor } = require('../lib/graph-json-transaction');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const emptyJournal = () => ({ operations: {}, receipts: {}, receiptsById: {}, chainTips: {}, seals: {} });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huqan-json-commit-revision-'));

after(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
});

let seq = 0;
function makeGraph(name) {
  seq += 1;
  const memoryPath = path.join(root, `${name}-${seq}.json`);
  return {
    graph: new Graph({ memoryPath, useSQLite: false, noLoad: true }),
    memoryPath,
  };
}

function diskRevision(graph) {
  return revision(fs.readFileSync(graph.memoryPath), fs.readFileSync(graph._embeddingPath));
}

test('the revision a commit records is the revision on disk', () => {
  const { graph } = makeGraph('recorded-revision');
  graph.runMutationOnce('op-recorded-revision', () => {
    graph.addNode('kedi', 'Kedi');
    return { ok: true };
  });

  assert.equal(graph._jsonSnapshotRevision, diskRevision(graph));
});

test('an external write after a commit is still detected as a conflict', () => {
  const { graph, memoryPath } = makeGraph('external-write');
  graph.runMutationOnce('op-external-write', () => {
    graph.addNode('kopek', 'Kopek');
    return { ok: true };
  });

  const tampered = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
  tampered.nodes.extra = { id: 'extra', label: 'Extra', workspaceId: 'default' };
  fs.writeFileSync(memoryPath, JSON.stringify(tampered));

  assert.throws(() => graph.save(), error => error.code === 'GRAPH_JSON_WRITE_CONFLICT');
});

test('the snapshot hashes are the hashes of the files on disk', () => {
  const { graph, memoryPath } = makeGraph('snapshot-hashes');
  graph.runMutationOnce('op-snapshot-hashes', () => {
    graph.addNode('kus', 'Kus');
    return { ok: true };
  });

  assert.deepEqual(snapshotHashes(graph), {
    memory: sha256(fs.readFileSync(memoryPath)),
    embeddings: sha256(fs.readFileSync(graph._embeddingPath)),
  });
});

test('the recorded state hash is the revision of the bytes a commit published', () => {
  const { graph, memoryPath } = makeGraph('recorded-state-hash');
  graph.runMutationOnce('op-recorded-state-hash', () => {
    graph.addNode('fare', 'Fare');
    return { ok: true };
  });

  assert.equal(graph._jsonSnapshotStateHash, graph._jsonSnapshotRevision,
    'a commit must record the state it published without re-serializing it (#4655)');
  assert.equal(graph._jsonSnapshotStateHash, JSON.stringify([
    sha256(fs.readFileSync(memoryPath)),
    sha256(fs.readFileSync(graph._embeddingPath)),
  ]));
});

test('an unpublished in-memory change still blocks a reload over an external write', () => {
  const { graph, memoryPath } = makeGraph('dirty-in-memory');
  graph.runMutationOnce('op-clean', () => {
    graph.addNode('temiz', 'Temiz');
    return { ok: true };
  });

  // The process changes memory without committing. When another writer then
  // replaces the file, reloading would discard that change, so the mutation
  // must fail closed instead of silently reloading.
  graph.addNode('kirli', 'Kirli');
  const external = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
  external.nodes.external = { id: 'external', label: 'External', workspaceId: 'default' };
  fs.writeFileSync(memoryPath, JSON.stringify(external));

  assert.throws(
    () => graph.runMutationOnce('op-dirty', () => ({ ok: true })),
    error => error.code === 'GRAPH_JSON_WRITE_CONFLICT',
  );
});

test('an embedding-only in-memory change still blocks a reload over an external write', () => {
  const { graph, memoryPath } = makeGraph('dirty-embedding');
  graph.runMutationOnce('op-embedding-clean', () => {
    graph.addNode('vektor', 'Vektor');
    graph.assignEmbedding('vektor', [1]);
    return { ok: true };
  });

  graph.assignEmbedding('vektor', [2]);
  const external = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
  external.nodes.external = { id: 'external', label: 'External', workspaceId: 'default' };
  fs.writeFileSync(memoryPath, JSON.stringify(external));

  assert.throws(
    () => graph.runMutationOnce('op-embedding-dirty', () => ({ ok: true })),
    error => error.code === 'GRAPH_JSON_WRITE_CONFLICT',
  );
});

test('a supplied before-image hash cannot skip the disk check', () => {
  const { graph } = makeGraph('supplied-hash-mismatch');
  graph.runMutationOnce('op-supplied-hash', () => {
    graph.addNode('balik', 'Balik');
    return { ok: true };
  });
  const redoPath = redoPathFor(graph.jsonJournalPath());
  // A different after-image, so publish() has something to write and cannot
  // return early on "already published".
  graph.addNode('yeni', 'Yeni');

  // A caller that hands over a hash the disk does not have must not be able to
  // overwrite the file: publish() re-reads and refuses. The supplied hash only
  // saves a read, it never replaces the check (#4636).
  assert.throws(
    () => commitJsonTransaction(graph, 'op-stale-hash', emptyJournal(), null,
      { memory: 'f'.repeat(64), embeddings: 'f'.repeat(64) }),
    error => error.code === 'GRAPH_JSON_RECOVERY_CONFLICT',
  );
  // The refused commit leaves its redo record behind; drop it so the recovery
  // path of the next case starts from a clean store.
  fs.rmSync(redoPath, { force: true });
});

test('the redo record keeps the real before-images when hashes are supplied', () => {
  const { graph, memoryPath } = makeGraph('supplied-hash-match');
  graph.runMutationOnce('op-real-before', () => {
    graph.addNode('at', 'At');
    return { ok: true };
  });
  const before = snapshotHashes(graph);
  const redoPath = redoPathFor(graph.jsonJournalPath());

  assert.throws(
    () => commitJsonTransaction(graph, 'op-real-before-next', emptyJournal(), point => {
      if (point === 'after-prepared') throw new Error('stop-before-publish');
    }, before),
    /stop-before-publish/u,
  );
  const record = JSON.parse(fs.readFileSync(redoPath, 'utf8'));
  assert.equal(record.files.memory.beforeHash, sha256(fs.readFileSync(memoryPath)));
  assert.equal(record.files.embeddings.beforeHash, sha256(fs.readFileSync(graph._embeddingPath)));
  fs.rmSync(redoPath, { force: true });
});

test('a completed operation is replayed instead of being applied twice', () => {
  const { graph } = makeGraph('replay-completed');
  let runs = 0;
  const mutate = () => { runs += 1; graph.addNode('tek', 'Tek'); return { ok: true }; };

  graph.runMutationOnce('op-replay', mutate);
  const outcome = graph.runMutationOnce('op-replay', mutate);

  assert.equal(outcome.replayed, true);
  assert.deepEqual(outcome.result, { ok: true });
  assert.equal(runs, 1, 'the callback must not run a second time');
});

test('a failure after the journal lands is reported as committed, not re-applied', () => {
  const { graph } = makeGraph('after-journal-publish');
  let runs = 0;
  const mutate = () => { runs += 1; graph.addNode('iki', 'Iki'); return { ok: true }; };
  graph._jsonTransactionFault = point => {
    if (point === 'after-journal-publish') throw new Error('crash-after-journal');
  };

  // The journal is already published when the fault fires, so the operation did
  // commit: the caller must get its result, not an error that invites a retry
  // which would apply it a second time.
  const first = graph.runMutationOnce('op-after-journal', mutate);
  const retry = graph.runMutationOnce('op-after-journal', mutate);

  assert.deepEqual({ replayed: first.replayed, result: first.result }, { replayed: true, result: { ok: true } });
  assert.equal(retry.replayed, true);
  assert.equal(runs, 1, 'the committed operation must not be re-applied on retry');
  assert.equal(graph._nodes.iki?.id, 'iki');
});

test('a stale before-image hash is refused and leaves no record that blocks the store', () => {
  const { graph } = makeGraph('stale-before-image');
  graph.runMutationOnce('op-seed', () => { graph.addNode('a', 'A'); return { ok: true }; });
  graph._jsonSnapshotHashes = { ...graph._jsonSnapshotHashes, memory: 'a'.repeat(64) };

  assert.throws(
    () => graph.runMutationOnce('op-stale', () => { graph.addNode('b', 'B'); return { ok: true }; }),
    error => error.code === 'GRAPH_JSON_RECOVERY_CONFLICT',
  );
  assert.equal(fs.existsSync(redoPathFor(graph.jsonJournalPath())), false,
    'a commit that published nothing must not leave its recovery record behind');

  const next = graph.runMutationOnce('op-next', () => { graph.addNode('c', 'C'); return { ok: true }; });
  assert.equal(next.persisted, true);
});

test('a commit stages its after-images and leaves no staged copy behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huqan-json-staged-'));
  const graph = new Graph({ memoryPath: path.join(dir, 'memory.json'), useSQLite: false, noLoad: true });
  graph.runMutationOnce('op-staged', () => { graph.addNode('kus', 'Kus'); return { ok: true }; });

  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.staged')), [],
    'the after-images are renamed into place, not copied');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recovery refuses a redo whose staged after-image is gone, and keeps the record', () => {
  const { graph, memoryPath } = makeGraph('staged-missing');
  graph.runMutationOnce('op-seed', () => { graph.addNode('a', 'A'); return { ok: true }; });
  const before = fs.readFileSync(memoryPath);
  graph._jsonTransactionFault = (point) => { if (point === 'after-prepared') throw new Error('process died'); };
  assert.throws(() => graph.runMutationOnce('op-dies', () => { graph.addNode('b', 'B'); return { ok: true }; }), /process died/);
  const redoPath = redoPathFor(graph.jsonJournalPath());
  fs.rmSync(`${memoryPath}.staged`);

  assert.throws(() => recoverJsonTransaction(graph), error => error.code === 'GRAPH_JSON_RECOVERY_CONFLICT');
  assert.deepEqual(fs.readFileSync(memoryPath), before, 'nothing may be published from a missing after-image');
  assert.equal(fs.existsSync(redoPath), true, 'the record stays as evidence for the operator');
});

test('a version 1 record that carries its after-images still recovers', () => {
  const { graph, memoryPath } = makeGraph('v1-redo');
  graph.runMutationOnce('op-seed', () => { graph.addNode('a', 'A'); return { ok: true }; });
  graph._jsonTransactionFault = (point) => { if (point === 'after-prepared') throw new Error('process died'); };
  assert.throws(() => graph.runMutationOnce('op-dies', () => { graph.addNode('b', 'B'); return { ok: true }; }), /process died/);

  const redoPath = redoPathFor(graph.jsonJournalPath());
  const redo = JSON.parse(fs.readFileSync(redoPath, 'utf8'));
  redo.version = 1;
  delete redo.journal;
  for (const entry of Object.values(redo.files)) {
    const bytes = fs.readFileSync(entry.staged);
    entry.after = bytes.toString('base64');
    delete entry.staged;
  }
  // A v1 record always named the journal as a third transaction file; a v3
  // record appends the journal instead (#4661), so synthesize the file entry an
  // older writer would have produced.
  if (!fs.existsSync(graph.jsonJournalPath())) {
    fs.writeFileSync(graph.jsonJournalPath(),
      JSON.stringify({ operations: {}, receipts: {}, chainTips: {}, receiptsById: {}, seals: {} }));
  }
  const journalBytes = fs.readFileSync(graph.jsonJournalPath());
  redo.files.journal = {
    path: graph.jsonJournalPath(),
    beforeHash: sha256(journalBytes),
    afterHash: sha256(journalBytes),
    after: journalBytes.toString('base64'),
  };
  fs.writeFileSync(redoPath, JSON.stringify(redo));
  fs.rmSync(`${memoryPath}.staged`);

  assert.equal(recoverJsonTransaction(graph), true);
  const reloaded = new Graph({ memoryPath, useSQLite: false });
  reloaded.load();
  assert.equal(reloaded.getNode('b').id, 'b');
  reloaded.close();
});

test('a record cannot point its staged after-image at a file of its choosing', () => {
  const { graph, memoryPath } = makeGraph('staged-outside');
  graph.runMutationOnce('op-seed', () => { graph.addNode('a', 'A'); return { ok: true }; });
  graph._jsonTransactionFault = (point) => { if (point === 'after-prepared') throw new Error('process died'); };
  assert.throws(() => graph.runMutationOnce('op-dies', () => { graph.addNode('b', 'B'); return { ok: true }; }), /process died/);

  const redoPath = redoPathFor(graph.jsonJournalPath());
  const outside = path.join(path.dirname(memoryPath), 'outside.json');
  const redo = JSON.parse(fs.readFileSync(redoPath, 'utf8'));
  redo.files.memory.staged = outside;
  fs.writeFileSync(redoPath, JSON.stringify(redo));

  assert.throws(() => recoverJsonTransaction(graph), error => error.code === 'GRAPH_JSON_RECOVERY_CONFLICT');
  assert.equal(fs.existsSync(outside), false);
  assert.equal(fs.existsSync(redoPath), true, 'the record stays as evidence');
});

test('a staging failure drops the after-images it had already written', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huqan-json-stage-fail-'));
  const graph = new Graph({ memoryPath: path.join(dir, 'memory.json'), useSQLite: false, noLoad: true });
  // The embeddings staging rename cannot land on a directory, which fails the
  // second staged write after the memory after-image is already on disk.
  fs.mkdirSync(`${graph._embeddingPath}.staged`, { recursive: true });

  assert.throws(() => graph.runMutationOnce('op-stage-fails', () => { graph.addNode('a', 'A'); return { ok: true }; }));

  assert.equal(fs.existsSync(`${graph.memoryPath}.staged`), false, 'the first staged copy must not outlive the failed commit');
  assert.equal(fs.existsSync(redoPathFor(graph.jsonJournalPath())), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a redo record written by an older version still recovers', () => {
  const { graph, memoryPath } = makeGraph('legacy-redo');
  graph.runMutationOnce('op-legacy-before', () => { graph.addNode('eski', 'Eski'); return { ok: true }; });
  const targets = { memory: memoryPath, embeddings: graph._embeddingPath, journal: graph.jsonJournalPath() };
  const after = {
    memory: Buffer.from(JSON.stringify({ nodes: { legacy: { id: 'legacy', label: 'Legacy', workspaceId: 'default' } }, edges: {}, embeddings: {} })),
    embeddings: Buffer.from('{}'),
    journal: Buffer.from(JSON.stringify(emptyJournal())),
  };
  const files = {};
  for (const name of Object.keys(targets)) {
    const staged = `${targets[name]}.staged`;
    fs.writeFileSync(staged, after[name]);
    files[name] = { path: targets[name], beforeHash: sha256(fs.readFileSync(targets[name])), afterHash: sha256(after[name]), staged };
  }
  const redoPath = redoPathFor(targets.journal);
  fs.writeFileSync(redoPath, JSON.stringify({ version: 2, operationId: 'op-legacy-redo',
    createdAt: new Date().toISOString(), files }));

  assert.equal(recoverJsonTransaction(graph), true);
  assert.deepEqual(fs.readFileSync(memoryPath), after.memory, 'the older record publishes its journal file');
  assert.equal(fs.existsSync(redoPath), false, 'a completed recovery removes its record');
});

test('a redo record that does not describe this store is refused', () => {
  const { graph, memoryPath } = makeGraph('redo-refused');
  const embeddings = graph._embeddingPath, journalPath = graph.jsonJournalPath();
  const redoPath = redoPathFor(journalPath);
  const entry = file => ({ path: file, beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64), staged: `${file}.staged` });
  const write = record => fs.writeFileSync(redoPath, JSON.stringify({
    createdAt: new Date().toISOString(), operationId: 'op-refused', ...record }));
  const current = { version: 3, files: { memory: entry(memoryPath), embeddings: entry(embeddings) } };

  write({ ...current, journal: { operationId: '' } });
  assert.throws(() => recoverJsonTransaction(graph), /journal entry is invalid/u);
  write({ ...current, journal: { operationId: 'op-refused', entry: {} }, extra: true });
  assert.throws(() => recoverJsonTransaction(graph), /unknown or missing fields/u);
  write({ version: 2, files: { memory: entry(memoryPath) } });
  assert.throws(() => recoverJsonTransaction(graph), /unknown or missing fields/u);
  write({ version: 2, files: { memory: { ...entry(memoryPath), staged: `${memoryPath}.elsewhere` },
    embeddings: entry(embeddings), journal: entry(journalPath) } });
  assert.throws(() => recoverJsonTransaction(graph), /staged after-image path does not match/u);
  fs.rmSync(redoPath, { force: true });
});

test('a journal delta keeps an operation named __proto__', () => {
  const operations = JSON.parse('{"__proto__":{"status":"completed"}}');
  const delta = journalDelta(emptyJournal(), { ...emptyJournal(), operations });
  const serialized = JSON.parse(JSON.stringify(delta));
  assert.deepEqual(serialized.operations['__proto__'], { status: 'completed' },
    'a prototype-named operation must serialize, not vanish');
});
