//go:build linux

package supervisor

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestChildControlGrammarAndExplicitIntent(t *testing.T) {
	for _, test := range []struct {
		wire                             string
		awaiting, intent, drained, valid bool
	}{
		{"", false, false, false, true},
		{"shutdown\n", false, true, false, true},
		{"drained\n", true, false, true, true},
		{"shutdown\ndrained\n", true, true, true, true},
		{"drained\n", false, false, false, false},
		{"drained\ndrained\n", true, false, true, false},
		{"shutdown\nshutdown\n", true, true, false, false},
		{"shutdown", true, false, false, false},
		{strings.Repeat("x", 50) + "\n", true, false, false, false},
	} {
		intent := make(chan struct{})
		var drained, awaiting atomic.Bool
		awaiting.Store(test.awaiting)
		err := readChildControl(strings.NewReader(test.wire), intent, &drained, &awaiting)
		if (err == nil) != test.valid || closed(intent) != test.intent || drained.Load() != test.drained {
			t.Errorf("control result mismatch for %q while awaiting=%v", test.wire, test.awaiting)
		}
	}
}

func TestUnsolicitedChildExitIsNotOperatorIntent(t *testing.T) {
	c := &child{intent: make(chan struct{}), badControl: make(chan struct{})}
	exited := make(chan struct{})
	close(exited)
	if planned, _ := awaitStop(context.Background(), c, exited, nil, nil); planned {
		t.Fatal("child exit alone was considered planned")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if planned, _ := awaitStop(ctx, c, nil, nil, nil); !planned {
		t.Fatal("operator signal was not recognized")
	}
	close(c.intent)
	if planned, _ := awaitStop(context.Background(), c, nil, nil, nil); !planned {
		t.Fatal("anonymous-pipe admin intent was not recognized")
	}
}

func TestSocketModeAndReadinessFreshness(t *testing.T) {
	// Prefix chosen short enough for Linux sockaddr_un even under long test names.
	dir, err := os.MkdirTemp("/tmp", "9r-supervisor-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "node.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := os.Chmod(path, 0660); err != nil {
		t.Fatal(err)
	}
	if checkSocket(path) == nil {
		t.Fatal("broader socket permissions were accepted")
	}
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err := checkSocket(path); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.sock")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if checkSocket(link) == nil {
		t.Fatal("a symlink was accepted as the listening socket")
	}

	r := &readiness{last: time.Now()}
	if !r.ready() {
		t.Fatal("fresh probe rejected")
	}
	r.last = time.Now().Add(-probeFreshness - time.Second)
	if r.ready() {
		t.Fatal("expired probe accepted")
	}
	r.last = time.Now()
	r.stop.Store(true)
	if r.ready() {
		t.Fatal("readiness returned during drain")
	}
}
