package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"sync"
	"time"

	pipe "nine-router/go-pipe/benchmark"
	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

const maxRequests = 8192
const requestTimeout = 30 * time.Second

var digest = regexp.MustCompile(`^[0-9a-f]{64}$`)
var requestID = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,119}$`)

type phaseGate struct {
	mu        sync.Mutex
	cond      *sync.Cond
	phase     string
	accepting bool
	active    int
}

func newPhaseGate() *phaseGate { p := &phaseGate{}; p.cond = sync.NewCond(&p.mu); return p }
func (p *phaseGate) open(phase string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.accepting || p.active != 0 || p.phase == "closed" {
		return errors.New("cannot open phase")
	}
	p.phase, p.accepting = phase, true
	return nil
}
func (p *phaseGate) enter() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.accepting {
		return errors.New("request outside open phase")
	}
	p.active++
	return nil
}
func (p *phaseGate) leave() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.active--
	if p.active == 0 && !p.accepting {
		p.cond.Broadcast()
	}
}
func (p *phaseGate) drain(phase string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.phase != phase || !p.accepting {
		return errors.New("cannot drain phase")
	}
	p.accepting = false
	for p.active > 0 && p.phase != "closed" {
		p.cond.Wait()
	}
	if p.phase == "closed" {
		return errors.New("phase gate closed")
	}
	p.phase = phase + "-drained"
	return nil
}
func (p *phaseGate) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.accepting = false
	p.phase = "closed"
	p.cond.Broadcast()
}

func fixture(b rp.Bootstrap) ([]byte, error) {
	if b.Mode != "pure" && b.Mode != "uds" || b.Concurrency < 1 || b.Concurrency > 256 || !digest.MatchString(b.UpstreamSHA) || b.Opts.Coalesce < 0 || b.Opts.Coalesce > pipe.MaxCoalesce || b.Opts.Coalesce%time.Microsecond != 0 || (b.Opts.Route != pipe.RouteAutoClaw && b.Opts.Route != pipe.RouteResponses) || b.Opts.Created.IsZero() {
		return nil, errors.New("invalid bootstrap options")
	}
	if err := rp.ValidateSegments(b.Segments, b.UpstreamBytes); err != nil {
		return nil, err
	}
	if b.Mode == "uds" {
		if b.UpstreamPath != "" || b.SocketPath != filepath.Join("s", "u.sock") || len(b.Secret) != 32 {
			return nil, errors.New("invalid private UDS bootstrap")
		}
		return nil, nil
	}
	if b.SocketPath != "" || len(b.Secret) != 0 || !filepath.IsAbs(b.UpstreamPath) || filepath.Clean(b.UpstreamPath) != b.UpstreamPath {
		return nil, errors.New("invalid pure input path")
	}
	canon, e := filepath.EvalSymlinks(b.UpstreamPath)
	if e != nil || canon != b.UpstreamPath {
		return nil, errors.New("noncanonical fixture")
	}
	st, e := os.Lstat(canon)
	if e != nil || !st.Mode().IsRegular() || st.Size() != int64(b.UpstreamBytes) {
		return nil, errors.New("invalid local fixture")
	}
	f, e := os.Open(canon)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	actual, e := f.Stat()
	if e != nil || !os.SameFile(st, actual) {
		return nil, errors.New("fixture identity changed")
	}
	raw, e := rp.ReadBounded(f, int64(b.UpstreamBytes))
	if e != nil || len(raw) != b.UpstreamBytes || rp.SHA256Hex(raw) != b.UpstreamSHA {
		return nil, errors.New("fixture hash mismatch")
	}
	return raw, nil
}

// All replay output, including verification writes, is owned by one request.
// Store each distinct wire only once after the request returns.
type recorded struct {
	mu           sync.Mutex
	wires        map[string][]byte
	bytes, calls int
	results      []rp.PureRequestResult
}

func (r *recorded) add(result rp.PureRequestResult, wire []byte) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.wires[result.WireSHA]; !ok {
		if len(r.wires) >= 4 || len(wire) > rp.MaxArtifact-r.bytes {
			return errors.New("wire retention budget exceeded")
		}
		r.wires[result.WireSHA] = wire
		r.bytes += len(wire)
	}
	if len(result.PipelineReads.Sizes) > 4*rp.MaxCalls-r.calls {
		return errors.New("transfer retention budget exceeded")
	}
	r.calls += len(result.PipelineReads.Sizes)
	r.results = append(r.results, result)
	return nil
}
func (r *recorded) collect(seq int, w io.Writer) error {
	send := func(v rp.ControlReply) error { v.Seq = seq; return rp.WriteFrame(w, v, rp.ControlFrameBudget) }
	keys := make([]string, 0, len(r.wires))
	for k := range r.wires {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, sha := range keys {
		wire := r.wires[sha]
		for i := 0; i < len(wire); i += rp.MaxWireChunk {
			if e := send(rp.ControlReply{Op: "collect-wire-chunk", SHA: sha, Offset: i, Total: len(wire), Data: wire[i:min(len(wire), i+rp.MaxWireChunk)]}); e != nil {
				return e
			}
		}
	}
	sort.Slice(r.results, func(i, j int) bool { return r.results[i].ID < r.results[j].ID })
	for _, result := range r.results {
		sizes := result.PipelineReads.Sizes
		if len(sizes) > rp.MaxSizeChunk {
			for i := 0; i < len(sizes); i += rp.MaxSizeChunk {
				if e := send(rp.ControlReply{Op: "collect-request-sizes", ID: result.ID, Offset: i, Total: len(sizes), Sizes: sizes[i:min(len(sizes), i+rp.MaxSizeChunk)]}); e != nil {
					return e
				}
			}
			result.PipelineReads.Sizes = nil
		}
		if e := send(rp.ControlReply{Op: "collect-request", Request: &result}); e != nil {
			return e
		}
	}
	return send(rp.ControlReply{Op: "collect-done", Completed: len(r.results)})
}
func runPure(b rp.Bootstrap, data []byte, ids []string, result *recorded) error {
	if len(ids) < 1 || len(ids) > maxRequests {
		return errors.New("invalid request count")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if !requestID.MatchString(id) || seen[id] {
			return errors.New("invalid request identity")
		}
		seen[id] = true
	}
	for i := 0; i < len(ids); i += b.Concurrency {
		var wg sync.WaitGroup
		outcomes := make(chan error, b.Concurrency)
		for _, id := range ids[i:min(len(ids), i+b.Concurrency)] {
			wg.Add(1)
			go func(id string) {
				defer wg.Done()
				ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
				defer cancel()
				src, e := rp.NewSegmentReader(data, b.Segments)
				if e != nil {
					outcomes <- e
					return
				}
				log := rp.NewTransfer(b.Segments)
				o := rp.ReplayOutput{Start: time.Now(), Route: b.Opts.Route, CaptureBytes: result != nil}
				stats, e := pipe.Run(ctx, rp.ObservedReader{ReadCloser: src, Log: log}, &o, b.Opts)
				duration := rp.ElapsedUs(o.Start)
				tr := log.Snapshot()
				if e == nil && (stats.Queue != nil || o.TTFTUs == nil || tr.Bytes != b.UpstreamBytes || tr.SHA != b.UpstreamSHA || tr.Segments != len(b.Segments)) {
					e = errors.New("incomplete replay")
				}
				if e == nil && result != nil {
					e = result.add(rp.PureRequestResult{ID: id, PipelineReads: tr, Stats: stats, E2EUs: duration, TTFTUs: o.TTFTUs, WireSHA: o.SHA(), WireBytes: o.Bytes}, o.Wire)
				}
				outcomes <- e
			}(id)
		}
		wg.Wait()
		close(outcomes)
		for e := range outcomes {
			if e != nil {
				return e
			}
		}
	}
	return nil
}

type socketSource struct {
	conn    *net.UnixConn
	sizes   []int
	index   int
	pending []byte
	eof     bool
}

func (s *socketSource) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if s.eof {
		return 0, io.EOF
	}
	if len(s.pending) == 0 {
		max := uint32(1)
		if s.index < len(s.sizes) {
			max += uint32(s.sizes[s.index])
		}
		tag, b, e := rp.ReadTagged(s.conn, max)
		if e != nil {
			return 0, e
		}
		if s.index == len(s.sizes) {
			if tag != rp.TagEOF || len(b) != 0 {
				return 0, errors.New("expected replay EOF")
			}
			s.eof = true
			return 0, io.EOF
		}
		if tag != rp.TagChunk || len(b) != s.sizes[s.index] {
			return 0, errors.New("wrong ingress segment")
		}
		s.pending = b
		s.index++
	}
	n := copy(p, s.pending)
	s.pending = s.pending[n:]
	return n, nil
}

// The connection belongs to the peer loop, not the pipeline. During reads it
// is interrupted by the absolute request deadline, not a half-close.
func (s *socketSource) Close() error { return nil }

type sseWriter struct {
	conn  *net.UnixConn
	sizes []int
}

func (w *sseWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(w.sizes) >= rp.MaxCalls {
		return 0, errors.New("too many SSE writes")
	}
	w.sizes = append(w.sizes, len(p))
	for i := 0; i < len(p); i += rp.MaxSSEFrame {
		if e := rp.WriteTagged(w.conn, rp.TagSSE, p[i:min(len(p), i+rp.MaxSSEFrame)]); e != nil {
			return i, e
		}
	}
	return len(p), nil
}

type udsPeers struct {
	listener *net.UnixListener
	gate     *phaseGate
	wg       sync.WaitGroup
	mu       sync.Mutex
	closed   bool
	peers    map[*net.UnixConn]bool
}

func startPeers(b rp.Bootstrap) (*udsPeers, error) {
	parent, e := os.Lstat(filepath.Dir(b.SocketPath))
	if e != nil || !parent.IsDir() || parent.Mode().Perm() != 0700 {
		return nil, errors.New("expected private socket directory")
	}
	listener, e := net.ListenUnix("unix", &net.UnixAddr{Name: b.SocketPath, Net: "unix"})
	if e != nil {
		return nil, e
	}
	if e = os.Chmod(b.SocketPath, 0600); e != nil {
		listener.Close()
		return nil, e
	}
	u := &udsPeers{listener: listener, gate: newPhaseGate(), peers: map[*net.UnixConn]bool{}}
	u.wg.Add(1)
	go func() {
		defer u.wg.Done()
		for {
			conn, e := listener.AcceptUnix()
			if e != nil {
				return
			}
			u.mu.Lock()
			if u.closed || len(u.peers) >= b.Concurrency {
				u.mu.Unlock()
				conn.Close()
				continue
			}
			u.peers[conn] = true
			u.wg.Add(1)
			u.mu.Unlock()
			go func() {
				defer u.wg.Done()
				defer func() { u.mu.Lock(); delete(u.peers, conn); u.mu.Unlock(); conn.Close() }()
				u.servePeer(conn, b)
			}()
		}
	}()
	return u, nil
}
func (u *udsPeers) close() {
	u.gate.close()
	u.mu.Lock()
	u.closed = true
	u.listener.Close()
	for c := range u.peers {
		c.Close()
	}
	u.mu.Unlock()
	u.wg.Wait()
}
func (u *udsPeers) servePeer(c *net.UnixConn, b rp.Bootstrap) {
	if rp.AuthUnixConn(c, b.Secret, false, 10*time.Second) != nil {
		return
	}
	for {
		// A zero-payload TagChunk opens a request; actual segments and EOF follow.
		tag, p, e := rp.ReadTagged(c, 1)
		if e != nil || len(p) != 0 {
			return
		}
		if tag == rp.TagStop {
			_ = rp.WriteTagged(c, rp.TagClosed, nil)
			return
		}
		if tag != rp.TagChunk {
			return
		}
		if c.SetDeadline(time.Now().Add(requestTimeout)) != nil {
			return
		}
		if u.gate.enter() != nil {
			_ = rp.WriteTagged(c, rp.TagError, nil)
			return
		}
		e = func() error {
			defer u.gate.leave()
			ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
			defer cancel()
			src := &socketSource{conn: c, sizes: b.Segments}
			log := rp.NewTransfer(b.Segments)
			out := &sseWriter{conn: c}
			stats, e := pipe.Run(ctx, rp.ObservedReader{ReadCloser: src, Log: log}, out, b.Opts)
			if e != nil {
				return e
			}
			tr := log.Snapshot()
			if tr.Bytes != b.UpstreamBytes || tr.SHA != b.UpstreamSHA || tr.Segments != len(b.Segments) || stats.Queue != nil {
				return errors.New("incomplete UDS replay")
			}
			if !tr.EOF {
				_, e = src.Read(make([]byte, 1))
				if e != io.EOF {
					return errors.New("missing ingress EOF")
				}
			}
			raw, e := json.Marshal(rp.UDSServerTerminal{PID: os.Getpid(), PipelineReads: tr, ServingWriteSizes: out.sizes, Stats: stats})
			if e != nil || len(raw) >= rp.ControlFrameBudget {
				return errors.New("invalid terminal report")
			}
			return rp.WriteTagged(c, rp.TagResult, raw)
		}()
		if e != nil {
			_ = rp.WriteTagged(c, rp.TagError, nil)
			return
		}
		if c.SetDeadline(time.Time{}) != nil {
			return
		}
	}
}

func serve(r io.Reader, w io.Writer) error {
	read := func(seq int) (rp.ControlCmd, error) {
		var cmd rp.ControlCmd
		raw, e := rp.ReadFrame(r, rp.ControlFrameBudget)
		if e != nil {
			return cmd, e
		}
		if e = rp.DecodeStrictJSON(raw, &cmd, rp.ControlFrameBudget); e != nil {
			return cmd, e
		}
		keys := []string{"seq", "op"}
		switch cmd.Op {
		case "bootstrap":
			keys = append(keys, "bootstrap")
		case "drain":
			keys = append(keys, "phase")
		case "run-measured":
			keys = append(keys, "requestIds")
		case "warmup-start":
			if cmd.IDs != nil {
				keys = append(keys, "requestIds")
			}
		}
		e = rp.ExactJSON(raw, &cmd, keys...)
		if e != nil || cmd.Seq != seq {
			return cmd, errors.New("invalid control command")
		}
		return cmd, nil
	}
	cmd, e := read(0)
	if e != nil || cmd.Op != "bootstrap" || cmd.Boot == nil {
		return errors.New("expected bootstrap")
	}
	b := *cmd.Boot
	data, e := fixture(b)
	if e != nil {
		return e
	}
	var peers *udsPeers
	if b.Mode == "uds" {
		peers, e = startPeers(b)
		if e != nil {
			return e
		}
		defer peers.close()
	}
	if e = rp.WriteFrame(w, rp.ControlReply{Op: "ready", PID: os.Getpid()}, rp.ControlFrameBudget); e != nil {
		return e
	}
	state := "ready"
	var rec *recorded
	for seq := 1; ; seq++ {
		cmd, e = read(seq)
		if e != nil {
			return e
		}
		reply := rp.ControlReply{Seq: seq, Op: cmd.Op}
		bad := errors.New("invalid replay phase transition")
		switch cmd.Op {
		case "warmup-start":
			if state != "ready" {
				return bad
			}
			if peers != nil {
				if cmd.IDs != nil {
					return bad
				}
				e = peers.gate.open("warmup")
			} else {
				e = runPure(b, data, cmd.IDs, nil)
				reply.Completed = len(cmd.IDs)
			}
			state = "warmup"
		case "begin-measured", "end-measured":
			want, next := "warmup-drained", "begun"
			if cmd.Op == "end-measured" {
				want, next = "measured-drained", "ended"
			}
			if state != want {
				return bad
			}
			var m runtime.MemStats
			runtime.ReadMemStats(&m)
			reply.TimeNs, e = rp.MonotonicNs()
			reply.TotalAlloc = m.TotalAlloc
			state = next
		case "run-measured", "measured-start":
			if state != "begun" {
				return bad
			}
			if peers != nil && cmd.Op == "measured-start" {
				e = peers.gate.open("measured")
			} else if peers == nil && cmd.Op == "run-measured" {
				rec = &recorded{wires: map[string][]byte{}}
				e = runPure(b, data, cmd.IDs, rec)
				reply.Completed = len(cmd.IDs)
			} else {
				return bad
			}
			state = "measured"
		case "drain":
			if state != cmd.Phase || (state != "warmup" && state != "measured") {
				return bad
			}
			if peers != nil {
				e = peers.gate.drain(state)
			}
			state += "-drained"
		case "collect":
			if state != "ended" || rec == nil {
				return bad
			}
			if e = rec.collect(seq, w); e != nil {
				return e
			}
			state = "collected"
			continue
		case "shutdown":
			if (peers == nil && state != "collected") || (peers != nil && state != "ended") {
				return bad
			}
			if peers != nil {
				peers.close()
			}
			return rp.WriteFrame(w, reply, rp.ControlFrameBudget)
		default:
			return bad
		}
		if e != nil {
			return e
		}
		if e = rp.WriteFrame(w, reply, rp.ControlFrameBudget); e != nil {
			return e
		}
	}
}
func run(args []string) error {
	if len(args) == 2 && args[0] == "--inspect-elf" {
		facts, e := rp.InspectELF(args[1], "unreviewed-replay-worker-build-facts")
		if e != nil {
			return e
		}
		return json.NewEncoder(os.Stdout).Encode(facts)
	}
	if len(args) == 1 && args[0] == "--worker" {
		return serve(os.Stdin, os.Stdout)
	}
	return errors.New("expected --worker or --inspect-elf ABS")
}
func main() {
	if e := run(os.Args[1:]); e != nil {
		fmt.Fprintln(os.Stderr, "replay worker:", e)
		os.Exit(1)
	}
}
