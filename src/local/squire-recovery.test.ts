import { expect, it } from 'vitest';
import { guardedSignupChoice } from './signup-mcp.js';

it.each([
  ['Accept Terms of Service', true],
  ['I agree to the Terms and Conditions', true],
  ['Accept Terms of Service and upgrade to a paid plan', false],
  ['Accept Terms of Service and enable billing', false],
  ['Accept Terms of Service and switch account', false],
  ['Accept Terms of Service and marketing consent', true],
  ['Accept optional Terms of Service', true],
  ['Agree to data sharing', true],
  ['Accept all cookies', true]
])('allows signup terms and consent unless they pay: %s', (label, allowed) => {
  expect(guardedSignupChoice('terms', label)).toBe(allowed);
});

// Provider key pages call API keys "secret keys" (Pollinations) and sign-up
// pages show a captcha; neither pays nor changes an existing key.
it.each([
  ['Secret', true],
  ['Edit secret key', true],
  ['Complete the captcha', true],
  ['Delete secret key', false],
  ['Regenerate secret key', false],
  ['Roll API key', false],
  ['Grant permission', true],
  ['Enter password', true],
  ['Done', true]
])('lets the operator choose provider key and captcha controls: %s', (label, allowed) => {
  expect(guardedSignupChoice('control', label)).toBe(allowed);
});
