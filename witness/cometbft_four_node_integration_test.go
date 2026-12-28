package witness

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	abci "github.com/cometbft/cometbft/abci/types"
	cfg "github.com/cometbft/cometbft/config"
	"github.com/cometbft/cometbft/crypto/ed25519"
	"github.com/cometbft/cometbft/libs/json"
	"github.com/cometbft/cometbft/libs/log"
	"github.com/cometbft/cometbft/node"
	"github.com/cometbft/cometbft/p2p"
	"github.com/cometbft/cometbft/proxy"
	"github.com/cometbft/cometbft/rpc/client/local"
	"github.com/cometbft/cometbft/types"
)

// TestFourNodeCometBFTNetworkConvergesAndToleratesOneUnavailableValidator
// exercises the experimental Witness ABCI app through a real local CometBFT
// P2P network. All keys and authorization proofs are disposable test fixtures.
// This is a same-process network integration test, not an independent-host,
// production-authority, or signer commit-proof test.
func TestFourNodeCometBFTNetworkConvergesAndToleratesOneUnavailableValidator(t *testing.T) {
	if testing.Short() {
		t.Skip("four-node CometBFT integration test")
	}

	const (
		chainID = "snn-witness-four-node-integration"
		nodeCount = 4
	)
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()

	root := t.TempDir()
	ports := reserveWitnessP2PPorts(t, nodeCount)
	validatorPVs := make([]types.MockPV, nodeCount)
	nodeKeys := make([]*p2p.NodeKey, nodeCount)
	genesisValidators := make([]types.GenesisValidator, nodeCount)
	validatorSet := make([]*types.Validator, nodeCount)

	for i := 0; i < nodeCount; i++ {
		validatorPVs[i] = types.NewMockPVWithParams(ed25519.GenPrivKey(), false, false)
		pubKey, err := validatorPVs[i].GetPubKey()
		if err != nil {
			t.Fatalf("validator %d public key: %v", i, err)
		}
		genesisValidators[i] = types.GenesisValidator{
			Address: pubKey.Address(),
			PubKey:  pubKey,
			Power:   1,
			Name:    fmt.Sprintf("witness-test-%d", i),
		}
		validatorSet[i] = types.NewValidator(pubKey, 1)
		nodeKeys[i] = &p2p.NodeKey{PrivKey: ed25519.GenPrivKey()}
	}
	// Constructing the set also validates that the four test identities are
	// distinct and gives CometBFT the same equal-power roster on every node.
	trustedValidatorSet := types.NewValidatorSet(validatorSet)

	initialMachine, err := NewStateMachine(chainID, testAuthorizationVerifier{})
	if err != nil {
		t.Fatal(err)
	}
	genesis := &types.GenesisDoc{
		GenesisTime:     time.Now().UTC(),
		ChainID:         chainID,
		InitialHeight:   1,
		ConsensusParams: types.DefaultConsensusParams(),
		Validators:      genesisValidators,
		AppHash:         initialMachine.AppHash(),
	}
	if err := genesis.ValidateAndComplete(); err != nil {
		t.Fatalf("validate test genesis: %v", err)
	}

	stores := make([]*BlockStore, nodeCount)
	apps := make([]*ExperimentalABCIApplication, nodeCount)
	nodes := make([]*node.Node, nodeCount)
	started := make([]bool, nodeCount)
	defer func() {
		for i := nodeCount - 1; i >= 0; i-- {
			if nodes[i] != nil && started[i] {
				_ = nodes[i].Stop()
				nodes[i].Wait()
			}
		}
		for _, store := range stores {
			if store != nil {
				_ = store.Close()
			}
		}
	}()

	for i := 0; i < nodeCount; i++ {
		nodeRoot := filepath.Join(root, fmt.Sprintf("node-%d", i))
		if err := os.MkdirAll(nodeRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		stores[i], err = OpenBlockStore(filepath.Join(nodeRoot, "blocks.wal"), chainID, testAuthorizationVerifier{})
		if err != nil {
			t.Fatalf("open witness store %d: %v", i, err)
		}
		apps[i], err = NewExperimentalABCIApplication(stores[i])
		if err != nil {
			t.Fatalf("create ABCI app %d: %v", i, err)
		}

		peerAddresses := make([]string, 0, nodeCount-1)
		peerIDs := make([]string, 0, nodeCount-1)
		for j := 0; j < nodeCount; j++ {
			if i == j {
				continue
			}
			peerAddresses = append(peerAddresses, fmt.Sprintf("%s@127.0.0.1:%d", nodeKeys[j].ID(), ports[j]))
			peerIDs = append(peerIDs, string(nodeKeys[j].ID()))
		}

		config := cfg.TestConfig()
		config.SetRoot(nodeRoot)
		config.Moniker = fmt.Sprintf("snn-witness-test-%d", i)
		config.P2P.ListenAddress = fmt.Sprintf("tcp://127.0.0.1:%d", ports[i])
		config.P2P.ExternalAddress = fmt.Sprintf("127.0.0.1:%d", ports[i])
		config.P2P.PersistentPeers = strings.Join(peerAddresses, ",")
		config.P2P.UnconditionalPeerIDs = strings.Join(peerIDs, ",")
		config.P2P.AddrBookStrict = false
		config.P2P.AllowDuplicateIP = true
		config.P2P.MaxNumInboundPeers = 16
		config.P2P.MaxNumOutboundPeers = 16
		config.RPC.ListenAddress = "tcp://127.0.0.1:0"
		config.RPC.GRPCListenAddress = ""
		config.Consensus.CreateEmptyBlocks = true
		config.Consensus.TimeoutCommit = 400 * time.Millisecond
		config.Mempool.Size = 1000

		genesisProvider := func() (*types.GenesisDoc, error) {
			copy := *genesis
			return &copy, nil
		}
		nodes[i], err = node.NewNode(
			config,
			validatorPVs[i],
			nodeKeys[i],
			proxy.NewLocalClientCreator(apps[i]),
			genesisProvider,
			cfg.DefaultDBProvider,
			node.DefaultMetricsProvider(config.Instrumentation),
			log.NewNopLogger(),
		)
		if err != nil {
			t.Fatalf("create CometBFT node %d: %v", i, err)
		}
	}

	for i := 0; i < nodeCount; i++ {
		if err := nodes[i].Start(); err != nil {
			t.Fatalf("start CometBFT node %d: %v", i, err)
		}
		started[i] = true
	}
	if err := waitForWitnessNodesReady(ctx, nodes); err != nil {
		t.Fatalf("CometBFT nodes did not finish startup: %v", err)
	}

	initialHash := append([]byte(nil), genesis.AppHash...)
	firstTx := witnessEnrollCommand(t, chainID, 0xaa, 0x11)
	broadcastWitnessTx(t, ctx, nodes[0], firstTx)
	firstHash, err := waitForWitnessStores(ctx, stores, nodeCount, 1, initialHash)
	if err != nil {
		t.Fatalf("four validators did not converge on the first committed state: %v", err)
	}
	firstHeight, _ := stores[0].Info()
	t.Logf("four-node network converged at height %d with app hash %x", firstHeight, firstHash)

	// One unavailable validator leaves three of four equal-power validators,
	// which is sufficient for CometBFT's strict >2/3 commit threshold.
	if err := nodes[3].Stop(); err != nil {
		t.Fatalf("stop one validator: %v", err)
	}
	nodes[3].Wait()
	started[3] = false

	secondTx := witnessEnrollCommand(t, chainID, 0xbb, 0x22)
	broadcastWitnessTx(t, ctx, nodes[0], secondTx)
	remainingStores := stores[:3]
	secondHash, err := waitForWitnessStores(ctx, remainingStores, 3, firstHeight+1, firstHash)
	if err != nil {
		t.Fatalf("three remaining validators did not commit after one validator stopped: %v", err)
	}
	secondHeight, _ := stores[0].Info()
	if bytes.Equal(firstHash, secondHash) {
		t.Fatal("second authorized enrollment did not change the committed application state")
	}
	t.Logf("three-node quorum continued at height %d with app hash %x", secondHeight, secondHash)

	// Commit a real schema-v3 startup reconciliation on the replicated network.
	// The enrollment above is at state version 1. Challenge advances it to 2;
	// Reconcile commits a distinct fresh challenge plus the reconciliation digest.
	thirdTx := witnessEnrollCommand(t, chainID, 0xcc, 0x33)
	broadcastWitnessTx(t, ctx, nodes[0], thirdTx)
	thirdHash, err := waitForWitnessStores(ctx, remainingStores, 3, secondHeight+1, secondHash)
	if err != nil {
		t.Fatalf("three validators did not commit the follow-up enrollment: %v", err)
	}
	if bytes.Equal(thirdHash, secondHash) {
		t.Fatal("third authorized enrollment did not change the committed application state")
	}

	validatorKey := digestByte(0xaa)
	signerID := "test-signer-aa"
	journalDigest, err := CanonicalEmptySignerJournalDigest(chainID, hex.EncodeToString(validatorKey))
	if err != nil {
		t.Fatal(err)
	}
	challengeTx := witnessStateCommand(t, chainID, 6, CommandBody{
		ValidatorPublicKey: validatorKey, SignerInstanceID: signerID,
		OperationID: digestByte(0x41), ExpectedStateVersion: 1,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: journalDigest, StartupChallenge: digestByte(0x71),
		AuthorizationProof: []byte{0x7f},
	})
	beforeChallengeHeight, beforeChallengeHash := stores[0].Info()
	broadcastWitnessTx(t, ctx, nodes[0], challengeTx)
	challengeHash, err := waitForWitnessStores(ctx, remainingStores, 3, beforeChallengeHeight+1, beforeChallengeHash)
	if err != nil {
		t.Fatalf("three validators did not commit the startup challenge: %v", err)
	}
	if bytes.Equal(challengeHash, beforeChallengeHash) {
		t.Fatal("committed startup challenge did not change the Witness application state")
	}
	reconcileChallenge := digestByte(0x72)
	reconciliationDigest := digestByte(0x73)
	reconcileTx := witnessStateCommand(t, chainID, 7, CommandBody{
		ValidatorPublicKey: validatorKey, SignerInstanceID: signerID,
		OperationID: digestByte(0x42), ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: journalDigest, StartupChallenge: reconcileChallenge,
		ReconciliationDigest: reconciliationDigest,
		AuthorizationProof: []byte{0x7f},
	})
	beforeReconcileHeight, beforeReconcileHash := stores[0].Info()
	broadcastWitnessTx(t, ctx, nodes[0], reconcileTx)
	_, err = waitForWitnessStores(ctx, remainingStores, 3, beforeReconcileHeight+1, beforeReconcileHash)
	if err != nil {
		t.Fatalf("three validators did not commit schema-v3 reconciliation: %v", err)
	}

	proof, err := stores[0].RecordProof(validatorKey)
	if err != nil {
		t.Fatalf("extract committed schema-v3 record proof: %v", err)
	}
	proofHeight := int64(proof.Height)
	if proof.Record.SchemaVersion != 3 ||
		!bytes.Equal(proof.Record.StartupChallenge, reconcileChallenge) ||
		!bytes.Equal(proof.Record.ReconciliationDigest, reconciliationDigest) {
		t.Fatal("committed record proof does not contain the expected schema-v3 reconciliation")
	}
	committedHeight, committedAppHash := stores[0].Info()
	if committedHeight != proof.Height || !bytes.Equal(committedAppHash, proof.AppHash) {
		t.Fatal("record proof is not bound to the current committed application state")
	}

	// The committed state at H is authenticated by the CometBFT header at H+1.
	// This fixture now carries both the real record proof and the matching
	// trusted H / untrusted H+1 LightBlocks for independent Node verification.
	if err := waitForCometBFTHeight(ctx, nodes[0], proofHeight+1); err != nil {
		t.Fatalf("CometBFT did not publish the canonical commit height: %v", err)
	}
	commitResult, err := local.New(nodes[0]).Commit(ctx, &proofHeight)
	if err != nil {
		t.Fatalf("query committed header and certificate: %v", err)
	}
	if !commitResult.CanonicalCommit {
		t.Fatal("CometBFT returned a non-canonical commit for the requested height")
	}
	nextProofHeight := proofHeight + 1
	nextCommitResult, err := local.New(nodes[0]).Commit(ctx, &nextProofHeight)
	if err != nil {
		t.Fatalf("query follow-up LightBlock for independent verifier: %v", err)
	}
	if fixturePath := os.Getenv("SNN_WITNESS_LIGHTBLOCK_FIXTURE"); fixturePath != "" {
		if err := writeCometBFTLightClientFixture(
			fixturePath,
			commitResult.Header,
			commitResult.Commit,
			nextCommitResult.Header,
			nextCommitResult.Commit,
			trustedValidatorSet,
			strings.ToUpper(string(nodeKeys[0].ID())),
			proof,
			WitnessRecordProofExpectation{
				ChainID: chainID, ValidatorPublicKey: validatorKey, SignerInstanceID: signerID,
				OwnershipEpoch: 1, JournalGeneration: 0, JournalDigest: journalDigest,
				StartupChallenge: reconcileChallenge, ReconciliationDigest: reconciliationDigest,
			},
		); err != nil {
			t.Fatalf("write CometBFT light-client fixture: %v", err)
		}
	}
	verified, err := VerifyCommitProof(chainID, trustedValidatorSet, commitResult.Header, commitResult.Commit)
	if err != nil {
		t.Fatalf("valid three-of-four commit proof was rejected: %v", err)
	}
	if verified.Height != proofHeight ||
		verified.HeaderAppHashHeight != proofHeight-1 ||
		!bytes.Equal(verified.BlockHash, commitResult.Header.Hash()) ||
		!bytes.Equal(verified.HeaderAppHash, commitResult.Header.AppHash) {
		t.Fatal("verified commit proof returned data different from the committed header")
	}

	envelope, err := EncodeCommitProofEnvelope(chainID, trustedValidatorSet, commitResult.Header, commitResult.Commit)
	if err != nil {
		t.Fatalf("encode valid commit proof envelope: %v", err)
	}
	decoded, err := DecodeCommitProofEnvelope(envelope, trustedValidatorSet)
	if err != nil {
		t.Fatalf("decode valid commit proof envelope: %v", err)
	}
	if decoded.Height != verified.Height ||
		!bytes.Equal(decoded.BlockHash, verified.BlockHash) ||
		!bytes.Equal(decoded.HeaderAppHash, verified.HeaderAppHash) {
		t.Fatal("proof envelope round trip changed verified commit data")
	}
	versionTwo := bytes.Replace(envelope, []byte(`"version":1`), []byte(`"version":2`), 1)
	if _, err := DecodeCommitProofEnvelope(versionTwo, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted an unsupported version")
	}
	duplicateVersion := bytes.Replace(envelope, []byte(`"version":1,`), []byte(`"version":1,"version":1,`), 1)
	if _, err := DecodeCommitProofEnvelope(duplicateVersion, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted a duplicate JSON key")
	}
	withTrailingJSON := append(append([]byte(nil), envelope...), []byte(`{}`)...)
	if _, err := DecodeCommitProofEnvelope(withTrailingJSON, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted trailing JSON")
	}
	withUnknownField := bytes.Replace(envelope, []byte(`"chain_id":`), []byte(`"unknown":true,"chain_id":`), 1)
	if _, err := DecodeCommitProofEnvelope(withUnknownField, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted an unknown field")
	}
	oversizedEnvelope := make([]byte, maxCommitProofEnvelopeBytes+1)
	if _, err := DecodeCommitProofEnvelope(oversizedEnvelope, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted an oversized payload")
	}

	// Two signatures cannot satisfy the strict greater-than-two-thirds rule.
	weakCommit := commitResult.Commit.Clone()
	if len(weakCommit.Signatures) < 2 {
		t.Fatalf("unexpectedly short CometBFT commit: %d signatures", len(weakCommit.Signatures))
	}
	weakCommit.Signatures = weakCommit.Signatures[:2]
	if _, err := VerifyCommitProof(chainID, trustedValidatorSet, commitResult.Header, weakCommit); err == nil {
		t.Fatal("two-of-four commit signatures were accepted")
	}
	tamperedHeader := *commitResult.Header
	tamperedHeader.AppHash = append([]byte(nil), commitResult.Header.AppHash...)
	tamperedHeader.AppHash[0] ^= 0x01
	if _, err := VerifyCommitProof(chainID, trustedValidatorSet, &tamperedHeader, commitResult.Commit); err == nil {
		t.Fatal("commit proof accepted a header with a modified app hash")
	}
	if _, err := VerifyCommitProof(chainID+"-wrong", trustedValidatorSet, commitResult.Header, commitResult.Commit); err == nil {
		t.Fatal("commit proof accepted a different chain ID")
	}
	wrongValidators := append([]*types.Validator(nil), validatorSet...)
	wrongValidators[0] = types.NewValidator(ed25519.GenPrivKey().PubKey(), 1)
	wrongSet := types.NewValidatorSet(wrongValidators)
	if _, err := VerifyCommitProof(chainID, wrongSet, commitResult.Header, commitResult.Commit); err == nil {
		t.Fatal("commit proof accepted an untrusted validator set")
	}
	transitionHeader := *commitResult.Header
	transitionHeader.NextValidatorsHash = append([]byte(nil), commitResult.Header.NextValidatorsHash...)
	transitionHeader.NextValidatorsHash[0] ^= 0x01
	if _, err := VerifyCommitProof(chainID, trustedValidatorSet, &transitionHeader, commitResult.Commit); err == nil {
		t.Fatal("static-set verifier accepted an unverified validator-set transition")
	}


	// Exercise the proof verifier's rejection boundary directly against the
	// valid certificate produced by the disposable four-node network above.
	assertProofRejected := func(name string, header *types.Header, commit *types.Commit) {
		t.Run(name, func(t *testing.T) {
			if _, err := VerifyCommitProof(chainID, trustedValidatorSet, header, commit); err == nil {
				t.Fatalf("%s was accepted", name)
			}
		})
	}

	invalidSignature := commitResult.Commit.Clone()
	signatureChanged := false
	for i := range invalidSignature.Signatures {
		if len(invalidSignature.Signatures[i].Signature) == 0 {
			continue
		}
		invalidSignature.Signatures[i].Signature = append([]byte(nil), invalidSignature.Signatures[i].Signature...)
		invalidSignature.Signatures[i].Signature[0] ^= 0x01
		signatureChanged = true
		break
	}
	if !signatureChanged {
		t.Fatal("valid CometBFT commit contained no signature to tamper with")
	}
	assertProofRejected("commit proof rejects a tampered validator signature", commitResult.Header, invalidSignature)

	heightMismatch := commitResult.Commit.Clone()
	heightMismatch.Height++
	assertProofRejected("commit proof rejects a mismatched commit height", commitResult.Header, heightMismatch)

	blockIDMismatch := commitResult.Commit.Clone()
	blockIDMismatch.BlockID.Hash = append([]byte(nil), blockIDMismatch.BlockID.Hash...)
	blockIDMismatch.BlockID.Hash[0] ^= 0x01
	assertProofRejected("commit proof rejects a mismatched committed block hash", commitResult.Header, blockIDMismatch)

	incompleteBlockID := commitResult.Commit.Clone()
	incompleteBlockID.BlockID.PartSetHeader.Total = 0
	assertProofRejected("commit proof rejects an incomplete block ID", commitResult.Header, incompleteBlockID)

	wrongValidatorsHeader := *commitResult.Header
	wrongValidatorsHeader.ValidatorsHash = append([]byte(nil), commitResult.Header.ValidatorsHash...)
	wrongValidatorsHeader.ValidatorsHash[0] ^= 0x01
	assertProofRejected("commit proof rejects an untrusted validators hash", &wrongValidatorsHeader, commitResult.Commit)

	wrongChainHeader := *commitResult.Header
	wrongChainHeader.ChainID = chainID + "-untrusted"
	assertProofRejected("commit proof rejects a header for another chain", &wrongChainHeader, commitResult.Commit)

	shortAppHashHeader := *commitResult.Header
	shortAppHashHeader.AppHash = []byte{0x01}
	assertProofRejected("commit proof rejects a non-32-byte application hash", &shortAppHashHeader, commitResult.Commit)

	if _, err := DecodeCommitProofEnvelope(envelope, wrongSet); err == nil {
		t.Fatal("proof envelope accepted a different trusted validator set")
	}
	wrongEnvelopeChain := bytes.Replace(envelope,
		[]byte(`"chain_id":"`+chainID+`"`),
		[]byte(`"chain_id":"`+chainID+`-untrusted"`), 1)
	if _, err := DecodeCommitProofEnvelope(wrongEnvelopeChain, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted a mismatched chain ID")
	}
	wrongEnvelopeHeight := bytes.Replace(envelope,
		[]byte(`"height":"`+fmt.Sprint(proofHeight)+`"`),
		[]byte(`"height":"`+fmt.Sprint(proofHeight+1)+`"`), 1)
	if _, err := DecodeCommitProofEnvelope(wrongEnvelopeHeight, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted a mismatched height")
	}
	trustedSetHashHex := hex.EncodeToString(trustedValidatorSet.Hash())
	wrongEnvelopeSet := bytes.Replace(envelope,
		[]byte(`"validator_set_hash":"`+trustedSetHashHex+`"`),
		[]byte(`"validator_set_hash":"`+strings.Repeat("0", 64)+`"`), 1)
	if _, err := DecodeCommitProofEnvelope(wrongEnvelopeSet, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted a mismatched validator-set hash")
	}
	nonCanonicalEnvelope := append(append([]byte(nil), envelope...), byte(' '))
	if _, err := DecodeCommitProofEnvelope(nonCanonicalEnvelope, trustedValidatorSet); err == nil {
		t.Fatal("proof envelope accepted non-canonical trailing whitespace")
	}

	// With two of four equal-power validators stopped, the remaining half of
	// the voting power must not finalize another block.
	if err := nodes[2].Stop(); err != nil {
		t.Fatalf("stop second validator: %v", err)
	}
	nodes[2].Wait()
	started[2] = false

	// Let any block already in flight at shutdown finish before measuring the
	// no-quorum interval.
	select {
	case <-ctx.Done():
		t.Fatalf("timed out settling after the second validator stopped: %v", ctx.Err())
	case <-time.After(2 * time.Second):
	}
	stableHeight, stableHash, err := waitForWitnessStoreAgreement(ctx, stores[:2])
	if err != nil {
		t.Fatalf("two live validators did not agree on the last committed state: %v", err)
	}
	select {
	case <-ctx.Done():
		t.Fatalf("timed out checking the two-of-four quorum boundary: %v", ctx.Err())
	case <-time.After(2 * time.Second):
	}
	for i := 0; i < 2; i++ {
		height, appHash := stores[i].Info()
		if height != stableHeight || !bytes.Equal(appHash, stableHash) {
			t.Fatalf("two-of-four validators advanced without quorum: node=%d height=%d want=%d", i, height, stableHeight)
		}
	}
	t.Logf("two-of-four validators did not advance beyond height %d", stableHeight)
}

func reserveWitnessP2PPorts(t *testing.T, count int) []int {
	t.Helper()
	listeners := make([]net.Listener, count)
	ports := make([]int, count)
	for i := 0; i < count; i++ {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			for _, opened := range listeners {
				if opened != nil {
					_ = opened.Close()
				}
			}
			t.Fatalf("reserve P2P port: %v", err)
		}
		listeners[i] = listener
		ports[i] = listener.Addr().(*net.TCPAddr).Port
	}
	for _, listener := range listeners {
		if err := listener.Close(); err != nil {
			t.Fatalf("release reserved P2P port: %v", err)
		}
	}
	return ports
}

func witnessEnrollCommand(t *testing.T, chainID string, validatorByte, operationByte byte) []byte {
	t.Helper()
	validatorKey := digestByte(validatorByte)
	emptyDigest, err := CanonicalEmptySignerJournalDigest(chainID, hex.EncodeToString(validatorKey))
	if err != nil {
		t.Fatal(err)
	}
	return witnessStateCommand(t, chainID, CommandEnroll, CommandBody{
		ValidatorPublicKey: validatorKey,
		SignerInstanceID: fmt.Sprintf("test-signer-%x", validatorByte),
		OperationID: digestByte(operationByte),
		ExpectedStateVersion: 0,
		InitialJournalDigest: emptyDigest,
		AuthorizationProof: []byte{0x7f},
	})
}

func witnessStateCommand(t *testing.T, chainID string, tag uint8, command CommandBody) []byte {
	t.Helper()
	body, err := EncodeCommandBody(tag, command)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := EncodeEnvelope(CommandEnvelope{
		Version: 1, CommandTag: tag, ChainID: chainID, Body: body,
	})
	if err != nil {
		t.Fatal(err)
	}
	return tx
}

func waitForCometBFTHeight(ctx context.Context, n *node.Node, minHeight int64) error {
	client := local.New(n)
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		status, err := client.Status(ctx)
		if err == nil && status.SyncInfo.LatestBlockHeight >= minHeight && !status.SyncInfo.CatchingUp {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("timed out waiting for CometBFT height %d: %w", minHeight, ctx.Err())
		case <-ticker.C:
		}
	}
}

func waitForWitnessNodesReady(ctx context.Context, nodes []*node.Node) error {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		allReady := true
		for _, n := range nodes {
			status, err := local.New(n).Status(ctx)
			if err != nil || status.SyncInfo.CatchingUp {
				allReady = false
				break
			}
		}
		if allReady {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("timed out waiting for nodes to become ready: %w", ctx.Err())
		case <-ticker.C:
		}
	}
}

func broadcastWitnessTx(t *testing.T, ctx context.Context, n *node.Node, tx []byte) {
	t.Helper()
	result, err := local.New(n).BroadcastTxSync(ctx, types.Tx(tx))
	if err != nil {
		t.Fatalf("broadcast witness transaction: %v", err)
	}
	if result.Code != abci.CodeTypeOK {
		t.Fatalf("witness transaction rejected by CheckTx: code=%d log=%s", result.Code, result.Log)
	}
}

func waitForWitnessStoreAgreement(ctx context.Context, stores []*BlockStore) (uint64, []byte, error) {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		var commonHeight uint64
		var commonHash []byte
		agreed := true
		for i, store := range stores {
			height, appHash := store.Info()
			if len(appHash) != 32 {
				agreed = false
				break
			}
			if i == 0 {
				commonHeight = height
				commonHash = appHash
				continue
			}
			if height != commonHeight || !bytes.Equal(appHash, commonHash) {
				agreed = false
				break
			}
		}
		if agreed && commonHash != nil {
			return commonHeight, commonHash, nil
		}
		select {
		case <-ctx.Done():
			return 0, nil, fmt.Errorf("timed out waiting for matching committed heights and app hashes: %w", ctx.Err())
		case <-ticker.C:
		}
	}
}

func waitForWitnessStores(
	ctx context.Context,
	stores []*BlockStore,
	expectedCount int,
	minHeight uint64,
	previousAppHash []byte,
) ([]byte, error) {
	if len(stores) != expectedCount {
		return nil, fmt.Errorf("expected %d witness stores, got %d", expectedCount, len(stores))
	}
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		var commonHash []byte
		allReady := true
		for _, store := range stores {
			height, appHash := store.Info()
			if height < minHeight || len(appHash) != 32 {
				allReady = false
				break
			}
			if commonHash == nil {
				commonHash = appHash
			} else if !bytes.Equal(commonHash, appHash) {
				allReady = false
				break
			}
		}
		if allReady && commonHash != nil &&
			(previousAppHash == nil || !bytes.Equal(commonHash, previousAppHash)) {
			return commonHash, nil
		}
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("timed out waiting for height %d and matching app hashes: %w", minHeight, ctx.Err())
		case <-ticker.C:
		}
	}
}

func writeCometBFTLightClientFixture(
	path string,
	trustedHeader *types.Header,
	trustedCommit *types.Commit,
	untrustedHeader *types.Header,
	untrustedCommit *types.Commit,
	validators *types.ValidatorSet,
	provider string,
	recordProof WitnessRecordProof,
	recordExpected WitnessRecordProofExpectation,
) error {
	type signedHeader struct {
		Header *types.Header `json:"header"`
		Commit *types.Commit `json:"commit"`
	}
	type rustValidatorSet struct {
		Validators       []*types.Validator `json:"validators"`
		TotalVotingPower string             `json:"total_voting_power"`
	}
	type lightBlock struct {
		SignedHeader     signedHeader       `json:"signed_header"`
		ValidatorSet     rustValidatorSet   `json:"validator_set"`
		NextValidatorSet rustValidatorSet   `json:"next_validator_set"`
		Provider         string             `json:"provider"`
	}
	rustSet := rustValidatorSet{
		Validators:       validators.Validators,
		TotalVotingPower: fmt.Sprintf("%d", validators.TotalVotingPower()),
	}
	fixture := struct {
		Trusted   lightBlock `json:"trusted"`
		Untrusted lightBlock `json:"untrusted"`
		Options   struct {
			TrustThreshold [2]uint32 `json:"trust_threshold"`
			TrustingPeriod uint32    `json:"trusting_period"`
			ClockDrift     uint32    `json:"clock_drift"`
		} `json:"options"`
		Now time.Time `json:"now"`
		RecordProof WitnessRecordProof `json:"record_proof"`
		RecordExpected struct {
			ChainID string `json:"chainId"`
			ValidatorPublicKey string `json:"validatorPublicKey"`
			SignerInstanceID string `json:"signerInstanceId"`
			OwnershipEpoch string `json:"ownershipEpoch"`
			JournalGeneration string `json:"journalGeneration"`
			JournalDigest string `json:"journalDigest"`
			StartupChallenge string `json:"startupChallenge"`
			ReconciliationDigest string `json:"reconciliationDigest"`
		} `json:"record_expected"`
	}{
		Trusted: lightBlock{
			SignedHeader: signedHeader{Header: trustedHeader, Commit: trustedCommit},
			ValidatorSet: rustSet,
			NextValidatorSet: rustSet,
			Provider: provider,
		},
		Untrusted: lightBlock{
			SignedHeader: signedHeader{Header: untrustedHeader, Commit: untrustedCommit},
			ValidatorSet: rustSet,
			NextValidatorSet: rustSet,
			Provider: provider,
		},
		Now: untrustedHeader.Time.Add(time.Second).UTC(),
		RecordProof: recordProof,
	}
	fixture.RecordExpected.ChainID = recordExpected.ChainID
	fixture.RecordExpected.ValidatorPublicKey = hex.EncodeToString(recordExpected.ValidatorPublicKey)
	fixture.RecordExpected.SignerInstanceID = recordExpected.SignerInstanceID
	fixture.RecordExpected.OwnershipEpoch = fmt.Sprintf("%d", recordExpected.OwnershipEpoch)
	fixture.RecordExpected.JournalGeneration = fmt.Sprintf("%d", recordExpected.JournalGeneration)
	fixture.RecordExpected.JournalDigest = hex.EncodeToString(recordExpected.JournalDigest)
	fixture.RecordExpected.StartupChallenge = hex.EncodeToString(recordExpected.StartupChallenge)
	fixture.RecordExpected.ReconciliationDigest = hex.EncodeToString(recordExpected.ReconciliationDigest)
	fixture.Options.TrustThreshold = [2]uint32{1, 3}
	fixture.Options.TrustingPeriod = 14 * 24 * 60 * 60
	fixture.Options.ClockDrift = 5

	encoded, err := json.MarshalIndent(fixture, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, append(encoded, '\n'), 0o600)
}
