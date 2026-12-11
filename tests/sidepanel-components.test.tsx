import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionReceiptCard } from '../entrypoints/sidepanel/components/ActionReceiptCard';
import { HitlCard } from '../entrypoints/sidepanel/components/HitlCard';
import { ProminentDisclosure } from '../entrypoints/sidepanel/components/ProminentDisclosure';
import { SafeMarkdown } from '../entrypoints/sidepanel/components/SafeMarkdown';
import { PBKDF2_ITERATIONS } from '../src/vault/crypto';

function getByTestId(container: HTMLElement, testId: string): HTMLElement {
  const el = container.querySelector(`[data-testid="${testId}"]`);
  if (!el) {
    throw new Error(`Element with data-testid="${testId}" not found.`);
  }
  return el as HTMLElement;
}

describe('Sidepanel components regression suite (W0-B)', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  describe('SafeMarkdown', () => {
    it('does not hang on streamed partial headings "# ", "## ", "### "', () => {
      for (const partial of [
        '# ',
        '## ',
        '### ',
        '#   ',
        '# \n## \n### \nBody text',
        '# \r\n## \r\n### \r\n- \r\n1. ',
      ]) {
        act(() => {
          render(<SafeMarkdown text={partial} />, container);
        });
        expect(container.querySelector('.safe-markdown')).toBeTruthy();
      }

      expect(container.querySelector('h3.md-h1')).toBeTruthy();
      expect(container.querySelector('h4.md-h2')).toBeTruthy();
      expect(container.querySelector('h5.md-h3')).toBeTruthy();
      expect(container.querySelector('ul.md-list li')).toBeTruthy();
      expect(container.querySelector('ol.md-list li')).toBeTruthy();
    });

    it('transitions cleanly between empty and non-empty text with useMemo', () => {
      act(() => {
        render(<SafeMarkdown text="" />, container);
      });
      expect(container.innerHTML).toBe('');

      act(() => {
        render(<SafeMarkdown text="## Hello **world**" />, container);
      });
      const h4 = container.querySelector('h4.md-h2');
      expect(h4?.textContent).toBe('Hello world');
      expect(h4?.querySelector('strong')?.textContent).toBe('world');
    });

    it('renders CRLF headings, unified ul/ol lists, code blocks, and inline tokens safely', () => {
      const md = [
        '# Title `one`',
        '## Subtitle *two*',
        '### Section **three**',
        '- Alpha',
        '* Beta',
        '1. First',
        '2. Second [wiki](https://en.wikipedia.org/wiki/Foo_(bar))',
        'Image ![](https://cdn.example/pixel.png) and ![logo](https://cdn.example/a.png)',
        'Bad links [js](javascript:alert(1)) [data](data:text/html,<script>alert(1)</script>)',
        'Raw <img src=x onerror=alert(1)> <script>alert(2)</script>',
        '```ts',
        'const safe = true;',
        '```',
      ].join('\r\n');

      act(() => {
        render(<SafeMarkdown text={md} />, container);
      });

      expect(container.querySelector('h3.md-h1 code')?.textContent).toBe('one');
      expect(container.querySelector('h4.md-h2 em')?.textContent).toBe('two');
      expect(container.querySelector('h5.md-h3 strong')?.textContent).toBe(
        'three',
      );
      expect(container.querySelectorAll('ul.md-list li')).toHaveLength(2);
      expect(container.querySelectorAll('ol.md-list li')).toHaveLength(2);
      expect(container.querySelectorAll('img')).toHaveLength(0);
      expect(container.querySelectorAll('script')).toHaveLength(0);
      expect(
        container.querySelector(
          'a[href="https://en.wikipedia.org/wiki/Foo_(bar)"]',
        ),
      ).toBeTruthy();
      expect(
        container.querySelectorAll('[data-blocked-image="true"]'),
      ).toHaveLength(2);
      expect(
        container.querySelectorAll('[data-blocked-link="true"]'),
      ).toHaveLength(2);
      expect(container.querySelector('pre.code-block code')?.textContent).toBe(
        'const safe = true;',
      );
    });
  });

  describe('ActionReceiptCard', () => {
    it('hides ask_user reply fields and redacts raw secrets in summary, errorCode, and receipt data (INV-007)', () => {
      const rawApiKey = 'sk-ant-api03-secretvalue1234567890';
      const rawBearer = 'Bearer secret_bearer_token_abcdef';
      const rawPassword = 'super-secret-password-value';
      const rawPassphrase = 'Passphrase: correct horse battery staple';
      const customKey = 'custom_live_key_998877665544332211';

      act(() => {
        render(
          <ActionReceiptCard
            receipt={{
              id: 'rcpt-secret-1',
              turn: 3,
              tool: 'ask_user',
              tabId: 7,
              ok: false,
              summary: `User provided ${rawApiKey} for https://app.example/cb?access_token=tok123`,
              errorCode: `ERR:${rawApiKey}`,
              data: {
                ok: true,
                response: `${rawPassphrase} and ${customKey}`,
                userResponse: `My key is ${rawApiKey} and auth ${rawBearer}`,
                password: rawPassword,
                nested: {
                  redirectUrl: 'https://auth.example/done?code=oauth_secret_99',
                  elementCount: 4,
                },
              },
              timestamp: 1_700_000_000_000,
            }}
          />,
          container,
        );
      });

      expect(container.textContent).not.toContain(rawApiKey);
      expect(container.textContent).not.toContain('tok123');
      expect(container.textContent).toContain('[REDACTED:SECRET]');

      act(() => {
        container
          .querySelector<HTMLButtonElement>('button.receipt-toggle')
          ?.click();
      });

      const details = getByTestId(container, 'receipt-details');
      expect(details.textContent).not.toContain(rawPassphrase);
      expect(details.textContent).not.toContain('correct horse battery staple');
      expect(details.textContent).not.toContain(customKey);
      expect(details.textContent).not.toContain(rawApiKey);
      expect(details.textContent).not.toContain('secret_bearer_token_abcdef');
      expect(details.textContent).not.toContain(rawPassword);
      expect(details.textContent).not.toContain('oauth_secret_99');
      expect(details.textContent).toContain('[User reply hidden]');
      expect(details.textContent).toContain('[REDACTED]');
      expect(details.textContent).toContain('elementCount');
      expect(details.textContent).toContain('https://auth.example/done');
    });

    it('redacts token-shaped secrets in non-ask_user receipt data via redactReceipt', () => {
      const rawBearer = 'Bearer secret_bearer_token_abcdef';
      act(() => {
        render(
          <ActionReceiptCard
            receipt={{
              id: 'rcpt-read-1',
              turn: 2,
              tool: 'read_page',
              ok: true,
              summary: 'Read page ok',
              data: {
                authHeader: rawBearer,
                note: `Header was ${rawBearer}`,
                elementCount: 12,
              },
              timestamp: 1_700_000_000_000,
            }}
          />,
          container,
        );
      });

      act(() => {
        container
          .querySelector<HTMLButtonElement>('button.receipt-toggle')
          ?.click();
      });

      const details = getByTestId(container, 'receipt-details');
      expect(details.textContent).not.toContain('secret_bearer_token_abcdef');
      expect(details.textContent).toContain('[REDACTED]');
      expect(details.textContent).toContain('[REDACTED:SECRET]');
      expect(details.textContent).toContain('elementCount');
    });

    it('omits receipt-json when data is undefined', () => {
      act(() => {
        render(
          <ActionReceiptCard
            receipt={{
              id: 'rcpt-nodata',
              turn: 1,
              tool: 'read_page',
              ok: true,
              summary: 'Read page ok',
              timestamp: 1_700_000_000_000,
            }}
          />,
          container,
        );
      });

      act(() => {
        container
          .querySelector<HTMLButtonElement>('button.receipt-toggle')
          ?.click();
      });

      expect(getByTestId(container, 'receipt-details')).toBeTruthy();
      expect(container.querySelector('.receipt-json')).toBeNull();
    });
  });

  describe('HitlCard', () => {
    it('keeps alertdialog ARIA on unresolved cards and drops role/aria-live on resolved history', () => {
      const onResolve = vi.fn();

      act(() => {
        render(
          <HitlCard
            request={{
              id: 'hitl-1',
              sessionId: 'sess-1',
              kind: 'takeover',
              tool: 'click',
              reasons: ['PAYMENT_OR_CHECKOUT'],
              summary: 'Complete checkout',
            }}
            onResolve={onResolve}
          />,
          container,
        );
      });

      const activeCard = getByTestId(container, 'hitl-card-takeover');
      expect(activeCard.getAttribute('role')).toBe('alertdialog');
      expect(activeCard.getAttribute('aria-modal')).toBe('false');
      expect(activeCard.getAttribute('aria-live')).toBe('assertive');
      expect(activeCard.getAttribute('aria-labelledby')).toBe(
        'hitl-title-hitl-1',
      );
      expect(activeCard.getAttribute('aria-describedby')).toBe(
        'hitl-summary-hitl-1',
      );
      expect(getByTestId(container, 'hitl-approve-btn').textContent).toBe(
        'I Completed This Step',
      );
      expect(getByTestId(container, 'hitl-reject-btn').textContent).toBe(
        'Cancel',
      );

      act(() => {
        getByTestId(container, 'hitl-reject-btn').click();
      });
      expect(onResolve).toHaveBeenCalledWith('hitl-1', {
        approved: false,
        reason: 'User cancelled takeover.',
      });

      act(() => {
        render(
          <HitlCard
            request={{
              id: 'hitl-1',
              sessionId: 'sess-1',
              kind: 'takeover',
              tool: 'click',
              reasons: ['PAYMENT_OR_CHECKOUT'],
              summary: 'Complete checkout',
            }}
            resolution={{ approved: true }}
            onResolve={onResolve}
          />,
          container,
        );
      });

      const resolvedCard = getByTestId(container, 'hitl-card-takeover');
      expect(resolvedCard.getAttribute('role')).toBeNull();
      expect(resolvedCard.getAttribute('aria-modal')).toBeNull();
      expect(resolvedCard.getAttribute('aria-live')).toBeNull();
      expect(resolvedCard.getAttribute('aria-labelledby')).toBe(
        'hitl-title-hitl-1',
      );
      expect(resolvedCard.getAttribute('aria-describedby')).toBe(
        'hitl-summary-hitl-1',
      );
      expect(getByTestId(container, 'hitl-resolution-badge').textContent).toBe(
        'Completed',
      );
    });

    it('handles ask_user submit, dismiss, and omits userResponse on resolved history (INV-007)', () => {
      const onResolve = vi.fn();

      act(() => {
        render(
          <HitlCard
            request={{
              id: 'hitl-ask',
              sessionId: 'sess-1',
              kind: 'ask_user',
              tool: 'ask_user',
              reasons: [],
              summary: 'Need input',
              prompt: 'Which account?',
            }}
            onResolve={onResolve}
          />,
          container,
        );
      });

      const input = getByTestId(
        container,
        'hitl-ask-input',
      ) as HTMLInputElement;
      act(() => {
        input.value = 'Primary account';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        container
          .querySelector('form.hitl-ask-form')
          ?.dispatchEvent(new Event('submit', { bubbles: true }));
      });

      expect(onResolve).toHaveBeenCalledWith('hitl-ask', {
        approved: true,
        userResponse: 'Primary account',
      });

      act(() => {
        getByTestId(container, 'hitl-reject-btn').click();
      });
      expect(onResolve).toHaveBeenCalledWith('hitl-ask', {
        approved: false,
        reason: 'User dismissed prompt.',
      });

      const passphraseReply = 'Passphrase: correct horse battery staple';
      const customKeyReply = 'custom_live_key_998877665544332211';

      act(() => {
        render(
          <HitlCard
            request={{
              id: 'hitl-ask',
              sessionId: 'sess-1',
              kind: 'ask_user',
              tool: 'ask_user',
              reasons: [],
              summary: 'Need input',
              prompt: 'Which account?',
            }}
            resolution={{
              approved: true,
              userResponse: `${passphraseReply} ${customKeyReply}`,
            }}
            onResolve={onResolve}
          />,
          container,
        );
      });

      expect(getByTestId(container, 'hitl-resolution-badge').textContent).toBe(
        'Replied',
      );
      expect(container.textContent).toContain('Reply submitted');
      expect(container.textContent).not.toContain(passphraseReply);
      expect(container.textContent).not.toContain(
        'correct horse battery staple',
      );
      expect(container.textContent).not.toContain(customKeyReply);
    });

    it('distinguishes destructive and non-destructive confirm buttons', () => {
      act(() => {
        render(
          <HitlCard
            request={{
              id: 'hitl-confirm-safe',
              sessionId: 'sess-1',
              kind: 'confirm',
              tool: 'click',
              reasons: ['PUBLISH_OR_SUBMIT'],
              summary: 'Submit form',
            }}
            onResolve={() => {}}
          />,
          container,
        );
      });
      const safeApprove = getByTestId(container, 'hitl-approve-btn');
      expect(safeApprove.textContent).toBe('Approve Action');
      expect(safeApprove.className).toContain('btn-caution');

      act(() => {
        render(
          <HitlCard
            request={{
              id: 'hitl-confirm-danger',
              sessionId: 'sess-1',
              kind: 'confirm',
              tool: 'click',
              reasons: ['DESTRUCTIVE_ACTION'],
              summary: 'Delete account',
            }}
            onResolve={() => {}}
          />,
          container,
        );
      });
      const dangerApprove = getByTestId(container, 'hitl-approve-btn');
      expect(dangerApprove.textContent).toBe('Confirm Destructive Action');
      expect(dangerApprove.className).toContain('btn-danger');
    });
  });

  describe('ProminentDisclosure', () => {
    it('interpolates PBKDF2_ITERATIONS and handles acceptance state', () => {
      const onAccept = vi.fn();

      act(() => {
        render(<ProminentDisclosure onAccept={onAccept} />, container);
      });

      const root = getByTestId(container, 'prominent-disclosure');
      expect(root.textContent).toContain(
        `PBKDF2-SHA256, ${PBKDF2_ITERATIONS.toLocaleString('en-US')} iterations`,
      );

      const btn = getByTestId(
        container,
        'accept-disclosure-btn',
      ) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
      expect(btn.textContent).toBe('I Understand & Continue');

      act(() => {
        btn.click();
      });
      expect(onAccept).toHaveBeenCalledTimes(1);

      act(() => {
        render(<ProminentDisclosure onAccept={onAccept} busy />, container);
      });
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe('Saving...');
    });
  });
});
