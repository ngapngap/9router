package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	pipe "nine-router/go-pipe/benchmark"
	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

var stream = []byte("data: {\"id\":\"chatcmpl-fixture\",\"object\":\"chat.completion.chunk\",\"model\":\"synthetic\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"test\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-fixture\",\"object\":\"chat.completion.chunk\",\"model\":\"synthetic\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n")

func boot(t *testing.T, route string) rp.Bootstrap {
	t.Helper()
	path := filepath.Join(t.TempDir(), "source.sse")
	if err := os.WriteFile(path, stream, 0600); err != nil {
		t.Fatal(err)
	}
	path, e := filepath.EvalSymlinks(path)
	if e != nil {
		t.Fatal(e)
	}
	return rp.Bootstrap{Mode: "pure", Concurrency: 4, Opts: pipe.Options{Route: route, Created: time.Unix(1796200000, 0)}, Segments: []int{7, 12, len(stream) - 19}, UpstreamPath: path, UpstreamBytes: len(stream), UpstreamSHA: rp.SHA256Hex(stream)}
}
func reply(t *testing.T, r io.Reader) rp.ControlReply {
	t.Helper()
	p, e := rp.ReadFrame(r, rp.ControlFrameBudget)
	if e != nil {
		t.Fatal(e)
	}
	var v rp.ControlReply
	if e = rp.DecodeStrictJSON(p, &v, rp.ControlFrameBudget); e != nil {
		t.Fatal(e)
	}
	return v
}
func TestPurePhases(t *testing.T) {
	for _, route := range []string{pipe.RouteAutoClaw, pipe.RouteResponses} {
		t.Run(route, func(t *testing.T) {
			b := boot(t, route)
			var in, out bytes.Buffer
			cmds := []rp.ControlCmd{{Op: "bootstrap", Boot: &b}, {Op: "warmup-start", IDs: []string{"w1", "w2", "w3", "w4"}}, {Op: "drain", Phase: "warmup"}, {Op: "begin-measured"}, {Op: "run-measured", IDs: []string{"m1", "m2", "m3", "m4"}}, {Op: "drain", Phase: "measured"}, {Op: "end-measured"}, {Op: "collect"}, {Op: "shutdown"}}
			for seq, cmd := range cmds {
				cmd.Seq = seq
				if e := rp.WriteFrame(&in, cmd, rp.ControlFrameBudget); e != nil {
					t.Fatal(e)
				}
			}
			if e := serve(&in, &out); e != nil {
				t.Fatal(e)
			}
			var start rp.ControlReply
			wires := 0
			ids := map[string]bool{}
			for out.Len() > 0 {
				r := reply(t, &out)
				switch r.Op {
				case "begin-measured":
					start = r
				case "end-measured":
					if r.TimeNs < start.TimeNs || r.TotalAlloc < start.TotalAlloc {
						t.Fatal(r)
					}
				case "collect-wire-chunk":
					wires++
					if rp.SHA256Hex(r.Data) != r.SHA {
						t.Fatal("bad output hash")
					}
				case "collect-request":
					v := r.Request
					if v.TTFTUs == nil || v.PipelineReads.Segments != 3 || v.Stats.UsageSource != "reported" || ids[v.ID] {
						t.Fatal(v)
					}
					ids[v.ID] = true
				case "collect-done":
					if r.Completed != 4 {
						t.Fatal(r)
					}
				}
			}
			if wires != 1 || len(ids) != 4 {
				t.Fatal(wires, ids)
			}
		})
	}
}
func TestChunkedCollection(t *testing.T) {
	wire := bytes.Repeat([]byte("w"), rp.MaxWireChunk+123)
	sha := rp.SHA256Hex(wire)
	sizes := make([]int, rp.MaxSizeChunk+1)
	for i := range sizes {
		sizes[i] = 1
	}
	rec := recorded{wires: map[string][]byte{}}
	if e := rec.add(rp.PureRequestResult{ID: "m1", WireSHA: sha, WireBytes: len(wire), PipelineReads: rp.Transfer{Sizes: sizes}}, wire); e != nil {
		t.Fatal(e)
	}
	var out bytes.Buffer
	if e := rec.collect(8, &out); e != nil {
		t.Fatal(e)
	}
	var reconstructed []byte
	count := 0
	for out.Len() > 0 {
		r := reply(t, &out)
		switch r.Op {
		case "collect-wire-chunk":
			if r.Offset != len(reconstructed) || r.Total != len(wire) {
				t.Fatal("wrong wire range")
			}
			reconstructed = append(reconstructed, r.Data...)
		case "collect-request-sizes":
			if r.Offset != count || r.Total != len(sizes) {
				t.Fatal("wrong sizes range")
			}
			count += len(r.Sizes)
		case "collect-request":
			if len(r.Request.PipelineReads.Sizes) != 0 {
				t.Fatal("duplicated sizes")
			}
		}
	}
	if !bytes.Equal(wire, reconstructed) || count != len(sizes) {
		t.Fatal("incomplete chunks")
	}
}
func TestPhaseDrainClosesAdmission(t *testing.T) {
	p := newPhaseGate()
	if p.open("warmup") != nil || p.enter() != nil {
		t.Fatal("phase did not open")
	}
	done := make(chan error, 1)
	go func() { done <- p.drain("warmup") }()
	deadline := time.Now().Add(time.Second)
	for {
		p.mu.Lock()
		open := p.accepting
		p.mu.Unlock()
		if !open {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("admission not closed")
		}
		runtime.Gosched()
	}
	select {
	case <-done:
		t.Fatal("drain before active left")
	default:
	}
	if p.enter() == nil {
		t.Fatal("accepted stray request")
	}
	p.leave()
	if e := <-done; e != nil {
		t.Fatal(e)
	}
}
func TestUnixConcurrent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("private Unix directory modes required")
	}
	old, e := os.Getwd()
	if e != nil {
		t.Fatal(e)
	}
	if e = os.Chdir(t.TempDir()); e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
	if e = os.Mkdir("s", 0700); e != nil {
		t.Fatal(e)
	}
	b := boot(t, pipe.RouteAutoClaw)
	b.Mode = "uds"
	b.UpstreamPath = ""
	b.Secret = bytes.Repeat([]byte{5}, 32)
	b.SocketPath = filepath.Join("s", "u.sock")
	u, e := startPeers(b)
	if e != nil {
		t.Fatal(e)
	}
	defer u.close()
	dial := func(secret []byte) (*net.UnixConn, error) {
		c, e := net.DialUnix("unix", nil, &net.UnixAddr{Name: b.SocketPath, Net: "unix"})
		if e != nil {
			return nil, e
		}
		if e = rp.AuthUnixConn(c, secret, true, time.Second); e != nil {
			c.Close()
			return nil, e
		}
		return c, nil
	}
	if c, e := dial(bytes.Repeat([]byte{9}, 32)); e == nil {
		c.Close()
		t.Fatal("wrong key accepted")
	}
	if e = u.gate.open("warmup"); e != nil {
		t.Fatal(e)
	}
	peers := make([]*net.UnixConn, 4)
	for i := range peers {
		until := time.Now().Add(time.Second)
		for {
			peers[i], e = dial(b.Secret)
			if e == nil {
				break
			}
			if time.Now().After(until) {
				t.Fatal(e)
			}
			time.Sleep(time.Millisecond)
		}
		defer peers[i].Close()
	}
	var wg sync.WaitGroup
	for _, c := range peers {
		wg.Add(1)
		go func(c *net.UnixConn) {
			defer wg.Done()
			if e := exercise(c, b); e != nil {
				t.Error(e)
			}
		}(c)
	}
	wg.Wait()
	if e = u.gate.drain("warmup"); e != nil {
		t.Fatal(e)
	}
	if e = rp.WriteTagged(peers[0], rp.TagChunk, nil); e != nil {
		t.Fatal(e)
	}
	tag, _, e := rp.ReadTagged(peers[0], 1024)
	if e != nil || tag != rp.TagError {
		t.Fatal(tag, e)
	}
	for _, c := range peers[1:] {
		if e := rp.WriteTagged(c, rp.TagStop, nil); e != nil {
			t.Fatal(e)
		}
		tag, _, e := rp.ReadTagged(c, 1024)
		if e != nil || tag != rp.TagClosed {
			t.Fatal(tag, e)
		}
	}
}
func exercise(c *net.UnixConn, b rp.Bootstrap) error {
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	if e := rp.WriteTagged(c, rp.TagChunk, nil); e != nil {
		return e
	}
	offset := 0
	for _, n := range b.Segments {
		if e := rp.WriteTagged(c, rp.TagChunk, stream[offset:offset+n]); e != nil {
			return e
		}
		offset += n
	}
	if e := rp.WriteTagged(c, rp.TagEOF, nil); e != nil {
		return e
	}
	var output []byte
	for {
		tag, p, e := rp.ReadTagged(c, rp.ControlFrameBudget)
		if e != nil {
			return e
		}
		switch tag {
		case rp.TagSSE:
			output = append(output, p...)
		case rp.TagResult:
			var v rp.UDSServerTerminal
			if e = json.Unmarshal(p, &v); e != nil {
				return e
			}
			if v.PID != os.Getpid() || v.PipelineReads.SHA != b.UpstreamSHA || v.PipelineReads.Segments != 3 || !bytes.Contains(output, []byte("data: [DONE]")) {
				return io.ErrUnexpectedEOF
			}
			return nil
		default:
			return io.ErrUnexpectedEOF
		}
	}
}
