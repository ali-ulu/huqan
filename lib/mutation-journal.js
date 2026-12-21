'use strict';

/**
 * Durable mutation journal for the JSON persistence backend (issue #731).
 *
 * For the JSON backend this file is the only authority for which operationIds
 * have completed, what receipt each produced, and where each receipt chain
 * currently ends. runMutationOnce() consults it to decide whether a request is
 * a replay.
 *
 * It previously read as "parse it, and on any failure pretend there is no
 * history": a truncated, hand-edited or otherwise damaged journal turned into
 * a clean empty state. That converts an integrity failure into silent loss of
 * replay protection — an already-committed operationId re-executes, and the
 * receipt chain restarts from genesis instead of refusing to proceed.
 * atomicWriteFileSync() prevents this process from tearing its own writes; it
 * says nothing about a journal damaged by anything else.
 *
 * The rule here is the distinction that was missing: a journal that is *not
 * there* is a legitimate empty history, and a journal that *is* there but
 * cannot be read as one fails closed.
 *
 * ## Commit-ordering bound (#1135)
 *
 * The journal and the graph state are two separate files, so committing a
 * mutation is two writes and cannot be made atomic here. Graph's
 * _runMutationOnceJsonLocked() therefore persists graph state with save()
 * first and marks the journal 'completed' second, which fixes exactly which
 * failure is possible in the window between them:
 *
 *   - Crash after save(), before the journal write: the mutation is on disk
 *     but unrecorded, so a retry with the same operationId runs it again.
 *     Mutations that are not idempotent (upsertNode bumps weight by +0.1) are
 *     applied twice.
 *   - The reverse ordering would instead allow a 'completed' entry for state
 *     that never reached disk — a replay then returns success for a mutation
 *     that did not happen, which is silent data loss rather than duplication.
 *
 * A possible double-apply is accepted as the lesser failure; a false claim of
 * completion is not. Both sides of that window are pinned in
 * test/graph-json-commit-ordering.test.js, so reversing the two lines fails
 * the suite instead of quietly buying the worse failure. Callers that need
 * exactly-once semantics across a crash must make the mutation itself
 * idempotent — the journal alone does not provide it here. The SQLite backend
 * has no such window: state and journal commit in one transaction.
 */

const fs = require('fs');
const { withMutationJournalLock } = require('./mutation-journal-lock');
const { readMutationReceiptFromJsonJournal } = require('./graph-mutation-receipt-read');

const MUTATION_JOURNAL_CORRUPT = 'MUTATION_JOURNAL_CORRUPT';

/**
 * Base + append-only log (#4661).
 *
 * The journal used to be one JSON file rewritten whole on every mutation, so a
 * commit cost the size of every record before it. It is now two files:
 *
 *   - `<journal>.json`  the base: the same format as before, written only by
 *                       compaction;
 *   - `<journal>.log`   one JSON record per committed mutation, appended.
 *
 * Reading is "parse the base, fold the log lines over it". A commit appends one
 * line instead of rewriting the file, so its cost no longer grows with the
 * number of past mutations.
 *
 * The log is JSONL and only a *terminated* line is trusted: a crash can leave a
 * half-written tail, and reading that half as a record would either fail the
 * whole journal or replay a commit that never finished. The unterminated tail is
 * dropped, and the next append truncates it before writing. A malformed line
 * before the tail still fails closed.
 */
const JOURNAL_LOG_SUFFIX = '.log';

function journalLogPath(journalPath) { return `${journalPath}${JOURNAL_LOG_SUFFIX}`; }

/** Sections that must be plain objects when present. */
const JOURNAL_SECTIONS = Object.freeze(['operations', 'receipts', 'chainTips', 'receiptsById', 'seals']);

const SHA256_HEX = /^[0-9a-f]{64}$/;

function corrupt(message, journalPath, cause) {
  const error = new Error(`mutation journal is unusable: ${message}`);
  error.code = MUTATION_JOURNAL_CORRUPT;
  error.journalPath = journalPath;
  if (cause) error.cause = cause;
  return error;
}

const { isPlainObject } = require('./is-plain-object');

/**
 * Journal sections are null-prototype maps (#1671).
 *
 * Operation identifiers, receipt ids and chain keys are caller-supplied
 * strings, and on a normal `{}` map three of them are not storable at all:
 * `map.__proto__ = entry` re-points the prototype instead of creating an own
 * property, so the entry is silently dropped and the *next* request with that
 * same operationId is not recognised as a replay. `constructor` and
 * `toString` fail the other way -- an inherited value is read back as if it
 * were a journal row. A null-prototype map has no inherited keys, so every
 * identifier round-trips as an ordinary own property.
 *
 * JSON.parse() already creates `__proto__` as an own data property, and
 * JSON.stringify() serialises a null-prototype object exactly like a plain
 * one, so persisted records keep own-property semantics across a round trip.
 */
function emptyJournalSection() {
  return Object.create(null);
}

function emptyMutationJournal() {
  return {
    operations: emptyJournalSection(),
    receipts: emptyJournalSection(),
    chainTips: emptyJournalSection(),
    receiptsById: emptyJournalSection(),
    // #3188: issuer seals, keyed by receipt hash. Its own section rather than a
    // field on the receipt row: the receipt row is the hashed record, and a
    // seal made *from* that hash cannot live inside it. Committed in the same
    // JSON transaction as the graph state, so recovery keeps seals verifiable.
    seals: emptyJournalSection(),
  };
}

/**
 * Copy a parsed section into a null-prototype map, keeping own enumerable
 * properties only. `Object.assign` reads the source's own keys and defines
 * them on a prototype-less target, so a `"__proto__"` key that JSON.parse
 * produced as an own property stays an own property here instead of being
 * re-interpreted as a prototype assignment.
 */
function toJournalSection(parsedSection) {
  const section = emptyJournalSection();
  for (const key of Object.keys(parsedSection)) {
    section[key] = parsedSection[key];
  }
  return section;
}

function validateOperations(operations, journalPath) {
  for (const [operationId, entry] of Object.entries(operations)) {
    if (!isPlainObject(entry)) {
      throw corrupt(`operation ${operationId} is not an object`, journalPath);
    }
    if (typeof entry.status !== 'string' || !entry.status) {
      throw corrupt(`operation ${operationId} has no status`, journalPath);
    }
    if (entry.receiptId !== null && entry.receiptId !== undefined && typeof entry.receiptId !== 'string') {
      throw corrupt(`operation ${operationId} has a non-string receiptId`, journalPath);
    }
  }
}

function validateReceipts(receipts, journalPath) {
  for (const [operationId, entry] of Object.entries(receipts)) {
    if (!isPlainObject(entry)) {
      throw corrupt(`receipt for ${operationId} is not an object`, journalPath);
    }
    for (const field of ['receiptId', 'workspaceId', 'receiptHash']) {
      if (typeof entry[field] !== 'string' || !entry[field]) {
        throw corrupt(`receipt for ${operationId} has no ${field}`, journalPath);
      }
    }
    if (!isPlainObject(entry.canonicalPayload)) {
      throw corrupt(`receipt for ${operationId} has no canonical payload`, journalPath);
    }
  }
}

/**
 * Chain tips are sha256 hex digests produced by appendReceiptToChain(). A tip
 * that is not one cannot be used as a predecessor hash, and validating it here
 * means the check happens before an append rather than after a broken link has
 * already been written.
 */
function validateChainTips(chainTips, journalPath) {
  for (const [chainKey, tip] of Object.entries(chainTips)) {
    if (typeof tip !== 'string' || !SHA256_HEX.test(tip)) {
      throw corrupt(`chain tip for ${chainKey} is not a receipt hash`, journalPath);
    }
  }
}

function validateReceiptsById(receiptsById, journalPath) {
  for (const [receiptId, operationId] of Object.entries(receiptsById)) {
    if (typeof operationId !== 'string' || !operationId) {
      throw corrupt(`receipt index entry ${receiptId} does not name an operation`, journalPath);
    }
  }
}

/**
 * Seals are keyed by receipt hash and carry a signed statement. A malformed one
 * fails the read closed like every other section: a seal that cannot be read is
 * not evidence that a receipt was unsigned, and silently dropping it would turn
 * an integrity failure into an apparently clean journal.
 */
function validateSeals(seals, journalPath) {
  for (const [receiptHash, seal] of Object.entries(seals)) {
    if (!isPlainObject(seal)) {
      throw corrupt(`seal for ${receiptHash} is not an object`, journalPath);
    }
    if (seal.receiptHash !== receiptHash) {
      throw corrupt(`seal for ${receiptHash} names a different receipt hash`, journalPath);
    }
    for (const field of ['receiptId', 'workspaceId', 'keyId', 'signature', 'issuedAt']) {
      if (typeof seal[field] !== 'string' || !seal[field]) {
        throw corrupt(`seal for ${receiptHash} has no ${field}`, journalPath);
      }
    }
  }
}

/**
 * A learn result carries the same admission object twice: `data.admission` and
 * `meta.admission`. Both copies are ~2 KB, and the journal stored both in every
 * operation record (#4700). The stored form keeps one copy plus this marker;
 * `expandOperationResult` restores the second on read, so readers and replay see
 * exactly the envelope the mutation returned.
 */
const SHARED_ADMISSION_MARKER = '$journalSharedAdmission';

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The stored form of one operation result; the input is never mutated. */
function compactOperationResult(result) {
  if (!isPlainObject(result) || !isPlainObject(result.data) || !isPlainObject(result.meta)) return result;
  const admission = result.data.admission;
  if (!isPlainObject(admission) || result.meta.admission === undefined) return result;
  if (!sameJson(result.meta.admission, admission)) return result;
  const meta = { ...result.meta };
  delete meta.admission;
  return { ...result, [SHARED_ADMISSION_MARKER]: true, meta };
}

/** Restore a compacted result in place on a freshly parsed journal record. */
function expandOperationResult(result) {
  if (!isPlainObject(result) || result[SHARED_ADMISSION_MARKER] !== true) return result;
  delete result[SHARED_ADMISSION_MARKER];
  if (isPlainObject(result.data) && isPlainObject(result.meta) && isPlainObject(result.data.admission)) {
    result.meta.admission = result.data.admission;
  }
  return result;
}

function expandOperations(operations) {
  if (!isPlainObject(operations)) return;
  for (const record of Object.values(operations)) {
    if (isPlainObject(record) && record.result !== undefined) expandOperationResult(record.result);
  }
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
    compacted[operationId] = { ...record, result };
  }
  return changed ? compacted : operations;
}

/** The stored form of a journal entry (or a whole journal); unchanged input is returned as-is. */
function compactJournalEntry(entry) {
  if (!isPlainObject(entry) || !isPlainObject(entry.operations)) return entry;
  const operations = compactOperations(entry.operations);
  return operations === entry.operations ? entry : { ...entry, operations };
}

/** The base journal, before the append-only log is folded over it. */
function readJournalBase(journalPath, fileSystem) {
  if (!fileSystem.existsSync(journalPath)) return emptyMutationJournal();

  let raw;
  try {
    raw = fileSystem.readFileSync(journalPath, 'utf8');
  } catch (error) {
    throw corrupt('existing journal could not be read', journalPath, error);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw corrupt('existing journal is not valid JSON', journalPath, error);
  }

  if (!isPlainObject(parsed)) {
    throw corrupt('existing journal is not an object', journalPath);
  }

  const journal = emptyMutationJournal();
  for (const section of JOURNAL_SECTIONS) {
    if (parsed[section] === undefined || parsed[section] === null) continue;
    if (!isPlainObject(parsed[section])) {
      throw corrupt(`${section} is not an object`, journalPath);
    }
    journal[section] = toJournalSection(parsed[section]);
  }
  expandOperations(journal.operations);
  return journal;
}

/** Fold one appended record into the journal sections. */
function applyJournalEntry(journal, entry, journalPath) {
  if (!isPlainObject(entry)) throw corrupt('journal log entry is not an object', journalPath);
  for (const section of JOURNAL_SECTIONS) {
    if (entry[section] === undefined) continue;
    if (!isPlainObject(entry[section])) {
      throw corrupt(`journal log entry ${section} is not an object`, journalPath);
    }
    for (const [key, value] of Object.entries(entry[section])) {
      journal[section][key] = value;
    }
  }
  return journal;
}

/**
 * Fold the log text over the base journal. Only lines terminated by a newline
 * are trusted; an unterminated tail is dropped rather than parsed (#4661).
 */
function foldJournalLog(journal, logText, journalPath) {
  if (!logText) return journal;
  const terminated = logText.endsWith('\n') ? logText : logText.slice(0, logText.lastIndexOf('\n') + 1);
  if (!terminated) return journal;
  const lines = terminated.split('\n');
  lines.pop();
  for (let index = 0; index < lines.length; index += 1) {
    let record;
    try {
      record = JSON.parse(lines[index]);
    } catch (error) {
      throw corrupt(`journal log line ${index + 1} is not valid JSON`, journalPath, error);
    }
    if (!isPlainObject(record) || record.t !== 'entry' || typeof record.op !== 'string') {
      throw corrupt(`journal log line ${index + 1} is not a commit entry`, journalPath);
    }
    // Each record is validated on its own before it lands: a corrupt value must
    // not be repaired by the record that overwrites it later.
    validateDeltaSections(record.entry, journalPath);
    expandOperations(record.entry.operations);
    applyJournalEntry(journal, record.entry, journalPath);
  }
  return journal;
}

/**
 * Read and structurally validate the journal: the base with its append-only
 * log folded over it.
 *
 * @throws {Error} with code MUTATION_JOURNAL_CORRUPT when a journal exists but
 *   cannot be read, parsed, or validated. Callers must not proceed with a
 *   mutation after this.
 */
function readMutationJournal(journalPath, fileSystem = fs) {
  const journal = readJournalBase(journalPath, fileSystem);
  const logPath = journalLogPath(journalPath);
  let logText = '';
  if (fileSystem.existsSync(logPath)) {
    try {
      logText = fileSystem.readFileSync(logPath, 'utf8');
    } catch (error) {
      throw corrupt('journal log could not be read', journalPath, error);
    }
  }
  // The base is validated on its own before the log is folded over it: a log
  // record that replaces a corrupt base record must not make it look clean.
  if (logText) validateJournalSections(journal, journalPath);
  foldJournalLog(journal, logText, journalPath);

  validateJournalSections(journal, journalPath);
  return journal;
}

function validateJournalSections(journal, journalPath) {
  validateOperations(journal.operations, journalPath);
  validateReceipts(journal.receipts, journalPath);
  validateChainTips(journal.chainTips, journalPath);
  validateReceiptsById(journal.receiptsById, journalPath);
  validateSeals(journal.seals, journalPath);
}

/** The same validators over the sections a single log record carries. */
function validateDeltaSections(entry, journalPath) {
  if (!isPlainObject(entry)) throw corrupt('journal log entry is not an object', journalPath);
  for (const section of JOURNAL_SECTIONS) {
    if (entry[section] === undefined) continue;
    if (!isPlainObject(entry[section])) throw corrupt(`journal log entry ${section} is not an object`, journalPath);
  }
  if (entry.operations !== undefined) validateOperations(entry.operations, journalPath);
  if (entry.receipts !== undefined) validateReceipts(entry.receipts, journalPath);
  if (entry.chainTips !== undefined) validateChainTips(entry.chainTips, journalPath);
  if (entry.receiptsById !== undefined) validateReceiptsById(entry.receiptsById, journalPath);
  if (entry.seals !== undefined) validateSeals(entry.seals, journalPath);
}

/**
 * Guard used immediately before appending to a chain, so a tip that was
 * damaged in memory (or by a future change to the read path) cannot be linked
 * against.
 */
function assertChainTipUsable(chainTips, chainKey, journalPath) {
  const tip = chainTips[chainKey];
  if (tip === undefined || tip === null) return null;
  if (typeof tip !== 'string' || !SHA256_HEX.test(tip)) {
    throw corrupt(`chain tip for ${chainKey} is not a receipt hash`, journalPath);
  }
  return tip;
}

function readCommittedMutationResult(graph, operationId) {
  const id = typeof operationId === 'string' ? operationId.trim() : '';
  if (!id) return null;
  if (graph?._db && graph?._stmts) {
    const row = graph._stmts.getMutationJournal.get(id);
    if (!row || row.status !== 'completed') return null;
    return { operationId: id, status: row.status, result: JSON.parse(row.result), committedAt: row.completed_at, receipt: graph.getCommittedMutationReceiptByOperation(id) };
  }
  const journal = graph.readJsonJournal();
  const row = journal.operations[id];
  if (!row || row.status !== 'completed') return null;
  return { operationId: id, status: row.status, result: row.result, committedAt: row.committedAt, receipt: readMutationReceiptFromJsonJournal(journal, id) };
}

function readCommittedMutationResultsByPrefix(graph, prefix) {
  const value = typeof prefix === 'string' ? prefix : '';
  if (!value || value.length > 512) return [];
  if (graph?._db && graph?._stmts) {
    const escapeLike = input => input.replace(/[\\%_]/g, character => `\\${character}`);
    return graph._db.prepare("SELECT operation_id, status, result, completed_at FROM mutation_journal WHERE operation_id LIKE ? ESCAPE '\\' ORDER BY completed_at ASC, operation_id ASC").all(`${escapeLike(value)}%`)
      .filter(row => row.status === 'completed')
      .map(row => ({ operationId: row.operation_id, status: row.status, result: JSON.parse(row.result), committedAt: row.completed_at, receipt: graph.getCommittedMutationReceiptByOperation(row.operation_id) }));
  }
  const journal = graph.readJsonJournal();
  return Object.entries(journal.operations)
    .filter(([operationId, row]) => operationId.startsWith(value) && row?.status === 'completed')
    .sort((left, right) => String(left[1].committedAt).localeCompare(String(right[1].committedAt)) || left[0].localeCompare(right[0]))
    .map(([operationId, row]) => ({ operationId, status: row.status, result: row.result, committedAt: row.committedAt, receipt: readMutationReceiptFromJsonJournal(journal, operationId) }));
}

module.exports = {
  MUTATION_JOURNAL_CORRUPT,
  JOURNAL_SECTIONS,
  assertChainTipUsable,
  compactJournalEntry,
  emptyJournalSection,
  emptyMutationJournal,
  journalLogPath,
  readMutationJournal,
  toJournalSection,
  readCommittedMutationResult,
  readCommittedMutationResultsByPrefix,
  withMutationJournalLock,
};
