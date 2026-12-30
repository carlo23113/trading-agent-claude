import type { Api } from '@xau/contracts';
import { encode } from 'uqr';

type Schemas = Api.components['schemas'];
export type Mfa = Schemas['MfaDto'];
export type MfaSetup = Schemas['MfaSetupDto'];
export type RecoveryCodes = Schemas['RecoveryCodesDto'];

/** An SVG path of one square per dark module, drawn here so the secret goes nowhere else. */
export function qrPath(text: string): { size: number; path: string } {
  const { data, size } = encode(text, { border: 4 });
  const path = data
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  return { size, path };
}
export const grouped = (secret: string): string => secret.match(/.{1,4}/g)?.join(' ') ?? '';
