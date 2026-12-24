'use strict';

// Regression tests for the 2026-12-23 security audit fixes that survived the
// repository's own contract tests (GATE-2 and kind-forcing were reverted: the
// allowlist and non-shell-kind grading are documented, intentional boundaries).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { evaluateExternalAction } = require('../lib/external-action-guard');
const { normalizeExternalActionEnvelope } = require('../lib/external-action-envelope');
const { ACTION_CATEGORIES } = require('../lib/action-risk-classifier');
const { resolveApprovalAuthorityMode } = require('../lib/authority/authority-mode');
const { SignedXml } = require('xml-crypto');
const { C14N_EXC, SHA256_DIGEST, RSA_SHA256 } = require('../lib/saml/signature');
const { validateResponse } = require('../lib/saml/assertion');
const { buildResponse, generateKeyPair, IDP_ENTITY_ID, SP_ENTITY_ID, ACS_URL } = require('./helpers/saml-fixtures');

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
  for (const command of [
    '/usr/bin/git push --force origin main', '"git" push --force origin main', './terraform apply',
    'git "push" --force origin main', "git 'push' --force origin main", 'git pu"sh" --force origin main',
    'env "git" push --force origin main', 'env "/usr/bin/git" "push" --force origin main', 'env /usr/bin/git push',
    'FOO=1 /usr/bin/env -i "git" push', 'true; "git" "push"', 'sudo "terraform" "apply"',
  ]) {
    const result = evaluateExternalAction(invocation({ args: { command } }), { allowedCommands: [], requireIdentityCard: false });
    assert.equal(result.decision, 'block', command);
  }
});

// GATE-3: quoted arguments that mention a verb are data, not a deploy.
test('GATE-3: benign quoted searches stay READ_ONLY', () => {
  for (const command of [
    "rg 'git push' README.md", "rg 'chmod' README.md", 'rg "a" "git push" "b"', 'git log --grep "push"',
    "rg '/usr/bin/git push --force' README.md", 'echo "git" "push"', 'git log --grep "chmod"',
  ]) {
    const envelope = normalizeExternalActionEnvelope(envelopePayload('Bash', 'shell', command), {});
    assert.equal(envelope.riskCategory, ACTION_CATEGORIES.READ_ONLY, command);
  }
});

function signReference(xml, privateKey, xpath, uri, location, { bareUri = false } = {}) {
  const signer = new SignedXml({ canonicalizationAlgorithm: C14N_EXC, signatureAlgorithm: RSA_SHA256 });
  signer.privateKey = privateKey;
  signer.addReference({
    xpath,
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', C14N_EXC],
    digestAlgorithm: SHA256_DIGEST,
    uri,
  });
  const bare = info => info.replace(`URI="${uri}"`, `URI="${uri.slice(1)}"`);
  // xml-crypto always writes `#id`; sign the rewritten SignedInfo so the bare form carries a valid signature.
  if (bareUri) {
    signer.SignatureAlgorithms[RSA_SHA256] = class {
      getSignature(info, key) { return crypto.createSign('RSA-SHA256').update(bare(info)).sign(key, 'base64'); }
      getAlgorithmName() { return RSA_SHA256; }
    };
  }
  signer.computeSignature(xml, location ? { location } : undefined);
  return bareUri ? bare(signer.getSignedXml()) : signer.getSignedXml();
}

function assertionSignedResponse({ entityEncodedUri = false } = {}) {
  const { publicKey, privateKey } = generateKeyPair();
  const xml = buildResponse({ assertionId: 'A-1' });
  const assertionXml = xml.match(/<saml:Assertion[\s\S]*?<\/saml:Assertion>/)[0];
  let signedAssertion = signReference(assertionXml, privateKey, "//*[@ID='A-1']", '#A-1', { reference: "//*[local-name(.)='Issuer']", action: 'after' });
  if (entityEncodedUri) signedAssertion = signedAssertion.replace('URI="#A-1"', 'URI="&#35;A-1"');
  return { signedResponse: xml.replace(assertionXml, signedAssertion), certPem: publicKey };
}

function validationOptions(certPem) {
  return { expectedIssuer: IDP_ENTITY_ID, spEntityId: SP_ENTITY_ID, acsUrl: ACS_URL, trustedCertificates: [certPem] };
}

// SAML-1: an assertion-signed response is accepted, including an entity-encoded URI.
test('SAML-1: assertion-signed responses pass and entity-encoded references are parsed', () => {
  const plain = assertionSignedResponse();
  assert.equal(validateResponse(plain.signedResponse, validationOptions(plain.certPem)).ok, true);
  const encoded = assertionSignedResponse({ entityEncodedUri: true });
  assert.equal(validateResponse(encoded.signedResponse, validationOptions(encoded.certPem)).ok, true);
});

// SAML-1: a trusted signature that references another element must not authorize the read assertion.
test('SAML-1: a signature over another element is refused with signature_reference_mismatch', () => {
  const { publicKey, privateKey } = generateKeyPair();
  const xml = buildResponse().replace('<saml:AuthnStatement ', '<saml:AuthnStatement ID="Other-1" ');
  const signed = signReference(xml, privateKey, "//*[@ID='Other-1']", '#Other-1', { reference: '/*', action: 'append' });
  const result = validateResponse(signed, validationOptions(publicKey));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'signature_reference_mismatch');
});

// SAML-1: xml-crypto resolves a bare `URI="Other-1"` as an element ID, so it must not skip the binding check.
test('SAML-1: a non-fragment reference URI is refused', () => {
  const { publicKey, privateKey } = generateKeyPair();
  const xml = buildResponse().replace('<saml:AuthnStatement ', '<saml:AuthnStatement ID="Other-1" ');
  const signed = signReference(xml, privateKey, "//*[@ID='Other-1']", '#Other-1', { reference: '/*', action: 'append' }, { bareUri: true });
  assert.match(signed, /URI="Other-1"/);
  const result = validateResponse(signed, validationOptions(publicKey));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'signature_reference_unsupported');
});

// SAML-1: the claims parser trims attribute values and xml-crypto does not, so a padded ID on an
// unsigned outer element must not pass for the signed element nested inside it.
test('SAML-1: a whitespace-padded outer ID does not borrow a nested signature', () => {
  const { signedResponse, certPem } = assertionSignedResponse();
  const signedAssertion = signedResponse.match(/<saml:Assertion[\s\S]*<\/saml:Assertion>/)[0];
  const { publicKey, privateKey } = generateKeyPair();
  const signedInner = signReference(buildResponse(), privateKey, "//*[@ID='R-1']", '#R-1', { reference: '/*', action: 'append' });
  for (const pad of [id => ` ${id} `, id => `${id}\n`, id => `\t${id}`]) {
    const outerAssertion = buildResponse({ assertionId: pad('A-1'), nameId: 'mallory' })
      .replace('</saml:Assertion>', `<saml:Advice>${signedAssertion}</saml:Advice></saml:Assertion>`);
    const outerResponse = buildResponse({ id: pad('R-1'), assertionId: 'A-2', nameId: 'mallory' })
      .replace('</samlp:Response>', `<samlp:Extensions>${signedInner}</samlp:Extensions></samlp:Response>`);
    for (const [xml, cert] of [[outerAssertion, certPem], [outerResponse, publicKey]]) {
      const result = validateResponse(xml, validationOptions(cert));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'signature_reference_mismatch');
    }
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
