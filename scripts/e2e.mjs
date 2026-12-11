import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChromiumE2E } from './e2e-chromium.mjs';
import { runFirefoxE2E } from './e2e-firefox.mjs';

function parseBrowserArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--browser' && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg?.startsWith('--browser=')) {
      return arg.slice('--browser='.length);
    }
  }
  return 'chrome';
}

export function runE2E(browser = 'chrome') {
  if (browser === 'firefox') {
    return runFirefoxE2E();
  }
  if (browser === 'chrome' || browser === 'edge') {
    return runChromiumE2E(browser);
  }
  return Promise.reject(
    new Error(
      `Unknown browser "${browser}". Expected "chrome", "edge", or "firefox".`,
    ),
  );
}

export function runE2ECli(browser) {
  runE2E(browser).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runE2ECli(parseBrowserArg(process.argv.slice(2)));
}
