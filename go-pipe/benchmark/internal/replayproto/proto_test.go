package replayproto

import (
	"bytes"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

func TestStrictJSON(t *testing.T) {
	for _, input := range []string{`{"a":5,"a":6}`, `{"a":{"Key":4,"key":6}}`, `{} {}`, `{"a":NaN}`, strings.Repeat("[", 34) + "0" + strings.Repeat("]", 34), "\xff"} {
		if _, err := CanonicalJSON([]byte(input), 1024); err == nil {
			t.Fatalf("accepted %q", input)
		}
	}
	var got map[string]any
	if err := ExactJSON([]byte(`{"n":9007199254740993}`), &got, "n"); err != nil || got["n"].(interface{ String() string }).String() != "9007199254740993" {
		t.Fatal(err, got)
	}
	if ExactJSON([]byte(`{"n":null}`), &got, "n") == nil {
		t.Fatal("accepted null")
	}
}
func TestFrames(t *testing.T) {
	var b bytes.Buffer
	if err := WriteFrame(&b, struct{ N int }{4}, 20); err != nil {
		t.Fatal(err)
	}
	p, err := ReadFrame(&b, 20)
	if err != nil || string(p) != `{"N":4}` {
		t.Fatal(string(p), err)
	}
	for _, raw := range [][]byte{{0, 0, 0, 0}, {0, 0, 0, 21}, {0, 0, 0, 2, 1}} {
		if _, err := ReadFrame(bytes.NewReader(raw), 20); err == nil {
			t.Fatal("accepted invalid frame")
		}
	}
	if err := WriteTagged(&b, TagEOF, nil); err != nil {
		t.Fatal(err)
	}
	tag, p, err := ReadTagged(&b, 4)
	if err != nil || tag != TagEOF || len(p) != 0 {
		t.Fatal(tag, p, err)
	}
}
func TestSegmentation(t *testing.T) {
	data := []byte("abcdef")
	sizes := []int{1, 3, 2}
	src, err := NewSegmentReader(data, sizes)
	if err != nil {
		t.Fatal(err)
	}
	log := NewTransfer(sizes)
	r := ObservedReader{src, log}
	p, err := io.ReadAll(r)
	seen := log.Snapshot()
	if err != nil || !bytes.Equal(p, data) || seen.SHA != SHA256Hex(data) || seen.Segments != 3 || seen.Sizes[0] != 1 || seen.Sizes[1] != 3 || !seen.EOF {
		t.Fatal(seen, err)
	}
	if NewTransfer(sizes).Record([]byte("ab"), nil) == nil {
		t.Fatal("crossed segment")
	}
}
func TestTTFT(t *testing.T) {
	for route, line := range map[string]string{pipe.RouteAutoClaw: `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{"}}]}}]}`, pipe.RouteResponses: `data: {"type":"response.reasoning_text.delta","delta":"text"}`} {
		o := ReplayOutput{Route: route, Start: time.Now(), CaptureBytes: true}
		if !HasToken(route, []byte(line)) {
			t.Fatal(route)
		}
		_, _ = o.Write([]byte(line + "\r\n\r"))
		if o.TTFTUs != nil {
			t.Fatal("reported token before full event")
		}
		_, _ = o.Write([]byte("\n"))
		if o.TTFTUs == nil || *o.TTFTUs < 1 || o.SHA() != SHA256Hex(o.Wire) {
			t.Fatal(route, o.TTFTUs)
		}
	}
	var opts pipe.Options
	if err := RequestOptions([]byte(`{"messages":["🌱"], "tools":[{"type":"custom","name":"snap"}]}`), &opts); err != nil || len(opts.CustomTools) != 1 || opts.RequestUTF16Units != opts.RequestBytes-3 {
		t.Fatal(opts, err)
	}
}
func TestUnixPeerAuth(t *testing.T) {
	// Keep the AF_UNIX pathname short even when test names are long.
	dir, err := os.MkdirTemp("", "rp-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	addr := &net.UnixAddr{Name: filepath.Join(dir, "s"), Net: "unix"}
	l, err := net.ListenUnix("unix", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	secret := bytes.Repeat([]byte{1}, 32)
	for _, key := range [][]byte{secret, bytes.Repeat([]byte{2}, 32)} {
		done := make(chan error, 1)
		go func() {
			c, err := l.AcceptUnix()
			if err == nil {
				defer c.Close()
				err = AuthUnixConn(c, secret, false, time.Second)
			}
			done <- err
		}()
		c, err := net.DialUnix("unix", nil, addr)
		if err != nil {
			t.Fatal(err)
		}
		err = AuthUnixConn(c, key, true, time.Second)
		c.Close()
		serverErr := <-done
		want := bytes.Equal(key, secret)
		if (err == nil) != want || (serverErr == nil) != want {
			t.Fatal(want, err, serverErr)
		}
	}
}
func TestMonotonicClock(t *testing.T) {
	a, e := MonotonicNs()
	b, f := MonotonicNs()
	if e != nil || f != nil || a <= 0 || b < a {
		t.Fatal(a, b, e, f)
	}
}
