package reaction

import "time"

// LogRetention is how long react_ops (the react log) is kept (the prune job deletes older rows). A client
// whose cursor is older than the oldest row kept is answered LogStatusResync.
const LogRetention = 7 * 24 * time.Hour

// LogMaxLimit is the most rows one log read returns, and the default when a read names no limit.
const LogMaxLimit = 500
