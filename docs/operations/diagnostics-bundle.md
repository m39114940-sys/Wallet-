# Diagnostics bundle

A diagnostics bundle is a single JSON file an operator can share with a reviewer or incident responder. It records package and runtime information, the latest release gate result, optional node data, and redacted log lines. Every string is redacted before hashing, and the file carries a SHA-256 digest of its canonical JSON.

## Build

```bash
node scripts/diagnostics.mjs --out ./evidence
node scripts/diagnostics.mjs --out ./evidence --log node.log --data ./data --metrics metrics.json --health health.json
```

The script writes `evidence/diagnostics-<stamp>.json` (mode 0600) and a Markdown summary beside it. It prints the digest and the release gate result. `--json` prints a machine-readable line.

## Verify

```bash
node scripts/diagnostics.mjs --verify ./evidence/diagnostics-<stamp>.json
```

Exit code 0 means the digest matches, the schema is known, and no secret pattern remains in the bundle. Exit code 1 means any of these failed. Exit code 2 means bad arguments.

## What is redacted

- PEM private key blocks.
- Sensitive keys in objects: password, passphrase, secret, token, authorization, API key, private key, mnemonic, seed, session key, credentials. Their whole value becomes `[REDACTED]`.
- Assignments in text such as `password: ...`, `token=...`, `api_key=...`.
- Bearer tokens.
- Long hex strings of 128 or more hex characters.

## Guarantees and limits

- Verification fails closed on a digest mismatch or on any secret-shaped value still present.
- Log input is limited to the last 500 lines.
- Unknown secrets that do not match these patterns are not redacted. Review the bundle before sharing it with anyone outside your team.
- The digest detects edits; it is not a signature. Anyone can rebuild a bundle.
- Data file hashes cover files up to 5 MB; larger files are listed with `truncatedHash: true`.

## Module

`node/diagnostics-bundle.js` exports `collectDiagnostics`, `buildDiagnosticsBundle`, `verifyDiagnosticsBundle`, `readDiagnosticsBundle`, `writeDiagnosticsBundle`, `renderDiagnosticsMarkdown`, `redactText`, `redactValue` and `containsSecretMaterial`.
