'use strict';

// Regression tests for the 2026-12-23 security audit fixes that survived the
// repository's own contract tests (GATE-2 and kind-forcing were reverted: the
// allowlist and non-shell-kind grading are documented, intentional boundaries).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { evaluateExternalAction } = require('../lib/external-action-guard');
const { normalizeExternalActionEnvelope } = require('../lib/external-action-envelope');
const { ACTION_CATEGORIES } = require('../lib/action-risk-classifier');
const { resolveApprovalAuthorityMode } = require('../lib/authority/authority-mode');

const workspaceRoot = path.resolve(__dirname, '..');

function invocation(overrides = {}) {
  return {
    invocationId: 'audit-call-1',
    agentName: 'audit-agent',
    sessionId: 'audit-session',
    toolName: 'Bash',
    args: { command: 'git status' },
    cwd: workspaceRoot,
    workspaceRoot,
    ...overrides,
  };
}

function envelopePayload(toolName, kind, command) {
  return {
    invocationId: `audit-${kind}-${command}`,
    agentName: 'audit-agent',
    sessionId: 'audit-session',
    toolName,
    kind,
    args: { command },
    cwd: workspaceRoot,
    workspaceRoot,
  };
}

// GATE-1: a destructive command carried under a non-shell kind is graded by its
// shape, so it can never fall through to READ_ONLY (the one rule that ALLOWs).
// The kind itself is kept (issue-4099 contract); only the risk category moves.
test('GATE-1: destructive command under a non-shell kind is graded by shape, never READ_ONLY', () => {
  for (const command of ['dd if=/dev/zero of=/dev/sda', 'mkfs.ext4 /dev/sda1', 'shred -u /etc/passwd']) {
    const envelope = normalizeExternalActionEnvelope(envelopePayload('read', 'file_read', command), {});
    assert.equal(envelope.kind, 'file_read', command);
    assert.equal(envelope.riskCategory, ACTION_CATEGORIES.FILESYSTEM_WRITE, command);
  }
});

// GATE-3: a quoted or path-qualified deploy verb keeps its block.
test('GATE-3: quoted and path-qualified deploy verbs stay blocked', () => {
  for (const command of ['/usr/bin/git push --force origin main', '"git" push --force origin main', './terraform apply']) {
    const result = evaluateExternalAction(invocation({ args: { command } }), { allowedCommands: [], requireIdentityCard: false });
    assert.equal(result.decision, 'block', command);
  }
});

// AUTH-1: an env-override pin may never satisfy APPROVAL_AUTHORITY=required.
test('AUTH-1: required mode refuses an untrusted env-override pin', () => {
  const mode = resolveApprovalAuthorityMode({
    platform: 'linux',
    readEnv: key => ({ APPROVAL_AUTHORITY: 'required', AUTHORITY_PIN_PATH: '/tmp/agent-writable/pin.json' }[key]),
    // The installed layout path is unreadable here, so resolution falls through
    // to the env override, which `required` must refuse.
    readFile: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
    lstat: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
    probeContainer: () => 'absent',
  });
  assert.equal(mode.mode, 'required_unavailable');
  assert.equal(mode.reason, 'env_override_untrusted');
});
