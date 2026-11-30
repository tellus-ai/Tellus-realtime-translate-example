import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

// One stand-in for the two programs that setup runs, `flutter` and `dart` on PATH. It records the
// call, then does the little that the following steps depend on: `flutter pub get` fetches the
// plugin, the installer needs it, and the check needs the installed engine.
const STAND_IN = `#!${process.execPath}
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const tool = basename(__filename);
const args = process.argv.slice(2);
const step = [tool, ...args].join(' ');
appendFileSync(process.env.CALLS, JSON.stringify({ step, cwd: process.cwd(),
  token: process.env.TELLUS_AUDIO_ENGINE_TOKEN, baseUrl: process.env.TELLUS_AUDIO_DOWNLOAD_BASE_URL }) + '\\n');
if (process.env.FAIL_AT && step.startsWith(process.env.FAIL_AT)) process.exit(7);
const ready = name => join(__dirname, name);
if (step === 'flutter pub get') writeFileSync(ready('plugin-ready'), 'fetched');
if (step.startsWith('dart run tellus_audio_sdk:install')) {
  if (!existsSync(ready('plugin-ready'))) process.exit(8);
  writeFileSync(ready('engine-ready'), 'installed');
}
if (step.startsWith('dart run tellus_audio_sdk:check') && !existsSync(ready('engine-ready'))) process.exit(9);
`;

function runSetup(t, { dotenv = '', env = {}, failAt = '' } = {}) {
  // Node reports the real path as the working directory, and macOS keeps its temporary directory behind a link.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tellus-flutter-setup-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  for (const script of ['setup.mjs', 'env.mjs']) {
    copyFileSync(new URL(script, import.meta.url), join(root, 'scripts', script));
  }
  writeFileSync(join(root, '.env'), dotenv);
  mkdirSync(join(root, 'bin'));
  for (const program of ['bin/flutter', 'bin/dart']) writeFileSync(join(root, program), STAND_IN, { mode: 0o755 });

  const result = spawnSync(process.execPath, [join(root, 'scripts/setup.mjs')], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: join(root, 'bin') + delimiter + process.env.PATH, CALLS: join(root, 'calls.jsonl'), FAIL_AT: failAt, ...env },
  });
  let calls = [];
  try { calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  // `<app>` stands for the example folder in the recorded working directories.
  return { ...result, calls, steps: calls.map(({ step }) => step), directories: calls.map(({ cwd }) => cwd.replaceAll(root, '<app>')) };
}

const STEPS = [
  'flutter pub get',
  'dart run tellus_audio_sdk:install',
  'dart run tellus_audio_sdk:check',
];

test('rejects a missing installation token before anything runs even when API_KEY is set', t => {
  const result = runSetup(t, { dotenv: 'API_KEY=runtime-only\n' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Set TELLUS_AUDIO_ENGINE_TOKEN to your Tellus-issued installation token in flutter\/\.env/);
  assert.deepEqual(result.calls, []);
});

test('fetches the plugin, then installs and checks the engine with the plugin installer', t => {
  const result = runSetup(t, { dotenv: 'TELLUS_AUDIO_ENGINE_TOKEN="fixture-install-token"\nREALTIME_SPEECH_HTTP_URL=https://fixture.invalid\n' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.steps, STEPS);
  assert.deepEqual(result.directories, ['<app>', '<app>', '<app>']);
  // The installer reads the token and the download server from its environment.
  assert.ok(result.calls.every(({ token, baseUrl }) => token === 'fixture-install-token' && baseUrl === 'https://fixture.invalid'));
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-install-token/);
});

test('uses the public download server when no URL is set', t => {
  const result = runSetup(t, { env: { TELLUS_AUDIO_ENGINE_TOKEN: 'fixture-token' } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.every(({ baseUrl }) => baseUrl === 'https://public.speech.tellus.ai.kr'));
});

for (const platform of ['ios', 'android']) {
  test(`TELLUS_AUDIO_ENGINE_PLATFORM=${platform} installs and checks one platform`, t => {
    const result = runSetup(t, { env: { TELLUS_AUDIO_ENGINE_TOKEN: 'fixture-token', TELLUS_AUDIO_ENGINE_PLATFORM: platform } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.steps, ['flutter pub get', ...STEPS.slice(1).map(step => `${step} --platform ${platform}`)]);
  });
}

test('rejects another TELLUS_AUDIO_ENGINE_PLATFORM before anything runs', t => {
  const result = runSetup(t, { env: { TELLUS_AUDIO_ENGINE_TOKEN: 'fixture-token', TELLUS_AUDIO_ENGINE_PLATFORM: 'web' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TELLUS_AUDIO_ENGINE_PLATFORM/);
  assert.deepEqual(result.calls, []);
});

test('environment credentials override dotenv values', t => {
  const result = runSetup(t, {
    dotenv: 'TELLUS_AUDIO_ENGINE_TOKEN=dotenv-token\nTELLUS_AUDIO_DOWNLOAD_BASE_URL=https://dotenv.invalid\nREALTIME_SPEECH_HTTP_URL=https://realtime.invalid\n',
    env: { TELLUS_AUDIO_ENGINE_TOKEN: 'environment-token', TELLUS_AUDIO_DOWNLOAD_BASE_URL: 'https://environment.invalid' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.every(({ token, baseUrl }) => token === 'environment-token' && baseUrl === 'https://environment.invalid'));
  assert.doesNotMatch(result.stdout + result.stderr, /environment-token/);
});

for (const [failAt, count] of [['flutter pub get', 1], ['dart run tellus_audio_sdk:install', 2], ['dart run tellus_audio_sdk:check', 3]]) {
  test(`propagates a ${failAt} failure and stops setup`, t => {
    const result = runSetup(t, { env: { TELLUS_AUDIO_ENGINE_TOKEN: 'fixture-token' }, failAt });
    assert.equal(result.status, 7);
    assert.deepEqual(result.steps, STEPS.slice(0, count));
  });
}
