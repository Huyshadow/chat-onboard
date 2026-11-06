package chat

// Cached reports whether the Sequencer holds a counter for convID. The external tests use it
// instead of reaching into the private map.
func (s *Sequencer) Cached(convID int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.convs[convID]
	return ok
}

// CachedCount is how many conversation counters the Sequencer holds.
func (s *Sequencer) CachedCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.convs)
}
