'use strict';

/**
 * #4671: the nightly `refresh-shard-weights` job must keep at most one open
 * refresh pull request.
 *
 * `config/shard-weights.json` is rewritten whole from the latest measurement,
 * so a second open refresh PR can only carry an older spread. Every nightly run
 * used to open its own branch and PR anyway: #4671, #4668, #4667 and #4666 were
 * all open at once, three of them permanently blocked, and a human had to close
 * them by hand. The job now reuses the newest open refresh PR -- moving its
 * branch onto the commit it just built and dropping the temporary branch --
 * and only opens a pull request when none is open.
 *
 * The workflow's own shell runs here against `gh` and `node` shims, like
 * test/issue-4451-non-retriable-rerun.test.js, so the branch that is reused and
 * the refs that are moved are checked by execution instead of by reading YAML.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const REPO_ROOT = path.resolve(__dirname, '..');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'benchmark.yml');
const RUN_ID = '999';
const TEMP_BRANCH = `ci/shard-weights-${RUN_ID}`;
const OID = 'c'.repeat(40);

const BASH = (() => {
  const probe = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
  return probe.status === 0 ? 'bash' : null;
})();
const SKIP = (() => {
  if (!BASH) return 'bash is not available';
  if (spawnSync('bash', ['-c', 'command -v jq >/dev/null 2>&1']).status !== 0) return 'jq is not available';
  return false;
})();

/** The `run:` block of the step that publishes the refreshed weights. */
function publishScript() {
  const workflow = yaml.load(fs.readFileSync(WORKFLOW, 'utf8'));
  const step = workflow.jobs['refresh-shard-weights'].steps
    .find((candidate) => String(candidate.name).startsWith('Publish the refreshed weights'));
  assert.ok(step, 'the publish step must exist');
  return step.run;
}

const GH_SHIM = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_CALLS"

jqexpr=""
hasjq=""
hasslurp=""
url=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--jq" ]; then jqexpr="$arg"; hasjq=1; fi
  if [ "$arg" = "--slurp" ]; then hasslurp=1; fi
  case "$arg" in repos/*) url="$arg" ;; esac
  previous="$arg"
done

# gh 2.x refuses this combination; a step that reintroduces it must fail here
# rather than in a nightly run that only reports it the next morning.
if [ -n "$hasjq" ] && [ -n "$hasslurp" ]; then
  echo "the --slurp option is not supported with --jq or --template" >&2
  exit 1
fi

case "$url" in
  */pulls?state=open*)
    # gh api --paginate --slurp prints one array of pages; the step pipes it
    # through the real jq.
    jq -c '[.]' "$GH_PULLS"
    exit 0
    ;;
  */contents/*)
    printf '{"sha":"%s"}\\n' "$GH_MAIN_BLOB" | jq -r "$jqexpr"
    exit 0
    ;;
  */commits/*)
    printf '{"sha":"%s","files":[]}\\n' "$GH_OID" | jq -r "$jqexpr"
    exit 0
    ;;
esac
if [ "\${1:-}" = "pr" ]; then
  echo "https://example.invalid/pull/1"
  exit 0
fi
echo '{}'
`;

const NODE_SHIM = `#!/usr/bin/env bash
set -euo pipefail
echo "committed $NODE_OID to $NODE_BRANCH"
if [ "$NODE_CHANGED" = "true" ]; then echo "changed=true"; else echo "changed=false"; fi
`;

const REPOSITORY = 'ali-ulu/huqan';

/** One entry of `GET /repos/{owner}/{repo}/pulls`, narrowed to what the step reads. */
function pullRequest(number, ref, { fork = false } = {}) {
  return {
    number,
    head: { ref, repo: { full_name: fork ? 'someone-else/huqan' : REPOSITORY } },
    base: { repo: { full_name: REPOSITORY } },
  };
}

/** Run the publish step with a fixture of open pull requests. */
function runStep({ openPullRequests, changed = 'true', dryRun = 'false', weightsDiffer = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huqan-shard-refresh-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), GH_SHIM, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'node'), NODE_SHIM, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'config'));
  const weights = '{"weights":{"kernel.test.js":1}}\n';
  fs.writeFileSync(path.join(dir, 'config', 'shard-weights.json'), weights);
  const mainBlob = weightsDiffer
    ? '0000000000000000000000000000000000000000'
    : createHash('sha1').update(`blob ${Buffer.byteLength(weights)}\0${weights}`).digest('hex');
  fs.writeFileSync(path.join(dir, 'pulls.json'), JSON.stringify(openPullRequests));
  fs.writeFileSync(path.join(dir, 'calls.log'), '');

  const script = publishScript();
  const result = spawnSync(BASH, ['-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_RUN_ID: RUN_ID,
      DRY_RUN: dryRun,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md'),
      GH_CALLS: path.join(dir, 'calls.log'),
      GH_PULLS: path.join(dir, 'pulls.json'),
      GH_OID: OID,
      GH_MAIN_BLOB: mainBlob,
      NODE_OID: OID,
      NODE_BRANCH: TEMP_BRANCH,
      NODE_CHANGED: changed,
    },
  });

  const calls = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');
  const summary = fs.existsSync(path.join(dir, 'summary.md'))
    ? fs.readFileSync(path.join(dir, 'summary.md'), 'utf8')
    : '';
  fs.rmSync(dir, { recursive: true, force: true });
  return { result, calls, summary };
}

const OPEN_REFRESH = pullRequest(4666, 'ci/shard-weights-111');

test('an open refresh pull request is reused instead of a second one being opened', { skip: SKIP }, () => {
  const { result, calls, summary } = runStep({ openPullRequests: [OPEN_REFRESH] });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(calls, /^pr create/m, 'no second refresh pull request may be opened');
  assert.match(calls, new RegExp(`--method PATCH repos/${REPOSITORY}/git/refs/heads/${OPEN_REFRESH.head.ref} -f sha=${OID} -F force=true`),
    'the open refresh branch must move onto the commit just built');
  assert.match(calls, new RegExp(`--method DELETE repos/${REPOSITORY}/git/refs/heads/${TEMP_BRANCH}`),
    'the temporary branch the commit was created on must be removed');
  assert.match(calls, /^pr edit 4666 --body-file pr-body\.md/m, 'the reused pull request keeps an accurate body');
  assert.match(summary, /Refreshed the open pull request #4666/);
});

test('the newest open refresh pull request wins, not the first one listed', { skip: SKIP }, () => {
  const { result, calls } = runStep({
    openPullRequests: [
      pullRequest(4666, 'ci/shard-weights-111'),
      pullRequest(4671, 'ci/shard-weights-222'),
      pullRequest(4600, 'feature/unrelated'),
      // A hand-made branch that merely shares the prefix is not a refresh PR:
      // matching it would let the nightly force-move someone else's work.
      pullRequest(4680, 'ci/shard-weights-reuse-open-pr'),
      // A fork can carry the same head branch name; its ref is not in this
      // repository, so the PATCH below could not move it.
      pullRequest(4699, 'ci/shard-weights-333', { fork: true }),
    ],
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(calls, /git\/refs\/heads\/ci\/shard-weights-222/);
  assert.doesNotMatch(calls, /git\/refs\/heads\/ci\/shard-weights-111/);
  assert.doesNotMatch(calls, /feature\/unrelated/);
  assert.doesNotMatch(calls, /ci\/shard-weights-reuse-open-pr/);
  assert.doesNotMatch(calls, /ci\/shard-weights-333/);
});

test('the refresh pull request is found beyond the first page of open pull requests', { skip: SKIP }, () => {
  // `gh pr list` stops at a page boundary and would miss #999 here, which is
  // exactly how a duplicate refresh PR used to be opened.
  const openPullRequests = Array.from({ length: 120 }, (unused, index) => pullRequest(800 + index, `feature/filler-${index}`));
  openPullRequests.push(pullRequest(999, 'ci/shard-weights-222'));

  const { result, calls } = runStep({ openPullRequests });

  assert.equal(result.status, 0, result.stderr);
  assert.match(calls, /^api --paginate --slurp repos\/ali-ulu\/huqan\/pulls\?state=open&per_page=100/m,
    'every page is read, not just the first one');
  assert.match(calls, /git\/refs\/heads\/ci\/shard-weights-222/);
  assert.doesNotMatch(calls, /^pr create/m);
});

test('no open refresh pull request still opens one from the fresh branch', { skip: SKIP }, () => {
  const { result, calls } = runStep({
    openPullRequests: [pullRequest(4600, 'feature/unrelated')],
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(calls, new RegExp(`^pr create .*--head ${TEMP_BRANCH}$`, 'm'));
  assert.doesNotMatch(calls, /--method PATCH/);
  assert.doesNotMatch(calls, /--method DELETE/);
});

test('unchanged weights write nothing', { skip: SKIP }, () => {
  const { result, calls, summary } = runStep({ openPullRequests: [OPEN_REFRESH], changed: 'false' });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(calls, /--method (PATCH|DELETE)/);
  assert.doesNotMatch(calls, /^pr (create|edit)/m);
  assert.doesNotMatch(calls, /\/commits\//, 'no commit is created when the weights already match main');
  assert.match(summary, /already current/);
});

test('a dry run resolves the target and writes nothing', { skip: SKIP }, () => {
  const { result, calls, summary } = runStep({ openPullRequests: [OPEN_REFRESH], dryRun: 'true' });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(calls, /^pr create/m);
  assert.doesNotMatch(calls, /--method PATCH/);
  assert.doesNotMatch(calls, /--method DELETE/);
  assert.doesNotMatch(calls, /^pr edit/m);
  assert.doesNotMatch(calls, /\/commits\//, 'a dry run must not create the signed commit either');
  assert.match(calls, /pulls\?state=open/, 'the target is still resolved against the live API');
  assert.match(summary, /Shard weights dry run/);
  assert.match(summary, /The regenerated weights match main/);
  assert.match(summary, /Would refresh the open pull request #4666 on `ci\/shard-weights-111`/);
});

test('a dry run compares against main, not against the checked-out branch', { skip: SKIP }, () => {
  const { result, summary } = runStep({ openPullRequests: [], dryRun: 'true', weightsDiffer: true });

  assert.equal(result.status, 0, result.stderr);
  assert.match(summary, /The regenerated weights differ from main/);
});

test('a dry run with no open refresh pull request says it would open one', { skip: SKIP }, () => {
  const { result, calls, summary } = runStep({ openPullRequests: [], dryRun: 'true' });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(calls, /^pr create/m);
  assert.match(summary, /Would open a new pull request from `ci\/shard-weights-999`/);
});

test('a dispatch can run the refresh job, and it defaults to a dry run', () => {
  const workflow = yaml.load(fs.readFileSync(WORKFLOW, 'utf8'));
  const job = workflow.jobs['refresh-shard-weights'];

  assert.match(String(job.if), /workflow_dispatch/, 'the job must be dispatchable, not schedule-only');
  // A re-run retries failed shards only, so its sidecars describe part of the
  // suite; publishing from them would drop the other shards' weights.
  assert.match(String(job.if), /run_attempt == 1/, 'a re-run must not republish partial weights');
  const input = workflow.on.workflow_dispatch.inputs.dry_run;
  assert.ok(input, 'workflow_dispatch must declare a dry_run input');
  assert.equal(input.type, 'boolean');
  assert.equal(input.default, true, 'a manual run publishes only when asked');
});
