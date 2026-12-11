import { runChromiumE2E } from './e2e-chromium.mjs';

runChromiumE2E('edge').catch((err) => {
  console.error(err);
  process.exit(1);
});
