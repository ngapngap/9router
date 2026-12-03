package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

const unitSSE = "data: {\"id\":\"chatcmpl-fixture\",\"object\":\"chat.completion.chunk\",\"model\":\"unit\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"test\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-fixture\",\"object\":\"chat.completion.chunk\",\"model\":\"unit\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n"

type testAttestor struct{}

func (testAttestor) Attest(_ context.Context, r AttestRequest) (AttestResult, error) {
	d, e := putJSON(r.Directory, "test-only-attestation.json", map[string]bool{"testOnly": true}, limit)
	return AttestResult{ObservedProfile: map[string]rp.Descriptor{"testOnly": d}, Isolation: d}, e
}

func workerBin(t *testing.T) string {
	t.Helper()
	if p := os.Getenv("GATE72_TEST_WORKER_BIN"); p != "" {
		return p
	}
	p := filepath.Join(t.TempDir(), "worker")
	if runtime.GOOS == "windows" {
		p += ".exe"
	}
	cmd := exec.Command("go", "build", "-o", p, "../gate72-replay-worker")
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("build worker: %v %s", e, out)
	}
	return p
}
func TestSupervisorUnit(t *testing.T) {
	root := t.TempDir()
	args := []string{"--config", filepath.Join(root, "config.json"), "--plan", filepath.Join(root, "plan.json"), "--job", filepath.Join(root, "job.json"), "--evidence", root, "--control", filepath.Join(root, "supervisor-control")}
	if _, err := parseArgs(args); err != nil {
		t.Fatal(err)
	}
	for _, bad := range [][]string{
		append(append([]string(nil), args...), "--extra", root),
		append([]string{"--config", "config.json"}, args[2:]...),
		append(append(append([]string(nil), args[:5]...), filepath.Join(root, "other.json")), args[6:]...),
	} {
		if _, err := parseArgs(bad); err == nil {
			t.Fatal("accepted invalid arguments", bad)
		}
	}
	if _, err := (unavailableAttestor{}).Attest(context.Background(), AttestRequest{}); !errors.Is(err, errNoAttestor) {
		t.Fatal(err)
	}
	if runtime.GOOS != "linux" {
		if err := checkCgroup(root); err == nil {
			t.Fatal("accepted cgroup on non-Linux platform")
		}
		if w, err := spawnWorker(context.Background(), "", root, root); w != nil || err == nil {
			t.Fatal("accepted worker placement on non-Linux platform")
		}
	}
	p, j := unitFixture(t, root, "go-pure-replay", "15e4e8d74f571d433b42c2b8ce4c128e43235f31")
	if b, _, _, err := loadFixture(root, p, j); err != nil || b.Mode != "pure" {
		t.Fatal(b.Mode, err)
	}
	badRoot := t.TempDir()
	pBad, jBad := unitFixture(t, badRoot, "go-pure-replay", "wrong-oracle")
	if _, _, _, err := loadFixture(badRoot, pBad, jBad); err == nil || !strings.Contains(err.Error(), "golden source binding") {
		t.Fatal("wrong oracle:", err)
	}
	j.FixtureHashes[j.Case]["request"] = strings.Repeat("0", 64)
	if _, _, _, err := loadFixture(root, p, j); err == nil || !strings.Contains(err.Error(), "fixture pin") {
		t.Fatal("wrong fixture pin:", err)
	}
}

func unitFixture(t *testing.T, root, variant, oracle string) (inputPlan, job) {
	t.Helper()
	put := func(file string, value any) rp.Descriptor {
		t.Helper()
		d, e := putJSON(root, file, value, limit)
		if e != nil {
			t.Fatal(e)
		}
		return d
	}
	up, e := publish(root, "input.sse", []byte(unitSSE))
	if e != nil {
		t.Fatal(e)
	}
	req := put("request.json", map[string]string{"model": "unit"})
	chunks := put("chunks.json", []int{7, 12, len(unitSSE) - 19})
	manifest := put("fixtures.json", map[string]any{"schemaVersion": 1, "cases": []any{map[string]any{"id": "unit-replay", "route": "autoclaw-direct", "origin": "authorized-redacted", "expectedStatus": 200, "usageSource": "reported", "outputTokens": 2, "upstreamChunks": 3, "request": req, "upstream": up, "chunks": chunks}}})
	golden := put("golden.json", map[string]any{"schemaVersion": 1, "sourceRef": oracle, "scope": "in-memory post-P1 Node stream oracle; not quota, DB, policy, HTTP, or timed benchmark evidence", "captureClockMs": int64(1796200000000), "fixtureManifestSha256": manifest.SHA})
	var p inputPlan
	p.Fixtures = manifest
	p.Review.Parity = put("parity.json", map[string]any{"goldenReport": golden})
	j := job{Variant: variant, Scope: "response-replay", Case: "unit-replay", Concurrency: 4, Warmup: 4, Counts: map[string]int{"unit-replay": 4}, FixtureHashes: map[string]map[string]string{"unit-replay": {"request": req.SHA, "upstream": up.SHA, "chunks": chunks.SHA}}}
	j.Profile.Coalesce = 100
	return p, j
}

func TestSupervisorProtocol(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires Linux shared monotonic clock and Unix socket permissions")
	}
	program := workerBin(t)
	for _, v := range []struct {
		name, variant, stop string
		attestor            Attestor
	}{{"pure", "go-pure-replay", "", testAttestor{}}, {"uds", "go-uds-replay", "", testAttestor{}}, {"no-attestor", "go-pure-replay", "", unavailableAttestor{}}, {"bad-window", "go-pure-replay", "window", testAttestor{}}, {"cancel", "go-pure-replay", "cancel", testAttestor{}}} {
		t.Run(v.name, func(t *testing.T) {
			root, e := os.MkdirTemp("", "r72-")
			if e != nil {
				t.Fatal(e)
			}
			defer os.RemoveAll(root)
			root, e = filepath.EvalSymlinks(root)
			if e != nil {
				t.Fatal(e)
			}
			if e = os.Chmod(root, 0700); e != nil {
				t.Fatal(e)
			}
			p, j := unitFixture(t, root, v.variant, "15e4e8d74f571d433b42c2b8ce4c128e43235f31")
			boot, data, path, e := loadFixture(root, p, j)
			if e != nil {
				t.Fatal(e)
			}
			rawJob := json.RawMessage(`{"case":"unit-replay","testOnly":true}`)
			controlDir := filepath.Join(root, "ctl")
			if e = os.Mkdir(controlDir, 0700); e != nil {
				t.Fatal(e)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			s := newSession(ctx, root, j, rawJob, boot, data, path, v.attestor)
			result := make(chan error, 1)
			go func() {
				defer close(result)
				e := control(ctx, controlDir, s, func() (*worker, error) { return startWorker(exec.CommandContext(ctx, program, "--worker"), root) })
				s.close()
				result <- e
			}()
			defer func() {
				cancel()
				for range result {
				}
			}()
			call := func(seq int, op string, payload any, want bool) map[string]any {
				t.Helper()
				raw, e := json.Marshal(payload)
				if e != nil {
					t.Fatal(e)
				}
				if _, e = putJSON(controlDir, fmt.Sprintf("%02d.request.json", seq), envelope{1, seq, rawJob, op, raw}, limit); e != nil {
					t.Fatal(e)
				}
				if !want {
					return nil
				}
				for {
					b, e := os.ReadFile(filepath.Join(controlDir, fmt.Sprintf("%02d.response.json", seq)))
					if e == nil {
						var res envelope
						var p map[string]any
						if json.Unmarshal(b, &res) != nil || res.Op != op || res.Sequence != seq || json.Unmarshal(res.Payload, &p) != nil {
							t.Fatalf("invalid %s reply", op)
						}
						return p
					}
					select {
					case e := <-result:
						t.Fatalf("%s: %v", op, e)
					case <-ctx.Done():
						t.Fatalf("wait for %s: %v", op, ctx.Err())
					case <-time.After(time.Millisecond):
					}
				}
			}
			now := func() int64 {
				t.Helper()
				n, e := rp.MonotonicNs()
				if e != nil {
					t.Fatal(e)
				}
				return n
			}
			call(1, "setup", map[string]any{"schedules": map[string][]string{"warmup": {"w_1", "w_2", "w_3", "w_4"}, "measured": {"m_1", "m_2", "m_3", "m_4"}}}, true)
			if v.stop == "cancel" {
				cancel()
				if e = <-result; !errors.Is(e, context.Canceled) {
					t.Fatal(e)
				}
				if s.w == nil || !s.w.waited || s.w.cmd.ProcessState == nil {
					t.Fatal("worker not reaped")
				}
				return
			}
			empty := struct{}{}
			call(2, "warmup", empty, true)
			warm := now()
			start := now()
			call(3, "begin-measured", map[string]int64{"startNs": start}, true)
			measured := now()
			call(4, "measured", empty, true)
			drained := now()
			call(5, "end-measured", map[string]int64{"measuredDrainedNs": drained}, true)
			end := now()
			w := window{start, end, warm, measured, drained}
			if v.stop == "window" {
				w.End = w.Measured
				call(6, "collect", w, false)
				if e = <-result; e == nil || !strings.Contains(e.Error(), "window") {
					t.Fatal(e)
				}
				return
			}
			_, missing := v.attestor.(unavailableAttestor)
			rr := call(6, "collect", w, !missing)
			if missing {
				if e = <-result; !errors.Is(e, errNoAttestor) {
					t.Fatal(e)
				}
				if _, e = os.Stat(filepath.Join(root, "test-only-attestation.json")); !os.IsNotExist(e) {
					t.Fatal("unexpected attestation")
				}
			} else {
				if (rr["ipcTrace"] != nil) != (boot.Mode == "uds") {
					t.Fatal(rr)
				}
				call(7, "shutdown", empty, false)
				if e = <-result; e != nil {
					t.Fatal(e)
				}
				b, e := os.ReadFile(filepath.Join(controlDir, "07.response.json"))
				var res envelope
				if e != nil || json.Unmarshal(b, &res) != nil || res.Op != "shutdown" || res.Sequence != 7 {
					t.Fatal("missing or invalid shutdown response", e)
				}
			}
			for _, file := range []string{"worker-metrics.json", "replay-results.json"} {
				if b, e := os.ReadFile(filepath.Join(root, file)); e != nil || len(b) < 1 {
					t.Fatal(file, e)
				}
			}
			files, e := filepath.Glob(filepath.Join(root, "wire-*.sse"))
			if e != nil || len(files) != 1 {
				t.Fatal(files, e)
			}
		})
	}
}
