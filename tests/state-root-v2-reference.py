#!/usr/bin/env python3
"""Independent Python reference vectors for the SmartNode V2 state commitment.

This intentionally does not import or execute the JavaScript implementation.
"""
import hashlib
import json


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def sha256_json(value):
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()

def ledger_payload(balances, nonces, withdrawals, faucet_recipients):
    """Mirror the protocol's explicit array ordering, independently of JS."""
    return {
        "domain": "snn-ledger-v2",
        "balances": sorted([[address, units] for address, units in balances.items()]),
        "nonces": sorted([[address, nonce] for address, nonce in nonces.items()]),
        "withdrawals": [str(item) for item in sorted(set(withdrawals))],
        "faucetRecipients": sorted(set(faucet_recipients)),
    }


def validator_payload(validators):
    return {
        "domain": "snn-validators-v2",
        "validators": sorted(
            [[public_key, stake, jailed] for public_key, stake, jailed in validators],
            key=lambda item: item[0],
        ),
    }


def main():
    empty_ledger = {
        "domain": "snn-ledger-v2",
        "balances": [],
        "nonces": [],
        "withdrawals": [],
        "faucetRecipients": [],
    }
    empty_validators = {"domain": "snn-validators-v2", "validators": []}
    empty_evm = "0xa5c38c36e22792f128306cf42641a0c4252f5fe66624f4f4111a5505831642c8"

    empty_ledger_root = sha256_json(empty_ledger)
    empty_validator_root = sha256_json(empty_validators)
    empty_state_root = sha256_json({
        "domain": "snn-state-v2",
        "ledger": empty_ledger_root,
        "validators": empty_validator_root,
        "evm": empty_evm,
    })
    assert empty_ledger_root == "f52466f90e43a56f861b91ffdac64da40aab175783255f1d6bc8b02dfe6707fe"
    assert empty_validator_root == "b04152d10d23a89fd34831bb09fd306c9b5bf080358b3fa0aa6fe8828c7b9f05"
    assert empty_state_root == "ef1b3b124934e78b1c1989805cc3109b5705ab81954523fa4692cec1adf41bba"

    address_a = "snn1" + "a" * 40
    address_b = "snn1" + "b" * 40
    validator_a = "1" * 64
    validator_b = "2" * 64
    sample_ledger = {
        "domain": "snn-ledger-v2",
        "balances": [[address_a, "10000"], [address_b, "20000"]],
        "nonces": [[address_a, 1], [address_b, 0]],
        "withdrawals": ["7", "12"],
        "faucetRecipients": [address_b],
    }
    sample_validators = {
        "domain": "snn-validators-v2",
        "validators": [[validator_a, "100", False], [validator_b, "250", True]],
    }
    sample_evm = "0x" + "c" * 64
    sample_ledger_root = sha256_json(sample_ledger)
    sample_validator_root = sha256_json(sample_validators)
    sample_state_root = sha256_json({
        "domain": "snn-state-v2",
        "ledger": sample_ledger_root,
        "validators": sample_validator_root,
        "evm": sample_evm,
    })
    assert sample_ledger_root == "e6bbb21fe0881eb59c3f0fc4f5e1c4063579c36711a9aa44cda612d221ff777f"
    assert sample_validator_root == "1944df0f6ece57642af334d6d44fb4779cd0deee89f98784fe87a890cc7cbf30"
    assert sample_state_root == "0a516cc84416928eeaebb60e5e452f55d96ac05260134a7c405871acff822795"

    # Independently rebuild the same commitment from deliberately reversed insertion
    # order and duplicate replay markers. Canonical roots must not depend on map order.
    reordered_ledger = ledger_payload(
        {address_b: "20000", address_a: "10000"},
        {address_b: 0, address_a: 1},
        [12, 7, 12],
        [address_b, address_b],
    )
    reordered_validators = validator_payload([
        (validator_b, "250", True),
        (validator_a, "100", False),
    ])
    assert sha256_json(reordered_ledger) == sample_ledger_root
    assert sha256_json(reordered_validators) == sample_validator_root

    # Fixed Unicode and escaping vector: UTF-8 bytes, ECMAScript-compatible JSON output.
    assert sha256_json({"z": "é", "a": "line\nquote\""}) == (
        "6cb1733bb1b7423b523846d2347e8e9d62eacb4bab474e4d14b6f7d57814ec0d"
    )
    print("Python V2 reference vectors: passed")


if __name__ == "__main__":
    main()
