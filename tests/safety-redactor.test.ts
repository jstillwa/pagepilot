import { describe, expect, it } from 'vitest';
import {
  isLuhnValid,
  redactLogPayload,
  redactReceipt,
  redactSnapshot,
  redactText,
  redactUrl,
} from '../src/safety/redactor';
import { scrubDialogSecretAssignments } from '../src/safety/secret-patterns';

describe('WS-5 redactor (INV-007)', () => {
  it('validates 13-19 digit numbers with Luhn checksum and redacts Luhn-valid numbers in text', () => {
    // 16-digit Visa test number (4111...) and 15-digit Amex test number (3782...)
    expect(isLuhnValid('4111111111111111')).toBe(true);
    expect(isLuhnValid('378282246310005')).toBe(true);
    expect(isLuhnValid('4111111111111112')).toBe(false);
    expect(isLuhnValid('123456789012')).toBe(false); // 12 digits (<13)
    expect(isLuhnValid('0000000000000000')).toBe(false);

    const text =
      'Card 4111-1111-1111-1111 and Amex 3782 822463 10005; order #1234567890123456 is not Luhn.';
    const scrubbed = redactText(text);
    expect(scrubbed).toContain('[REDACTED:CARD]');
    expect(scrubbed).not.toContain('4111');
    expect(scrubbed).not.toContain('3782');
    // Non-Luhn 16-digit tracking number stays intact
    expect(scrubbed).toContain('1234567890123456');
  });

  it('redacts sensitive URL query parameters, fragment tokens, and userinfo while keeping benign params', () => {
    const raw =
      'https://alice:hunter2@app.example/callback?page=2&token=secret123&api_key=k_99&X-Amz-Signature=deadbeef&sort=asc#access_token=jwt_abc&view=grid';
    const scrubbed = redactUrl(raw);
    expect(scrubbed).not.toContain('hunter2');
    expect(scrubbed).not.toContain('secret123');
    expect(scrubbed).not.toContain('k_99');
    expect(scrubbed).not.toContain('deadbeef');
    expect(scrubbed).not.toContain('jwt_abc');
    expect(scrubbed).toContain('page=2');
    expect(scrubbed).toContain('sort=asc');
    expect(scrubbed).toContain('token=REDACTED');
    expect(scrubbed).toContain('api_key=REDACTED');
    expect(scrubbed).toContain('access_token=REDACTED');

    // Hash-router query params and malformed URL fallback
    const hashRouter =
      'https://app.example/#/callback?code=synthetic-secret&tab=profile';
    const scrubbedHash = redactUrl(hashRouter);
    expect(scrubbedHash).toBe(
      'https://app.example/#/callback?code=REDACTED&tab=profile',
    );
    expect(scrubbedHash).not.toContain('synthetic-secret');

    const malformedWithCreds =
      'http://alice:synthetic-secret@example.com:bad/path?token=abc';
    const scrubbedMalformed = redactUrl(malformedWithCreds);
    expect(scrubbedMalformed).toBe('[REDACTED:URL]');
    expect(scrubbedMalformed).not.toContain('synthetic-secret');
    expect(scrubbedMalformed).not.toContain('alice');
  });

  it('redacts password/hidden/file/OTP/cc-*/secret-named snapshot fields and emits bounding rects for screenshot masking', () => {
    const snapshot = [
      {
        ref: 'f0_e1',
        tagName: 'input',
        inputType: 'password',
        name: 'user_pass',
        value: 'SuperSecret!123',
        rect: { x: 10, y: 20, width: 200, height: 32 },
      },
      {
        ref: 'f0_e2',
        tagName: 'input',
        inputType: 'hidden',
        name: 'csrf',
        value: 'csrf-token-val',
        rect: { x: 0, y: 0, width: 1, height: 1 },
      },
      {
        ref: 'f0_e3',
        tagName: 'input',
        inputType: 'file',
        name: 'id_scan',
        value: 'C:\\fakepath\\passport.pdf',
        rect: { x: 10, y: 60, width: 150, height: 30 },
      },
      {
        ref: 'f0_e4',
        tagName: 'input',
        inputType: 'text',
        autocomplete: 'one-time-code',
        value: '918273',
        rect: { x: 10, y: 100, width: 120, height: 30 },
      },
      {
        ref: 'f0_e5',
        tagName: 'input',
        inputType: 'text',
        autocomplete: 'cc-csc',
        value: '842',
        rect: { x: 10, y: 140, width: 80, height: 30 },
      },
      {
        ref: 'f0_e6',
        tagName: 'input',
        inputType: 'text',
        name: 'apiKey',
        value: 'raw-key-value',
        rect: { x: 10, y: 180, width: 220, height: 30 },
      },
      {
        ref: 'f0_e7',
        tagName: 'span',
        textContent: 'Paying with 4111 1111 1111 1111',
        rect: { x: 10, y: 220, width: 240, height: 20 },
      },
      {
        ref: 'f0_e8',
        tagName: 'input',
        inputType: 'text',
        name: 'shipping_address',
        value: '742 Evergreen Terrace',
        rect: { x: 10, y: 260, width: 240, height: 30 },
      },
    ];

    const result = redactSnapshot(snapshot);
    expect(result.redacted[0]?.value).toBe('[REDACTED]');
    expect(result.redacted[1]?.value).toBe('[REDACTED]');
    expect(result.redacted[2]?.value).toBe('[REDACTED]');
    expect(result.redacted[3]?.value).toBe('[REDACTED]');
    expect(result.redacted[4]?.value).toBe('[REDACTED]');
    expect(result.redacted[5]?.value).toBe('[REDACTED]');
    expect(result.redacted[6]?.textContent).toBe('Paying with [REDACTED:CARD]');
    // Benign field ("shipping_address" contains "pin" substring if matched naively, must NOT redact)
    expect(result.redacted[7]?.value).toBe('742 Evergreen Terrace');

    // Original input remains unmutated
    expect(snapshot[0]?.value).toBe('SuperSecret!123');

    // Bounding rects emitted for all 7 sensitive nodes (excluding benign e8)
    expect(result.sensitiveRects).toHaveLength(7);
    expect(result.sensitiveRects.map((r) => [r.ref, r.reason])).toEqual([
      ['f0_e1', 'password_field'],
      ['f0_e2', 'hidden_field'],
      ['f0_e3', 'file_field'],
      ['f0_e4', 'otp_field'],
      ['f0_e5', 'payment_field'],
      ['f0_e6', 'secret_field'],
      ['f0_e7', 'luhn_card_number'],
    ]);

    // Regression: sensitive node text metadata (ariaLabel/accessibleName/placeholder/title)
    // must also scrub literal sensitive values while emitting SensitiveRect
    const leakedMeta = redactSnapshot({
      ref: 'f0_e9',
      tagName: 'input',
      inputType: 'password',
      value: 'synthetic-secret-123',
      ariaLabel: 'Password is synthetic-secret-123',
      title: 'synthetic-secret-123',
      placeholder: 'Enter password: synthetic-secret-123',
      rect: { x: 0, y: 0, width: 100, height: 20 },
    });
    expect(leakedMeta.redacted.value).toBe('[REDACTED]');
    expect(leakedMeta.redacted.ariaLabel).not.toContain('synthetic-secret-123');
    expect(leakedMeta.redacted.title).toBe('[REDACTED]');
    expect(leakedMeta.redacted.placeholder).not.toContain(
      'synthetic-secret-123',
    );
    expect(leakedMeta.sensitiveRects).toHaveLength(1);
    expect(leakedMeta.sensitiveRects[0]?.reason).toBe('password_field');
  });

  it('redacts receipts and log payloads recursively without mutating inputs', () => {
    const receipt = {
      dispatched: true,
      url: 'https://example.com/auth?code=auth_999&tab=1',
      readback: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      apiKey: 'sk-ant-1234567890abcdef123456',
      card: '4111111111111111',
      nested: {
        secret: 'top-secret',
        okField: 'hello',
      },
    };

    const scrubbedReceipt = redactReceipt(receipt);
    const scrubbedLog = redactLogPayload(receipt);

    for (const out of [scrubbedReceipt, scrubbedLog]) {
      expect(out.url).toContain('code=REDACTED');
      expect(out.url).toContain('tab=1');
      expect(out.readback).toBe('[REDACTED:SECRET]');
      expect(out.apiKey).toBe('[REDACTED]');
      expect(out.card).toBe('[REDACTED:CARD]');
      expect(out.nested.secret).toBe('[REDACTED]');
      expect(out.nested.okField).toBe('hello');
    }

    expect(receipt.nested.secret).toBe('top-secret');
  });

  it('redacts sibling value/readback/outlineDiff fields on password/secret-named objects and handles circular references', () => {
    const siblingReceipt = redactReceipt({
      inputType: 'password',
      name: 'password',
      value: 'synthetic-secret-123',
      readbackValue: 'synthetic-secret-readback-val',
      readbackText: 'synthetic-secret-readback-text',
      outlineDiff: {
        beforeName: 'Password',
        afterName: 'Password',
        beforeValue: 'old-secret',
        afterValue: 'new-secret',
      },
      readback: {
        name: 'token',
        value: 'synthetic-token-456',
      },
      hashUrl: 'https://app.example/#/callback?code=synthetic-oauth-code',
      malformedUrl: 'http://alice:synthetic-secret@example.com:bad/path',
    });
    expect(siblingReceipt.value).toBe('[REDACTED]');
    expect(siblingReceipt.readbackValue).toBe('[REDACTED]');
    expect(siblingReceipt.readbackText).toBe('[REDACTED]');
    expect(siblingReceipt.outlineDiff.beforeValue).toBe('[REDACTED]');
    expect(siblingReceipt.outlineDiff.afterValue).toBe('[REDACTED]');
    expect(siblingReceipt.readback.value).toBe('[REDACTED]');
    expect(siblingReceipt.hashUrl).toBe(
      'https://app.example/#/callback?code=REDACTED',
    );
    expect(siblingReceipt.malformedUrl).toBe('[REDACTED:URL]');

    const scrubbedLog = redactLogPayload({
      inputType: 'password',
      name: 'password',
      readbackValue: 'synthetic-secret-123',
      readbackText: 'synthetic-secret-123',
    });
    expect(scrubbedLog.readbackValue).toBe('[REDACTED]');
    expect(scrubbedLog.readbackText).toBe('[REDACTED]');

    const circular: Record<string, unknown> = {
      name: 'apiKey',
      value: 'super-secret-value',
    };
    circular.self = circular;
    const scrubbedCircular = redactLogPayload(circular);
    expect(scrubbedCircular.value).toBe('[REDACTED]');
    expect(scrubbedCircular.self).toBe('[Circular]');
  });

  it('redacts numeric and bigint secrets while preserving outlineDiff and secret-key booleans', () => {
    const scrubbed = redactReceipt({
      pin: 1234,
      otp: 918273n,
      isPassword: true,
      port: 8080,
      inputType: 'password',
      tabId: 42,
      value: 4321,
      readbackValue: 9999n,
      outlineDiff: {
        domChanged: true,
        beforeDisabled: false,
        afterDisabled: false,
        beforeChecked: false,
        beforeValue: 1111,
        afterValue: 2222n,
      },
    });

    expect(scrubbed.pin).toBe('[REDACTED]');
    expect(scrubbed.otp).toBe('[REDACTED]');
    expect(scrubbed.isPassword).toBe(true);
    expect(scrubbed.port).toBe(8080);
    expect(scrubbed.tabId).toBe(42);
    expect(scrubbed.value).toBe('[REDACTED]');
    expect(scrubbed.readbackValue).toBe('[REDACTED]');
    expect(scrubbed.outlineDiff.domChanged).toBe(true);
    expect(scrubbed.outlineDiff.beforeDisabled).toBe(false);
    expect(scrubbed.outlineDiff.afterDisabled).toBe(false);
    expect(scrubbed.outlineDiff.beforeChecked).toBe(false);
    expect(scrubbed.outlineDiff.beforeValue).toBe('[REDACTED]');
    expect(scrubbed.outlineDiff.afterValue).toBe('[REDACTED]');
  });

  it('redacts Bearer tokens with trailing base64 padding, underscore-normalized AWS params, and multi-word EOL dialog passphrases', () => {
    expect(redactText('Authorization: Bearer abcdefghijkl==')).toBe(
      'Authorization: [REDACTED:SECRET]',
    );
    expect(redactText('Authorization: Bearer abcdefghijkl+/')).toBe(
      'Authorization: [REDACTED:SECRET]',
    );

    const awsUrl = redactUrl(
      'https://s3.example.com/bucket/key?x_amz_signature=deadbeef&X-Amz-Security-Token=tok123&page=1',
    );
    expect(awsUrl).toContain('x_amz_signature=REDACTED');
    expect(awsUrl).toContain('X-Amz-Security-Token=REDACTED');
    expect(awsUrl).toContain('page=1');
    expect(awsUrl).not.toContain('deadbeef');
    expect(awsUrl).not.toContain('tok123');

    const dialogScrubbed = scrubDialogSecretAssignments(
      'Passphrase: correct horse battery staple\nRecovery seed is alpha beta gamma\nStatus: ok',
    );
    expect(dialogScrubbed).toContain('Passphrase: [REDACTED]');
    expect(dialogScrubbed).toContain('seed: [REDACTED]');
    expect(dialogScrubbed).toContain('Status: ok');
    expect(dialogScrubbed).not.toContain('correct horse');
    expect(dialogScrubbed).not.toContain('alpha beta');

    // Truncated PEM private key without END marker redacts from BEGIN to end of text
    const truncatedPem =
      'debug prefix -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA_synthetic_truncated_body';
    const scrubbedTruncated = redactText(truncatedPem);
    expect(scrubbedTruncated).toBe('debug prefix [REDACTED:PRIVATE_KEY]');
    expect(scrubbedTruncated).not.toContain('MIIEowIBAAKCAQEA');

    const completeThenTruncated =
      '-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY----- mid -----BEGIN EC PRIVATE KEY-----\nTRUNCATED_SECRET';
    expect(redactText(completeThenTruncated)).toBe(
      '[REDACTED:PRIVATE_KEY] mid [REDACTED:PRIVATE_KEY]',
    );

    // Linear-time private key block handling on thousands of unmatched BEGIN markers
    const unmatchedBegins = '-----BEGIN PRIVATE KEY-----\n'.repeat(5_000);
    const start = performance.now();
    expect(redactText(unmatchedBegins)).toBe('[REDACTED:PRIVATE_KEY]');
    expect(performance.now() - start).toBeLessThan(100);
  });
});
