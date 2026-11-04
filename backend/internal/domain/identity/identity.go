package identity

type Caller struct{ User, Device string }
type DeviceKeys struct {
	User, Device string
	IKSig, IKDH  []byte
	SPKID        int64
	SPK, SPKSig  []byte
}
type PreKey struct {
	ID  int64
	Pub []byte
}
type DeviceBundle struct {
	DeviceKeys
	PreKey *PreKey
}
type Mail struct {
	ID                                     int64
	ToUser, ToDevice, FromUser, FromDevice string
	Sealed                                 []byte
}
