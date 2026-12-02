'use strict';
// Run the real bootstrap shell flow with fake machine/download/Node boundaries.
// Every target is temporary; no vendor, application or downloaded binary runs.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-bootstrap-test-'));
const original = fs.readFileSync(path.join(__dirname, '../install.sh'), 'utf8');
const quote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
let passed = 0;
function test(name, check) { check(); passed++; console.log('  ok  ' + name); }

const fakeCommand = `#!${process.execPath}
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto'), vm = require('vm');
const env = process.env, args = process.argv.slice(2), command = path.basename(process.argv[1]);
const log = (detail) => fs.appendFileSync(env.BOOTSTRAP_TEST_LOG, JSON.stringify({ command, ...detail }) + '\\n');
const payload = 'synthetic archive bytes; never executed';
const archive = 'node-v24.99.1-darwin-' + env.BOOTSTRAP_TEST_ARCH + '.tar.gz';
if (command === 'uname') console.log(args[0] === '-s' ? env.BOOTSTRAP_TEST_OS : env.BOOTSTRAP_TEST_MACHINE);
else if (command === 'id') console.log(env.BOOTSTRAP_TEST_UID);
else if (command === 'sw_vers') console.log(env.BOOTSTRAP_TEST_OS_VERSION);
else if (command === 'sysctl') console.log(env.BOOTSTRAP_TEST_ARM64);
else if (command === 'node') {
  const existing = process.argv[1] === path.join(env.BOOTSTRAP_TEST_BIN, 'node');
  const version = existing ? env.BOOTSTRAP_TEST_NODE_VERSION : env.BOOTSTRAP_TEST_DOWNLOADED_VERSION;
  if (args[0] === '--version') console.log('v' + version);
  else if (args[0] === '-e') {
    let result = 1;
    vm.runInNewContext(args[1], { process: { versions: { node: version }, exit(code) { result = code; } } });
    process.exitCode = result;
  } else throw new Error('A fake Node must not execute an application');
} else if (command === 'node-final') {
  assertInside(args[0]); log({ args });
} else if (command === 'curl') {
  const url = args.at(-1), file = args[args.indexOf('--output') + 1];
  assertInside(file); log({ args, url });
  const manifest = url === 'https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt';
  if (!manifest && url !== 'https://nodejs.org/dist/v24.99.1/' + archive) throw new Error('Unexpected download URL');
  if (env.BOOTSTRAP_TEST_SIGNAL) { process.kill(process.ppid, env.BOOTSTRAP_TEST_SIGNAL); process.exit(0); }
  if (env.BOOTSTRAP_TEST_FAIL === (manifest ? 'manifest' : 'archive')) process.exit(22);
  let body = payload;
  if (manifest) {
    const checksum = crypto.createHash('sha256').update(payload).digest('hex');
    body = checksum + '  ' + archive + '\\n';
    if (env.BOOTSTRAP_TEST_MANIFEST === 'invalid') body = 'invalid  ' + archive + '\\n';
    if (env.BOOTSTRAP_TEST_MANIFEST === 'duplicate') body += body;
  } else if (env.BOOTSTRAP_TEST_CORRUPT === '1') body += ' corrupt';
  fs.writeFileSync(file, body);
} else if (command === 'tar') {
  const destination = args[args.indexOf('-C') + 1]; assertInside(destination); log({ args });
  const bin = path.join(destination, archive.replace(/\\.tar\\.gz$/, ''), 'bin');
  fs.mkdirSync(bin, { recursive: true }); fs.copyFileSync(process.argv[1], path.join(bin, 'node')); fs.chmodSync(path.join(bin, 'node'), 0o755);
} else throw new Error('Unexpected fake command: ' + command);
function assertInside(file) {
  if (!path.resolve(file).startsWith(env.BOOTSTRAP_TEST_FIXTURE + path.sep)) throw new Error('Target escaped fixture');
}
`;

function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(temporary, 'case with spaces-'));
  const bin = path.join(dir, 'tools'); const home = path.join(dir, "user's folder"); const tmp = path.join(dir, 'temporary');
  for (const folder of [bin, home, tmp]) fs.mkdirSync(folder);
  for (const command of ['uname', 'id', 'sw_vers', 'sysctl', 'node', 'node-final', 'curl', 'tar']) fs.writeFileSync(path.join(bin, command), fakeCommand, { mode: 0o755 });
  let script = original;
  function replace(from, to) { assert.ok(script.includes(from), 'Bootstrap boundary changed: ' + from); script = script.split(from).join(to); }
  replace('$HOME', '$BOOTSTRAP_TEST_HOME');
  replace('${TMPDIR:-/tmp}', '${BOOTSTRAP_TEST_TMPDIR}');
  replace('[ ! -t 0 ] || [ ! -t 1 ]', '[ "$BOOTSTRAP_TEST_TTY" != 1 ]');
  for (const command of ['id', 'sw_vers', 'curl', 'tar']) replace('/usr/bin/' + command, quote(path.join(bin, command)));
  replace('/usr/sbin/sysctl', quote(path.join(bin, 'sysctl')));
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) replace(candidate, quote(path.join(dir, 'missing-' + path.basename(path.dirname(candidate)))));
  replace('exec "$NODE" "$DIR/bin/switchboard.js" setup --install', 'exec ' + quote(path.join(bin, 'node-final')) + ' "$NODE" "$DIR/bin/switchboard.js" setup --install');
  const file = path.join(dir, 'install.sh'); fs.writeFileSync(file, script);
  const state = path.join(dir, 'state'); const log = path.join(dir, 'calls.jsonl'); fs.writeFileSync(log, '');
  const env = {
    ...process.env, PATH: bin + ':/usr/bin:/bin:/usr/sbin:/sbin', SWITCHBOARD_HOME: state,
    BOOTSTRAP_TEST_FIXTURE: dir, BOOTSTRAP_TEST_BIN: bin, BOOTSTRAP_TEST_HOME: home, BOOTSTRAP_TEST_TMPDIR: tmp, BOOTSTRAP_TEST_LOG: log,
    BOOTSTRAP_TEST_OS: 'Darwin', BOOTSTRAP_TEST_UID: '501', BOOTSTRAP_TEST_TTY: '1', BOOTSTRAP_TEST_OS_VERSION: '14.0',
    BOOTSTRAP_TEST_MACHINE: 'arm64', BOOTSTRAP_TEST_ARM64: '1', BOOTSTRAP_TEST_ARCH: 'arm64',
    BOOTSTRAP_TEST_NODE_VERSION: '25.6.1', BOOTSTRAP_TEST_DOWNLOADED_VERSION: '24.99.1',
    BOOTSTRAP_TEST_FAIL: '', BOOTSTRAP_TEST_SIGNAL: '', BOOTSTRAP_TEST_CORRUPT: '', BOOTSTRAP_TEST_MANIFEST: '', ...options,
  };
  const runtime = path.join(home, '.local/share/switchboard/node');
  return {
    dir, home, state, tmp, runtime,
    run(input = 'yes\n', args = []) {
      const result = spawnSync('/bin/sh', [file, ...args], { env, input, encoding: 'utf8', timeout: 10000 });
      assert.ifError(result.error);
      const calls = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      return { ...result, calls, output: result.stdout + result.stderr };
    },
  };
}
function cleanFailure(f, result) {
  assert.notEqual(result.status, 0); assert.equal(fs.existsSync(f.runtime), false);
  assert.equal(result.calls.some((c) => c.command === 'node-final'), false);
  assert.deepEqual(fs.readdirSync(f.tmp), [], 'Interrupted/failed download staging must be removed');
}

try {
  test('help and invalid options never download or start setup', () => {
    const help = fixture().run('', ['--help']); assert.equal(help.status, 0); assert.match(help.output, /Usage:/); assert.deepEqual(help.calls, []);
    const invalid = fixture().run('', ['--unknown']); assert.notEqual(invalid.status, 0); assert.deepEqual(invalid.calls, []);
  });
  test('non-Mac, root, noninteractive and old macOS are refused before downloads', () => {
    for (const options of [{ BOOTSTRAP_TEST_OS: 'Linux' }, { BOOTSTRAP_TEST_UID: '0' }, { BOOTSTRAP_TEST_TTY: '0' }, { BOOTSTRAP_TEST_OS_VERSION: '13.4' }]) {
      const f = fixture(options); const result = f.run(); cleanFailure(f, result); assert.deepEqual(result.calls, []);
    }
  });
  test('supported Node 22, 24 and 26 are reused without downloads or runtime installation', () => {
    for (const version of ['22.22.3', '24.99.1', '26.1.0']) {
      const f = fixture({ BOOTSTRAP_TEST_NODE_VERSION: version }); const result = f.run();
      assert.equal(result.status, 0, result.output); assert.equal(fs.existsSync(f.runtime), false);
      assert.deepEqual(result.calls.map((c) => c.command), ['node-final']);
      assert.deepEqual(result.calls[0].args.slice(2), ['setup', '--install']);
      assert.match(result.output, new RegExp('Using Node v' + version.replace(/\./g, '\\.')));
    }
  });
  test('declining Node installation leaves no runtime or download artifacts', () => {
    const f = fixture(); const result = f.run('no\n'); cleanFailure(f, result); assert.deepEqual(result.calls, []);
  });
  test('registered hub state blocks replacement runtime downloads', () => {
    const f = fixture(); fs.mkdirSync(f.state); fs.writeFileSync(path.join(f.state, 'hub-runtime.json'), '{}');
    const result = f.run(); cleanFailure(f, result); assert.match(result.output, /existing hub runtime/); assert.deepEqual(result.calls, []);
  });
  test('Apple Silicon, Rosetta and Intel choose the matching immutable verified archive', () => {
    for (const [machine, arm64, arch] of [['arm64', '1', 'arm64'], ['x86_64', '1', 'arm64'], ['x86_64', '0', 'x64']]) {
      const f = fixture({ BOOTSTRAP_TEST_MACHINE: machine, BOOTSTRAP_TEST_ARM64: arm64, BOOTSTRAP_TEST_ARCH: arch }); const result = f.run();
      assert.equal(result.status, 0, result.output); assert.equal(fs.existsSync(path.join(f.runtime, 'bin/node')), true); assert.deepEqual(fs.readdirSync(f.tmp), []);
      const downloads = result.calls.filter((c) => c.command === 'curl'); assert.equal(downloads.length, 2);
      assert.equal(downloads[1].url, 'https://nodejs.org/dist/v24.99.1/node-v24.99.1-darwin-' + arch + '.tar.gz');
      for (const download of downloads) { assert.equal(download.args[download.args.indexOf('--proto') + 1], '=https'); assert.equal(download.args[download.args.indexOf('--proto-redir') + 1], '=https'); }
      assert.deepEqual(result.calls.map((c) => c.command), ['curl', 'curl', 'tar', 'node-final']);
      assert.equal(result.calls.at(-1).args[0], path.join(f.runtime, 'bin/node'));
    }
  });
  test('unsupported architectures stop before downloads', () => {
    const f = fixture({ BOOTSTRAP_TEST_MACHINE: 'unsupported', BOOTSTRAP_TEST_ARM64: '0' }); const result = f.run(); cleanFailure(f, result); assert.deepEqual(result.calls, []);
  });
  test('invalid or ambiguous checksum manifests cannot trigger an archive download', () => {
    for (const manifest of ['invalid', 'duplicate']) {
      const f = fixture({ BOOTSTRAP_TEST_MANIFEST: manifest }); const result = f.run(); cleanFailure(f, result);
      assert.deepEqual(result.calls.map((c) => c.command), ['curl']);
    }
  });
  test('a checksum mismatch stops before extraction and removes staging', () => {
    const f = fixture({ BOOTSTRAP_TEST_CORRUPT: '1' }); const result = f.run(); cleanFailure(f, result);
    assert.deepEqual(result.calls.map((c) => c.command), ['curl', 'curl']); assert.match(result.output, /FAILED/);
  });
  test('manifest and archive download failures leave no partial installation', () => {
    for (const failure of ['manifest', 'archive']) { const f = fixture({ BOOTSTRAP_TEST_FAIL: failure }); cleanFailure(f, f.run()); }
  });
  test('a downloaded runtime that cannot satisfy the version check is not installed', () => {
    const f = fixture({ BOOTSTRAP_TEST_DOWNLOADED_VERSION: '20.20.2' }); const result = f.run(); cleanFailure(f, result); assert.match(result.output, /could not run/);
  });
  test('an existing unusable private runtime is preserved', () => {
    const f = fixture(); fs.mkdirSync(f.runtime, { recursive: true }); fs.writeFileSync(path.join(f.runtime, 'keep'), 'existing runtime');
    const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.output, /already exists.*preserved/);
    assert.equal(fs.readFileSync(path.join(f.runtime, 'keep'), 'utf8'), 'existing runtime'); assert.deepEqual(fs.readdirSync(f.tmp), []);
    assert.equal(result.calls.some((c) => c.command === 'node-final'), false);
  });
  test('interrupt signals exit and clean download staging instead of continuing setup', () => {
    for (const [signal, status] of [['SIGINT', 130], ['SIGHUP', 143], ['SIGTERM', 143]]) {
      const f = fixture({ BOOTSTRAP_TEST_SIGNAL: signal }); const result = f.run(); cleanFailure(f, result); assert.equal(result.status, status, signal + ': ' + result.output);
    }
  });
  console.log(`\n${passed} bootstrap checks passed.\n`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { fs.rmSync(temporary, { recursive: true, force: true }); }
