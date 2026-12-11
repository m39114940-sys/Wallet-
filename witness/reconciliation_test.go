package witness

import (
	"encoding/hex"
	"testing"
)

func TestStartupReconciliationDigestV1GoldenVector(t *testing.T) {
	value := StartupReconciliationCommitmentV1{
		ChainID: "snn-startup-test",
		ValidatorPublicKey: fill(0x11),
		SignerInstanceID: "signer-v3",
		GenesisHash: fill(0x22),
		ChainGeneration: 4,
		ChainDigest: fill(0x33),
		ChainRecordsDigest: fill(0x44),
		ChainTipHeight: 12,
		ChainTipHash: fill(0x55),
		NodeSafetyGeneration: 7,
		NodeSafetyDigest: fill(0x66),
		NodeSafetyRecordsDigest: fill(0x77),
		NodeSafetyHeight: 13,
		CommittedHeight: 11,
		CommittedHash: fill(0x88),
		SignerGeneration: 3,
		SignerDigest: fill(0x99),
		SignerRecordsDigest: fill(0xaa),
		SignerRecordCount: 3,
		Challenge: fill(0xbb),
	}
	got, err := ComputeStartupReconciliationDigest(value)
	if err != nil { t.Fatal(err) }
	const want = "67f6e8c23103f2419cb2639c293c7d857c9d2e9b9c4b7d2f4081ff99968dd8ff"
	if hex.EncodeToString(got) != want {
		t.Fatalf("reconciliation digest mismatch: got %x want %s", got, want)
	}
}

func TestStartupReconciliationDigestRejectsMalformedAndStaleInputs(t *testing.T) {
	base := StartupReconciliationCommitmentV1{
		ChainID: "snn-startup-test", ValidatorPublicKey: fill(0x11),
		SignerInstanceID: "signer-v3", GenesisHash: fill(0x22),
		ChainGeneration: 4, ChainDigest: fill(0x33), ChainRecordsDigest: fill(0x44),
		ChainTipHeight: 12, ChainTipHash: fill(0x55),
		NodeSafetyGeneration: 7, NodeSafetyDigest: fill(0x66),
		NodeSafetyRecordsDigest: fill(0x77), NodeSafetyHeight: 13,
		CommittedHeight: 11, CommittedHash: fill(0x88),
		SignerGeneration: 3, SignerDigest: fill(0x99),
		SignerRecordsDigest: fill(0xaa), SignerRecordCount: 3, Challenge: fill(0xbb),
	}
	mutations := []func(*StartupReconciliationCommitmentV1){
		func(v *StartupReconciliationCommitmentV1) { v.ChainID = "wrong-chain" },
		func(v *StartupReconciliationCommitmentV1) { v.ValidatorPublicKey = fill(0x12) },
		func(v *StartupReconciliationCommitmentV1) { v.SignerInstanceID = "wrong-owner" },
		func(v *StartupReconciliationCommitmentV1) { v.GenesisHash = fill(0x23) },
		func(v *StartupReconciliationCommitmentV1) { v.ChainGeneration++ },
		func(v *StartupReconciliationCommitmentV1) { v.ChainDigest = fill(0x34) },
		func(v *StartupReconciliationCommitmentV1) { v.ChainRecordsDigest = fill(0x45) },
		func(v *StartupReconciliationCommitmentV1) { v.ChainTipHeight++ },
		func(v *StartupReconciliationCommitmentV1) { v.ChainTipHash = fill(0x56) },
		func(v *StartupReconciliationCommitmentV1) { v.NodeSafetyGeneration++ },
		func(v *StartupReconciliationCommitmentV1) { v.NodeSafetyDigest = fill(0x67) },
		func(v *StartupReconciliationCommitmentV1) { v.NodeSafetyRecordsDigest = fill(0x78) },
		func(v *StartupReconciliationCommitmentV1) { v.NodeSafetyHeight++ },
		func(v *StartupReconciliationCommitmentV1) { v.CommittedHeight++ },
		func(v *StartupReconciliationCommitmentV1) { v.CommittedHash = fill(0x89) },
		func(v *StartupReconciliationCommitmentV1) { v.SignerGeneration++ },
		func(v *StartupReconciliationCommitmentV1) { v.SignerDigest = fill(0x9a) },
		func(v *StartupReconciliationCommitmentV1) { v.SignerRecordsDigest = fill(0xab) },
		func(v *StartupReconciliationCommitmentV1) { v.SignerRecordCount++ },
		func(v *StartupReconciliationCommitmentV1) { v.Challenge = fill(0x00) },
	}
	for i, mutate := range mutations {
		candidate := base
		candidate.ValidatorPublicKey = append([]byte(nil), base.ValidatorPublicKey...)
		candidate.GenesisHash = append([]byte(nil), base.GenesisHash...)
		candidate.ChainDigest = append([]byte(nil), base.ChainDigest...)
		candidate.ChainRecordsDigest = append([]byte(nil), base.ChainRecordsDigest...)
		candidate.ChainTipHash = append([]byte(nil), base.ChainTipHash...)
		candidate.NodeSafetyDigest = append([]byte(nil), base.NodeSafetyDigest...)
		candidate.NodeSafetyRecordsDigest = append([]byte(nil), base.NodeSafetyRecordsDigest...)
		candidate.CommittedHash = append([]byte(nil), base.CommittedHash...)
		candidate.SignerDigest = append([]byte(nil), base.SignerDigest...)
		candidate.SignerRecordsDigest = append([]byte(nil), base.SignerRecordsDigest...)
		candidate.Challenge = append([]byte(nil), base.Challenge...)
		mutate(&candidate)
		got, err := ComputeStartupReconciliationDigest(candidate)
		if err != nil { continue }
		if hex.EncodeToString(got) == "67f6e8c23103f2419cb2639c293c7d857c9d2e9b9c4b7d2f4081ff99968dd8ff" {
			t.Fatalf("mutation %d did not change the digest", i)
		}
	}
}
