package witness

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/cometbft/cometbft/abci/types"
)

const (
	witnessTxRejected uint32 = 1
	witnessConflictRecorded uint32 = 2
)

// ExperimentalABCIApplication is an opt-in, disposable CometBFT v0.40.1
// prototype. It is never selected by the production node and must not be
// connected to real validator keys or a production signer.
type ExperimentalABCIApplication struct {
	types.BaseApplication
	store *BlockStore
	verifier AuthorizationVerifier
	chainID string
}

var _ types.Application = (*ExperimentalABCIApplication)(nil)

func NewExperimentalABCIApplication(store *BlockStore) (*ExperimentalABCIApplication, error) {
	if store == nil || store.machine == nil || store.machine.verifier == nil { return nil, ErrAuthorizationVerifierRequired }
	return &ExperimentalABCIApplication{store:store, verifier:store.machine.verifier, chainID:store.chainID}, nil
}

func (a *ExperimentalABCIApplication) validateTx(tx []byte) error {
	envelope, err := DecodeEnvelope(tx)
	if err != nil { return err }
	if envelope.ChainID != a.chainID { return fmt.Errorf("%w: wrong chain ID", ErrNonCanonicalBody) }
	body, err := DecodeCommandBody(envelope.CommandTag, envelope.Body)
	if err != nil { return err }
	if envelope.CommandTag == CommandRecover { return ErrRecoveryNotConfigured }
	if !a.verifier.VerifyAuthorization(envelope.CommandTag, envelope.ChainID, envelope.Body, body.AuthorizationProof) {
		return ErrInvalidAuthorization
	}
	return nil
}

func (a *ExperimentalABCIApplication) Info(context.Context, *types.RequestInfo) (*types.ResponseInfo, error) {
	height, hash := a.store.Info()
	return &types.ResponseInfo{Version:"snn-witness-abci-prototype-v1", LastBlockHeight:int64(height), LastBlockAppHash:hash}, nil
}

func (a *ExperimentalABCIApplication) InitChain(_ context.Context, req *types.RequestInitChain) (*types.ResponseInitChain, error) {
	if req.ChainId != a.chainID { return nil, errors.New("CometBFT chain ID does not match witness store") }
	if req.InitialHeight > 1 { return nil, errors.New("witness prototype supports only initial height 1") }
	_, hash := a.store.Info()
	return &types.ResponseInitChain{AppHash:hash}, nil
}

func (a *ExperimentalABCIApplication) CheckTx(_ context.Context, req *types.RequestCheckTx) (*types.ResponseCheckTx, error) {
	if err := a.validateTx(req.Tx); err != nil { return &types.ResponseCheckTx{Code:witnessTxRejected, Log:"invalid witness command"}, nil }
	return &types.ResponseCheckTx{Code:types.CodeTypeOK}, nil
}

func (a *ExperimentalABCIApplication) InsertTx(_ context.Context, req *types.RequestInsertTx) (*types.ResponseInsertTx, error) {
	if err := a.validateTx(req.Tx); err != nil { return &types.ResponseInsertTx{Code:witnessTxRejected}, nil }
	return &types.ResponseInsertTx{Code:types.CodeTypeOK}, nil
}

func (a *ExperimentalABCIApplication) PrepareProposal(_ context.Context, req *types.RequestPrepareProposal) (*types.ResponsePrepareProposal, error) {
	if req.MaxTxBytes <= 0 { return &types.ResponsePrepareProposal{Txs:[][]byte{}}, nil }
	selected := make([][]byte, 0, len(req.Txs))
	var total int64
	for _, tx := range req.Txs {
		if len(selected) >= maxBlockTransactions || a.validateTx(tx) != nil { continue }
		size := int64(len(tx))
		if size > req.MaxTxBytes-total { continue }
		selected = append(selected, append([]byte(nil), tx...))
		total += size
	}
	return &types.ResponsePrepareProposal{Txs:selected}, nil
}

func (a *ExperimentalABCIApplication) ProcessProposal(_ context.Context, req *types.RequestProcessProposal) (*types.ResponseProcessProposal, error) {
	if req.Height <= 0 || len(req.Hash) != 32 || len(req.Txs) > maxBlockTransactions {
		return &types.ResponseProcessProposal{Status:types.ResponseProcessProposal_REJECT}, nil
	}
	for _, tx := range req.Txs {
		if a.validateTx(tx) != nil { return &types.ResponseProcessProposal{Status:types.ResponseProcessProposal_REJECT}, nil }
	}
	return &types.ResponseProcessProposal{Status:types.ResponseProcessProposal_ACCEPT}, nil
}

func (a *ExperimentalABCIApplication) FinalizeBlock(_ context.Context, req *types.RequestFinalizeBlock) (*types.ResponseFinalizeBlock, error) {
	if req.Height <= 0 || len(req.Hash) != 32 || len(req.Txs) > maxBlockTransactions {
		return nil, errors.New("invalid CometBFT finalized block metadata")
	}
	for _, tx := range req.Txs {
		if err := a.validateTx(tx); err != nil { return nil, errors.New("CometBFT finalized block contains an invalid witness envelope") }
	}
	staged, err := a.store.StageBlock(uint64(req.Height), req.Hash, req.Txs)
	if err != nil { return nil, err }
	results := make([]*types.ExecTxResult, len(staged.Results))
	for i, result := range staged.Results {
		switch {
		case result.ConflictRecorded:
			results[i] = &types.ExecTxResult{Code:witnessConflictRecorded, Log:"authorized operation-ID conflict retained as audit evidence"}
		case result.Code != 0:
			results[i] = &types.ExecTxResult{Code:witnessTxRejected, Log:"witness state transition rejected"}
		default:
			results[i] = &types.ExecTxResult{Code:types.CodeTypeOK}
		}
	}
	return &types.ResponseFinalizeBlock{TxResults:results, AppHash:append([]byte(nil), staged.AppHash...)}, nil
}

func (a *ExperimentalABCIApplication) Commit(context.Context, *types.RequestCommit) (*types.ResponseCommit, error) {
	if _, err := a.store.CommitPending(); err != nil { return nil, err }
	return &types.ResponseCommit{RetainHeight:0}, nil
}

func (a *ExperimentalABCIApplication) Query(_ context.Context, req *types.RequestQuery) (*types.ResponseQuery, error) {
	reject := func() (*types.ResponseQuery, error) {
		return &types.ResponseQuery{Code: witnessTxRejected, Log: "invalid or unavailable witness record proof query"}, nil
	}
	if req == nil || req.Path != "/v1/witness/record" || len(req.Data) != HashBytes || req.Height < 0 {
		return reject()
	}
	proof, err := a.store.RecordProof(req.Data)
	if err != nil { return reject() }
	// The prototype stores only the latest committed state. Height zero means latest;
	// any explicit historical/future height is rejected rather than served incorrectly.
	if req.Height != 0 && uint64(req.Height) != proof.Height {
		return reject()
	}
	value, err := json.Marshal(proof)
	if err != nil { return reject() }
	return &types.ResponseQuery{
		Code: types.CodeTypeOK,
		Height: int64(proof.Height),
		Value: value,
	}, nil
}

func (*ExperimentalABCIApplication) ExtendVote(context.Context, *types.RequestExtendVote) (*types.ResponseExtendVote, error) {
	return &types.ResponseExtendVote{}, nil
}

func (*ExperimentalABCIApplication) VerifyVoteExtension(_ context.Context, req *types.RequestVerifyVoteExtension) (*types.ResponseVerifyVoteExtension, error) {
	if len(req.VoteExtension) != 0 {
		return &types.ResponseVerifyVoteExtension{Status:types.ResponseVerifyVoteExtension_REJECT}, nil
	}
	return &types.ResponseVerifyVoteExtension{Status:types.ResponseVerifyVoteExtension_ACCEPT}, nil
}

func (*ExperimentalABCIApplication) ListSnapshots(context.Context, *types.RequestListSnapshots) (*types.ResponseListSnapshots, error) {
	return &types.ResponseListSnapshots{}, nil
}

func (*ExperimentalABCIApplication) OfferSnapshot(context.Context, *types.RequestOfferSnapshot) (*types.ResponseOfferSnapshot, error) {
	return &types.ResponseOfferSnapshot{Result:types.ResponseOfferSnapshot_ABORT}, nil
}

func (*ExperimentalABCIApplication) LoadSnapshotChunk(context.Context, *types.RequestLoadSnapshotChunk) (*types.ResponseLoadSnapshotChunk, error) {
	return &types.ResponseLoadSnapshotChunk{Chunk:nil}, nil
}

func (*ExperimentalABCIApplication) ApplySnapshotChunk(context.Context, *types.RequestApplySnapshotChunk) (*types.ResponseApplySnapshotChunk, error) {
	return &types.ResponseApplySnapshotChunk{Result:types.ResponseApplySnapshotChunk_ABORT}, nil
}

