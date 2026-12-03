package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const jobJSON = `{"z":1,"case":"synthetic","id":9007199254740993}`
const validSetup = `{"schedules":{"warmup":{"a":"synthetic"},"measured":{"b":"synthetic"}},"syntheticToken":"benchmark-fixture-0123456789abcdef0123456789abcdef"}`

func request(seq int, op, job, payload string) []byte {
	return []byte(fmt.Sprintf(`{"schemaVersion":1,"sequence":%d,"operation":%q,"job":%s,"payload":%s}`, seq, op, job, payload))
}

type record struct{ calls []string }

func (r *record) add(s string) { r.calls = append(r.calls, s) }
func (r *record) Setup(context.Context, setup) (ready, error) {
	r.add("setup")
	return ready{Port: 12000, Workers: map[string]int{"node": 2}, ExcludedPIDs: []int{}}, nil
}
func (r *record) Drain(_ context.Context, phase string) error { r.add("drain-" + phase); return nil }
func (r *record) Begin(context.Context, int64) error          { r.add("begin"); return nil }
func (r *record) End(context.Context, int64) error            { r.add("end"); return nil }
func (r *record) Collect(context.Context, window) (observations, error) {
	r.add("collect")
	return observations{}, nil
}
func (r *record) Shutdown(context.Context) error { r.add("shutdown"); return nil }
func (r *record) Close(context.Context) error    { r.add("close"); return nil }

func TestProtocol(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	b := &record{}
	done := make(chan error, 1)
	go func() { done <- serve(ctx, dir, []byte(jobJSON), b) }()
	payloads := []string{validSetup, `{"phase":"warmup"}`, `{"startNs":10}`, `{"phase":"measured"}`, `{"measuredDrainedNs":12}`, `{"startNs":10,"endNs":13,"warmupDrainedNs":9,"measuredStartNs":11,"measuredDrainedNs":12}`, `{}`}
	for i, payload := range payloads {
		seq := i + 1
		req := filepath.Join(dir, fmt.Sprintf("%02d.request.json", seq))
		// Exactly the naming and hard-link publication pattern of Python write_json.
		tmp := filepath.Join(dir, fmt.Sprintf(".%02d.request.json.%024x.tmp", seq, seq))
		if err := os.WriteFile(tmp, request(seq, operations[i], jobJSON, payload), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(tmp, req); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(tmp); err != nil {
			t.Fatal(err)
		}
		response := filepath.Join(dir, fmt.Sprintf("%02d.response.json", seq))
		for {
			data, err := os.ReadFile(response)
			if err == nil {
				var e envelope
				if json.Unmarshal(data, &e) != nil || e.Version != 1 || e.Sequence != seq || e.Operation != operations[i] || !strings.Contains(string(e.Job), "9007199254740993") {
					t.Fatalf("unbound response %d", seq)
				}
				break
			}
			if !errors.Is(err, os.ErrNotExist) {
				t.Fatal(err)
			}
			select {
			case <-ctx.Done():
				t.Fatalf("no response %d", seq)
			case <-time.After(time.Millisecond):
			}
		}
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if want := []string{"setup", "drain-warmup", "begin", "drain-measured", "end", "collect", "shutdown", "close"}; !reflect.DeepEqual(b.calls, want) {
		t.Fatalf("calls %v", b.calls)
	}
}

func TestRefusals(t *testing.T) {
	for _, tc := range []struct {
		name, file string
		data       []byte
		backend    backend
		want       string
	}{
		{"no backend", "01.request.json", request(1, "setup", jobJSON, validSetup), unavailable{}, "backend not implemented"},
		{"wrong filename", "02.request.json", request(1, "setup", jobJSON, validSetup), &record{}, "unexpected control"},
		{"wrong order", "01.request.json", request(1, "drain", jobJSON, validSetup), &record{}, "invalid envelope"},
		{"wrong number", "01.request.json", request(2, "setup", jobJSON, validSetup), &record{}, "invalid envelope"},
		{"wrong job", "01.request.json", request(1, "setup", `{"z":1}`, validSetup), &record{}, "invalid envelope"},
		{"duplicate key", "01.request.json", request(1, "setup", `{"z":1,"z":1}`, validSetup), &record{}, "invalid envelope"},
		{"oversized", "01.request.json", make([]byte, maxMessage+1), &record{}, "unsafe control file"},
		{"foreign token", "01.request.json", request(1, "setup", jobJSON, `{"schedules":{},"syntheticToken":"forbidden"}`), &record{}, "invalid lifecycle payload"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, tc.file), tc.data, 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if err := serve(ctx, dir, []byte(jobJSON), tc.backend); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("unexpected outcome: %v", err)
			}
			if _, err := os.Stat(filepath.Join(dir, "01.response.json")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("unexpected response: %v", err)
			}
			if b, ok := tc.backend.(*record); ok && !reflect.DeepEqual(b.calls, []string{"close"}) {
				t.Fatalf("unexpected call: %v", b.calls)
			}
		})
	}
}

func TestInvalidWindowAndCancellation(t *testing.T) {
	b := &record{}
	d := driver{b: b, start: 10, drained: 12}
	if _, err := d.execute(context.Background(), 6, json.RawMessage(`{"startNs":9,"endNs":13,"warmupDrainedNs":8,"measuredStartNs":11,"measuredDrainedNs":12}`)); err == nil {
		t.Fatal("accepted different start")
	}
	if _, err := d.execute(context.Background(), 6, json.RawMessage(`{"startNs":10,"endNs":11,"warmupDrainedNs":8,"measuredStartNs":11,"measuredDrainedNs":12}`)); err == nil {
		t.Fatal("accepted reversed window")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := serve(ctx, t.TempDir(), []byte(jobJSON), b); !errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected cancel result: %v", err)
	}
	if !reflect.DeepEqual(b.calls, []string{"close"}) {
		t.Fatalf("unexpected calls: %v", b.calls)
	}
}

func TestPublishDoesNotOverwrite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "01.response.json")
	if err := publish(path, []byte("first")); err != nil {
		t.Fatal(err)
	}
	if err := publish(path, []byte("second")); !errors.Is(err, os.ErrExist) {
		t.Fatalf("unexpected overwrite result %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "first" {
		t.Fatal("original response not preserved")
	}
}

func TestArgs(t *testing.T) {
	root := t.TempDir()
	args := []string{"--config", filepath.Join(root, "approved", "config.json"), "--plan", filepath.Join(root, "approved", "plan.json"), "--job", filepath.Join(root, "job.json"), "--evidence", root, "--control", filepath.Join(root, "supervisor-control")}
	if _, err := parseArgs(args); err != nil {
		t.Fatal(err)
	}
	args[9] = "relative"
	if _, err := parseArgs(args); err == nil {
		t.Fatal("accepted relative path")
	}
	args[9] = root
	if _, err := parseArgs(args); err == nil {
		t.Fatal("accepted control directory alias")
	}
}
