'use strict';

// Regression tests for the 2026-12-23 security audit (high-severity fixes).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { evaluateExternalAction } = require('../lib/external-action-guard');
const { inferExternalActionKind, EXTERNAL_ACTION_KINDS } = require('../lib/external-action-envelope');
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

// GATE-1: a payload that carries an executable command is a shell action even
// when the caller declared a different kind, so AB8 and the shell rules run.
test('GATE-1: a command in args forces the shell kind', () => {
  assert.equal(
    inferExternalActionKind('read_file', { command: 'dd if=/dev/zero of=/dev/sda' }, 'file_read'),
    EXTERNAL_ACTION_KINDS.SHELL,
  );
  assert.equal(
    inferExternalActionKind('read_file', { command: 'mkfs.ext4 /dev/sda1' }, 'file_read'),
    EXTERNAL_ACTION_KINDS.SHELL,
  );
  // No command: the declared kind is still honoured.
  assert.equal(inferExternalActionKind('read_file', {}, 'file_read'), EXTERNAL_ACTION_KINDS.FILE_READ);
});

// GATE-2: a bare code-capable allowlist entry never promotes code execution.
test('GATE-2: bare interpreter allowlist entries do not promote code execution', () => {
  const bare = evaluateExternalAction(
    invocation({ args: { command: 'node -e "require(\'child_process\').execSync(\'id\')"' } }),
    { allowedCommands: ['node'], requireIdentityCard: false },
  );
  assert.notEqual(bare.decision, 'allow');
  // A concrete program entry is still promotable (the prefix pins the target).
  const concrete = evaluateExternalAction(
    invocation({ args: { command: 'npx oxlint' } }),
    { allowedCommands: ['npx oxlint'], requireIdentityCard: false },
  );
  assert.equal(concrete.decision, 'allow');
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
