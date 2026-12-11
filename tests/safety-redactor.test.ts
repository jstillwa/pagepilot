import { describe, expect, it } from 'vitest';
import {
  isLuhnValid,
  redactLogPayload,
  redactReceipt,
  redactSnapshot,
  redactText,
  redactUrl,
} from '../src/safety/redactor';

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
});
