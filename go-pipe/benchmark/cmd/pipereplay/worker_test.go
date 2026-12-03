package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

func workerFixture(t *testing.T, mode string) config {
	t.Helper()
	data := []byte(frame + finish + usage + done)
	sizes := []int{len(frame), len(finish), len(usage), len(done)}
	stats, wire := localGolden(t, pipe.RouteAutoClaw, data, sizes)
	c := stageReplay(t, pipe.RouteAutoClaw, data, sizes, stats.RawUsage, wire)
	c.worker, c.mode, c.verified.evidence = true, mode, ""
	return c
}

func workerFlags(c config) []string {
	return []string{"-worker", "-mode", c.mode, "-manifest", c.verified.manifest, "-manifest-sha256", c.verified.manifestSHA,
		"-golden", c.verified.golden, "-golden-sha256", c.verified.goldenSHA, "-case", c.verified.caseID}
}

// The test binary's isolated subprocess calls the real CLI main, including
// signal and stdio handling. The parent exercises one persistent process per
// transport rather than running a new process for each command.
func TestWorkerCLIHelper(t *testing.T) {
	if os.Getenv("PIPEREPLAY_TEST_HELPER") != "1" {
		return
	}
	for i, arg := range os.Args {
		if arg == "--" {
			os.Args = append([]string{os.Args[0]}, os.Args[i+1:]...)
			main()
			os.Exit(0)
		}
	}
	os.Exit(2)
}

func TestMain(m *testing.M) {
	if len(os.Args) == 2 && os.Args[1] == splitChildArg {
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestPersistentWorkerCLI(t *testing.T) {
	for _, mode := range []string{"pure", "uds", "split-uds"} {
		t.Run(mode, func(t *testing.T) {
			split := mode == "split-uds"
			transport := mode
			if split {
				transport = "uds"
			}
			c := workerFixture(t, transport)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			flags := workerFlags(c)
			if split {
				flags = append(flags, "-split-pid")
			}
			cmd := exec.CommandContext(ctx, os.Args[0], append([]string{"-test.run=^TestWorkerCLIHelper$", "--"}, flags...)...)
			cmd.Env = append(os.Environ(), "PIPEREPLAY_TEST_HELPER=1")
			var diagnostics bytes.Buffer
			cmd.Stderr = &diagnostics
			in, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			out, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			waited := false
			defer func() {
				if !waited {
					cancel()
					_ = cmd.Wait()
				}
			}()
			read := func(op string) workerReply {
				b, err := readWorkerFrame(out, maxReplyFrame)
				if err != nil {
					_ = in.Close()
					_, _ = io.Copy(io.Discard, out)
					exit := cmd.Wait()
					waited = true
					t.Fatalf("read protocol reply for %s: %v (exit: %v; stderr: %s)", op, err, exit, diagnostics.String())
				}
				var reply workerReply
				if err := json.Unmarshal(b, &reply); err != nil {
					t.Fatal(err)
				}
				if reply.Version != 1 || reply.Kind != workerKind {
					t.Fatal("invalid protocol kind or version")
				}
				return reply
			}
			ready := read("ready")
			if ready.Seq != 0 || ready.Op != "ready" || ready.Phase != "ready" || ready.Binding == nil || ready.Binding.Case != c.verified.caseID || ready.Binding.Mode != transport || ready.Binding.ManifestSHA != c.verified.manifestSHA || ready.Binding.GoldenSHA != c.verified.goldenSHA || ready.Report != nil {
				t.Fatalf("incorrect ready reply: %+v", ready)
			}
			var splitSequence int
			if split {
				p := ready.Binding.Processes
				if p == nil || p.ClientPID != cmd.Process.Pid || p.ServingPID <= 0 || p.ServingPID == p.ClientPID || p.ServingPID == os.Getpid() {
					t.Fatalf("PIDs not split: %+v", p)
				}
			} else if ready.Binding.Processes != nil {
				t.Fatal("ordinary worker reported a split process")
			}
			// Startup verified and read all artifacts. Their files are not opened
			// again during warmup/measurement or between requests.
			if err := os.Remove(c.verified.manifest); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(c.verified.golden); err != nil {
				t.Fatal(err)
			}
			next := uint64(0)
			exchange := func(op, phase string, completed, expected int, count *int) workerReply {
				next++
				if err := writeWorkerFrame(in, workerCommand{Seq: next, Op: op, Count: count}, maxCommandFrame); err != nil {
					t.Fatal(err)
				}
				reply := read(op)
				if reply.Seq != next || reply.Op != op || reply.Phase != phase || reply.Expected != expected || reply.Completed != completed || reply.Binding != nil {
					t.Fatalf("unexpected worker reply: %+v", reply)
				}
				if op == "replay" {
					r := reply.Report
					if r == nil || r.Sample.ID != fmt.Sprintf("seq-%d", next) || !r.Sample.Success || !r.Sample.SemanticMatch || r.Sample.OutputTokens == nil || *r.Sample.OutputTokens != 3 || r.Sample.TTFTUs == nil || r.Sample.UpstreamChunks != 4 || r.PipelineReads.Bytes != len(frame+finish+usage+done) || r.UpstreamSHA != r.PipelineReads.SHA || (transport == "uds") != (r.SocketIngressWrites != nil) || r.JobSHA != "" {
						t.Fatalf("missing or invalid actual replay evidence: %+v", r)
					}
					if split {
						splitSequence++
						if r.Split == nil || r.Split.Processes != *ready.Binding.Processes || r.Split.Sequence != splitSequence || r.Split.SSEWrites.SHA != r.ActualWireSHA || r.Split.SSEWrites.Bytes != r.ActualWireBytes || len(r.SocketClientReads) == 0 {
							t.Fatalf("split observations disagree: %+v", r)
						}
					} else if r.Split != nil {
						t.Fatal("ordinary worker returned split evidence")
					}
				} else if reply.Report != nil {
					t.Fatal("invented report before/after replay")
				}
				return reply
			}
			one, two := 1, 2
			exchange("warmup-start", "warmup", 0, 1, &one)
			exchange("replay", "warmup", 1, 1, nil)
			exchange("warmup-drain", "warmup-drained", 1, 1, nil)
			exchange("measure-start", "measure", 0, 2, &two)
			exchange("replay", "measure", 1, 2, nil)
			exchange("replay", "measure", 2, 2, nil)
			exchange("measure-drain", "measure-drained", 2, 2, nil)
			exchange("shutdown", "closed", 2, 2, nil)
			if n, err := out.Read(make([]byte, 1)); n != 0 || err != io.EOF {
				t.Fatalf("expected stdout EOF on shutdown, n=%d err=%v", n, err)
			}
			err = cmd.Wait()
			waited = true
			if err != nil || diagnostics.Len() != 0 {
				t.Fatalf("process exit: %v: %s", err, diagnostics.String())
			}
		})
	}
}

func commandStream(t *testing.T, text ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	for _, s := range text {
		if err := writeWorkerFrame(&b, json.RawMessage(s), maxCommandFrame); err != nil {
			t.Fatal(err)
		}
	}
	return b.Bytes()
}

func TestPersistentWorkerRejectsBadControl(t *testing.T) {
	c := workerFixture(t, "pure")
	start := `{"seq":1,"op":"warmup-start","count":1}`
	replay := `{"seq":2,"op":"replay"}`
	for _, tc := range []struct {
		name     string
		commands []string
		replies  int
	}{
		{"no shutdown", nil, 1},
		{"unknown operation", []string{`{"seq":1,"op":"start-service"}`}, 1},
		{"no paths", []string{`{"seq":1,"op":"replay","input":"x.sse"}`}, 1},
		{"invalid sequence", []string{`{"seq":0,"op":"shutdown"}`}, 1},
		{"uppercase alias", []string{`{"SEQ":1,"op":"shutdown"}`}, 1},
		{"duplicate key", []string{`{"seq":1,"seq":1,"op":"shutdown"}`}, 1},
		{"too many", []string{`{"seq":1,"op":"warmup-start","count":999999}`}, 1},
		{"early measure", []string{`{"seq":1,"op":"measure-start","count":1}`}, 1},
		{"early drain", []string{start, `{"seq":2,"op":"warmup-drain"}`}, 2},
		{"extra replay", []string{start, replay, `{"seq":3,"op":"replay"}`}, 3},
		{"early shutdown", []string{start, replay, `{"seq":3,"op":"shutdown"}`}, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var output bytes.Buffer
			err := runWorker(context.Background(), c, bytes.NewReader(commandStream(t, tc.commands...)), &output)
			if err == nil {
				t.Fatal("accepted invalid control")
			}
			for i := 0; i < tc.replies; i++ {
				if _, err := readWorkerFrame(&output, maxReplyFrame); err != nil {
					t.Fatal(err)
				}
			}
			if output.Len() != 0 {
				t.Fatal("invalid command was acknowledged")
			}
		})
	}
}

func TestPersistentWorkerFramingBounds(t *testing.T) {
	for _, input := range [][]byte{nil, {1, 2, 3}, {0, 0, 0, 0}, {0, 0, 0, 2, '!'}} {
		if _, err := readWorkerFrame(bytes.NewReader(input), maxCommandFrame); err == nil {
			t.Fatal("invalid frame accepted")
		}
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], maxCommandFrame+1)
	if _, err := readWorkerFrame(bytes.NewReader(header[:]), maxCommandFrame); err == nil || !strings.Contains(err.Error(), "out of bounds") {
		t.Fatalf("oversized frame: %v", err)
	}
	if err := writeWorkerFrame(io.Discard, strings.Repeat("x", 10), 10); err == nil {
		t.Fatal("oversized reply accepted")
	}
	if err := writeWorkerFrame(shortWrite{}, true, 10); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("short write: %v", err)
	}
}

type shortWrite struct{}

func (shortWrite) Write(b []byte) (int, error) { return len(b) - 1, nil }

func TestPersistentWorkerRejectsNonsynthetic(t *testing.T) {
	c := workerFixture(t, "pure")
	m, err := os.ReadFile(c.verified.manifest)
	if err != nil {
		t.Fatal(err)
	}
	g, err := os.ReadFile(c.verified.golden)
	if err != nil {
		t.Fatal(err)
	}
	m = bytes.ReplaceAll(m, []byte(`"origin":"synthetic"`), []byte(`"origin":"authorized-redacted"`))
	g = bytes.ReplaceAll(g, []byte(c.verified.manifestSHA), []byte(shaHex(m)))
	c.verified.manifestSHA, c.verified.goldenSHA = shaHex(m), shaHex(g)
	if err := os.WriteFile(c.verified.manifest, m, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(c.verified.golden, g, 0o600); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	err = runWorker(context.Background(), c, strings.NewReader(""), &output)
	if err == nil || !strings.Contains(err.Error(), "only synthetic") || output.Len() != 0 {
		t.Fatalf("nonsynthetic fixture was not refused before readiness: %v", err)
	}
}

func TestPersistentWorkerBadPinAndFlag(t *testing.T) {
	c := workerFixture(t, "pure")
	for _, flags := range [][]string{{"-input", "x.sse"}, {"-replay-evidence", "a.json"}, {"-replay-job-sha256", strings.Repeat("0", 64)}, {"-coalesce", "1ns"}} {
		if _, err := parseArgs(append(workerFlags(c), flags...), io.Discard); err == nil {
			t.Fatalf("accepted unsupported flag: %s", flags[0])
		}
	}
	c.verified.manifestSHA = strings.Repeat("0", 64)
	var output bytes.Buffer
	if err := runWorker(context.Background(), c, strings.NewReader(""), &output); err == nil || output.Len() != 0 {
		t.Fatal("invalid pinned fixture announced readiness")
	}
}
