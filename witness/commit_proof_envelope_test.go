package witness

import (
	"bytes"
	"encoding/hex"
	"strings"
	"testing"
)

func encodedValidProof(t *testing.T) (proofFixture, []byte) {
	t.Helper()
	f, header, commit := validProof(t)
	encoded, err := EncodeCommitProofEnvelope(proofTestChainID, f.set, header, commit)
	if err != nil {
		t.Fatalf("encode valid proof: %v", err)
	}
	return f, encoded
}

func replaceOnce(t *testing.T, encoded []byte, old, replacement string) []byte {
	t.Helper()
	if n := bytes.Count(encoded, []byte(old)); n != 1 {
		t.Fatalf("expected exactly one %q in envelope, found %d", old, n)
	}
	return bytes.Replace(encoded, []byte(old), []byte(replacement), 1)
}

func TestCommitProofEnvelopeRoundTrip(t *testing.T) {
	f, header, commit := validProof(t)
	direct, err := VerifyCommitProof(proofTestChainID, f.set, header, commit)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := EncodeCommitProofEnvelope(proofTestChainID, f.set, header, commit)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	decoded, err := DecodeCommitProofEnvelope(encoded, f.set)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded.ChainID != direct.ChainID || decoded.Height != direct.Height ||
		decoded.HeaderAppHashHeight != direct.HeaderAppHashHeight ||
		!bytes.Equal(decoded.BlockHash, direct.BlockHash) ||
		!bytes.Equal(decoded.HeaderAppHash, direct.HeaderAppHash) ||
		!bytes.Equal(decoded.ValidatorSetHash, direct.ValidatorSetHash) {
		t.Fatalf("round trip changed the verified proof:\n direct=%+v\ndecoded=%+v", direct, decoded)
	}
	again, err := EncodeCommitProofEnvelope(proofTestChainID, f.set, header, commit)
	if err != nil || !bytes.Equal(again, encoded) {
		t.Fatalf("encoding is not deterministic (err=%v)", err)
	}
}

func TestEncodeCommitProofEnvelopeRejectsInvalidInputs(t *testing.T) {
	f, header, commit := validProof(t)
	if _, err := EncodeCommitProofEnvelope("bad chain id!", f.set, header, commit); err == nil {
		t.Fatal("encoder accepted an invalid chain ID")
	}
	insufficient := f.signCommit(t, proofTestChainID, header, 0)
	_, err := EncodeCommitProofEnvelope(proofTestChainID, f.set, header, insufficient)
	expectProofRejected(t, err, "quorum")
}

func TestDecodeCommitProofEnvelopeRejectsMalformedEnvelopes(t *testing.T) {
	f, encoded := encodedValidProof(t)
	other := newProofFixture(t, "attacker", 4)
	honestSetHex := hex.EncodeToString(f.set.Hash())

	cases := map[string]struct {
		input []byte
		want  string
	}{
		"empty":                    {[]byte{}, "empty or exceeds"},
		"over 1 MiB":               {append(append([]byte(nil), encoded...), bytes.Repeat([]byte(" "), maxCommitProofEnvelopeBytes)...), "empty or exceeds"},
		"trailing value":           {append(append([]byte(nil), encoded...), []byte(` {}`)...), "multiple JSON values"},
		"non-canonical spacing":    {replaceOnce(t, encoded, `{"version":1`, `{ "version":1`), "canonical encoding"},
		"unknown field":            {replaceOnce(t, encoded, `{"version":1`, `{"extra":true,"version":1`), "unknown field"},
		"duplicate field":          {replaceOnce(t, encoded, `{"version":1`, `{"version":1,"version":1`), "canonical encoding"},
		"unsupported version":      {replaceOnce(t, encoded, `{"version":1`, `{"version":2`), "unsupported proof envelope version"},
		"invalid chain ID":         {replaceOnce(t, encoded, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"7"`, `{"version":1,"chain_id":"bad chain!","height":"7"`), "invalid proof envelope chain ID"},
		"envelope chain mismatch":  {replaceOnce(t, encoded, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"7"`, `{"version":1,"chain_id":"other-chain","height":"7"`), "does not match its header"},
		"non-canonical height":     {replaceOnce(t, encoded, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"7"`, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"07"`), "canonical positive int64"},
		"zero height":              {replaceOnce(t, encoded, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"7"`, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"0"`), "canonical positive int64"},
		"envelope height mismatch": {replaceOnce(t, encoded, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"7"`, `{"version":1,"chain_id":"`+proofTestChainID+`","height":"8"`), "does not match its header"},
		"uppercase set hash":       {replaceOnce(t, encoded, honestSetHex, strings.ToUpper(honestSetHex)), "invalid proof envelope validator-set hash"},
		"malformed set hash":       {replaceOnce(t, encoded, honestSetHex, strings.Repeat("z", 64)), "invalid proof envelope validator-set hash"},
		"wrong trusted set hash":   {replaceOnce(t, encoded, honestSetHex, hex.EncodeToString(other.set.Hash())), "does not match the trusted set"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := DecodeCommitProofEnvelope(tc.input, f.set)
			expectProofRejected(t, err, tc.want)
		})
	}
}

func TestDecodeCommitProofEnvelopeRequiresPinnedSet(t *testing.T) {
	f, encoded := encodedValidProof(t)
	_, err := DecodeCommitProofEnvelope(encoded, nil)
	expectProofRejected(t, err, "trusted validator set is required")

	// An attacker-controlled set can produce a fully self-consistent envelope.
	// It must never be accepted by a caller pinned to the honest set: the
	// envelope's own validator-set hash is not a trust bootstrap.
	attacker := newProofFixture(t, "attacker", 4)
	header := proofHeader(proofTestChainID, 7, attacker.set, attacker.set)
	forged, err := EncodeCommitProofEnvelope(proofTestChainID, attacker.set, header,
		attacker.signCommit(t, proofTestChainID, header, 0, 1, 2, 3))
	if err != nil {
		t.Fatalf("attacker envelope should be internally valid: %v", err)
	}
	_, err = DecodeCommitProofEnvelope(forged, f.set)
	expectProofRejected(t, err, "does not match the trusted set")

	// Even if the attacker rewrites the advertised set hash to the honest one,
	// the signatures and header still bind to the attacker set.
	honestHex := hex.EncodeToString(f.set.Hash())
	rewritten := replaceOnce(t, forged, `"validator_set_hash":"`+hex.EncodeToString(attacker.set.Hash())+`"`, `"validator_set_hash":"`+honestHex+`"`)
	_, err = DecodeCommitProofEnvelope(rewritten, f.set)
	expectProofRejected(t, err, "")
}

func TestDecodeCommitProofEnvelopeRejectsTamperedSignature(t *testing.T) {
	f, header, commit := validProof(t)
	encoded, err := EncodeCommitProofEnvelope(proofTestChainID, f.set, header, commit)
	if err != nil {
		t.Fatal(err)
	}
	// Signatures are base64 in CometBFT JSON; flip one character of the first.
	idx := bytes.Index(encoded, []byte(`"signature":"`))
	if idx < 0 {
		t.Fatal("no signature in envelope")
	}
	pos := idx + len(`"signature":"`)
	tampered := append([]byte(nil), encoded...)
	if tampered[pos] == 'A' {
		tampered[pos] = 'B'
	} else {
		tampered[pos] = 'A'
	}
	_, err = DecodeCommitProofEnvelope(tampered, f.set)
	expectProofRejected(t, err, "")
}
