import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

// scripts/retry-transient.sh 只在 .github/workflows/release.yml 里被 source，
// 平时跑不到；这里的用例是它唯一的回归网：先测库本身，再把 workflow 里
// GitHub Release 步骤的真实脚本抽出来、配一个假的 gh 跑一遍分支。
const LIB = resolve(import.meta.dirname, '../../scripts/retry-transient.sh');
const WORKFLOW = resolve(import.meta.dirname, '../../.github/workflows/release.yml');

// 每次 spawn 都有超时：默认值的用例只要不挂住，就说明「写错的 RETRY_ATTEMPTS
// 会无限重试」那类回退不会再回来。
const TIMEOUT = 10_000;

const STUB = `#!/usr/bin/env bash
n=$(cat "$COUNT" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > "$COUNT"
if [ "$n" -le "$FAIL_TIMES" ]; then
  if [ -z "\${FAIL_SILENT:-}" ]; then
    case "$FAIL_KIND" in
      transient)
        echo "stdout noise from attempt $n"
        echo 'non-200 OK status code: 504 Gateway Timeout body: "<!DOCTYPE html>... Unicorn! ..."' >&2
        ;;
      permanent)
        echo 'HTTP 404: Not Found (https://api.github.com/repos/o/r/releases/tags/v9.9.9)' >&2
        ;;
    esac
  fi
  exit "\${FAIL_RC:-1}"
fi
printf 'ok on attempt %s\\n' "$n"
`;

interface Stub {
  dir: string;
  path: string;
  countFile: string;
}

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'retry-transient-'));
  dirs.push(dir);
  return dir;
}

function makeStub(): Stub {
  const dir = tempDir();
  const path = join(dir, 'flaky');
  writeFileSync(path, STUB);
  chmodSync(path, 0o755);
  return { dir, path, countFile: join(dir, 'count') };
}

function bash(script: string, args: string[], env: Record<string, string>, cwd?: string) {
  const result = spawnSync('/bin/bash', ['-c', script, '_', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: TIMEOUT,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function attemptsOf(stub: Stub): number {
  try {
    return Number(readFileSync(stub.countFile, 'utf8').trim());
  } catch {
    return 0;
  }
}

process.on('exit', () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// 与 workflow 一样先 `set -euo pipefail` 再 source：库要在这个环境下也成立。
const CALL = 'set -euo pipefail\n. "$1"\nRETRY_DELAYS="$2"\nshift 2\nretry_transient "$@"\n';

test('transient failure is retried with the configured backoff and can succeed', () => {
  const stub = makeStub();
  const run = bash(CALL, [LIB, '0.05 0.1', stub.path], {
    COUNT: stub.countFile,
    FAIL_TIMES: '2',
    FAIL_KIND: 'transient',
  });

  assert.equal(run.status, 0);
  assert.equal(attemptsOf(stub), 3);
  assert.match(run.stdout, /ok on attempt 3/);
  // 失败的 stdout 转去 stderr，不污染调用的返回值；两次失败都留在日志里。
  assert.doesNotMatch(run.stdout, /stdout noise/);
  assert.match(run.stderr, /stdout noise from attempt 1/);
  // 退避间隔按序取：第一次 0.05s，第二次 0.1s。
  assert.match(run.stderr, /::warning::.*attempt 1\/3\) — retrying in 0\.05s/);
  assert.match(run.stderr, /::warning::.*attempt 2\/3\) — retrying in 0\.1s/);
});

test('deterministic failure returns the original status without retrying', () => {
  const stub = makeStub();
  const run = bash(CALL, [LIB, '0 0', stub.path], {
    COUNT: stub.countFile,
    FAIL_TIMES: '9',
    FAIL_KIND: 'permanent',
  });

  assert.equal(run.status, 1);
  assert.equal(attemptsOf(stub), 1);
  assert.doesNotMatch(run.stderr, /::warning::/);
  assert.match(run.stderr, /HTTP 404/);
});

test('transient failure stops after three attempts', () => {
  const stub = makeStub();
  const run = bash(CALL, [LIB, '0 0', stub.path], {
    COUNT: stub.countFile,
    FAIL_TIMES: '9',
    FAIL_KIND: 'transient',
  });

  assert.equal(run.status, 1);
  assert.equal(attemptsOf(stub), 3);
  // 三条错误、两条「还要再试」的告警：最后一个失败不再假装还会重试。
  assert.equal(run.stderr.match(/status code: 504/g)?.length, 3);
  assert.equal(run.stderr.match(/::warning::/g)?.length, 2);
});

test('a nonsense RETRY_ATTEMPTS falls back to three instead of looping', () => {
  const stub = makeStub();
  const run = bash(
    'set -euo pipefail\n. "$1"\nRETRY_ATTEMPTS=abc\nRETRY_DELAYS="0 0"\nretry_transient "$2"\n',
    [LIB, stub.path],
    { COUNT: stub.countFile, FAIL_TIMES: '9', FAIL_KIND: 'transient' },
  );

  assert.equal(run.status, 1);
  assert.equal(attemptsOf(stub), 3);
});

test('the retry_delay helper always yields a usable number', () => {
  const run = bash(
    [
      'set -euo pipefail',
      '. "$1"',
      'for probe in "2|0 1" "5|0 1" "1|" "1|x" "1|0.5"; do',
      '  i=${probe%%|*}',
      '  d=${probe#*|}',
      '  printf "%s -> %s\\n" "$i" "$(_retry_delay "$i" "$d")"',
      'done',
      '',
    ].join('\n'),
    [LIB],
    {},
  );

  assert.equal(run.status, 0);
  assert.deepEqual(run.stdout.trimEnd().split('\n'), [
    '2 -> 1',
    '5 -> 1',
    '1 -> 2',
    '1 -> 2',
    '1 -> 0.5',
  ]);
});

test('the transient table matches network and gateway failures', () => {
  const samples = [
    'non-200 OK status code: 504 Gateway Timeout body: "<!DOCTYPE html>... Unicorn! ..."',
    'HTTP 502: Bad Gateway',
    'HTTP 429: Too Many Requests',
    'You have exceeded a secondary rate limit',
    "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 500",
    'Post "https://api.github.com/repos/o/r/releases": unexpected EOF',
    'http2: server sent GOAWAY and closed the connection',
    'npm error code EAI_AGAIN',
  ];
  assert.deepEqual(classify(samples), samples.map(() => 'T'));
});

test('the transient table leaves deterministic errors alone', () => {
  const samples = [
    'HTTP 404: Not Found (https://api.github.com/repos/o/r/releases/tags/v9.9.9)',
    'HTTP 422: Validation Failed ({"errors":["already_exists"]})',
    'HTTP 401: Bad credentials (https://api.github.com/repos/o/r)',
    "bash: /tmp/step.sh: line 7: unexpected EOF while looking for matching `''",
    'HTTP 422: Validation Failed (tag v9.9.9 does not exist)',
  ];
  assert.deepEqual(classify(samples), samples.map(() => 'D'));
});

// 一次 spawn 里把整批样本分类，返回值是逐行的 T（瞬时）/ D（确定性）。
function classify(samples: string[]): string[] {
  const dir = tempDir();
  const sampleFile = join(dir, 'samples');
  writeFileSync(sampleFile, `${samples.join('\n')}\n`);
  const run = bash(
    [
      'set -euo pipefail',
      '. "$1"',
      'scratch=$(mktemp)',
      'while IFS= read -r line; do',
      '  printf "%s" "$line" > "$scratch"',
      '  if _retry_is_transient "$scratch"; then printf "T\\n"; else printf "D\\n"; fi',
      'done < "$2"',
      'rm -f "$scratch"',
      '',
    ].join('\n'),
    [LIB, sampleFile],
    {},
  );
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trimEnd().split('\n');
}

test('failed attempt keeps the caller’s stdout clean for $( )', () => {
  const stub = makeStub();
  const run = bash(
    'set -euo pipefail\n. "$1"\nRETRY_DELAYS="0 0"\nout=$(retry_transient "$2")\nprintf \'[%s]\' "$out"\n',
    [LIB, stub.path],
    { COUNT: stub.countFile, FAIL_TIMES: '1', FAIL_KIND: 'transient' },
  );

  assert.equal(run.status, 0);
  assert.equal(run.stdout, '[ok on attempt 2]');
});

test('a bare call under set -e aborts the step', () => {
  const stub = makeStub();
  const run = bash(`${CALL}echo unreachable\n`, [LIB, '0 0', stub.path], {
    COUNT: stub.countFile,
    FAIL_TIMES: '9',
    FAIL_KIND: 'permanent',
  });

  assert.equal(run.status, 1);
  assert.equal(attemptsOf(stub), 1);
  assert.doesNotMatch(run.stdout, /unreachable/);
});

test('a pipeline gets only the successful attempt', () => {
  const stub = makeStub();
  const run = bash(
    'set -euo pipefail\n. "$1"\nRETRY_DELAYS="0 0"\nout=$(retry_transient "$2" | tail -1)\nprintf \'[%s]\' "$out"\n',
    [LIB, stub.path],
    { COUNT: stub.countFile, FAIL_TIMES: '1', FAIL_KIND: 'transient' },
  );

  assert.equal(run.status, 0);
  assert.equal(run.stdout, '[ok on attempt 2]');
});

test('the probe shape `… >/dev/null 2>&1 && echo done || true` stays usable', () => {
  const stub = makeStub();
  const script = [
    'set -euo pipefail',
    '. "$1"',
    'RETRY_DELAYS="0 0"',
    'if retry_transient "$2" >/dev/null 2>&1 && echo found; then :; else echo missing; fi',
    '',
  ].join('\n');

  const retried = bash(script, [LIB, stub.path], {
    COUNT: stub.countFile,
    FAIL_TIMES: '1',
    FAIL_KIND: 'transient',
  });
  assert.equal(retried.status, 0);
  assert.equal(retried.stdout.trim(), 'found');

  const failed = bash(script, [LIB, stub.path], {
    COUNT: stub.countFile,
    FAIL_TIMES: '9',
    FAIL_KIND: 'permanent',
  });
  assert.equal(failed.status, 0);
  assert.equal(failed.stdout.trim(), 'missing');
});

test('a silent non-zero exit (like ls-remote --exit-code) is not retried', () => {
  const stub = makeStub();
  const run = bash(CALL, [LIB, '0 0', stub.path], {
    COUNT: stub.countFile,
    FAIL_TIMES: '9',
    FAIL_KIND: 'permanent',
    FAIL_SILENT: '1',
    FAIL_RC: '2',
  });

  assert.equal(run.status, 2);
  assert.equal(attemptsOf(stub), 1);
});

// ---------------------------------------------------------------------------
// GitHub Release 步骤：把 workflow 里那段真实的 shell 抽出来，用假 gh 跑分支。
// 测的是 release.yml 的原文，不是复制一份到测试里。
// ---------------------------------------------------------------------------

function releaseStepScript(): string {
  const lines = readFileSync(WORKFLOW, 'utf8').split('\n');
  const stepAt = lines.findIndex((line) => line.trim() === '- name: GitHub Release');
  assert.notEqual(stepAt, -1, 'release.yml 里找不到 GitHub Release 步骤');
  const runAt = lines.findIndex((line, index) => index > stepAt && line.trim() === 'run: |');
  assert.notEqual(runAt, -1, 'GitHub Release 步骤没有 run 块');
  const indent = lines[runAt].length - lines[runAt].trimStart().length;
  const body: string[] = [];
  for (let index = runAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (line.length - line.trimStart().length <= indent) break;
    body.push(line.slice(indent + 2));
  }
  return body.join('\n');
}

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE/calls"
cmd="$1 $2"
shift 2
case "$cmd" in
  'release view')
    n=$(cat "$FAKE/view_fails" 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then
      printf '%s' "$((n - 1))" > "$FAKE/view_fails"
      echo 'HTTP 502: Bad Gateway' >&2
      exit 1
    fi
    [ -f "$FAKE/exists" ] || { echo "release not found" >&2; exit 1; }
    ;;
  'release create')
    if [ -n "\${FAKE_CREATE_PERMANENT:-}" ]; then
      echo "\$FAKE_CREATE_PERMANENT" >&2
      exit 1
    fi
    if [ -f "$FAKE/exists" ]; then
      echo 'HTTP 422: Validation Failed ({"errors":["already_exists"]})' >&2
      exit 1
    fi
    n=$(cat "$FAKE/create_fails" 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then
      printf '%s' "$((n - 1))" > "$FAKE/create_fails"
      [ -n "\${FAKE_LANDS_ON_FAIL:-}" ] && : > "$FAKE/exists"
      echo 'non-200 OK status code: 504 Gateway Timeout body: "<!DOCTYPE html>... Unicorn! ..."' >&2
      exit 1
    fi
    : > "$FAKE/exists"
    ;;
  'release edit' | 'release upload') ;;
  *)
    echo "unexpected gh call: $cmd $*" >&2
    exit 1
    ;;
esac
`;

interface StepRun {
  status: number | null;
  stderr: string;
  calls: string[];
}

function runReleaseStep(setup: {
  exists?: boolean;
  createFails?: number;
  viewFails?: number;
  landsOnFail?: boolean;
  createPermanent?: string;
}): StepRun {
  const work = tempDir();
  const fakeDir = join(work, 'bin');
  const runnerDir = join(work, 'runner');
  mkdirSync(fakeDir);
  mkdirSync(runnerDir);
  const ghPath = join(fakeDir, 'gh');
  writeFileSync(ghPath, FAKE_GH);
  chmodSync(ghPath, 0o755);
  writeFileSync(join(runnerDir, 'retry-transient.sh'), readFileSync(LIB, 'utf8'));
  if (setup.exists) writeFileSync(join(fakeDir, 'exists'), '');
  if (setup.createFails) writeFileSync(join(fakeDir, 'create_fails'), String(setup.createFails));
  if (setup.viewFails) writeFileSync(join(fakeDir, 'view_fails'), String(setup.viewFails));
  // 步骤按相对路径读正文与 tgz：在自己的临时工作目录里跑。
  writeFileSync(join(fakeDir, 'release-notes.md'), 'notes');
  writeFileSync(join(fakeDir, 'dsh-im-lark-1.2.3.tgz'), 'tarball');
  const env: Record<string, string> = {
    PATH: `${fakeDir}:${process.env.PATH ?? ''}`,
    FAKE: fakeDir,
    GH_TOKEN: 'fake-token',
    GH_REPO: 'o/r',
    RUNNER_TEMP: runnerDir,
    V: '1.2.3',
    PRERELEASE: 'false',
    RETRY_DELAYS: '0 0',
  };
  if (setup.landsOnFail) env.FAKE_LANDS_ON_FAIL = '1';
  if (setup.createPermanent) env.FAKE_CREATE_PERMANENT = setup.createPermanent;
  const result = spawnSync('/bin/bash', ['-c', releaseStepScript()], {
    cwd: fakeDir,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: TIMEOUT,
  });
  const calls = (() => {
    try {
      return readFileSync(join(fakeDir, 'calls'), 'utf8').trim().split('\n');
    } catch {
      return [];
    }
  })();
  return {
    status: result.status,
    stderr: result.stderr,
    calls: calls.map((line) => line.split(' ').slice(0, 2).join(' ')),
  };
}

test('GitHub Release: an existing page only gets notes and the asset', () => {
  const run = runReleaseStep({ exists: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, ['release view', 'release edit', 'release upload']);
});

test('GitHub Release: a missing page is created once, nothing else', () => {
  const run = runReleaseStep({});
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, ['release view', 'release create']);
});

test('GitHub Release: a lost 504 response is finished with edit and upload', () => {
  const run = runReleaseStep({ createFails: 1, landsOnFail: true });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /response was lost/);
  assert.deepEqual(run.calls, [
    'release view',
    'release create',
    'release create',
    'release view',
    'release edit',
    'release upload',
  ]);
});

test('GitHub Release: a deterministic create failure is reported, not retried', () => {
  const run = runReleaseStep({ createPermanent: 'HTTP 422: Validation Failed (tag v1.2.3 does not exist)' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /could not create release v1\.2\.3/);
  // 建失败后再确认一次页面是否真的不在：那是「响应丢了」与「确实建不出来」的分界。
  assert.deepEqual(run.calls, ['release view', 'release create', 'release view']);
});
