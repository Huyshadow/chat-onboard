package delivery

type OutboxKey struct{ ConvID, Seq int64 }
