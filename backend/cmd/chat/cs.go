package main

import (
	"context"
	"crypto/tls"
	"flag"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/cs/adapters/tcp"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/tlsx"
)

// runCS starts a Connection Server.
func runCS(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("cs", flag.ExitOnError)
	node := fs.String("node", "cs-1", "node name (also its Redis channel cs:<node>)")
	listen := fs.String("listen", "127.0.0.1:7001", "TCP listen address for clients (loopback by default)")
	cores := fs.String("core", "http://127.0.0.1:8001", "comma-separated core URLs")
	mediaURL := fs.String("media", "", "media base URL announced in HELLO_OK (default: the first --core)")
	admin := fs.String("admin", "", "HTTP address for /healthz, /readyz, /debug/vars and pprof, e.g. 127.0.0.1:9101 (off if empty)")
	sendRate := fs.Float64("send-rate", 0, "per-device messages per second (0: cs.DefaultSendRate; negative turns both send limits off)")
	sendBurst := fs.Int("send-burst", 0, "per-device burst above --send-rate (0: cs.DefaultSendBurst)")
	acctLimit := fs.Int("account-send-limit", 0, "per-account messages per second over all devices, in Redis rl:send:acct:{user} (0: 60; negative turns it off)")
	reactRate := fs.Float64("react-rate", 0, "per-device taps per second (0: 20; negative turns both react limits off)")
	reactBurst := fs.Int("react-burst", 0, "per-device tap burst above --react-rate (0: 40)")
	acctReact := fs.Int("account-react-limit", 0, "per-account taps per second over all devices, in Redis rl:react:acct:{user} (0: 60; negative turns it off)")
	drainDelay := fs.Duration("drain-delay", defaultDrainDelay, "after SIGTERM, fail /readyz and keep serving this long before closing sockets (ZL-M7)")
	tlsCert := fs.String("tls-cert", "", "serve clients over TLS 1.3 with this certificate (ZL-M8; see `chat cert`)")
	tlsKey := fs.String("tls-key", "", "the key for --tls-cert")
	fs.Parse(args)
	ctx, draining := drainAfter(ctx, *drainDelay)
	coreList := strings.Split(*cores, ",")
	if *mediaURL == "" {
		*mediaURL = coreList[0]
	}
	setLogger(*node, "cs")

	rdb, err := redisClient()
	if err != nil {
		return err
	}
	defer rdb.Close()
	if err := csredis.CheckNodeFree(ctx, rdb, *node); err != nil {
		return err
	}
	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	if *tlsCert != "" {
		conf, err := tlsx.ServerConfig(*tlsCert, *tlsKey)
		if err != nil {
			return err
		}
		ln = tls.NewListener(ln, conf)
	}
	secret := authSecret()
	var accounts tcp.AccountLimiter // Ruling R4: checked after the device bucket
	if *acctLimit == 0 {
		*acctLimit = csredis.DefaultAccountSendLimit
	}
	if *acctLimit > 0 && *sendRate >= 0 {
		accounts = csredis.NewSendLimiter(rdb, *acctLimit, time.Second)
	}
	var reactAccounts tcp.AccountLimiter // Ruling R3: separate from the SEND window
	if *acctReact == 0 {
		*acctReact = csredis.DefaultAccountReactLimit
	}
	if *acctReact > 0 && *reactRate >= 0 {
		reactAccounts = csredis.NewReactLimiter(rdb, *acctReact, time.Second)
	}
	srv := tcp.New(tcp.Config{Node: *node, ReactRate: *reactRate, ReactBurst: *reactBurst, ReactAccounts: reactAccounts,
		Core:     corehttp.New(corehttp.Config{Cores: coreList, AuthSecret: secret}),
		Presence: csredis.NewPresence(rdb), Subscriber: csredis.NewSubscriber(rdb, *node), Revocations: csredis.NewRevocations(rdb),
		MediaURL: *mediaURL, SendRate: *sendRate, SendBurst: *sendBurst, Accounts: accounts, AuthSecret: secret})
	// limit.config: the limits in force, one line per key. They are flags, read once; there is no
	// runtime change path. One that is added must log limit.change with key, before, after, actor_hash.
	limits := srv.Limits()
	limits["account_send_limit"], limits["account_react_limit"] = float64(*acctLimit), float64(*acctReact)
	for _, k := range slices.Sorted(maps.Keys(limits)) {
		slog.Info("limit.config", "key", k, "value", limits[k])
	}
	metrics.Gauge("cs_sessions", func() any { return srv.Sessions() })
	if *admin != "" {
		mux := http.NewServeMux()
		addOps(mux, map[string]check{
			"redis":        func(c context.Context) error { return rdb.Ping(c).Err() },
			"subscription": func(context.Context) error { return srv.Subscribed() },
			"draining":     draining,
		})
		adm := newServer(*admin, mux)
		go adm.ListenAndServe()
		defer adm.Close()
	}
	return srv.Serve(ctx, ln)
}
