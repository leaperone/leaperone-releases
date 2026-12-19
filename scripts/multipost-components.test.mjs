import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/deploy-multipost.yml', import.meta.url), 'utf8');
const resolver = workflow.split('      - name: Resolve deploy context\n')[1]
  .split('        run: |\n')[1].split('\n  build-and-push:')[0]
  .split('\n').map((line) => line.startsWith('          ') ? line.slice(10) : line).join('\n');

function parseOutputs(text) {
  const outputs = {};
  for (const line of text.split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) outputs[line.slice(0, index)] = line.slice(index + 1);
  }
  return outputs;
}

function resolve(components, ref = 'main', options = {}) {
  const {
    eventName = 'repository_dispatch',
    env = 'production',
    sourceSha = 'a'.repeat(40),
    requestId = '',
  } = options;
  const directory = mkdtempSync(path.join(tmpdir(), 'multipost-components-'));
  const output = path.join(directory, 'outputs');
  try {
    const result = spawnSync('bash', ['-eu', '-c', resolver], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT_NAME: eventName,
        RAW_REF: ref,
        RAW_ENV: env,
        RAW_COMPONENTS: components,
        RAW_SOURCE_SHA: sourceSha,
        RAW_REQUEST_ID: requestId,
        GITHUB_OUTPUT: output,
      },
    });
    return { ...result, outputs: result.status === 0 ? parseOutputs(readFileSync(output, 'utf8')) : {} };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

for (const [selected, ref, web, backend, migrationMode] of [
  ['', 'main', true, true, 'apply'],
  ['web', 'main', true, false, 'verify-only'],
  ['backend', 'main', false, true, 'apply'],
  ['all', 'main', true, true, 'apply'],
  ['', 'web-v1.2.3', true, false, 'verify-only'],
  ['', 'refs/tags/web-v1.2.3', true, false, 'verify-only'],
  ['web', 'web-v1.2.3', true, false, 'verify-only'],
  ['backend', 'web-v1.2.3', false, true, 'apply'],
  ['all', 'refs/tags/web-v9.0.0', true, true, 'apply'],
  ['', 'backend-v1.2.3', false, true, 'apply'],
  ['', 'refs/tags/backend-v1.2.3', false, true, 'apply'],
  ['web,backend', 'backend-v1.2.3', true, true, 'apply'],
]) {
  test(`resolve ${selected || 'default'} @ ${ref} selects components and migration_mode=${migrationMode}`, () => {
    const result = resolve(selected, ref);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.build_web, String(web));
    assert.equal(result.outputs.build_backend, String(backend));
    assert.equal(result.outputs.migration_mode, migrationMode);
    assert.ok(!JSON.stringify(result.outputs).includes('video_stt'));
  });
}
test('workflow_dispatch accepts valid ref, components, source_sha, and request_id', () => {
  const result = resolve('web,backend', 'main', {
    eventName: 'workflow_dispatch',
    requestId: 'mp-20261219-abcdef01',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.outputs.ref, 'main');
  assert.equal(result.outputs.build_web, 'true');
  assert.equal(result.outputs.build_backend, 'true');
  assert.equal(result.outputs.migration_mode, 'apply');
});
test('request_id validation accepts ^[A-Za-z0-9-]{1,64}$ and rejects invalid values', () => {
  assert.equal(resolve('web', 'main', { requestId: 'A'.repeat(64) }).status, 0);
  assert.notEqual(resolve('web', 'main', { requestId: 'A'.repeat(65) }).status, 0);
  assert.notEqual(resolve('web', 'main', { requestId: 'bad_id' }).status, 0);
  assert.notEqual(resolve('web', 'main', { requestId: 'bad id' }).status, 0);
  assert.notEqual(resolve('web', 'main', { eventName: 'workflow_dispatch', requestId: '' }).status, 0);
});
test('a retired worker component cannot silently deploy another service', () => {
  const result = resolve('video-stt-worker');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown MultiPost component/);
});
test('an old worker tag requires an explicit remaining component', () => {
  assert.notEqual(resolve('', 'worker-v1.2.3').status, 0);
  const result = resolve('backend', 'worker-v1.2.3');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.outputs.migration_mode, 'apply');
});
test('PR merge refs and non-release refs cannot invoke deployment', () => {
  assert.notEqual(resolve('web', 'refs/pull/123/merge').status, 0);
  assert.notEqual(resolve('web', '123/merge').status, 0);
  assert.notEqual(resolve('web', 'feature/test').status, 0);
  assert.notEqual(resolve('web', 'refs/tags/not-a-release').status, 0);
  assert.notEqual(resolve('web', '', { eventName: 'workflow_dispatch', requestId: 'req-1' }).status, 0);
});
test('workflow declares workflow_dispatch, req run-name marker, and split concurrency', () => {
  assert.match(workflow, /^  workflow_dispatch:\n/m);
  for (const input of ['ref', 'source_sha', 'components', 'request_id']) {
    assert.match(workflow, new RegExp(`^      ${input}:\\n[\\s\\S]*?^        required: true\\n        type: string$`, 'm'));
  }
  const runName = workflow.split('\non:\n')[0];
  assert.ok(runName.includes('[src=${{ github.event.client_payload.source_sha || inputs.source_sha || github.sha }}]'));
  assert.ok(runName.includes("[env=${{ github.event.client_payload.env || 'production' }}]"));
  assert.ok(runName.includes('[req=${{ github.event.client_payload.request_id || inputs.request_id || github.run_id }}]'));
  assert.ok(!runName.includes('inputs.message'));
  assert.ok(!runName.includes('inputs.env'));
  const buildJob = workflow.split('  build-and-push:\n')[1].split('\n  upload-sourcemaps:\n')[0];
  assert.ok(!buildJob.includes('concurrency:'));
  assert.ok(buildJob.includes("!contains(github.event.client_payload.message || '', 'noci')"));
});

const deploy = readFileSync(new URL('../compose/multipost/deploy-bluegreen.sh', import.meta.url), 'utf8');
const selection = deploy.slice(deploy.indexOf('DEPLOY_COMPONENTS_RAW='), deploy.indexOf('# ── 部署锁'));
const digest = `sha256:${'a'.repeat(64)}`;
function select(components, digests = `web=${digest},backend=${digest}`) {
  return spawnSync('bash', ['-eu', '-c', selection + '\nprintf "%s,%s" "$WANT_WEB" "$WANT_BACKEND"'], {
    encoding: 'utf8', env: { ...process.env, DEPLOY_COMPONENTS: components, REGISTRY_HOST: 'registry.example.com', COMPONENT_IMAGE_DIGESTS: digests },
  });
}
test('deployment component selection preserves web and backend digest guards', () => {
  for (const [component, expected] of [['web', 'true,false'], ['backend', 'false,true'], ['all', 'true,true']]) {
    const result = select(component);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.endsWith(expected));
  }
  assert.notEqual(select('web', '').status, 0);
  assert.notEqual(select('backend', 'backend=invalid').status, 0);
});
test('deployment rejects retired selectors and digests before locks or Docker', () => {
  assert.notEqual(select('video-stt-worker').status, 0);
  assert.notEqual(select('web', `video-stt-worker=${digest}`).status, 0);
});

const migrateJob = workflow.split('  migrate-production:\n')[1].split('\n  deploy-de:\n')[0];
test('web-only releases promote to migration apply when db files changed', () => {
  assert.ok(migrateJob.includes('Resolve migration mode'));
  assert.ok(migrateJob.includes('git diff --quiet "$baseline" HEAD -- db'));
  assert.ok(migrateJob.includes('verify-multipost-no-migrations.py'));
  const verifyStep = migrateJob.split('- name: Verify database unchanged (web-only)')[1]?.split('- name: Run database migrations')[0] ?? '';
  assert.ok(verifyStep);
  assert.ok(!verifyStep.includes('migrate apply'));
  const applyStep = migrateJob.split('- name: Run database migrations (Atlas)')[1] ?? '';
  assert.ok(applyStep.includes("steps.migration.outputs.mode == 'apply'"));
  assert.ok(applyStep.includes('atlas migrate apply'));
});

function extractCheckoutScript(jobBlock) {
  const step = jobBlock.split('      - name: Checkout code\n')[1].split('\n      - name: ')[0];
  assert.ok(!step.includes('uses: actions/checkout'));
  assert.ok(step.includes('ACCESS_TOKEN: ${{ secrets.ACCESS_TOKEN }}'));
  return step.split('        run: |\n')[1]
    .split('\n').map((line) => line.startsWith('          ') ? line.slice(10) : line).join('\n');
}

function runGit(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

test('private source checkouts stay quiet, keep credentials out of git config, and preserve build/migration needs', () => {
  const buildJob = workflow.split('  build-and-push:\n')[1].split('\n  upload-sourcemaps:\n')[0];
  const buildScript = extractCheckoutScript(buildJob);
  const migrateScript = extractCheckoutScript(migrateJob);
  assert.ok(buildJob.includes('      - name: Checkout source map transport\n        if: needs.resolve-context.outputs.build_web == \'true\'\n        uses: actions/checkout@'));
  assert.ok(migrateJob.includes('      - name: Checkout web-only migration guard\n        if: steps.migration.outputs.mode == \'verify-only\'\n        uses: actions/checkout@'));

  const directory = mkdtempSync(path.join(tmpdir(), 'multipost-quiet-checkout-'));
  try {
    const upstream = path.join(directory, 'upstream');
    mkdirSync(path.join(upstream, 'docker'), { recursive: true });
    mkdirSync(path.join(upstream, 'db'), { recursive: true });
    runGit(upstream, ['init', '-q', '-b', 'main']);
    runGit(upstream, ['config', 'user.email', 'test@example.invalid']);
    runGit(upstream, ['config', 'user.name', 'Test']);
    writeFileSync(path.join(upstream, 'docker', 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(path.join(upstream, 'db', 'schema.sql'), 'select 1;\n');
    runGit(upstream, ['add', '.']);
    runGit(upstream, ['commit', '-q', '-m', 'PRIVATE_SUBJECT_BASE_DO_NOT_LEAK']);
    runGit(upstream, ['tag', '-a', 'web-v1.0.0', '-m', 'PRIVATE_TAG_MESSAGE_DO_NOT_LEAK']);
    runGit(upstream, ['tag', 'backend-v1.0.0']);
    writeFileSync(path.join(upstream, 'docker', 'app-marker.txt'), 'v2\n');
    runGit(upstream, ['add', '.']);
    runGit(upstream, ['commit', '-q', '-m', 'PRIVATE_SUBJECT_HEAD_DO_NOT_LEAK']);
    const headSha = runGit(upstream, ['rev-parse', 'HEAD']);
    const token = 'synthetic-private-token';
    const expectedB64 = Buffer.from(`x-access-token:${token}`).toString('base64');

    for (const [name, script, expectFullHistory] of [
      ['build-and-push', buildScript, false],
      ['migrate-production', migrateScript, true],
    ]) {
      const workdir = path.join(directory, name);
      mkdirSync(workdir);
      const localScript = script.replace('https://github.com/leaperone/MultiPost.git', upstream);
      assert.notEqual(localScript, script, `${name} must fetch leaperone/MultiPost`);
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', localScript], {
        cwd: workdir,
        encoding: 'utf8',
        env: { ...process.env, ACCESS_TOKEN: token, SOURCE_SHA: headSha, GIT_TERMINAL_PROMPT: '0' },
      });
      assert.equal(result.status, 0, `${name} failed: ${result.stderr}`);
      assert.equal(result.stderr, '', `${name} must not write to stderr`);
      assert.equal(result.stdout, `::add-mask::${expectedB64}\n`, `${name} must not print commit subjects or filenames`);
      assert.equal(runGit(workdir, ['rev-parse', 'HEAD']), headSha);
      const gitConfig = readFileSync(path.join(workdir, '.git', 'config'), 'utf8');
      assert.ok(!gitConfig.includes(token));
      assert.ok(!gitConfig.includes(expectedB64));
      assert.ok(!gitConfig.includes('extraheader'));
      assert.equal(readFileSync(path.join(workdir, 'docker', 'app-marker.txt'), 'utf8'), 'v2\n');
      if (expectFullHistory) {
        assert.equal(runGit(workdir, ['describe', '--tags', '--match', 'web-v*', '--abbrev=0', 'HEAD^']), 'web-v1.0.0');
        assert.equal(runGit(workdir, ['tag', '-l']), 'web-v1.0.0');
        runGit(workdir, ['diff', '--quiet', 'web-v1.0.0', 'HEAD', '--', 'db']);
      } else {
        assert.equal(runGit(workdir, ['rev-list', '--count', 'HEAD']), '1');
        assert.equal(runGit(workdir, ['tag', '-l']), '');
      }
    }

    const emptyTokenWorkdir = path.join(directory, 'empty-token');
    mkdirSync(emptyTokenWorkdir);
    const missingToken = spawnSync('bash', ['-euo', 'pipefail', '-c', buildScript], {
      cwd: emptyTokenWorkdir,
      encoding: 'utf8',
      env: { ...process.env, ACCESS_TOKEN: '', SOURCE_SHA: headSha },
    });
    assert.notEqual(missingToken.status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
