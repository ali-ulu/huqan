'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { withMutationJournalLock } = require('./mutation-journal-lock');
const { atomicWriteFileSync } = require('./graph-record-utils');
const { commitJsonTransaction, recoverJsonTransaction, serializeGraph } = require('./graph-json-transaction');

function readOptional(file) {
  try { return fs.readFileSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function revision(memory, embeddings) {
  const hash = bytes => bytes == null ? null : crypto.createHash('sha256').update(bytes).digest('hex');
  return JSON.stringify([hash(memory), hash(embeddings)]);
}

function diskRevision(graph) {
  return revision(readOptional(graph.memoryPath), readOptional(graph._embeddingPath));
}

function fileSignature(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : null;
}

function diskSignature(graph) {
  return JSON.stringify([fileSignature(graph.memoryPath), fileSignature(graph._embeddingPath)]);
}

/**
 * The revision of the state in memory, in the same shape `diskRevision` hashes
 * from the files. `serializeGraph` (graph-json-transaction) builds both bytes,
 * so a commit can pass the revision it already published instead of
 * stringifying the whole state a second time. Embeddings are included: an
 * embedding-only change must still block a reload over an external write.
 */
function stateHash(graph) {
  const { memory, embeddings } = serializeGraph(graph);
  return revision(memory, embeddings);
}

const EMPTY_STATE_HASH = revision(
  Buffer.from(JSON.stringify({ nodes: {}, edges: [], candidateClaims: [], auditEvents: [] })),
  Buffer.from(JSON.stringify({})),
);

/**
 * `signature` is the stat of the files the caller is about to record. A caller
 * that read the bytes itself must take it before reading them: a publish landing
 * in between then leaves a signature older than the bytes, which costs one
 * content comparison, never a missed conflict.
 *
 * `knownStateHash` is the hash of the memory bytes the caller just published.
 * A commit passes it so recording the snapshot costs no extra serialization
 * (#4655); every other caller gets it derived here.
 */
function rememberSnapshot(graph, loadedRevision = diskRevision(graph), signature = diskSignature(graph), knownStateHash) {
  graph._jsonSnapshotRevision = loadedRevision;
  const [memory, embeddings] = JSON.parse(loadedRevision);
  graph._jsonSnapshotHashes = { memory, embeddings };
  graph._jsonSnapshotSignature = signature;
  graph._jsonSnapshotStateHash = knownStateHash || stateHash(graph);
}

/**
 * The memory/embeddings hashes this process last published or loaded.
 *
 * The snapshot lock has already confirmed the disk still matches this revision
 * (`changed()`), and nothing but this process writes while it is held, so a
 * commit can take its before-image hashes from here instead of reading and
 * re-hashing both files. `publish()` still re-reads each file and refuses a
 * hash that does not match, so an external writer is caught exactly as before
 * (#4636).
 */
function snapshotHashes(graph) {
  return graph._jsonSnapshotHashes;
}

/**
 * Drop what this process believes the disk holds.
 *
 * A commit rejected for an unexpected on-disk hash proves the belief wrong, so
 * the next mutation has to derive the revision again (`changed()` then reloads,
 * or refuses with a write conflict when the in-memory state diverged).
 */
function forgetSnapshot(graph) {
  graph._jsonSnapshotRevision = null;
  graph._jsonSnapshotHashes = null;
  graph._jsonSnapshotSignature = null;
}

function conflict() {
  const error = new Error('Graph JSON changed on disk; reload before retrying this write.');
  error.code = 'GRAPH_JSON_WRITE_CONFLICT';
  return error;
}

/**
 * Did somebody else write the store since this process last published or loaded
 * it?
 *
 * Any writer publishes a new file, so a stat of both files answers "no" without
 * reading and hashing the whole state on every mutation (#4655); the content
 * revision is only derived when the signature moved, and a rewrite that leaves
 * the bytes identical just refreshes the signature.
 */
function changed(graph) {
  const signature = diskSignature(graph);
  if (signature === graph._jsonSnapshotSignature) return false;
  const moved = diskRevision(graph) !== (graph._jsonSnapshotRevision ?? revision(null, null));
  if (!moved) graph._jsonSnapshotSignature = signature;
  return moved;
}

function refreshSnapshot(graph) {
  if (!changed(graph)) return;
  const priorHash = graph._jsonSnapshotStateHash ?? EMPTY_STATE_HASH;
  if (stateHash(graph) !== priorHash) throw conflict();
  graph.load();
}

/**
 * `faultHook` is the store's own fault-injection seam, threaded through from
 * the caller that owns it (see lib/graph-json-transaction.js, #2343).
 */
function withSnapshotLock(graph, callback, faultHook) {
  if (graph._jsonSnapshotLockHeld) return callback();
  return withMutationJournalLock(graph.jsonJournalPath(), () => {
    graph._jsonSnapshotLockHeld = true;
    try {
      recoverJsonTransaction(graph, faultHook);
      return callback();
    }
    finally { graph._jsonSnapshotLockHeld = false; }
  });
}

function saveSnapshot(graph, save, faultHook) {
  return withSnapshotLock(graph, () => {
    if (changed(graph)) throw conflict();
    save();
    rememberSnapshot(graph);
  }, faultHook);
}

function runSnapshotMutation(graph, mutate, faultHook) {
  if (graph._jsonSnapshotLockHeld) {
    const error = new Error('Nested JSON graph mutations are not supported.');
    error.code = 'GRAPH_JSON_NESTED_MUTATION';
    throw error;
  }
  return withSnapshotLock(graph, () => { refreshSnapshot(graph); return mutate(); }, faultHook);
}

function writeCurrentState(graph) {
  // Stripping embeddings mutates live records. Restore on every exit, including
  // disk failures, so a failed save never erases the only in-memory vectors.
  const embeddings = graph.stripEmbeddings();
  try { graph.writeStrippedState(embeddings); }
  finally { graph.restoreEmbeddings(embeddings); }
}

function writeJsonFiles(graph, embeddings) {
  const memory = JSON.stringify({ nodes: graph._nodes, edges: graph._edges,
    candidateClaims: graph._candidateClaims, auditEvents: graph._auditEvents });
  const previous = graph._db ? null : readOptional(graph.memoryPath);
  atomicWriteFileSync(graph.memoryPath, memory);
  try {
    writeEmbeddingSidecar(graph, embeddings);
  } catch (error) {
    if (!graph._db) {
      // This is a caught I/O failure, not process-crash recovery. Restore the
      // first file under the same lock so retry sees the original revision.
      try {
        if (!readOptional(graph.memoryPath)?.equals(Buffer.from(memory))) throw conflict();
        if (previous === null) fs.unlinkSync(graph.memoryPath);
        else atomicWriteFileSync(graph.memoryPath, previous);
      } catch (rollbackError) { error.rollbackError = rollbackError; }
    }
    throw error;
  }
}

// The embedding sidecar is written on every save -- including the incremental
// SQLite path -- because embeddings live only here, not in the node rows, so a
// skipped sidecar write would silently drop vectors. It is bounded by the
// embedding count, not the graph size.
function writeEmbeddingSidecar(graph, embeddings) {
  // Always replace the sidecar, including {}, to prevent deleted embeddings
  // being resurrected on the next load (#609).
  atomicWriteFileSync(graph._embeddingPath, JSON.stringify(embeddings));
}

module.exports = { commitJsonTransaction, diskSignature, forgetSnapshot, revision, rememberSnapshot, snapshotHashes, runSnapshotMutation, saveSnapshot, writeCurrentState, writeJsonFiles, writeEmbeddingSidecar };
