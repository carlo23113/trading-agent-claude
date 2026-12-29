import { schemas } from '@xau/contracts';

type Name = keyof typeof schemas;

/**
 * A shared contract as an OpenAPI schema, so the client type cannot drift from the contract.
 * References to other contracts are inlined.
 */
export const contract = (name: Name): object => inline(schemas[name]) as object;
export const nullable = (name: Name): object => ({ anyOf: [contract(name), { type: 'null' }] });

function inline(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(inline);
  if (typeof node !== 'object' || node === null) return node;
  if ('$ref' in node) return contract(String(node.$ref).replace('.schema.json', '') as Name);
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => !(['$schema', '$id', 'title'].includes(key) && isText(value)))
      .map(([key, value]) => [key, inline(value)]),
  );
}
const isText = (value: unknown): boolean => typeof value === 'string';
