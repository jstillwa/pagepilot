import { readFileSync } from 'node:fs';
import path from 'node:path';
import { render } from 'preact';
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { SidePanelApp } from '../entrypoints/sidepanel/main';
import wxtConfig from '../wxt.config';

describe('WS-1 scaffold invariants', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    document.body.innerHTML = '';
  });

  it('supports WXT fakeBrowser storage in Vitest', async () => {
    await fakeBrowser.storage.local.set({ probe: 'ok' });
    const stored = await fakeBrowser.storage.local.get('probe');
    expect(stored.probe).toBe('ok');
  });

  it('renders SidePanelApp cleanly with Preact in happy-dom', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(<SidePanelApp />, container);

    expect(container.querySelector('h1')?.textContent).toBe('PagePilot');
    expect(container.querySelectorAll('script')).toHaveLength(0);
  });

  it('defines browser-neutral locales with zero Chrome strings', () => {
    const messagesPath = path.resolve(
      process.cwd(),
      'public/_locales/en/messages.json',
    );
    const raw = readFileSync(messagesPath, 'utf8');
    const messages = JSON.parse(raw) as {
      extName: { message: string };
      extDescription: { message: string };
    };

    expect(messages.extName.message).toBe('PagePilot');
    expect(messages.extDescription.message).toBe(
      'Cross-browser bring-your-own-key agentic browser assistant.',
    );
    expect(raw).not.toMatch(/chrome/i);
  });

  it('produces compliant multi-browser MV3 manifests in wxt.config.ts', async () => {
    const manifestFactory = wxtConfig.manifest;
    expect(typeof manifestFactory).toBe('function');
    if (typeof manifestFactory !== 'function') return;

    const commonEnv = {
      command: 'build' as const,
      mode: 'production',
      manifestVersion: 3 as const,
    };

    const chromeManifest = await manifestFactory({
      ...commonEnv,
      browser: 'chrome',
    });
    const edgeManifest = await manifestFactory({
      ...commonEnv,
      browser: 'edge',
    });
    const firefoxManifest = await manifestFactory({
      ...commonEnv,
      browser: 'firefox',
    });

    for (const m of [chromeManifest, edgeManifest, firefoxManifest]) {
      expect(m.permissions).not.toContain('debugger');
      expect(m.content_security_policy?.extension_pages).toBe(
        "script-src 'self'; object-src 'self'",
      );
      expect(m.optional_host_permissions).toEqual([
        '<all_urls>',
        'http://localhost/*',
        'http://127.0.0.1/*',
      ]);
    }

    expect(chromeManifest.permissions).toContain('sidePanel');
    expect(edgeManifest.permissions).toContain('sidePanel');
    expect(firefoxManifest.permissions).not.toContain('sidePanel');
    expect(firefoxManifest.browser_specific_settings?.gecko).toMatchObject({
      id: 'pagepilot@jstillwa.dev',
      strict_min_version: '140.0',
      data_collection_permissions: {
        required: ['websiteContent', 'browsingActivity'],
        optional: [],
      },
    });
  });
});
