import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const WXT_BIN = path.join(ROOT, 'node_modules', '.bin', 'wxt');
const WEB_EXT_BIN = path.join(ROOT, 'node_modules', '.bin', 'web-ext');

const BASE_PERMISSIONS = [
  'activeTab',
  'scripting',
  'tabs',
  'webNavigation',
  'declarativeNetRequest',
  'storage',
  'alarms',
];

const REQUIRED_OPTIONAL_HOSTS = [
  '<all_urls>',
  'http://localhost/*',
  'http://127.0.0.1/*',
];

const EXPECTED_CSP = "script-src 'self'; object-src 'self'";
const BANNED_DYNAMIC_CODE_RE =
  /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(/;

const TARGETS = [
  {
    name: 'chrome',
    args: ['build', '-b', 'chrome'],
    outDir: path.join(ROOT, '.output', 'chrome-mv3'),
  },
  {
    name: 'edge',
    args: ['build', '-b', 'edge'],
    outDir: path.join(ROOT, '.output', 'edge-mv3'),
  },
  {
    name: 'firefox',
    args: ['build', '-b', 'firefox', '--mv3'],
    outDir: path.join(ROOT, '.output', 'firefox-mv3'),
  },
];

function collectJsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      results.push(...collectJsFiles(fullPath));
    } else if (entry.endsWith('.js') || entry.endsWith('.mjs')) {
      results.push(fullPath);
    }
  }
  return results;
}

function assert(failures, condition, message) {
  if (!condition) {
    failures.push(message);
  }
}

function verifyTarget(target, failures) {
  const manifestPath = path.join(target.outDir, 'manifest.json');
  const messagesPath = path.join(
    target.outDir,
    '_locales',
    'en',
    'messages.json',
  );
  const sidepanelHtmlPath = path.join(target.outDir, 'sidepanel.html');

  const manifestRaw = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  const messagesRaw = readFileSync(messagesPath, 'utf8');
  const messages = JSON.parse(messagesRaw);
  const sidepanelHtml = readFileSync(sidepanelHtmlPath, 'utf8');

  assert(
    failures,
    manifest.manifest_version === 3,
    `[${target.name}] manifest_version must be 3, got ${manifest.manifest_version}`,
  );
  assert(
    failures,
    manifest.name === '__MSG_extName__',
    `[${target.name}] manifest.name must be "__MSG_extName__", got ${manifest.name}`,
  );
  assert(
    failures,
    manifest.description === '__MSG_extDescription__',
    `[${target.name}] manifest.description must be "__MSG_extDescription__"`,
  );
  assert(
    failures,
    manifest.default_locale === 'en',
    `[${target.name}] manifest.default_locale must be "en"`,
  );
  assert(
    failures,
    messages.extName?.message === 'PagePilot',
    `[${target.name}] _locales/en/messages.json extName mismatch`,
  );
  assert(
    failures,
    sidepanelHtml.includes('<title>PagePilot</title>'),
    `[${target.name}] sidepanel.html title must be "PagePilot"`,
  );

  const permissions = Array.isArray(manifest.permissions)
    ? manifest.permissions
    : [];
  const optionalPermissions = Array.isArray(manifest.optional_permissions)
    ? manifest.optional_permissions
    : [];
  const optionalHosts = Array.isArray(manifest.optional_host_permissions)
    ? manifest.optional_host_permissions
    : [];

  // INV-001: Zero-CDP parity
  assert(
    failures,
    !permissions.includes('debugger') &&
      !optionalPermissions.includes('debugger'),
    `[${target.name}] INV-001 violation: "debugger" permission is forbidden`,
  );

  for (const perm of BASE_PERMISSIONS) {
    assert(
      failures,
      permissions.includes(perm),
      `[${target.name}] missing required permission "${perm}"`,
    );
  }

  for (const host of REQUIRED_OPTIONAL_HOSTS) {
    assert(
      failures,
      optionalHosts.includes(host),
      `[${target.name}] missing optional_host_permissions entry "${host}"`,
    );
  }

  assert(
    failures,
    manifest.content_security_policy?.extension_pages === EXPECTED_CSP,
    `[${target.name}] extension_pages CSP must be "${EXPECTED_CSP}", got ${JSON.stringify(manifest.content_security_policy)}`,
  );

  assert(
    failures,
    Boolean(manifest.action && typeof manifest.action === 'object'),
    `[${target.name}] manifest.action must be present`,
  );
  assert(
    failures,
    manifest.action?.default_title === '__MSG_extName__',
    `[${target.name}] manifest.action.default_title must be "__MSG_extName__", got ${JSON.stringify(manifest.action?.default_title)}`,
  );
  assert(
    failures,
    Boolean(manifest.icons && typeof manifest.icons === 'object'),
    `[${target.name}] manifest.icons must be present`,
  );
  assert(
    failures,
    Boolean(manifest.action?.default_icon),
    `[${target.name}] manifest.action.default_icon must be present`,
  );

  const iconEntries = [];
  if (manifest.icons && typeof manifest.icons === 'object') {
    for (const [size, iconPath] of Object.entries(manifest.icons)) {
      iconEntries.push([`icons.${size}`, iconPath]);
    }
  }
  const defaultIcon = manifest.action?.default_icon;
  if (typeof defaultIcon === 'string') {
    iconEntries.push(['action.default_icon', defaultIcon]);
  } else if (defaultIcon && typeof defaultIcon === 'object') {
    for (const [size, iconPath] of Object.entries(defaultIcon)) {
      iconEntries.push([`action.default_icon.${size}`, iconPath]);
    }
  }

  const outRoot = path.resolve(target.outDir);
  for (const [label, rawIconPath] of iconEntries) {
    if (typeof rawIconPath !== 'string' || rawIconPath.length === 0) {
      failures.push(
        `[${target.name}] ${label} must be a non-empty icon path string`,
      );
      continue;
    }
    const relIconPath = rawIconPath.replace(/^\/+/, '');
    const fullIconPath = path.resolve(target.outDir, relIconPath);
    if (!fullIconPath.startsWith(`${outRoot}${path.sep}`)) {
      failures.push(
        `[${target.name}] ${label} escapes bundle directory: ${rawIconPath}`,
      );
      continue;
    }
    const iconStat = statSync(fullIconPath, { throwIfNoEntry: false });
    assert(
      failures,
      Boolean(iconStat?.isFile() && iconStat.size > 0),
      `[${target.name}] missing or empty declared icon ${label} (${rawIconPath}) at ${fullIconPath}`,
    );
  }

  if (target.name === 'edge') {
    assert(
      failures,
      !/chrome/i.test(manifestRaw),
      '[edge] manifest.json must not contain "Chrome" strings (Edge Policy 1.1.2)',
    );
    assert(
      failures,
      !/chrome/i.test(messagesRaw),
      '[edge] _locales/en/messages.json must not contain "Chrome" strings',
    );
    assert(
      failures,
      !/chrome/i.test(sidepanelHtml),
      '[edge] sidepanel.html must not contain "Chrome" strings',
    );
  }

  if (target.name === 'firefox') {
    assert(
      failures,
      !permissions.includes('sidePanel'),
      '[firefox] manifest must not request Chromium-only "sidePanel" permission',
    );
    assert(
      failures,
      manifest.sidebar_action?.default_panel === 'sidepanel.html',
      '[firefox] sidebar_action.default_panel must be "sidepanel.html"',
    );
    assert(
      failures,
      manifest.sidebar_action?.open_at_install === false,
      '[firefox] sidebar_action.open_at_install must be false',
    );

    const gecko = manifest.browser_specific_settings?.gecko;
    assert(
      failures,
      gecko?.id === 'pagepilot@jstillwa.dev',
      `[firefox] browser_specific_settings.gecko.id must be "pagepilot@jstillwa.dev", got ${JSON.stringify(gecko?.id)}`,
    );
    assert(
      failures,
      typeof gecko?.strict_min_version === 'string' &&
        Number.parseFloat(gecko.strict_min_version) >= 140.0,
      `[firefox] strict_min_version must be >= 140.0, got ${gecko?.strict_min_version}`,
    );

    const requiredConsent = gecko?.data_collection_permissions?.required;
    const optionalConsent = gecko?.data_collection_permissions?.optional;
    assert(
      failures,
      Array.isArray(requiredConsent) &&
        requiredConsent.includes('websiteContent') &&
        requiredConsent.includes('browsingActivity'),
      '[firefox] data_collection_permissions.required must include websiteContent and browsingActivity',
    );
    assert(
      failures,
      Array.isArray(optionalConsent),
      '[firefox] data_collection_permissions.optional must be an array',
    );
  } else {
    assert(
      failures,
      permissions.includes('sidePanel'),
      `[${target.name}] permissions must include "sidePanel"`,
    );
    assert(
      failures,
      manifest.side_panel?.default_path === 'sidepanel.html',
      `[${target.name}] side_panel.default_path must be "sidepanel.html"`,
    );
    assert(
      failures,
      !manifest.browser_specific_settings?.gecko,
      `[${target.name}] Chromium manifest must omit browser_specific_settings.gecko`,
    );
  }

  // INV-002: Scan built JS bundles for banned dynamic evaluation primitives
  for (const jsFile of collectJsFiles(target.outDir)) {
    const code = readFileSync(jsFile, 'utf8');
    const match = BANNED_DYNAMIC_CODE_RE.exec(code);
    if (match) {
      failures.push(
        `[${target.name}] INV-002 violation in ${path.relative(ROOT, jsFile)}: matched "${match[0]}"`,
      );
    }
  }
}

function runWebExtLint(firefoxDir, failures) {
  let stdout = '';
  try {
    stdout = execFileSync(
      WEB_EXT_BIN,
      ['lint', '-s', firefoxDir, '--output', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  } catch (err) {
    const out =
      err && typeof err === 'object' && 'stdout' in err
        ? String(err.stdout)
        : '';
    if (out) {
      stdout = out;
    } else {
      throw err;
    }
  }

  const report = JSON.parse(stdout);
  const errorCount = report?.summary?.errors ?? 0;
  if (errorCount > 0) {
    failures.push(
      `[firefox] web-ext lint reported ${errorCount} error(s): ${JSON.stringify(report.errors)}`,
    );
  }
  console.log(
    `web-ext lint: ${errorCount} errors, ${report.summary?.warnings ?? 0} warnings, ${report.summary?.notices ?? 0} notices`,
  );
}

function main() {
  for (const target of TARGETS) {
    console.log(`Building ${target.name} (${target.args.join(' ')})...`);
    execFileSync(WXT_BIN, target.args, {
      cwd: ROOT,
      stdio: 'inherit',
      timeout: 120_000,
    });
  }

  const failures = [];
  for (const target of TARGETS) {
    verifyTarget(target, failures);
  }

  const firefoxTarget = TARGETS.find((t) => t.name === 'firefox');
  if (firefoxTarget) {
    runWebExtLint(firefoxTarget.outDir, failures);
  }

  if (failures.length > 0) {
    console.error('Build verification failed:');
    for (const failure of failures) {
      console.error(` - ${failure}`);
    }
    process.exit(1);
  }

  console.log(
    'All 3 builds (chrome-mv3, edge-mv3, firefox-mv3) passed manifest, bundle, and web-ext lint gates.',
  );
}

try {
  main();
} catch (err) {
  console.error('Build verification harness error:', err);
  process.exit(2);
}
