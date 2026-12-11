package witness

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

var envelopeMagic = []byte("SNN-WITNESS")

const (
	ProtocolVersion uint16 = 1
	MaxCommandBytes = 16 * 1024
)

type CommandEnvelope struct {
	Version uint16
	CommandTag uint8
	ChainID string
	Body []byte
}

func validChainID(s string) bool { return validIdentifier(s) }

func EncodeEnvelope(e CommandEnvelope) ([]byte, error) {
	if e.Version != ProtocolVersion { return nil, fmt.Errorf("%w: unsupported version", ErrNonCanonicalBody) }
	if e.CommandTag < CommandEnroll || e.CommandTag > CommandChallenge { return nil, fmt.Errorf("%w: unknown command tag", ErrNonCanonicalBody) }
	if !validChainID(e.ChainID) { return nil, fmt.Errorf("%w: invalid chain ID", ErrNonCanonicalBody) }
	if len(e.Body) > MaxCommandBytes { return nil, fmt.Errorf("%w: body too large", ErrNonCanonicalBody) }
	var w bytes.Buffer
	w.Write(envelopeMagic)
	_ = binary.Write(&w, binary.BigEndian, e.Version)
	w.WriteByte(e.CommandTag)
	_ = binary.Write(&w, binary.BigEndian, uint32(len(e.ChainID)))
	w.WriteString(e.ChainID)
	_ = binary.Write(&w, binary.BigEndian, uint32(len(e.Body)))
	w.Write(e.Body)
	if w.Len() > MaxCommandBytes { return nil, fmt.Errorf("%w: envelope too large", ErrNonCanonicalBody) }
	return w.Bytes(), nil
}

func DecodeEnvelope(input []byte) (CommandEnvelope, error) {
	var e CommandEnvelope
	if len(input) > MaxCommandBytes { return e, fmt.Errorf("%w: envelope too large", ErrNonCanonicalBody) }
	r := bytes.NewReader(input)
	magic := make([]byte, len(envelopeMagic))
	if _, err := io.ReadFull(r, magic); err != nil || !bytes.Equal(magic, envelopeMagic) {
		return e, errors.Join(ErrNonCanonicalBody, errors.New("invalid or truncated magic"))
	}
	if err := binary.Read(r, binary.BigEndian, &e.Version); err != nil { return e, ErrNonCanonicalBody }
	tag, err := r.ReadByte(); if err != nil { return e, ErrNonCanonicalBody }; e.CommandTag = tag
	var chainLen uint32
	if err := binary.Read(r, binary.BigEndian, &chainLen); err != nil { return e, ErrNonCanonicalBody }
	if chainLen < 1 || chainLen > 128 || uint64(chainLen) > uint64(r.Len()) { return e, ErrNonCanonicalBody }
	chain := make([]byte, chainLen); if _, err := io.ReadFull(r, chain); err != nil { return e, ErrNonCanonicalBody }
	e.ChainID = string(chain)
	var bodyLen uint32
	if err := binary.Read(r, binary.BigEndian, &bodyLen); err != nil { return e, ErrNonCanonicalBody }
	if bodyLen > MaxCommandBytes || uint64(bodyLen) != uint64(r.Len()) { return e, ErrNonCanonicalBody }
	e.Body = make([]byte, bodyLen); if _, err := io.ReadFull(r, e.Body); err != nil { return e, ErrNonCanonicalBody }
	canonical, err := EncodeEnvelope(e); if err != nil { return e, err }
	if !bytes.Equal(canonical, input) { return e, ErrNonCanonicalBody }
	return e, nil
}
