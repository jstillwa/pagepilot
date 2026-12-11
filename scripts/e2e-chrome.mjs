import { runChromiumE2E } from './e2e-chromium.mjs';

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

const browser = parseBrowserArg(process.argv.slice(2));

runChromiumE2E(browser).catch((err) => {
  console.error(err);
  process.exit(1);
});
