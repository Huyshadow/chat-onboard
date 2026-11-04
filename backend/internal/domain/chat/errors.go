package chat

import "fmt"

type OutOfOrderError struct{ Expect int64 }

func (e *OutOfOrderError) Error() string {
	return fmt.Sprintf("store: out of order, expected dev_seq %d", e.Expect)
}
