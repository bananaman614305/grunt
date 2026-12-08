import { auditPiTurn as auditTurn, type PiTurnOptions } from 'veritaserum/pi';
import { readSquireJevProxy } from './signup-session.js';

export async function auditPiTurn(options: PiTurnOptions) {
  const jevProxy = process.env.TYPESAFE_API_KEY?.trim() ? undefined : await readSquireJevProxy();
  return auditTurn(jevProxy ? { ...options, jevProxy } : options);
}
