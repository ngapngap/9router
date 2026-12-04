package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

type worker struct {
	cmd    *exec.Cmd
	in     io.WriteCloser
	out    io.ReadCloser
	seq    int
	waited bool
}

func startWorker(cmd *exec.Cmd, dir string) (*worker, error) {
	cmd.Dir = dir
	cmd.Env = []string{"LC_ALL=C", "TZ=UTC", "HOME=" + dir, "TMPDIR=" + dir}
	cmd.Stderr = os.Stderr
	in, e := cmd.StdinPipe()
	if e != nil {
		return nil, e
	}
	out, e := cmd.StdoutPipe()
	if e != nil {
		in.Close()
		return nil, e
	}
	if e = cmd.Start(); e != nil {
		in.Close()
		out.Close()
		return nil, e
	}
	return &worker{cmd: cmd, in: in, out: out, seq: -1}, nil
}
func (w *worker) close() {
	w.in.Close()
	w.out.Close()
	if !w.waited {
		_ = w.cmd.Process.Kill()
		_ = w.wait()
	}
}
func (w *worker) wait() error { w.waited = true; return w.cmd.Wait() }
func (w *worker) send(cmd rp.ControlCmd) error {
	w.seq++
	cmd.Seq = w.seq
	return rp.WriteFrame(w.in, cmd, limit)
}
func (w *worker) recv() (rp.ControlReply, error) {
	var v rp.ControlReply
	p, e := rp.ReadFrame(w.out, limit)
	if e != nil {
		return v, e
	}
	if e = rp.DecodeStrictJSON(p, &v, limit); e != nil {
		return v, e
	}
	if v.Seq != w.seq {
		return v, errors.New("worker reply sequence mismatch")
	}
	return v, nil
}
func (w *worker) call(cmd rp.ControlCmd, want string) (rp.ControlReply, error) {
	if e := w.send(cmd); e != nil {
		return rp.ControlReply{}, e
	}
	r, e := w.recv()
	if e == nil && r.Op != want {
		e = errors.New("unexpected worker reply")
	}
	return r, e
}

var errNoAttestor = errors.New("approved run-local profile and isolation attestor not implemented")

type Attestor interface {
	Attest(context.Context, AttestRequest) (AttestResult, error)
}
type AttestRequest struct {
	Directory string
	Job       json.RawMessage
	Window    window
	WorkerPID int
	ClientPID int
	Schedules map[string][]string
}
type AttestResult struct {
	ObservedProfile map[string]rp.Descriptor `json:"observedProfile"`
	Isolation       rp.Descriptor            `json:"isolation"`
}
type unavailableAttestor struct{}

func (unavailableAttestor) Attest(context.Context, AttestRequest) (AttestResult, error) {
	return AttestResult{}, errNoAttestor
}

type window struct {
	Start    int64 `json:"startNs"`
	End      int64 `json:"endNs"`
	Warm     int64 `json:"warmupDrainedNs"`
	Measured int64 `json:"measuredStartNs"`
	Drained  int64 `json:"measuredDrainedNs"`
}
type session struct {
	ctx            context.Context
	dir, upPath    string
	job            job
	raw            json.RawMessage
	boot           rp.Bootstrap
	up             []byte
	attestor       Attestor
	w              *worker
	peers          []*net.UnixConn
	schedules      map[string][]string
	start, drained int64
	before, after  rp.ControlReply
	rs             []rp.PureRequestResult
	ipc            []ipcRow
	wires          map[string]rp.Descriptor
	wireBytes      int
	socketDir      bool
}

func newSession(ctx context.Context, dir string, j job, raw []byte, b rp.Bootstrap, up []byte, path string, a Attestor) *session {
	return &session{ctx: ctx, dir: dir, upPath: path, job: j, raw: raw, boot: b, up: up, attestor: a, wires: map[string]rp.Descriptor{}}
}
func (s *session) close() {
	for _, c := range s.peers {
		c.Close()
	}
	if s.w != nil {
		s.w.close()
	}
	if s.socketDir {
		_ = os.Remove(filepath.Join(s.dir, "s", "u.sock"))
		_ = os.Remove(filepath.Join(s.dir, "s"))
	}
}
func (s *session) setup(in map[string][]string, spawn func() (*worker, error)) (any, error) {
	if len(in) != 2 || len(in["warmup"]) != s.job.Warmup || len(in["measured"]) != s.job.Counts[s.job.Case] {
		return nil, errors.New("wrong setup counts")
	}
	seen := map[string]bool{}
	for _, ids := range in {
		for _, v := range ids {
			if !reqID.MatchString(v) || seen[v] {
				return nil, errors.New("bad request ID")
			}
			seen[v] = true
		}
	}
	s.schedules = in
	b := s.boot
	if b.Mode == "pure" {
		b.UpstreamPath = s.upPath
	} else {
		p := filepath.Join(s.dir, "s")
		if e := os.Mkdir(p, 0700); e != nil {
			return nil, e
		}
		s.socketDir = true
		b.SocketPath = filepath.Join("s", "u.sock")
		b.Secret = make([]byte, 32)
		if _, e := rand.Read(b.Secret); e != nil {
			return nil, e
		}
	}
	w, e := spawn()
	if e != nil {
		return nil, e
	}
	s.w = w
	r, e := w.call(rp.ControlCmd{Op: "bootstrap", Boot: &b}, "ready")
	if e != nil {
		return nil, e
	}
	if r.PID != w.cmd.Process.Pid {
		return nil, errors.New("wrong worker identity")
	}
	if b.Mode == "uds" {
		for i := 0; i < b.Concurrency; i++ {
			c, e := net.DialUnix("unix", nil, &net.UnixAddr{Name: filepath.Join(s.dir, b.SocketPath), Net: "unix"})
			if e != nil {
				return nil, e
			}
			s.peers = append(s.peers, c)
			if e = rp.AuthUnixConn(c, b.Secret, true, 10*time.Second); e != nil {
				return nil, e
			}
		}
	}
	return map[string]any{"workers": map[string]int{"go": r.PID}, "excludedPids": []int{}}, nil
}

type ipcRow struct {
	ID               string `json:"id"`
	Case             string `json:"case"`
	Route            string `json:"route"`
	GoPID            int    `json:"goPid"`
	ClientPID        int    `json:"clientPid"`
	IngressBytes     int    `json:"ingressBytes"`
	IngressSHA       string `json:"ingressSha256"`
	IngressSizes     []int  `json:"ingressCallSizes"`
	IngressSegments  int    `json:"ingressSegments"`
	PipelineBytes    int    `json:"pipelineReadBytes"`
	PipelineSHA      string `json:"pipelineReadSha256"`
	PipelineSizes    []int  `json:"pipelineReadCallSizes"`
	PipelineSegments int    `json:"pipelineReadSegments"`
	EgressBytes      int    `json:"egressBytes"`
	EgressSHA        string `json:"egressSha256"`
	EgressSizes      []int  `json:"egressCallSizes"`
	ServingSizes     []int  `json:"servingWriteSizes"`
}
type udsResult struct {
	r    rp.PureRequestResult
	ipc  ipcRow
	wire []byte
	err  error
}

func (s *session) replay(c *net.UnixConn, id string, keep bool) (z udsResult) {
	until := time.Now().Add(30 * time.Second)
	if deadline, ok := s.ctx.Deadline(); ok && deadline.Before(until) {
		until = deadline
	}
	if e := c.SetDeadline(until); e != nil {
		z.err = e
		return
	}
	stop := context.AfterFunc(s.ctx, func() { _ = c.Close() })
	defer stop()
	wr := make(chan error, 1)
	ingress := rp.NewTransfer(s.boot.Segments)
	out := rp.ReplayOutput{Route: s.boot.Opts.Route, Start: time.Now(), CaptureBytes: keep}
	go func() {
		run := func() error {
			if e := rp.WriteTagged(c, rp.TagChunk, nil); e != nil {
				return e
			}
			off := 0
			for _, n := range s.boot.Segments {
				p := s.up[off : off+n]
				if e := rp.WriteTagged(c, rp.TagChunk, p); e != nil {
					return e
				}
				if e := ingress.Record(p, nil); e != nil {
					return e
				}
				off += n
			}
			return rp.WriteTagged(c, rp.TagEOF, nil)
		}
		e := run()
		if e != nil {
			_ = c.Close()
		}
		wr <- e
	}()
	var term rp.UDSServerTerminal
	read := func() error {
		for {
			tag, p, e := rp.ReadTagged(c, limit)
			if e != nil {
				return e
			}
			switch tag {
			case rp.TagSSE:
				if len(p) < 1 || len(p) > rp.MaxSSEFrame {
					return errors.New("bad SSE frame length")
				}
				if _, e = out.Write(p); e != nil {
					return e
				}
			case rp.TagResult:
				return rp.DecodeStrictJSON(p, &term, limit)
			default:
				return errors.New("unexpected serving replay reply")
			}
		}
	}
	e := read()
	elapsed := rp.ElapsedUs(out.Start)
	if e != nil {
		_ = c.Close()
	}
	if z.err = errors.Join(e, <-wr); z.err != nil {
		return
	}
	if z.err = c.SetDeadline(time.Time{}); z.err != nil {
		return
	}
	tr := term.PipelineReads
	ing := ingress.Snapshot()
	if term.PID != s.w.cmd.Process.Pid || out.TTFTUs == nil || tr.SHA != s.boot.UpstreamSHA || tr.Segments != len(s.boot.Segments) || tr.Bytes != len(s.up) {
		z.err = errors.New("incomplete UDS witness")
		return
	}
	z.r = rp.PureRequestResult{ID: id, PipelineReads: tr, Stats: term.Stats, E2EUs: elapsed, TTFTUs: out.TTFTUs, WireSHA: out.SHA(), WireBytes: out.Bytes}
	z.wire = out.Wire
	z.ipc = ipcRow{id, s.job.Case, s.boot.Opts.Route, term.PID, os.Getpid(), ing.Bytes, ing.SHA, ing.Sizes, ing.Segments, tr.Bytes, tr.SHA, tr.Sizes, tr.Segments, out.Bytes, out.SHA(), out.WriteSizes, term.ServingWriteSizes}
	return
}
func (s *session) phase(phase string) (int, error) {
	ids := s.schedules[phase]
	measured := phase == "measured"
	cmd := rp.ControlCmd{Op: "warmup-start"}
	if measured {
		cmd.Op = "measured-start"
	}
	if s.boot.Mode == "pure" {
		cmd.IDs = ids
		if measured {
			cmd.Op = "run-measured"
		}
	}
	r, e := s.w.call(cmd, cmd.Op)
	if e != nil {
		return 0, e
	}
	if s.boot.Mode == "pure" {
		if r.Completed != len(ids) {
			return 0, errors.New("incomplete pure phase")
		}
	} else {
		for i := 0; i < len(ids); i += s.boot.Concurrency {
			wave := ids[i:min(len(ids), i+s.boot.Concurrency)]
			zs := make([]udsResult, len(wave))
			var wg sync.WaitGroup
			for j, rid := range wave {
				wg.Add(1)
				go func(j int, rid string) { defer wg.Done(); zs[j] = s.replay(s.peers[j], rid, measured) }(j, rid)
			}
			wg.Wait()
			for _, z := range zs {
				if z.err != nil {
					return 0, z.err
				}
				if measured {
					if e = s.storeWire(z.r.WireSHA, z.wire); e != nil {
						return 0, e
					}
					s.rs = append(s.rs, z.r)
					s.ipc = append(s.ipc, z.ipc)
				}
			}
		}
	}
	_, e = s.w.call(rp.ControlCmd{Op: "drain", Phase: phase}, "drain")
	return len(ids), e
}

func publish(dir, file string, raw []byte) (rp.Descriptor, error) {
	var d rp.Descriptor
	f, e := os.CreateTemp(dir, ".publish-")
	if e != nil {
		return d, e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(raw)
	if e = errors.Join(e, f.Close()); e != nil {
		return d, e
	}
	if e = os.Link(f.Name(), filepath.Join(dir, file)); e != nil {
		return d, e
	}
	return rp.Descriptor{File: file, SHA: rp.SHA256Hex(raw), Bytes: len(raw)}, nil
}
func putJSON(dir, file string, value any, max int) (rp.Descriptor, error) {
	p, e := json.Marshal(value)
	if e != nil {
		return rp.Descriptor{}, e
	}
	if len(p) > max {
		return rp.Descriptor{}, errors.New("replay output exceeds evidence bound")
	}
	return publish(dir, file, p)
}
func (s *session) storeWire(sha string, wire []byte) error {
	if !pin.MatchString(sha) || rp.SHA256Hex(wire) != sha || len(wire) < 1 {
		return errors.New("invalid wire identity")
	}
	if _, ok := s.wires[sha]; ok {
		return nil
	}
	if len(s.wires) >= 4 || len(wire) > rp.MaxArtifact-s.wireBytes {
		return errors.New("wire retention budget exceeded")
	}
	d, e := publish(s.dir, "wire-"+sha[:16]+".sse", wire)
	if e != nil {
		return e
	}
	s.wires[sha] = d
	s.wireBytes += len(wire)
	return nil
}

type wireStream struct {
	f          *os.File
	h          hash.Hash
	sha        string
	total, off int
}

func (s *session) pureResults() error {
	if e := s.w.send(rp.ControlCmd{Op: "collect"}); e != nil {
		return e
	}
	var ws wireStream
	defer func() {
		if ws.f != nil {
			ws.f.Close()
			os.Remove(ws.f.Name())
		}
	}()
	var sizes []int
	var sizeID string
	var sizeTotal int
	seen := map[string]bool{}
	calls := 0
	requests := false
	for {
		v, e := s.w.recv()
		if e != nil {
			return e
		}
		switch v.Op {
		case "collect-wire-chunk":
			if requests || !pin.MatchString(v.SHA) || len(v.Data) < 1 || len(v.Data) > rp.MaxWireChunk || v.Total < 1 || v.Total > rp.MaxArtifact-s.wireBytes {
				return errors.New("invalid wire bounds")
			}
			if ws.f == nil {
				if v.Offset != 0 || len(s.wires) >= 4 || s.wires[v.SHA].File != "" {
					return errors.New("unexpected wire identity")
				}
				f, e := os.CreateTemp(s.dir, ".wire-")
				if e != nil {
					return e
				}
				ws = wireStream{f: f, h: sha256.New(), sha: v.SHA, total: v.Total}
			}
			if v.Offset != ws.off || v.Total != ws.total || v.SHA != ws.sha || len(v.Data) > ws.total-ws.off {
				return errors.New("noncontiguous wire chunks")
			}
			if _, e = io.MultiWriter(ws.f, ws.h).Write(v.Data); e != nil {
				return e
			}
			ws.off += len(v.Data)
			if ws.off == ws.total {
				if hex.EncodeToString(ws.h.Sum(nil)) != ws.sha {
					return errors.New("wire digest mismatch")
				}
				if e = ws.f.Close(); e != nil {
					return e
				}
				file := "wire-" + ws.sha[:16] + ".sse"
				if e = os.Link(ws.f.Name(), filepath.Join(s.dir, file)); e != nil {
					return e
				}
				_ = os.Remove(ws.f.Name())
				s.wires[ws.sha] = rp.Descriptor{File: file, SHA: ws.sha, Bytes: ws.total}
				s.wireBytes += ws.total
				ws = wireStream{}
			}
		case "collect-request-sizes":
			requests = true
			if ws.f != nil || !reqID.MatchString(v.ID) || v.Total <= rp.MaxSizeChunk || v.Total > rp.MaxCalls || len(v.Sizes) < 1 || len(v.Sizes) > rp.MaxSizeChunk {
				return errors.New("invalid sizes chunk")
			}
			if sizeID == "" {
				sizeID, sizeTotal = v.ID, v.Total
			}
			if v.ID != sizeID || v.Total != sizeTotal || v.Offset != len(sizes) || len(v.Sizes) > sizeTotal-len(sizes) {
				return errors.New("noncontiguous sizes chunks")
			}
			sizes = append(sizes, v.Sizes...)
		case "collect-request":
			requests = true
			r := v.Request
			if ws.f != nil || r == nil || !reqID.MatchString(r.ID) || seen[r.ID] || len(s.rs) >= len(s.schedules["measured"]) || s.wires[r.WireSHA].Bytes != r.WireBytes || r.WireBytes < 1 ||
				r.PipelineReads.SHA != s.boot.UpstreamSHA || r.PipelineReads.Bytes != len(s.up) || r.PipelineReads.Segments != len(s.boot.Segments) {
				return errors.New("invalid collected request")
			}
			if sizeID != "" {
				if sizeID != r.ID || len(sizes) != sizeTotal || len(r.PipelineReads.Sizes) != 0 {
					return errors.New("unbound sizes chunks")
				}
				r.PipelineReads.Sizes = sizes
				sizes, sizeID, sizeTotal = nil, "", 0
			} else if len(r.PipelineReads.Sizes) > rp.MaxSizeChunk {
				return errors.New("unbounded inline sizes")
			}
			calls += len(r.PipelineReads.Sizes)
			if calls > 4*rp.MaxCalls {
				return errors.New("collected transfer budget exceeded")
			}
			s.rs = append(s.rs, *r)
			seen[r.ID] = true
		case "collect-done":
			if ws.f != nil || sizeID != "" || v.Completed != len(s.rs) || v.Completed != len(s.schedules["measured"]) {
				return errors.New("incomplete collected requests")
			}
			for _, id := range s.schedules["measured"] {
				if !seen[id] {
					return errors.New("wrong measured request IDs")
				}
			}
			return nil
		default:
			return errors.New("bad collect operation")
		}
	}
}
func (s *session) collect(v window) (any, error) {
	if !(0 < v.Warm && v.Warm <= s.start && v.Start == s.start && v.Start <= s.before.TimeNs && s.before.TimeNs <= v.Measured && v.Measured < v.Drained && v.Drained == s.drained && v.Drained <= s.after.TimeNs && s.after.TimeNs <= v.End) {
		return nil, errors.New("unbound replay measurement window")
	}
	transport := "af-unix"
	var ipc any
	pid := s.w.cmd.Process.Pid
	if s.boot.Mode == "pure" {
		transport = "in-process"
		if e := s.pureResults(); e != nil {
			return nil, e
		}
	} else {
		d, e := putJSON(s.dir, "ipc-trace.json", map[string]any{"schemaVersion": 1, "job": s.raw, "source": "replay-af-unix", "phase": "measured", "requests": s.ipc}, 64<<20)
		if e != nil {
			return nil, e
		}
		ipc = d
	}
	results, e := putJSON(s.dir, "replay-results.json", map[string]any{"schemaVersion": 1, "job": s.raw, "mode": s.boot.Mode, "transport": transport, "workerPid": pid, "clientPid": os.Getpid(), "wireBlobs": s.wires, "requests": s.rs}, 64<<20)
	if e != nil {
		return nil, e
	}
	zero := map[string]int{"request": 0, "response": 0, "ipc": 0, "other": 0}
	row := map[string]any{"pid": pid, "allocations": map[string]any{"method": "Go runtime.ReadMemStats TotalAlloc cumulative heap bytes", "before": s.before.TotalAlloc, "after": s.after.TotalAlloc}, "phaseCpuUs": map[string]any{"method": "Unpartitioned cgroup CPU retained in other", "before": zero, "after": zero}}
	metrics, e := putJSON(s.dir, "worker-metrics.json", map[string]any{"schemaVersion": 1, "job": s.raw, "source": "worker-instrumentation", "startNs": s.before.TimeNs, "endNs": s.after.TimeNs, "workers": []any{row}}, limit)
	if e != nil {
		return nil, e
	}
	attest, e := s.attestor.Attest(s.ctx, AttestRequest{s.dir, s.raw, v, pid, os.Getpid(), s.schedules})
	if e != nil {
		return nil, e
	}
	return map[string]any{"observedProfile": attest.ObservedProfile, "isolation": attest.Isolation, "metrics": metrics, "replayResults": results, "ipcTrace": ipc}, nil
}
func (s *session) shutdown() error {
	for _, c := range s.peers {
		if e := c.SetDeadline(time.Now().Add(time.Second)); e != nil {
			return e
		}
		if e := rp.WriteTagged(c, rp.TagStop, nil); e != nil {
			return e
		}
		tag, raw, e := rp.ReadTagged(c, 1)
		if e != nil || tag != rp.TagClosed || len(raw) != 0 {
			return errors.New("missing AF_UNIX shutdown acknowledgement")
		}
		c.Close()
	}
	if _, e := s.w.call(rp.ControlCmd{Op: "shutdown"}, "shutdown"); e != nil {
		return e
	}
	s.w.in.Close()
	if e := s.w.wait(); e != nil {
		return e
	}
	if s.socketDir {
		if e := os.Remove(filepath.Join(s.dir, "s", "u.sock")); e != nil && !errors.Is(e, os.ErrNotExist) {
			return e
		}
		if e := os.Remove(filepath.Join(s.dir, "s")); e != nil {
			return e
		}
		s.socketDir = false
	}
	return nil
}

type envelope struct {
	Version  int             `json:"schemaVersion"`
	Sequence int             `json:"sequence"`
	Job      json.RawMessage `json:"job"`
	Op       string          `json:"operation"`
	Payload  json.RawMessage `json:"payload"`
}

func control(ctx context.Context, dir string, s *session, spawn func() (*worker, error)) error {
	canonical, e := rp.CanonicalJSON(s.raw, limit)
	if e != nil {
		return e
	}
	for i, op := range [...]string{"setup", "warmup", "begin-measured", "measured", "end-measured", "collect", "shutdown"} {
		seq := i + 1
		path := filepath.Join(dir, fmt.Sprintf("%02d.request.json", seq))
		var raw []byte
		for {
			raw, e = read(path, limit, readControl)
			if e == nil {
				break
			}
			if !errors.Is(e, os.ErrNotExist) {
				return e
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(10 * time.Millisecond):
			}
		}
		var req envelope
		if e = rp.ExactJSON(raw, &req, "schemaVersion", "sequence", "job", "operation", "payload"); e != nil || req.Version != 1 || req.Sequence != seq || req.Op != op || !bytes.Equal(req.Job, canonical) {
			return errors.New("unbound supervisor request")
		}
		var result any = struct{}{}
		switch op {
		case "setup":
			var p struct {
				Schedules map[string][]string `json:"schedules"`
			}
			if e = rp.ExactJSON(req.Payload, &p, "schedules"); e == nil {
				result, e = s.setup(p.Schedules, spawn)
			}
		case "warmup", "measured":
			if e = rp.ExactJSON(req.Payload, &struct{}{}); e == nil {
				var n int
				n, e = s.phase(op)
				result = map[string]int{"completed": n}
			}
		case "begin-measured":
			var p struct {
				Start int64 `json:"startNs"`
			}
			if e = rp.ExactJSON(req.Payload, &p, "startNs"); e == nil {
				if p.Start <= 0 {
					return errors.New("invalid start")
				}
				s.start = p.Start
				s.before, e = s.w.call(rp.ControlCmd{Op: op}, op)
				if e == nil && s.before.TimeNs < s.start {
					return errors.New("worker clock outside window")
				}
				result = map[string]int64{"workerStartNs": s.before.TimeNs}
			}
		case "end-measured":
			var p struct {
				Drained int64 `json:"measuredDrainedNs"`
			}
			if e = rp.ExactJSON(req.Payload, &p, "measuredDrainedNs"); e == nil {
				if p.Drained <= s.start {
					return errors.New("invalid drain time")
				}
				s.drained = p.Drained
				s.after, e = s.w.call(rp.ControlCmd{Op: op}, op)
				if e == nil && (s.after.TimeNs < s.drained || s.after.TotalAlloc < s.before.TotalAlloc) {
					return errors.New("worker clock or allocations regressed")
				}
				result = map[string]int64{"workerEndNs": s.after.TimeNs}
			}
		case "collect":
			var v window
			if e = rp.ExactJSON(req.Payload, &v, "startNs", "endNs", "warmupDrainedNs", "measuredStartNs", "measuredDrainedNs"); e == nil {
				result, e = s.collect(v)
			}
		case "shutdown":
			if e = rp.ExactJSON(req.Payload, &struct{}{}); e == nil {
				e = s.shutdown()
			}
		}
		if e != nil {
			return fmt.Errorf("%s: %w", op, e)
		}
		if e = ctx.Err(); e != nil {
			return e
		}
		req.Payload, e = json.Marshal(result)
		if e != nil {
			return e
		}
		if _, e = putJSON(dir, fmt.Sprintf("%02d.response.json", seq), req, limit); e != nil {
			return e
		}
	}
	return nil
}
