import fs from 'fs';
import os from 'os';
import path from 'path';

export interface ResolveChromeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  searchDirs?: string[];
  homedir?: string;
}

/**
 * Checks whether a filesystem path exists, is a regular file (not a directory),
 * and has execute permissions on POSIX systems (or is an executable on Windows).
 */
export function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!filePath || !filePath.trim()) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') {
      fs.accessSync(filePath, fs.constants.F_OK);
      return true;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Recursively searches a directory for any matching binary filename that is an executable file.
 */
function findExecutableInDir(
  dir: string,
  targetNames: string[],
  maxDepth: number,
  platform: NodeJS.Platform,
  depth = 0
): string | null {
  if (depth > maxDepth || !fs.existsSync(dir)) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && targetNames.includes(entry.name) && isExecutableFile(full, platform)) {
        return full;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const sub = findExecutableInDir(path.join(dir, entry.name), targetNames, maxDepth, platform, depth + 1);
        if (sub) return sub;
      }
    }
  } catch {
    // Ignore unreadable directories
  }
  return null;
}

/**
 * Returns true if the resolved executable path points to chrome-headless-shell.
 */
export function isHeadlessShellPath(executablePath: string): boolean {
  return executablePath.toLowerCase().includes('chrome-headless-shell');
}

/**
 * Resolves the Google Chrome, Chromium, or chrome-headless-shell executable path
 * across macOS, Linux (Render/Docker/Ubuntu), and Windows.
 *
 * Guarantees the returned path is an executable file (never a directory).
 */
export function resolveChromePath(options: ResolveChromeOptions = {}): string | null {
  const envVars = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? os.homedir();

  // 1. Explicit CHROME_PATH override (must be an executable file)
  if (envVars.CHROME_PATH && isExecutableFile(envVars.CHROME_PATH, platform)) {
    return envVars.CHROME_PATH;
  }

  // 2. Project-local / Render / Puppeteer cache directories
  const searchDirs = options.searchDirs ?? [
    path.resolve(process.cwd(), 'chrome-bin'),
    path.resolve(process.cwd(), '..', 'chrome-bin'),
    path.resolve(process.cwd(), '.cache', 'chrome'),
    path.join(home, '.cache', 'puppeteer'),
    '/opt/render/.cache/puppeteer',
    '/opt/render/project/src/chrome-bin',
    '/opt/render/project/src/server/chrome-bin',
  ];

  const shellNames = platform === 'win32'
    ? ['chrome-headless-shell.exe']
    : ['chrome-headless-shell'];

  // High priority: chrome-headless-shell (optimized for headless server containers)
  for (const dir of searchDirs) {
    const found = findExecutableInDir(dir, shellNames, 6, platform);
    if (found) return found;
  }

  const binNames = platform === 'win32'
    ? ['chrome.exe', 'chromium.exe']
    : ['chrome', 'google-chrome', 'chromium'];

  // Secondary: standard chrome/chromium binaries inside searchDirs
  for (const dir of searchDirs) {
    const found = findExecutableInDir(dir, binNames, 5, platform);
    if (found) return found;
  }

  // 3. Standard OS installation paths
  const candidates: string[] = [];
  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')
    );
  } else if (platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/opt/google/chrome/chrome',
      '/snap/bin/chromium',
      '/usr/lib/chromium/chromium',
      '/usr/lib/chromium-browser/chromium-browser'
    );
  } else if (platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Chromium\\Application\\chrome.exe'
    );
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }

  return null;
}
