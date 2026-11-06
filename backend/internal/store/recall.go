package store

import "github.com/huydang/backend/internal/core/adapters/postgres"

// RecallWindow is how long after sending a message its sender may recall it (spec decision 4).
const RecallWindow = postgres.RecallWindow

// kindMsg is how a normal message is stored. On the wire it is "" (omitted).
const kindMsg = "msg"
