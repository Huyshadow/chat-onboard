package conversation

// Owner says who holds a partition: the node, where to reach it, and the fencing epoch it was
// granted. How it is stored (a Redis value, an etcd key) is an adapter's business.
type Owner struct {
	Node  string
	Addr  string
	Epoch int64
}
