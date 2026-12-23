'use strict';

// A learn result carries the same admission object twice: `data.admission` and
// `meta.admission`. Both copies are ~2 KB, and the journal stored both in every
// operation record (#4700). The stored form keeps one copy plus a marker on the
// record, never inside `result`: a caller owns every field of its result;
// expansion restores the second on read, so readers and replay see exactly the
// envelope the mutation returned.

const { isPlainObject } = require('./is-plain-object');

const SHARED_ADMISSION_MARKER = '$journalSharedAdmission';

function sameJson(left, right) {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** The stored form of one operation result; the input is never mutated. */
function compactOperationResult(result) {
  if (!isPlainObject(result) || !isPlainObject(result.data) || !isPlainObject(result.meta)) return result;
  const admission = result.data.admission;
  if (!isPlainObject(admission) || result.meta.admission === undefined) return result;
  if (!sameJson(result.meta.admission, admission)) return result;
  const meta = { ...result.meta };
  delete meta.admission;
  return { ...result, meta };
}

function compactOperations(operations) {
  if (!isPlainObject(operations)) return operations;
  let changed = false;
  const compacted = Object.create(null);
  for (const [operationId, record] of Object.entries(operations)) {
    if (!isPlainObject(record) || record.result === undefined) {
      compacted[operationId] = record;
      continue;
    }
    const result = compactOperationResult(record.result);
    if (result === record.result) {
      compacted[operationId] = record;
      continue;
    }
    changed = true;
    compacted[operationId] = { ...record, result, [SHARED_ADMISSION_MARKER]: true };
  }
  return changed ? compacted : operations;
}

/** The stored form of a journal entry (or a whole journal); unchanged input is returned as-is. */
function compactJournalEntry(entry) {
  if (!isPlainObject(entry) || !isPlainObject(entry.operations)) return entry;
  const operations = compactOperations(entry.operations);
  return operations === entry.operations ? entry : { ...entry, operations };
}

/**
 * Restore compacted operation results in place on a freshly parsed journal or
 * entry. A marked record that cannot be restored keeps its marker, and
 * validateOperations rejects it as corrupt.
 */
function expandJournalResults(journal) {
  if (!isPlainObject(journal) || !isPlainObject(journal.operations)) return journal;
  for (const record of Object.values(journal.operations)) {
    if (!isPlainObject(record) || record[SHARED_ADMISSION_MARKER] !== true) continue;
    const result = record.result;
    if (!isPlainObject(result) || !isPlainObject(result.data) || !isPlainObject(result.meta)) continue;
    if (!isPlainObject(result.data.admission) || result.meta.admission !== undefined) continue;
    result.meta.admission = result.data.admission;
    delete record[SHARED_ADMISSION_MARKER];
  }
  return journal;
}

module.exports = {
  SHARED_ADMISSION_MARKER,
  compactJournalEntry,
  expandJournalResults,
};
