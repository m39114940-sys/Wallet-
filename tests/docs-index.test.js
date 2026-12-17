// docs/README.md is the entry point to the documentation set: it must list every document under docs/
// and every link in it must resolve, so the index cannot drift away from the files it describes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = process.cwd();
const DOCS = join(ROOT, "docs");
const INDEX = join(DOCS, "README.md");
const LINK = /\]\(([^)\s]+)\)/g;

function markdownFiles(directory) {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...markdownFiles(path));
    else if (entry.name.endsWith(".md") && path !== INDEX) found.push(relative(DOCS, path).split("\\").join("/"));
  }
  return found;
}

test("every document under docs/ is listed in the index", () => {
  assert.ok(existsSync(INDEX), "docs/README.md is missing");
  const listed = new Set([...readFileSync(INDEX, "utf8").matchAll(LINK)].map((match) => match[1]));
  for (const file of markdownFiles(DOCS)) {
    assert.ok(listed.has(file), `docs/README.md does not list ${file}`);
  }
});

test("every link in the index resolves to a file that exists", () => {
  const targets = [...readFileSync(INDEX, "utf8").matchAll(LINK)].map((match) => match[1]);
  assert.ok(targets.length > 20, "the index should link the documentation set");
  for (const target of targets) {
    if (/^[a-z]+:/i.test(target)) continue;
    assert.ok(existsSync(resolve(DOCS, target)), `docs/README.md links a missing file: ${target}`);
  }
});

test("the root README points at the documentation index", () => {
  assert.match(readFileSync(join(ROOT, "README.md"), "utf8"), /docs\/README\.md/);
});
