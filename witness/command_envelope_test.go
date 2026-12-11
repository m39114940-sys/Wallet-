package witness

import (
	"bytes"
	"encoding/hex"
	"testing"
)

func TestEnvelopeGoldenVectorMatchesJavaScript(t *testing.T) {
	got, err := EncodeEnvelope(CommandEnvelope{
		Version: 1, CommandTag: CommandAdvance, ChainID: "abc", Body: []byte{1,2},
	})
	if err != nil { t.Fatal(err) }
	want, _ := hex.DecodeString("534e4e2d5749544e45535300010200000003616263000000020102")
	if !bytes.Equal(got, want) { t.Fatalf("golden mismatch: got %x want %x", got, want) }
	decoded, err := DecodeEnvelope(got); if err != nil { t.Fatal(err) }
	if decoded.ChainID != "abc" || decoded.CommandTag != CommandAdvance || !bytes.Equal(decoded.Body, []byte{1,2}) {
		t.Fatalf("unexpected decoded envelope: %+v", decoded)
	}
}

func TestEnvelopeRejectsTrailingBytesAndInvalidIdentifiers(t *testing.T) {
	good, err := EncodeEnvelope(CommandEnvelope{Version: 1, CommandTag: CommandEnroll, ChainID: "chain-1", Body: []byte{1}})
	if err != nil { t.Fatal(err) }
	if _, err := DecodeEnvelope(append(good, 0)); err == nil { t.Fatal("accepted trailing byte") }
	if _, err := EncodeEnvelope(CommandEnvelope{Version: 1, CommandTag: CommandEnroll, ChainID: "bad id"}); err == nil {
		t.Fatal("accepted invalid chain ID")
	}
}

func TestEnvelopeAcceptsReconcileTagAndRejectsFutureUnknownTag(t *testing.T) {
	for tag := uint8(CommandEnroll); tag <= CommandReconcile; tag++ {
		encoded, err := EncodeEnvelope(CommandEnvelope{
			Version: 1, CommandTag: tag, ChainID: "chain-v3", Body: []byte{0x01},
		})
		if err != nil { t.Fatalf("tag %d rejected: %v", tag, err) }
		decoded, err := DecodeEnvelope(encoded)
		if err != nil { t.Fatalf("tag %d failed to decode: %v", tag, err) }
		if decoded.CommandTag != tag { t.Fatalf("tag changed: got %d want %d", decoded.CommandTag, tag) }
	}
	if _, err := EncodeEnvelope(CommandEnvelope{
		Version: 1, CommandTag: CommandReconcile + 1, ChainID: "chain-v3", Body: []byte{0x01},
	}); err == nil {
		t.Fatal("accepted unknown future command tag")
	}
}
