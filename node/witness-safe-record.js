// Safe snapshots for untrusted JavaScript records.
// Unlike structuredClone(), this inspects property descriptors before reading
// values, so accessor getters are rejected without being executed.
function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

export function readOwnDataProperty(record, key, code = "WITNESS_UNTRUSTED_RECORD_INVALID") {
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      Object.getPrototypeOf(record) !== Object.prototype ||
      Object.getOwnPropertySymbols(record).length !== 0) fail(code);
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) fail(code);
  return descriptor.value;
}

export function readOwnDataProperties(
  record,
  requiredKeys,
  optionalKeys = [],
  code = "WITNESS_UNTRUSTED_RECORD_INVALID",
) {
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      Object.getPrototypeOf(record) !== Object.prototype ||
      Object.getOwnPropertySymbols(record).length !== 0) fail(code);
  const descriptors = Object.getOwnPropertyDescriptors(record);
  const actual = Object.keys(descriptors).sort();
  const required = [...requiredKeys].sort();
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  if (required.some((key) => !Object.hasOwn(descriptors, key)) ||
      actual.some((key) => !allowed.has(key))) fail(code);
  const result = {};
  for (const key of actual) {
    const descriptor = descriptors[key];
    if (!descriptor.enumerable || !("value" in descriptor)) fail(code);
    Object.defineProperty(result, key, {
      configurable: false,
      enumerable: true,
      writable: false,
      value: descriptor.value,
    });
  }
  return Object.freeze(result);
}

export function readDataMethod(target, name, code = "WITNESS_PROVIDER_METHOD_INVALID") {
  if (!target || typeof target !== "object" || Array.isArray(target)) fail(code);
  let current = target;
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) {
      if (!("value" in descriptor) || typeof descriptor.value !== "function") fail(code);
      return descriptor.value.bind(target);
    }
    current = Object.getPrototypeOf(current);
  }
  fail(code);
}

export function clonePlainData(
  value,
  { code = "WITNESS_UNTRUSTED_RECORD_INVALID", maxDepth = 16, maxNodes = 10000, maxArrayLength = 1024, maxStringLength = 1048576 } = {},
) {
  let nodes = 0;
  const active = new WeakSet();

  function clone(input, depth) {
    nodes += 1;
    if (nodes > maxNodes || depth > maxDepth) fail(code);
    if (input === null || typeof input === "boolean") return input;
    if (typeof input === "string") {
      if (input.length > maxStringLength) fail(code);
      return input;
    }
    if (typeof input === "number") {
      if (!Number.isFinite(input)) fail(code);
      return input;
    }
    if (typeof input !== "object") fail(code);
    if (active.has(input)) fail(code);
    active.add(input);
    try {
      if (Array.isArray(input)) {
        if (Object.getPrototypeOf(input) !== Array.prototype ||
            Object.getOwnPropertySymbols(input).length !== 0 ||
            input.length > maxArrayLength) fail(code);
        const descriptors = Object.getOwnPropertyDescriptors(input);
        const keys = Object.keys(descriptors);
        if (keys.length !== input.length + 1 || !Object.hasOwn(descriptors, "length")) fail(code);
        const lengthDescriptor = descriptors.length;
        if (lengthDescriptor.enumerable || !("value" in lengthDescriptor) ||
            lengthDescriptor.value !== input.length) fail(code);
        const result = [];
        for (let index = 0; index < input.length; index += 1) {
          const descriptor = descriptors[String(index)];
          if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) fail(code);
          result.push(clone(descriptor.value, depth + 1));
        }
        return Object.freeze(result);
      }

      if (Object.getPrototypeOf(input) !== Object.prototype ||
          Object.getOwnPropertySymbols(input).length !== 0) fail(code);
      const descriptors = Object.getOwnPropertyDescriptors(input);
      const keys = Object.keys(descriptors);
      if (keys.length > 1024) fail(code);
      const result = {};
      for (const key of keys) {
        const descriptor = descriptors[key];
        if (!descriptor.enumerable || !("value" in descriptor)) fail(code);
        Object.defineProperty(result, key, {
          configurable: false,
          enumerable: true,
          writable: false,
          value: clone(descriptor.value, depth + 1),
        });
      }
      return Object.freeze(result);
    } finally {
      active.delete(input);
    }
  }

  return clone(value, 0);
}
