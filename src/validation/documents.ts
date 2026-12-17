/** Check-digit helpers for Brazilian identifiers. Pure functions, no I/O. */

const onlyDigits = (value: string): boolean => /^\d+$/.test(value);
const allSame = (value: string): boolean => /^(\d)\1+$/.test(value);

function mod11(digits: number[], weights: number[]): number {
  const sum = digits.reduce((acc, d, i) => acc + d * (weights[i] ?? 0), 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

/** Validates a 14-digit CNPJ (numeric format) using the official mod-11 check digits. */
export function isValidCnpj(cnpj: string): boolean {
  if (cnpj.length !== 14 || !onlyDigits(cnpj) || allSame(cnpj)) return false;
  const d = [...cnpj].map(Number);
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const w2 = [6, ...w1];
  return mod11(d.slice(0, 12), w1) === d[12] && mod11(d.slice(0, 13), w2) === d[13];
}

/** Validates an 11-digit CPF using its two check digits. */
export function isValidCpf(cpf: string): boolean {
  if (cpf.length !== 11 || !onlyDigits(cpf) || allSame(cpf)) return false;
  const d = [...cpf].map(Number);
  const check = (len: number): number => {
    const sum = d.slice(0, len).reduce((acc, digit, i) => acc + digit * (len + 1 - i), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return check(9) === d[9] && check(10) === d[10];
}

/** Check digit (cDV) of the 44-digit NF-e access key, computed over its first 43 digits. */
export function accessKeyCheckDigit(first43: string): number {
  if (first43.length !== 43 || !onlyDigits(first43)) {
    throw new Error('access key prefix must have 43 digits');
  }
  let sum = 0;
  let weight = 2;
  for (let i = first43.length - 1; i >= 0; i--) {
    sum += Number(first43[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

/** IBGE numeric codes for each state, used as the first two digits of the access key. */
export const UF_IBGE_CODES: Readonly<Record<string, string>> = {
  RO: '11', AC: '12', AM: '13', RR: '14', PA: '15', AP: '16', TO: '17',
  MA: '21', PI: '22', CE: '23', RN: '24', PB: '25', PE: '26', AL: '27', SE: '28', BA: '29',
  MG: '31', ES: '32', RJ: '33', SP: '35',
  PR: '41', SC: '42', RS: '43',
  MS: '50', MT: '51', GO: '52', DF: '53',
};
