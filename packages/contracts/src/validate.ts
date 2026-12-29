import { Ajv, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import { schemas, type ContractMap, type ContractName } from './generated/schemas.js';
import { semanticIssues } from './semantics.js';

export interface ContractIssue {
  path: string;
  message: string;
}

export class ContractError extends Error {
  constructor(
    readonly contract: ContractName,
    readonly issues: ContractIssue[],
  ) {
    super(`${contract}: ${issues.map((i) => `${i.path || '/'} ${i.message}`).join('; ')}`);
    this.name = 'ContractError';
  }
}

const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
// ajv-formats is CommonJS; its callable default sits one level down under NodeNext.
addFormatsModule.default(ajv);

// Contracts reference each other, so all are registered before any is compiled.
const names = Object.keys(schemas) as ContractName[];
for (const name of names) ajv.addSchema(schemas[name], name);
const validators = new Map<ContractName, ValidateFunction>(
  names.map((name) => [name, ajv.getSchema(name)!]),
);

/** Validates shape, then cross-field rules. Throws; never returns a partial value. */
export function parseContract<N extends ContractName>(name: N, input: unknown): ContractMap[N] {
  const validate = validators.get(name);
  if (!validate) throw new Error(`Unknown contract ${name}`);
  if (!validate(input)) {
    throw new ContractError(
      name,
      (validate.errors ?? []).map((e) => ({
        path: e.instancePath,
        message: e.message ?? 'is invalid',
      })),
    );
  }
  const value = input as ContractMap[N];
  const issues = semanticIssues(name, value);
  if (issues.length > 0) throw new ContractError(name, issues);
  return value;
}
