package reaction

import "time"

// LogRetention is how long react_ops (the react log) is kept (the prune job deletes older rows). A client
// whose cursor is older than the oldest row kept is answered LogStatusResync.
const LogRetention = 7 * 24 * time.Hour

// LogMaxLimit is the most rows one log read returns, and the default when a read names no limit.
const LogMaxLimit = 500

// MaxRowsPerTx is how many react_ops rows one transaction may write: a row's id is txid * 4096 + its
// ordinal in the transaction (0..4095), so the seq order of the log is the order the writing transactions
// started. A message's ops in one batch are one transaction, so more than this many is a bad request.
const MaxRowsPerTx = 4096
