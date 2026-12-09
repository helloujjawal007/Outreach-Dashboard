import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isExecutableFile, isHeadlessShellPath, resolveChromePath } from '../server/src/utils/chromeResolver';

function runChromeResolverTests() {
  console.log('Running resolveChromePath() unit tests...');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-resolver-test-'));

  try {
    // 1. Directory named chrome-headless-shell must NOT be returned
    const parentDir = path.join(tmpRoot, 'chrome-bin', 'chrome-headless-shell');
    fs.mkdirSync(parentDir, { recursive: true });
    assert.strictEqual(isExecutableFile(parentDir), false, 'Directory must not be treated as executable');

    // 2. Non-executable file must NOT be returned on POSIX
    const nestedDir = path.join(parentDir, 'linux-158.0.8127.107', 'chrome-headless-shell-linux64');
    fs.mkdirSync(nestedDir, { recursive: true });
    const shellBin = path.join(nestedDir, 'chrome-headless-shell');
    fs.writeFileSync(shellBin, '#!/bin/sh\necho ok\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(shellBin, 0o644); // not executable
      assert.strictEqual(isExecutableFile(shellBin), false, 'File without X bit must not be treated as executable');
      const notFound = resolveChromePath({
        env: {},
        platform: 'linux',
        searchDirs: [path.join(tmpRoot, 'chrome-bin')],
        homedir: tmpRoot,
      });
      assert.strictEqual(notFound, null, 'Should return null when binary lacks X bit');
    }

    // 3. Executable nested chrome-headless-shell IS found recursively
    if (process.platform !== 'win32') {
      fs.chmodSync(shellBin, 0o755);
    }
    const foundShell = resolveChromePath({
      env: {},
      platform: 'linux',
      searchDirs: [path.join(tmpRoot, 'chrome-bin')],
      homedir: tmpRoot,
    });
    assert.strictEqual(foundShell, shellBin, 'Should recursively find executable chrome-headless-shell');
    assert.strictEqual(isHeadlessShellPath(foundShell!), true, 'Should detect chrome-headless-shell path');

    // 4. CHROME_PATH override takes precedence when valid executable, ignored when directory
    assert.strictEqual(
      resolveChromePath({
        env: { CHROME_PATH: parentDir },
        platform: 'linux',
        searchDirs: [path.join(tmpRoot, 'chrome-bin')],
        homedir: tmpRoot,
      }),
      shellBin,
      'CHROME_PATH pointing to a directory must be ignored'
    );

    const customBin = path.join(tmpRoot, 'custom-chrome');
    fs.writeFileSync(customBin, '#!/bin/sh\necho custom\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(customBin, 0o755);
    assert.strictEqual(
      resolveChromePath({
        env: { CHROME_PATH: customBin },
        platform: 'linux',
        searchDirs: [path.join(tmpRoot, 'chrome-bin')],
        homedir: tmpRoot,
      }),
      customBin,
      'Valid CHROME_PATH override must take precedence'
    );

    // 5. Also resolves real local Chrome/chrome-bin on this machine
    const localResolved = resolveChromePath();
    console.log(`✓ Local resolveChromePath() -> ${localResolved}`);
    assert(localResolved === null || isExecutableFile(localResolved), 'Resolved local path must be executable');

    console.log('✅ All resolveChromePath() unit tests passed!');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runChromeResolverTests();
