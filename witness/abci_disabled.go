package witness

import (
	"context"

	"github.com/cometbft/cometbft/abci/types"
)

// DisabledABCIApplication is an API-conformance scaffold only.
// It deliberately refuses every state-changing command until deterministic
// authorization, durable state, replay protection and commit-proof policy exist.
type DisabledABCIApplication struct {
	types.BaseApplication
}

var _ types.Application = (*DisabledABCIApplication)(nil)

const rejectedTxCode uint32 = 1

func (*DisabledABCIApplication) CheckTx(context.Context, *types.RequestCheckTx) (*types.ResponseCheckTx, error) {
	return &types.ResponseCheckTx{Code: rejectedTxCode, Log: "witness state machine is not enabled"}, nil
}

func (*DisabledABCIApplication) InsertTx(context.Context, *types.RequestInsertTx) (*types.ResponseInsertTx, error) {
	return &types.ResponseInsertTx{Code: rejectedTxCode}, nil
}

func (*DisabledABCIApplication) PrepareProposal(context.Context, *types.RequestPrepareProposal) (*types.ResponsePrepareProposal, error) {
	// Until the state machine is implemented, only empty blocks may be proposed.
	return &types.ResponsePrepareProposal{Txs: [][]byte{}}, nil
}

func (*DisabledABCIApplication) ProcessProposal(_ context.Context, req *types.RequestProcessProposal) (*types.ResponseProcessProposal, error) {
	if len(req.Txs) != 0 {
		return &types.ResponseProcessProposal{Status: types.ResponseProcessProposal_REJECT}, nil
	}
	return &types.ResponseProcessProposal{Status: types.ResponseProcessProposal_ACCEPT}, nil
}

func (*DisabledABCIApplication) FinalizeBlock(_ context.Context, req *types.RequestFinalizeBlock) (*types.ResponseFinalizeBlock, error) {
	results := make([]*types.ExecTxResult, len(req.Txs))
	for i := range req.Txs {
		results[i] = &types.ExecTxResult{Code: rejectedTxCode, Log: "witness state machine is not enabled"}
	}
	return &types.ResponseFinalizeBlock{TxResults: results}, nil
}

func (*DisabledABCIApplication) VerifyVoteExtension(_ context.Context, req *types.RequestVerifyVoteExtension) (*types.ResponseVerifyVoteExtension, error) {
	if len(req.VoteExtension) != 0 {
		return &types.ResponseVerifyVoteExtension{Status: types.ResponseVerifyVoteExtension_REJECT}, nil
	}
	return &types.ResponseVerifyVoteExtension{Status: types.ResponseVerifyVoteExtension_ACCEPT}, nil
}

func (*DisabledABCIApplication) OfferSnapshot(context.Context, *types.RequestOfferSnapshot) (*types.ResponseOfferSnapshot, error) {
	return &types.ResponseOfferSnapshot{Result: types.ResponseOfferSnapshot_ABORT}, nil
}

func (*DisabledABCIApplication) ApplySnapshotChunk(context.Context, *types.RequestApplySnapshotChunk) (*types.ResponseApplySnapshotChunk, error) {
	return &types.ResponseApplySnapshotChunk{Result: types.ResponseApplySnapshotChunk_ABORT}, nil
}
