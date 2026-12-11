import { defineConfig } from 'wxt';

const BASE_PERMISSIONS = [
  'activeTab',
  'scripting',
  'tabs',
  'webNavigation',
  'declarativeNetRequest',
  'storage',
  'alarms',
] as const;

const OPTIONAL_HOST_PERMISSIONS = [
  '<all_urls>',
  'http://localhost/*',
  'http://127.0.0.1/*',
];

export default defineConfig({
  vite: () => ({
    build: {
      minify: false,
    },
  }),
  manifest: ({ browser }) => {
    const isFirefox = browser === 'firefox';

    return {
      name: '__MSG_extName__',
      description: '__MSG_extDescription__',
      default_locale: 'en',
      permissions: isFirefox
        ? [...BASE_PERMISSIONS]
        : [...BASE_PERMISSIONS, 'sidePanel'],
      optional_host_permissions: [...OPTIONAL_HOST_PERMISSIONS],
      content_security_policy: {
        extension_pages: "script-src 'self'; object-src 'self'",
      },
      ...(isFirefox
        ? {
            browser_specific_settings: {
              gecko: {
                id: 'byok-browser-agent@nucleix.dev',
                strict_min_version: '140.0',
                data_collection_permissions: {
                  required: ['websiteContent', 'browsingActivity'],
                  optional: [],
                },
              },
            },
          }
        : {}),
    };
  },
});
