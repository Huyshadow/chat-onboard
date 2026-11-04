package audit

type Event struct{ ActorUser, ActorDevice, Action, Object, Outcome string }
type Row struct {
	ID int64
	At int64
	Event
	PrevHash, Hash string
}
type Report struct {
	Rows   []Row
	Head   string
	BadID  int64
	Reason string
}
