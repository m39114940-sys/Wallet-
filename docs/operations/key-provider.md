# Key provider (HSM-ready signing)

Types: `memory`, `local-file`, `external`.

- `memory`: seed in process (tests only).
- `local-file`: 32-byte hex seed in a 0600 file.
- `external`: shells out to a command (PKCS#11/HSM bridge): `pubkey`, `sign <messageHex>`, `health`.

A provider signs the UTF-8 message bytes directly (Ed25519, no prehash). Its signature
therefore verifies with `verifyText(publicKey, message, signature)`, the same check every
validator and remote signer client uses. `sign <messageHex>` receives the message bytes as
even-length hex and returns a 128-hex signature.

Config example:

```json
{ "type": "external", "command": "/usr/bin/snn-hsm-agent", "args": ["--slot", "0"] }
```

Wiring: `ValidatorSignerJournal({ ..., keyProvider })` (alternative to `privateKeyDer`). `publicKey` must equal `keyProvider.publicKey`. The signer CLI takes the same JSON with `--key-provider '{...}'` plus `--validator-public-key`.

Fail-closed: `health()` is checked at startup and before each remote signing request; `ok: false` rejects the request with no signature. A missing external command or a non-zero exit fails signing, and the journal keeps the intent without advancing to a signed record. HSM/PKCS#11 plugs in via the `external` type.
