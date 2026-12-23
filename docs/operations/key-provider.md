# Key provider (HSM-ready signing)

Types: `memory`, `local-file`, `external`.

- `memory`: seed in process (tests only).
- `local-file`: 32-byte hex seed in a 0600 file.
- `external`: shells out to a command (PKCS#11/HSM bridge): `pubkey`, `sign <digestHex>`, `health`.

Config example:

```json
{ "type": "external", "command": "/usr/bin/snn-hsm-agent", "args": ["--slot", "0"] }
```

Wiring: `ValidatorSignerJournal({ ..., keyProvider })` (alternative to `privateKeyDer`). `publicKey` must equal `keyProvider.publicKey`.

Fail-closed: `health()` is checked before signing; `ok: false` rejects the signing request with no signature. External command missing or non-zero exit fails signing; the journal keeps the intent and does not advance to a signed record. HSM/PKCS#11 plugs in via the `external` type.
EOF