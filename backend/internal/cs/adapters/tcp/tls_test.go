package tcp

import (
	"crypto/tls"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/tlsx"
)

// TestSendAckOverTLS (ZL-M8, handbook ch07 TLS): the CS's socket wrapped in TLS 1.3 carries the
// unchanged frame protocol: HELLO, SEND, ACK work exactly as over plain TCP, because framing sits
// above the transport. A plain TCP client can no longer speak to it.
func TestSendAckOverTLS(t *testing.T) {
	certPEM, keyPEM, err := tlsx.SelfSigned("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	os.WriteFile(certFile, certPEM, 0o644)
	os.WriteFile(keyFile, keyPEM, 0o600)
	srvConf, err := tlsx.ServerConfig(certFile, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	wrapListener = func(ln net.Listener) net.Listener { return tls.NewListener(ln, srvConf) }
	defer func() { wrapListener = nil }()
	s := startStackFull(t)

	cliConf, _ := tlsx.ClientConfig(certFile)
	conn, err := tls.Dial("tcp", s.addr, cliConf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	c := &client{t: t, conn: conn}
	c.write(proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: "alice", Device: "phone"})
	c.expect(proto.HelloOK, &proto.HelloOKMsg{})
	c.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "tls-1", Body: "over TLS"})
	var ack proto.AckMsg
	c.expect(proto.Ack, &ack)
	if ack.ServerID != 1 {
		t.Fatalf("ack over TLS = %+v", ack)
	}
}
