'use strict';
// Resolve local schema references/composition conservatively for the isolated probe.
function resolve(schema, spec, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return {};
  const next = new Set(seen).add(schema);
  if (schema.$ref) {
    if (!schema.$ref.startsWith('#/')) return {};
    const target = schema.$ref.slice(2).split('/').reduce((v, k) => v?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
    return resolve(target, spec, next);
  }
  const out = { ...schema, properties: { ...schema.properties } };
  for (const member of schema.allOf || []) {
    const item = resolve(member, spec, next);
    Object.assign(out.properties, item.properties);
    if (item.type) out.type = item.type;
  }
  if (!out.type && schema.anyOf) {
    const members = schema.anyOf.map((s) => resolve(s, spec, next)).filter((s) => s.type !== 'null');
    if (members.length === 1) return resolve(members[0], spec, next);
  }
  return out;
}
module.exports = { resolve };
