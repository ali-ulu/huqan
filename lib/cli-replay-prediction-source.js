'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { isPlainObject } = require('./is-plain-object');
const { openJournalConnection } = require('./experience/journal-connection');
const { readMutationJournal, readCommittedMutationResultsByPrefix } = require('./mutation-journal');
const { PAIR_OPERATION_PREFIX, PAIR_STORE_VERSION, OUTCOMES, readPredictionPairs } = require('./prediction-outcome-pairs');

const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0');
const instant = value => text(value) && Number.isFinite(Date.parse(value));
const MAX_PREDICTION_BYTES = 256 * 1024 * 1024;
const sameFile = (a, b) => ['dev', 'ino', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
function invalid(cause) {
  const error = new TypeError('invalid prediction source', { cause });
  error.code = 'INVALID_PREDICTION_SOURCE'; error.exitCode = 2;
  throw error;
}
function noLinks(file) {
  for (let current = file; ; current = path.dirname(current)) {
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('prediction source is linked');
    if (current === path.dirname(current)) break;
  }
}
function noPending(file) {
  // `.log` is part of the journal (base + append-only log, #4661) and is read
  // with it, not a pending sidecar.
  for (const suffix of ['-wal', '-shm', '-journal', '.redo.json', '.staged']) {
    try { fs.lstatSync(`${file}${suffix}`); throw new Error('prediction source has pending sidecars'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function relevantRows(rows, workspaceId, now) {
  const selected = [];
  const predictions = new Map(), outcomes = new Map();
  for (const row of rows) {
    const source = row.result;
    if (source?.workspaceId !== workspaceId) continue;
    if (row.status !== 'completed' || !instant(row.committedAt) || Date.parse(row.committedAt) > now
      || !isPlainObject(source) || source.predictionPair !== true || source.storeVersion !== PAIR_STORE_VERSION
      || !text(source.decisionId) || source.decisionId.length > 128
      || !['runId', 'stepId', 'frameHash', 'expectationHash', 'sourceGroup'].every(key => text(source[key]))
      || !Array.isArray(source.sourceRefs) || !source.sourceRefs.length || source.sourceRefs.length > 8
      || !source.sourceRefs.every(text)) throw new Error('malformed scoped prediction row');
    const prediction = source.prediction, outcome = source.outcome;
    if (Boolean(prediction) === Boolean(outcome)) throw new Error('ambiguous prediction row');
    if (prediction) {
      if (!isPlainObject(prediction) || row.operationId !== `${PAIR_OPERATION_PREFIX}prediction:${source.decisionId}`
        || !(prediction.score === null ? text(prediction.unknown)
          : Number.isFinite(prediction.score) && prediction.score >= 0 && prediction.score <= 100 && prediction.unknown === '')
        || !(prediction.actionClass === null || text(prediction.actionClass))) throw new Error('malformed prediction');
    } else if (!isPlainObject(outcome) || !OUTCOMES.includes(outcome.state)
      || !row.operationId.startsWith(`${PAIR_OPERATION_PREFIX}outcome:`)) throw new Error('malformed outcome');
    const at = (prediction || outcome).at;
    if (!instant(at) || Date.parse(at) > Date.parse(row.committedAt)) throw new Error('prediction event follows commit');
    const events = prediction ? predictions : outcomes;
    if (events.has(source.decisionId)) throw new Error('duplicate prediction decision event');
    events.set(source.decisionId, row);
    selected.push(row);
  }
  for (const [id, outcome] of outcomes) {
    const prediction = predictions.get(id);
    if (!prediction || Date.parse(outcome.result.outcome.at) < Date.parse(prediction.result.prediction.at)
      || Date.parse(outcome.committedAt) < Date.parse(prediction.committedAt)) throw new Error('outcome precedes prediction');
  }
  return selected;
}

function readSnapshot(fd, size) {
  const bytes = Buffer.allocUnsafe(Number(size) + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!count) break;
    offset += count;
  }
  if (offset !== Number(size)) throw new Error('prediction source size changed');
  return bytes.subarray(0, offset);
}

/**
 * The journal log is read with the same bound as the base: one unique regular
 * file, no link anywhere on its path, and a size the snapshot buffer can hold.
 */
function readLogSnapshot(logPath) {
  let fd;
  try {
    // O_NONBLOCK keeps a FIFO from blocking the open before the type check; the
    // lstat first turns a linked or special file into a refusal, not a read.
    if (!fs.lstatSync(logPath, { bigint: true }).isFile()) throw new Error('prediction source log is not a regular file');
    fd = fs.openSync(logPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_PREDICTION_BYTES))
      throw new Error('prediction source log is not unique or exceeds snapshot bound');
    noLinks(logPath);
    const text = readSnapshot(fd, before.size).toString('utf8');
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true }))
      || !sameFile(before, fs.lstatSync(logPath, { bigint: true }))) throw new Error('prediction source log changed');
    return text;
  } finally { fs.closeSync(fd); }
}

// A private snapshot only: no Graph constructor, schema initialization or recovery writes.
function openPredictionSource(file, { workspaceId, asOf } = {}) {
  let fd, connection;
  try {
    if (!text(file) || !text(workspaceId) || !instant(asOf)) throw new Error('prediction source scope is required');
    const absolute = path.resolve(file);
    fd = fs.openSync(absolute, 'r');
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_PREDICTION_BYTES))
      throw new Error('prediction source is not unique or exceeds snapshot bound');
    // A log that appears or disappears while the snapshot is taken changes the
    // journal, so its identity is part of what `unchanged` re-checks.
    const logIdentity = () => {
      const stat = fs.lstatSync(`${absolute}.log`, { bigint: true, throwIfNoEntry: false });
      return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : 'absent';
    };
    const logBefore = logIdentity();
    const unchanged = () => {
      noLinks(absolute); noPending(absolute);
      if (logIdentity() !== logBefore) throw new Error('prediction source changed');
      if (!sameFile(before, fs.fstatSync(fd, { bigint: true }))
        || !sameFile(before, fs.lstatSync(absolute, { bigint: true }))) throw new Error('prediction source changed');
    };
    unchanged();
    const bytes = readSnapshot(fd, before.size);
    unchanged();
    let reader;
    if (bytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) {
      connection = openJournalConnection({ dbPath: absolute, readOnly: true, snapshotBytes: bytes });
      if (!connection?.db) throw new Error('invalid SQLite prediction snapshot');
      const db = connection.db;
      reader = { _db: db, _stmts: {}, getCommittedMutationReceiptByOperation: () => null };
    } else {
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (!isPlainObject(parsed) || !Object.hasOwn(parsed, 'operations')) throw new Error('not a mutation journal');
      // The base bytes are the validated snapshot; the append-only log is read
      // on top of them under the same admission checks -- a linked, oversized
      // or non-regular log must not reach the reader (#4661).
      const logPath = `${absolute}.log`;
      const logText = readLogSnapshot(logPath);
      const journal = readMutationJournal(absolute, {
        existsSync: candidate => candidate === absolute || (candidate === logPath && logText !== null),
        readFileSync: candidate => (candidate === absolute ? bytes.toString('utf8') : logText),
      });
      reader = { readJsonJournal: () => journal };
    }
    const all = relevantRows(readCommittedMutationResultsByPrefix(reader, PAIR_OPERATION_PREFIX), workspaceId, new Date().getTime());
    const snapshot = rows => ({ runMutationOnce() { throw new Error('read-only prediction snapshot'); },
      getCommittedMutationResultsByPrefix: () => rows });
    readPredictionPairs(snapshot(all));
    const rows = all.filter(row => Date.parse(row.committedAt) <= Date.parse(asOf));
    const pairs = readPredictionPairs(snapshot(rows));
    unchanged();
    return { rows, pairs };
  } catch (error) { invalid(error); }
  finally { connection?.close(); if (fd !== undefined) fs.closeSync(fd); }
}

module.exports = { openPredictionSource };
