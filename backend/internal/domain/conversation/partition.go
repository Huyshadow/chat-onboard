package conversation

const Partitions = 16

func PartitionOf(convID int64) int { return int(convID % Partitions) }
