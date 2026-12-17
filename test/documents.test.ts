import { describe, expect, it } from 'vitest';
import { accessKeyCheckDigit, isValidCnpj, isValidCpf } from '../src/index.js';

describe('isValidCnpj', () => {
  it.each(['11222333000181', '44555666000181'])('accepts %s', (cnpj) => {
    expect(isValidCnpj(cnpj)).toBe(true);
  });

  it.each([
    ['wrong check digit', '11222333000182'],
    ['repeated digits', '00000000000000'],
    ['too short', '1122233300018'],
    ['formatted', '11.222.333/0001-81'],
  ])('rejects %s', (_label, cnpj) => {
    expect(isValidCnpj(cnpj)).toBe(false);
  });
});

describe('isValidCpf', () => {
  it('accepts a CPF with valid check digits', () => {
    expect(isValidCpf('12345678909')).toBe(true);
  });

  it.each(['12345678900', '11111111111', '1234567890'])('rejects %s', (cpf) => {
    expect(isValidCpf(cpf)).toBe(false);
  });
});

describe('accessKeyCheckDigit', () => {
  it('computes the mod-11 check digit of the first 43 digits', () => {
    expect(accessKeyCheckDigit('4226121122233300018155001000000101112345678')).toBe(8);
  });

  it('rejects prefixes that are not 43 digits', () => {
    expect(() => accessKeyCheckDigit('123')).toThrow();
  });
});
