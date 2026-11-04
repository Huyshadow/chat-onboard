package bus

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
)

// closeTimeout bounds the final commit and the group leave on shutdown.
const closeTimeout = 5 * time.Second

// Delivery is the zalo-delivery consumer that runs in every core in kafka mode (D18, D19).
// Kafka assigns each partition to one core; that core runs one worker goroutine per partition,
// which handles the partition's records strictly in order and marks each one done only after
// Deliver succeeded. Marked offsets are committed every few seconds, on revoke and on close:
// at-least-once, a crash re-handles a record but never skips one.
type Delivery struct {
	cl      *kgo.Client
	topics  Topics
	fan     Deliverer
	members MemberLister

	mu      sync.Mutex
	workers map[int32]*worker
	started int64 // workers started so far; each worker's id
}

// worker owns one assigned partition.
type worker struct {
	id      int64
	batches chan []*kgo.Record
	quit    chan struct{}
	done    chan struct{}
	cancel  context.CancelFunc
}

// NewDelivery builds the consumer. It doesn't contact Kafka yet (Review Focus 1).
func NewDelivery(brokers []string, t Topics, fan Deliverer, members MemberLister) (*Delivery, error) {
	d := &Delivery{topics: t, fan: fan, members: members, workers: map[int32]*worker{}}
	cl, err := kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.ConsumerGroup(t.Name(GroupDelivery)),
		kgo.ConsumeTopics(t.Committed()),
		kgo.Balancers(kgo.CooperativeStickyBalancer()),
		kgo.FetchIsolationLevel(kgo.ReadCommitted()),      // never see an aborted pump batch
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()), // a new group starts at the start: never skip
		kgo.AutoCommitMarks(),                             // commit only what a worker marked as delivered
		kgo.OnPartitionsAssigned(d.assigned),
		kgo.OnPartitionsRevoked(d.revoked),
		kgo.OnPartitionsLost(d.lost),
		kgo.RecordPartitioner(kgo.ManualPartitioner()), // DLQ records name their partition
	)
	d.cl = cl
	return d, err
}

// Ping checks that a broker answers (the core's readiness check in kafka mode, ZL-M6).
func (d *Delivery) Ping(ctx context.Context) error { return d.cl.Ping(ctx) }

// Run polls until ctx ends and hands each partition's records to its worker. On exit it
// stops the workers, commits what they delivered, and leaves the group, so the other cores take
// over now rather than after the session timeout.
func (d *Delivery) Run(ctx context.Context) {
	defer d.close()
	for {
		fetches := d.cl.PollFetches(ctx)
		if ctx.Err() != nil {
			return
		}
		polled := d.startedSoFar()
		fetches.EachError(func(topic string, p int32, err error) {
			slog.Warn("delivery: fetch error", "partition", p, "err", err, "hint", Hint(err))
		})
		fetches.EachPartition(func(fp kgo.FetchTopicPartition) {
			if len(fp.Records) > 0 {
				d.dispatch(ctx, fp.Partition, fp.Records, polled)
			}
		})
	}
}

// dispatch hands a batch to partition p's worker. If p was revoked meanwhile the batch is
// dropped: its offsets were never committed, so the next owner reads it again. A worker
// started after the poll returned (p revoked and assigned back while Run was blocked handing
// out an earlier batch) gets nothing either: the batch belongs to the old assignment and may
// start past the committed offset, so marking it would commit over records nobody handled.
// The new assignment fetches those records again from the committed offset.
func (d *Delivery) dispatch(ctx context.Context, p int32, recs []*kgo.Record, polled int64) {
	w := d.worker(p)
	if w == nil || w.id > polled {
		return
	}
	select {
	case w.batches <- recs:
	case <-w.quit:
	case <-ctx.Done():
	}
}

// assigned starts a worker for each newly assigned partition (fresh lastSeq each time, D20).
func (d *Delivery) assigned(_ context.Context, _ *kgo.Client, assigned map[string][]int32) {
	for _, p := range assigned[d.topics.Committed()] {
		d.startWorker(p)
	}
}

// revoked stops the workers of revoked partitions, then commits what they delivered, so the
// next owner starts exactly after the last delivered record.
func (d *Delivery) revoked(ctx context.Context, cl *kgo.Client, revoked map[string][]int32) {
	d.stopWorkers(revoked[d.topics.Committed()])
	if err := cl.CommitMarkedOffsets(ctx); err != nil {
		slog.Warn("delivery: commit on revoke failed; the next owner will repeat a few records", "err", err)
	}
}

// lost stops the workers without committing: those partitions already belong to someone else.
func (d *Delivery) lost(_ context.Context, _ *kgo.Client, lost map[string][]int32) {
	d.stopWorkers(lost[d.topics.Committed()])
}

// startWorker runs partition p's worker goroutine.
func (d *Delivery) startWorker(p int32) {
	ctx, cancel := context.WithCancel(context.Background())
	w := &worker{batches: make(chan []*kgo.Record, 4), quit: make(chan struct{}), done: make(chan struct{}), cancel: cancel}
	d.mu.Lock()
	d.started++
	w.id = d.started
	d.workers[p] = w
	d.mu.Unlock()
	go d.work(ctx, w, newHandler(d.fan, d.members, d))
}

// work handles batches until quit. A record is marked for commit only after handle finished
// with it; if handle gives up because ctx ended, the worker exits without marking.
func (d *Delivery) work(ctx context.Context, w *worker, h *handler) {
	defer close(w.done)
	for {
		select {
		case <-w.quit:
			return
		case recs := <-w.batches:
			for _, r := range recs {
				if ctx.Err() != nil || h.handle(ctx, r) != nil {
					return
				}
				d.cl.MarkCommitRecords(r)
			}
		}
	}
}

// stopWorkers stops the given partitions' workers and waits until each has exited.
func (d *Delivery) stopWorkers(ps []int32) {
	for _, p := range ps {
		d.mu.Lock()
		w := d.workers[p]
		delete(d.workers, p)
		d.mu.Unlock()
		if w == nil {
			continue
		}
		close(w.quit)
		w.cancel()
		<-w.done
	}
}

// startedSoFar returns how many workers have been started, i.e. the newest worker's id.
func (d *Delivery) startedSoFar() int64 {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.started
}

// worker returns partition p's worker, or nil.
func (d *Delivery) worker(p int32) *worker {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.workers[p]
}

// close stops every worker, commits their marks, leaves the group and closes the client.
// The group keeps rebalancing until the leave, so a partition can be assigned after the first
// stopAll; the leave revokes it, and the second stopAll catches it if the leave timed out.
func (d *Delivery) close() {
	d.stopAll()
	ctx, cancel := context.WithTimeout(context.Background(), closeTimeout)
	defer cancel()
	if err := d.cl.CommitMarkedOffsets(ctx); err != nil {
		slog.Warn("delivery: final commit failed; a restart will repeat a few records", "err", err)
	}
	d.cl.LeaveGroupContext(ctx)
	d.stopAll()
	d.cl.Close()
}

// stopAll stops every running worker and waits for them.
func (d *Delivery) stopAll() {
	d.mu.Lock()
	var all []int32
	for p := range d.workers {
		all = append(all, p)
	}
	d.mu.Unlock()
	d.stopWorkers(all)
}

// Send parks a poison record in the DLQ (implements DeadLetters).
func (d *Delivery) Send(ctx context.Context, r *kgo.Record, reason string) error {
	slog.Warn("delivery: poison record parked in the DLQ", "partition", r.Partition, "offset", r.Offset, "reason", reason)
	return d.cl.ProduceSync(ctx, DeadLetter(d.topics, r, reason)).FirstErr()
}
