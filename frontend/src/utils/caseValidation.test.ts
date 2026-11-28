import { describe, expect, it } from 'vitest';
import { COMPANY_NAME_COUNT_FROM, MAX_COMPANY_NAME_LENGTH, validateCompanyName } from './caseValidation';

describe('validateCompanyName', () => {
  it('accepts an ordinary name', () => {
    expect(validateCompanyName('Acme Pte Ltd')).toBeNull();
  });

  it.each(['', ' ', '   \t\n'])('requires a name (%j)', (name) => {
    expect(validateCompanyName(name)).toBe('Company name is required.');
  });

  it('accepts a name of exactly the maximum length', () => {
    expect(validateCompanyName('a'.repeat(MAX_COMPANY_NAME_LENGTH))).toBeNull();
  });

  it('rejects a name one character over the maximum', () => {
    expect(validateCompanyName('a'.repeat(MAX_COMPANY_NAME_LENGTH + 1))).toBe(
      `Company name must be ${MAX_COMPANY_NAME_LENGTH} characters or fewer.`,
    );
  });

  it('counts the raw length, so padding spaces can push a name over the limit', () => {
    expect(validateCompanyName(`x${' '.repeat(MAX_COMPANY_NAME_LENGTH)}`)).not.toBeNull();
  });

  it('shows the character count before the limit is reached', () => {
    expect(COMPANY_NAME_COUNT_FROM).toBeLessThan(MAX_COMPANY_NAME_LENGTH);
  });
});
