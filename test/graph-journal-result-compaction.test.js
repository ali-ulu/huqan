'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Graph = require('../graph');
const { readMutationJournal } = require('../lib/mutation-journal');
const { compactMutationJournal } = require('../lib/mutation-journal-log');
const { buildCanonicalReceiptPayload } = require('../lib/receipt/canonical-receipt');
const { appendReceiptToChain } = require('../lib/receipt/receipt-chain');

// #4700: a learn envelope carries the same admission object in data.admission
// and meta.admission, so every journal record stored ~2 KB of duplicate. The
// journal now stores one copy plus a marker and restores the second on read.
// These tests pin both halves: the bytes on disk and the envelope callers see.

function tempGraph() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huqan-journal-compaction-'));
  const graph = new Graph({ memoryPath: path.join(root, 'memory.json'), useSQLite: false, noLoad: true });
  return { graph, root };
}

function admissionFixture(tag) {
  return {
    outcome: 'review',
    reason: 'canonical_mutation_requires_approved_approval',
    workspaceId: 'default',
    approvalStatus: 'pending',
    receipt: {
      receiptId: `receipt-${tag}`,
      workspaceId: 'default',
      createdAt: '2026-01-01T00:00:00.000Z',
      metadata: {
        justification: {
          riskScore: 0,
          blastRadius: { version: 'huqan-blast-radius-v1', score: 49, level: 'medium', detail: 'x'.repeat(800) },
        },
      },
    },
  };
}

function envelope(admission, metaAdmission = admission) {
  return {
    ok: true,
    type: 'learn',
    data: { learned: 0, skipped: 1, admission },
    meta: { contractVersion: '1.0.0', backend: 'json', admission: metaAdmission },
  };
}

function logRecord(journalPath) {
  return JSON.parse(fs.readFileSync(`${journalPath}.log`, 'utf8').trim());
}

test('a duplicated admission is stored once and expanded on read', () => {
  const { graph, root } = tempGraph();
  try {
    const result = envelope(admissionFixture('one'));
    graph.runMutationOnce('op-dup', () => JSON.parse(JSON.stringify(result)));

    const record = logRecord(graph.jsonJournalPath()).entry.operations['op-dup'];
    const stored = record.result;
    assert.equal(record.$journalSharedAdmission, true, 'the record carries the shared-admission marker');
    assert.equal(Object.hasOwn(stored.meta, 'admission'), false, 'the second copy is not stored');

    const naive = { ...stored, meta: { ...stored.meta, admission: stored.data.admission } };
    const storedBytes = Buffer.byteLength(JSON.stringify(stored));
    const naiveBytes = Buffer.byteLength(JSON.stringify(naive));
    assert.ok(storedBytes < naiveBytes - 800,
      `stored ${storedBytes} bytes vs ${naiveBytes} for the duplicated form`);

    const readRecord = readMutationJournal(graph.jsonJournalPath()).operations['op-dup'];
    const read = readRecord.result;
    assert.equal(readRecord.$journalSharedAdmission, undefined, 'the marker does not leak to readers');
    assert.deepEqual(read.meta.admission, read.data.admission);
    assert.deepEqual(read.meta.admission, result.data.admission);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('replay and committed-result reads return the envelope the mutation produced', () => {
  const { graph, root } = tempGraph();
  try {
    const result = envelope(admissionFixture('replay'));
    graph.runMutationOnce('op-replay', () => JSON.parse(JSON.stringify(result)));

    const replayed = graph.runMutationOnce('op-replay', () => { throw new Error('must replay'); });
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.result, result);
    assert.equal(replayed.result.$journalSharedAdmission, undefined);

    const committed = graph.getCommittedMutationResultByOperation('op-replay');
    assert.deepEqual(committed.result, result);

    const listed = graph.getCommittedMutationResultsByPrefix('op-replay');
    assert.deepEqual(listed[0].result, result);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('compacting the journal into its base keeps the record small and readable', () => {
  const { graph, root } = tempGraph();
  try {
    const result = envelope(admissionFixture('base'));
    graph.runMutationOnce('op-base', () => JSON.parse(JSON.stringify(result)));

    const journalPath = graph.jsonJournalPath();
    compactMutationJournal(journalPath);

    const base = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    assert.equal(base.operations['op-base'].$journalSharedAdmission, true);
    assert.equal(Object.hasOwn(base.operations['op-base'].result.meta, 'admission'), false);
    assert.deepEqual(readMutationJournal(journalPath).operations['op-base'].result, result);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('admissions that are not identical are both stored', () => {
  const { graph, root } = tempGraph();
  try {
    const dataAdmission = admissionFixture('data');
    const metaAdmission = admissionFixture('meta');
    graph.runMutationOnce('op-different', () => envelope(dataAdmission, metaAdmission));

    const record = logRecord(graph.jsonJournalPath()).entry.operations['op-different'];
    const stored = record.result;
    assert.equal(record.$journalSharedAdmission, undefined);
    assert.deepEqual(stored.meta.admission, metaAdmission);
    assert.deepEqual(stored.data.admission, dataAdmission);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a caller field named like the marker never rewrites a differing admission', () => {
  const { graph, root } = tempGraph();
  try {
    const allow = { ...admissionFixture('allow'), outcome: 'allow' };
    const review = admissionFixture('review');
    for (const [id, meta] of [['op-differs', review], ['op-same', allow]]) {
      const result = { ...envelope(allow, meta), $journalSharedAdmission: true };
      graph.runMutationOnce(id, () => JSON.parse(JSON.stringify(result)));
      assert.deepEqual(readMutationJournal(graph.jsonJournalPath()).operations[id].result, result);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a marked record that cannot be restored fails closed in the base and in the log', () => {
  const broken = [
    { data: { admission: null }, meta: {} },
    { data: { admission: { outcome: 'allow' } }, meta: { admission: { outcome: 'review' } } },
    null,
  ];
  for (const result of broken) {
    const operations = { 'op-broken': { status: 'completed', receiptId: null, result, $journalSharedAdmission: true } };
    for (const [suffix, text] of [
      ['', JSON.stringify({ operations })],
      ['.log', `${JSON.stringify({ t: 'entry', op: 'op-broken', entry: { operations } })}\n`],
    ]) {
      const { graph, root } = tempGraph();
      try {
        const journalPath = graph.jsonJournalPath();
        fs.writeFileSync(`${journalPath}${suffix}`, text);
        assert.throws(() => readMutationJournal(journalPath), {
          code: 'MUTATION_JOURNAL_CORRUPT', message: /unrestorable shared admission/,
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test('a result without a duplicate is stored unchanged', () => {
  const { graph, root } = tempGraph();
  try {
    const result = { ok: true, type: 'learn', data: { learned: 1, skipped: 0 } };
    graph.runMutationOnce('op-plain', () => JSON.parse(JSON.stringify(result)));

    const stored = logRecord(graph.jsonJournalPath()).entry.operations['op-plain'].result;
    assert.deepEqual(stored, result);
    assert.deepEqual(readMutationJournal(graph.jsonJournalPath()).operations['op-plain'].result, result);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('compaction leaves the receipt payload that the hash is verified against untouched', () => {
  const { graph, root } = tempGraph();
  try {
    const payload = buildCanonicalReceiptPayload({
      receiptId: 'receipt-compaction-1',
      receiptKind: 'memory_admission_receipt',
      decision: 'allow',
      status: 'admitted',
      admissionId: 'admission-compaction-1',
      workspaceId: 'workspace-a',
      provenanceId: 'prov-compaction-1',
      trustPolicyVersion: 'test',
      createdAt: '2026-01-01T00:00:00.000Z',
    }, { verdict: 'allow' });

    graph.runMutationOnce('op-receipt', () => envelope(admissionFixture('receipt')), {
      buildCanonicalReceipt: () => payload,
    });

    const receipt = graph.getCommittedMutationReceiptByOperation('op-receipt');
    assert.deepEqual(receipt.canonicalPayload, payload);
    assert.equal(receipt.receiptHash, appendReceiptToChain(payload, receipt.previousReceiptHash).receiptHash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
