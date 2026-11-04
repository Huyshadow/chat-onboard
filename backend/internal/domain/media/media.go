package media

type Media struct {
	ID, Owner, SHA256 string
	Size              int64
	Mime, Name        string
	ChunkSize         int64
	Complete          bool
	State             string
}
