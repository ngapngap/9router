//go:build linux

package supervisor

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"nine-router/go-pipe/internal/edge"
	"nine-router/go-pipe/internal/usage"
)

const (
	appPort             = "20128"
	probeTimeout        = 2 * time.Second
	probeEvery          = time.Second
	probeFreshness      = 3 * time.Second
	bootTimeout         = 60 * time.Second
	drainTimeout        = 20 * time.Second
	terminalTimeout     = 5 * time.Second
	ackTimeout          = 5 * time.Second
	nodeShutdownTimeout = 26 * time.Second
	internalHealthURL   = "http://ipc/internal/health"
	ipcTokenHeader      = "X-9R-IPC-Token"
)

type readiness struct {
	stop atomic.Bool
	mu   sync.Mutex
	last time.Time
}

func (r *readiness) ready() bool {
	if r.stop.Load() {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.last.IsZero() && time.Since(r.last) <= probeFreshness && !r.stop.Load()
}

func (r *readiness) probe(ctx context.Context, client *http.Client, socketPath, token string) bool {
	good := false
	defer func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.last = time.Time{}
		if good && !r.stop.Load() && ctx.Err() == nil {
			r.last = time.Now()
		}
	}()
	if checkSocket(socketPath) != nil {
		return false
	}
	probe, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(probe, http.MethodGet, internalHealthURL, nil)
	if err != nil {
		return false
	}
	req.Header.Set(ipcTokenHeader, token)
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	good = res.StatusCode == http.StatusNoContent && probe.Err() == nil
	return good
}

func monitorReadiness(ctx context.Context, state *readiness, client *http.Client, socketPath, token string) <-chan struct{} {
	first := make(chan struct{})
	go func() {
		ticker := time.NewTicker(probeEvery)
		defer ticker.Stop()
		var started bool
		for {
			if state.probe(ctx, client, socketPath, token) && !started {
				started = true
				close(first)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return first
}

func privateClient(socketPath string) *http.Client {
	dialer := &net.Dialer{Timeout: probeTimeout}
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			if err := checkSocket(socketPath); err != nil {
				return nil, err
			}
			return dialer.DialContext(ctx, "unix", socketPath)
		},
		MaxIdleConns: 2, MaxIdleConnsPerHost: 2, MaxConnsPerHost: 3,
		IdleConnTimeout: 10 * time.Second, DisableCompression: true,
		MaxResponseHeaderBytes: 16 * 1024, ResponseHeaderTimeout: probeTimeout,
	}, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
}

func trustedProxies(raw string) ([]netip.Prefix, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	entries := strings.Split(raw, ",")
	if len(entries) > 128 {
		return nil, errors.New("too many trusted proxy CIDRs")
	}
	cidrs := make([]netip.Prefix, 0, len(entries))
	for _, entry := range entries {
		cidr, err := netip.ParsePrefix(strings.TrimSpace(entry))
		if err != nil || cidr.Bits() == 0 || cidr.Addr().Is4In6() {
			return nil, errors.New("invalid trusted proxy CIDR; use explicit native IPv4/IPv6 ranges")
		}
		cidrs = append(cidrs, cidr.Masked())
	}
	return cidrs, nil
}

func waitClosed(ch <-chan struct{}, timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ch:
		return true
	case <-timer.C:
		return false
	}
}

func closed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// Run is only installed in the explicitly selected canary image. It returns
// zero only after a planned, ordered shutdown, including Node's own witness.
func Run(signalCtx context.Context) int {
	if os.Getenv("NINEROUTER_GO_CANARY") != "1" || os.Getpid() != 1 || !runningAsNode() {
		log.Print("Go canary requires explicit opt-in and PID 1 as the image node user")
		return 1
	}
	if port := os.Getenv("PORT"); port != "" && port != appPort {
		log.Print("Go canary internal PORT is fixed at 20128; choose a host mapping instead")
		return 1
	}
	proxies, err := trustedProxies(os.Getenv("NINEROUTER_TRUSTED_PROXY_CIDRS"))
	if err != nil {
		log.Print(err)
		return 1
	}
	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = "/app/data"
	} else if !filepath.IsAbs(dataDir) {
		log.Print("Go canary DATA_DIR must be absolute")
		return 1
	}
	outbox, err := usage.Open(dataDir)
	if err != nil {
		log.Print("Go canary cannot open the durable usage outbox")
		return 1
	}
	// Avoid container data mounts, user-controlled temp paths and sockaddr_un
	// path length problems. MkdirTemp creates the directory with mode 0700.
	privateDir, err := os.MkdirTemp("/tmp", "9r-ipc-")
	if err != nil {
		log.Print("Go canary cannot create a private IPC directory")
		return 1
	}
	defer os.RemoveAll(privateDir)
	if err := os.Chmod(privateDir, 0700); err != nil {
		log.Print("Go canary cannot secure the private IPC directory")
		return 1
	}
	socketPath := filepath.Join(privateDir, "node.sock")
	secret := make([]byte, 24)
	if _, err := rand.Read(secret); err != nil {
		log.Print("Go canary cannot create a boot credential")
		return 1
	}
	token := hex.EncodeToString(secret)
	clear(secret)

	listen, err := net.Listen("tcp", ":"+appPort)
	if err != nil {
		log.Print("Go canary cannot bind the public port")
		return 1
	}
	defer listen.Close()
	a := newAdmission()
	ready := &readiness{}
	client := privateClient(socketPath)
	defer client.CloseIdleConnections()
	usageDelivery := newDelivery(outbox, client, token, ready.ready)
	defer usageDelivery.cancel()
	handler, err := edge.New(edge.Config{SocketPath: socketPath, IPCToken: token,
		TrustedProxyCIDRs: proxies, Ready: ready.ready, MarkCommitted: a.commit,
		SubmitUsage: usageDelivery.submit})
	if err != nil {
		log.Print("Go canary ingress configuration is invalid")
		return 1
	}
	c, err := startChild(socketPath, token, appPort, dataDir)
	if err != nil {
		log.Print("Go canary cannot start the Node child")
		return 1
	}
	exited := make(chan struct{})
	var exitErr error
	go func() {
		exitErr = <-c.exit
		ready.stop.Store(true)
		a.stop(true)
		// Stop fresh TCP accepts on child loss without killing already accepted
		// connections. Their committed streams can finish and retained keepalive
		// clients can still observe health 503 until the drain closes the server.
		_ = listen.Close()
		close(exited)
	}()

	probeCtx, stopProbe := context.WithCancel(context.Background())
	defer stopProbe()
	first := monitorReadiness(probeCtx, ready, client, socketPath, token)
	server := edge.HTTPServer(":"+appPort, a.wrap(handler, ready.ready))
	serveError := make(chan struct{})
	go func() {
		if err := server.Serve(listen); err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
			close(serveError)
		}
	}()

	intent, reason := awaitStop(signalCtx, c, exited, first, serveError)
	ready.stop.Store(true)
	stopProbe()
	crashed := closed(exited)
	a.stop(crashed || !intent)
	log.Printf("Go canary stopping: %s", reason)

	appDrained := waitClosed(a.done, drainTimeout)
	if !appDrained {
		a.forceCancel()
		// Closing connections unblocks slow reads/writes; handlers keep a short
		// bounded window to emit terminal records on a context detached from
		// the client connection.
		_ = server.Close()
		if !waitClosed(a.done, terminalTimeout) {
			log.Print("Go canary terminal-handler deadline exceeded; usage may be incomplete")
		}
	} else {
		_ = server.Close()
	}

	acked := usageDelivery.stopAndFlush(intent && !closed(exited))
	if intent && !closed(exited) && !closed(c.badControl) && !c.drained.Load() {
		c.awaitingDrain.Store(true)
		if err := c.cmd.Process.Signal(syscall.SIGTERM); err == nil {
			if waitClosed(exited, nodeShutdownTimeout) {
				if waitClosed(c.controlDone, time.Second) && !closed(c.badControl) && c.drained.Load() && exitErr == nil && appDrained && acked {
					return 0
				}
				return 1
			}
			log.Print("Go canary Node shutdown deadline exceeded")
		}
	}
	if !closed(exited) {
		_ = c.cmd.Process.Kill()
		_ = waitClosed(exited, time.Second)
	}
	return 1
}

func runningAsNode() bool {
	account, err := user.Lookup("node")
	if err != nil {
		return false
	}
	uid, err := strconv.Atoi(account.Uid)
	return err == nil && uid != 0 && os.Geteuid() == uid
}

func awaitStop(ctx context.Context, c *child, exited, first, serveError <-chan struct{}) (bool, string) {
	boot := time.NewTimer(bootTimeout)
	defer boot.Stop()
	deadline := boot.C
	for {
		select {
		case <-exited:
			return false, "unexpected Node exit"
		case <-c.badControl:
			return false, "invalid child lifecycle control"
		case <-serveError:
			return false, "public listener failed"
		case <-deadline:
			return false, "Node startup readiness timed out"
		case <-first:
			first, deadline = nil, nil
		case <-ctx.Done():
			return true, "operator signal"
		case <-c.intent:
			return true, "authorized Node admin intent"
		}
	}
}
