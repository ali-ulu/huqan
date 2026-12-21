'use strict';

// The write half of the base + append-only journal (#4661): append, repair a
// torn tail, compact, and replace. Reading and validation live in
// lib/mutation-journal.js; this module depends on it, never the reverse.

const fs = require('fs');
const { atomicWriteFileSync } = require('./graph-record-utils');
const {
  emptyMutationJournal,
  journalLogPath,
  readMutationJournal,
} = require('./mutation-journal');
const { compactJournalEntry } = require('./mutation-journal-result-compaction');

const DEFAULT_COMPACTION_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Truncate an unterminated log tail so the next append cannot leave a partial
 * line in the middle of the log, and return the offset the next record starts
 * at. Takes the open descriptor so the size it reads is the size it truncates;
 * the common case costs one fstat and one byte.
 */
function repairJournalLogTail(fd, fileSystem) {
  const stat = fileSystem.fstatSync(fd, { bigint: true });
  if (stat.size === 0n) return 0;
  const size = Number(stat.size);
  const last = Buffer.alloc(1);
  fileSystem.readSync(fd, last, 0, 1, size - 1);
  if (last[0] === 0x0a) return size;
  // Walk backwards for the last newline. A torn record is small, so this
  // reads one chunk in practice; the loop bounds the worst case.
  const chunk = 64 * 1024;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - chunk);
    const bytes = Buffer.allocUnsafe(end - start);
    fileSystem.readSync(fd, bytes, 0, bytes.length, start);
    const newline = bytes.lastIndexOf(0x0a);
    if (newline !== -1) {
      const keep = start + newline + 1;
      fileSystem.ftruncateSync(fd, keep);
      return keep;
    }
    end = start;
  }
  fileSystem.ftruncateSync(fd, 0);
  return 0;
}

/**
 * Open the log for update. Windows refuses ftruncate on a handle opened in
 * append mode, so the record is written at an explicit offset instead.
 */
function openJournalLogForAppend(logPath, fileSystem) {
  try {
    return fileSystem.openSync(logPath, 'r+');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // The log carries operation results and receipt payloads, so it is created
    // as private as the base journal it belongs to.
    return fileSystem.openSync(logPath, 'w+', 0o600);
  }
}

/**
 * Append one committed journal entry. This is the only write a mutation makes
 * to the journal, and its size is the size of its own record.
 */
function appendJournalEntry(journalPath, operationId, entry, fileSystem = fs) {
  // The base always exists once there is history: backup/restore, readers and
  // the operator all treat the journal file as the journal. It costs one small
  // write on the first mutation and nothing after that.
  if (!fileSystem.existsSync(journalPath)) {
    atomicWriteFileSync(journalPath, JSON.stringify(emptyMutationJournal()));
  }
  // One descriptor for the whole append: the tail repair and the write see the
  // same file, so a concurrent compaction cannot leave the repair truncating a
  // size it no longer owns. The write carries its own offset, which is safe
  // because every mutation commits under the journal lock.
  const fd = openJournalLogForAppend(journalLogPath(journalPath), fileSystem);
  try {
    const end = repairJournalLogTail(fd, fileSystem);
    const stored = compactJournalEntry(entry);
    const record = Buffer.from(`${JSON.stringify({ t: 'entry', op: operationId, entry: stored })}\n`, 'utf8');
    // A short write returns without throwing, and a truncated record would be
    // dropped by the next read as a torn tail after the mutation was reported
    // committed. Write until the record is whole or fail.
    for (let written = 0; written < record.length;) {
      const count = fileSystem.writeSync(fd, record, written, record.length - written, end + written);
      if (!(count > 0)) throw new Error('mutation journal log write made no progress');
      written += count;
    }
  } finally {
    fileSystem.closeSync(fd);
  }
}

/** Log size in bytes, or 0 when no log exists. */
function journalLogSize(journalPath, fileSystem = fs) {
  const stat = fileSystem.statSync(journalLogPath(journalPath), { bigint: true, throwIfNoEntry: false });
  return stat ? Number(stat.size) : 0;
}

/**
 * Fold the log into the base and retire the log. Crash-safe in this order:
 * a base written before the log is retired only repeats entries the next read
 * folds again idempotently, so a crash between the two steps loses nothing --
 * and a crash before the retire leaves no marker that a later read must clear.
 */
function compactMutationJournal(journalPath, fileSystem = fs) {
  const journal = readMutationJournal(journalPath, fileSystem);
  atomicWriteFileSync(journalPath, JSON.stringify(compactJournalEntry(journal)));
  try { fileSystem.unlinkSync(journalLogPath(journalPath)); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  return journal;
}

/** Compact when the log outgrows its bound. Called under the journal lock. */
function maybeCompactMutationJournal(journalPath, opts = {}) {
  const fileSystem = opts.fileSystem || fs;
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : DEFAULT_COMPACTION_MAX_BYTES;
  if (journalLogSize(journalPath, fileSystem) <= maxBytes) return false;
  compactMutationJournal(journalPath, fileSystem);
  return true;
}

/** Replace the whole journal: the base becomes the record, the log is retired. */
function replaceMutationJournal(journalPath, journal, fileSystem = fs) {
  atomicWriteFileSync(journalPath, JSON.stringify(compactJournalEntry(journal)));
  try { fileSystem.unlinkSync(journalLogPath(journalPath)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
}

module.exports = {
  DEFAULT_COMPACTION_MAX_BYTES,
  appendJournalEntry,
  compactMutationJournal,
  journalLogSize,
  maybeCompactMutationJournal,
  replaceMutationJournal,
};
