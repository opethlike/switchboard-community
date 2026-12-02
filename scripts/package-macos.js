#!/usr/bin/env node
'use strict';
// A local preview archive only. This does not publish or change a GitHub release.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function packageMac(output = path.resolve(__dirname, '../dist/switchboard-macos-preview.zip')) {
  if (process.platform !== 'darwin') throw new Error('Create the macOS archive on a Mac (uses the built-in ditto tool).');
  const source = path.resolve(__dirname, '..');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-package-'));
  let created = false, complete = false;
  try {
    const folder = path.join(temporary, 'Switchboard');
    fs.mkdirSync(folder);
    // No state, credentials, .git, developer settings, tests or generated files.
    for (const entry of ['package.json', 'LICENSE', 'README.md', 'install.sh', 'Install Switchboard.command', 'bin', 'src', 'web', 'docs/INSTALL.md']) {
      const target = path.join(folder, entry);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(path.join(source, entry), target, { recursive: true, filter: (p) => {
        if (fs.lstatSync(p).isSymbolicLink()) throw new Error('Release source contains a symbolic link: ' + entry);
        return true;
      } });
    }
    const archive = path.join(temporary, 'preview.zip');
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', folder, archive]);
    output = path.resolve(output);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    if (fs.existsSync(output + '.sha256')) throw new Error('A checksum file already exists at the output path. Choose a new filename.');
    fs.copyFileSync(archive, output, fs.constants.COPYFILE_EXCL);
    created = true;
    const sha = crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex');
    fs.writeFileSync(output + '.sha256', sha + '  ' + path.basename(output) + '\n', { flag: 'wx' });
    complete = true;
    console.log('Created local preview: ' + output + '\nSHA-256: ' + sha);
    return output;
  } finally {
    if (created && !complete) fs.rmSync(output, { force: true });
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
if (require.main === module) {
  if (process.argv.length > 3) { console.error('Usage: node scripts/package-macos.js [output.zip]'); process.exitCode = 1; }
  else { try { packageMac(process.argv[2]); } catch (e) { console.error(e.message); process.exitCode = 1; } }
}
module.exports = { packageMac };
