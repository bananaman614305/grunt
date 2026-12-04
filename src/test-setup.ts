import { afterEach } from 'vitest';
import { forgetServedContexts } from './model-gate.js';

// Served context sizes are process-wide; each test starts without any.
afterEach(() => forgetServedContexts());
