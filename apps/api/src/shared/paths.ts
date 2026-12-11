import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const contracts = new URL('../../../../contracts/', import.meta.url);

export const contractsDirectory =
  process.env.CONTRACTS_DIR ??
  (existsSync(contracts) ? fileURLToPath(contracts) : '/app/contracts');
