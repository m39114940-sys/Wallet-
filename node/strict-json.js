// Parse JSON while rejecting duplicate object keys at every nesting level.
// JSON.parse alone silently keeps the last occurrence, which can hide conflicting
// operator-supplied Genesis or validator-roster fields.
export function parseJsonWithoutDuplicateKeys(source) {
  if (typeof source !== "string") throw new TypeError("JSON_SOURCE_INVALID");
  let index = 0;
  const isWhitespace = (char) => char === " " || char === "\t" || char === "\n" || char === "\r";
  const fail = (code) => {
    const error = new SyntaxError(code);
    error.code = code;
    throw error;
  };
  const whitespace = () => {
    while (index < source.length && isWhitespace(source[index])) index += 1;
  };
  const parseString = () => {
    const start = index;
    if (source[index] !== '"') fail("JSON_STRING_EXPECTED");
    index += 1;
    while (index < source.length) {
      const char = source[index];
      if (char === '"') {
        index += 1;
        try {
          return JSON.parse(source.slice(start, index));
        } catch {
          fail("JSON_STRING_INVALID");
        }
      }
      if (char === String.fromCharCode(92)) index += 2;
      else index += 1;
    }
    fail("JSON_STRING_UNTERMINATED");
  };

  const parseValue = (depth = 0) => {
    if (depth > 256) fail("JSON_NESTING_TOO_DEEP");
    whitespace();
    const char = source[index];
    if (char === "{") {
      index += 1;
      whitespace();
      const keys = new Set();
      if (source[index] === "}") {
        index += 1;
        return;
      }
      for (;;) {
        whitespace();
        const key = parseString();
        if (keys.has(key)) fail("JSON_DUPLICATE_OBJECT_KEY");
        keys.add(key);
        whitespace();
        if (source[index] !== ":") fail("JSON_OBJECT_COLON_EXPECTED");
        index += 1;
        parseValue(depth + 1);
        whitespace();
        if (source[index] === "}") {
          index += 1;
          return;
        }
        if (source[index] !== ",") fail("JSON_OBJECT_SEPARATOR_EXPECTED");
        index += 1;
      }
    }
    if (char === "[") {
      index += 1;
      whitespace();
      if (source[index] === "]") {
        index += 1;
        return;
      }
      for (;;) {
        parseValue(depth + 1);
        whitespace();
        if (source[index] === "]") {
          index += 1;
          return;
        }
        if (source[index] !== ",") fail("JSON_ARRAY_SEPARATOR_EXPECTED");
        index += 1;
      }
    }
    if (char === '"') {
      parseString();
      return;
    }
    const start = index;
    while (index < source.length && !isWhitespace(source[index]) &&
      source[index] !== "," && source[index] !== "]" && source[index] !== "}") {
      index += 1;
    }
    if (start === index) fail("JSON_VALUE_EXPECTED");
  };

  parseValue();
  whitespace();
  if (index !== source.length) fail("JSON_TRAILING_CONTENT");
  // Delegate full JSON grammar validation (numbers, literals, commas, escapes) to
  // the platform parser after the duplicate-key walk has preserved every key.
  return JSON.parse(source);
}
