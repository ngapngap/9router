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
	"strconv"
	"strings"
	"testing"
	"time"

	"nine-router/go-pipe/benchmark/internal/attest"
	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

const unitSSE = "data: {\"id\":\"chatcmpl-fixture\",\"object\":\"chat.completion.chunk\",\"model\":\"unit\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"test\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-fixture\",\"object\":\"chat.completion.chunk\",\"model\":\"unit\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n"

const (
	realTrafficJSON = "{\n \"kind\": \"profile-traffic\",\n \"lanes\": {\n  \"short\": {\n   \"mixCount\": 60\n  },\n  \"large\": {\n   \"mixCount\": 12\n  },\n  \"edges\": {\n   \"mixCount\": 8\n  }\n },\n \"concurrency\": 4,\n \"notes\": \"derived from fixture corpus composition\"\n}"
	realLoggingJSON = "{\n \"kind\": \"profile-logging\",\n \"level\": \"info\",\n \"requestLogs\": false,\n \"usageLogs\": true,\n \"disposable\": true\n}"
	realDBJSON      = "{\n \"kind\": \"profile-db\",\n \"engine\": \"better-sqlite3\",\n \"wal\": true,\n \"disposableDataDir\": true,\n \"sharedCache\": false\n}"
	realPolicyJSON  = "{\n \"kind\": \"profile-policy\",\n \"routing\": \"direct-only\",\n \"retries\": 0,\n \"queue\": false,\n \"isolation\": \"single-account\"\n}"
	realHostJSON    = "{\n \"kind\": \"profile-host\",\n \"arch\": \"aarch64\",\n \"kernel\": \"6.17.0-1016-oracle\",\n \"cpus\": 4,\n \"isolated\": true\n}"
)

type testAttestor struct{ integration bool }

func (a testAttestor) Attest(_ context.Context, r attest.Request) (attest.Result, error) {
	if !a.integration {
		d, e := putJSON(r.Directory, "test-only-attestation.json", map[string]bool{"testOnly": true}, limit)
		return attest.Result{ObservedProfile: map[string]rp.Descriptor{"testOnly": d}, Isolation: d}, e
	}
	profiles := map[string]rp.Descriptor{}
	for _, key := range []string{"traffic", "logging", "db", "policy", "host"} {
		d, err := publish(r.Directory, "test-profile-"+key+".json", []byte("UNIT TEST ONLY: "+key))
		if err != nil {
			return attest.Result{}, err
		}
		profiles[key] = d
	}
	ids := map[string]string{}
	for _, id := range r.Schedules["measured"] {
		ids[id] = "unit-replay"
	}
	d, err := putJSON(r.Directory, "test-only-attestation.json", struct {
		attest.Window
		Version      int               `json:"schemaVersion"`
		Job          json.RawMessage   `json:"job"`
		Source       string            `json:"source"`
		Reviewer     string            `json:"reviewer"`
		TestOnly     bool              `json:"testOnly"`
		IDs          map[string]string `json:"measuredRequests"`
		Warmup       int               `json:"warmupCompleted"`
		Disposable   bool              `json:"disposable"`
		Network      bool              `json:"noExternalNetwork"`
		Credentials  bool              `json:"noProductionCredentials"`
		WarmExcluded bool              `json:"warmupExcluded"`
		Drain        bool              `json:"drainedAccountingIncluded"`
		Fixtures     bool              `json:"fixtureHashesVerified"`
	}{r.Window, 1, r.Job, "approved-runtime-attestation", "UNIT TEST ONLY", true, ids, len(r.Schedules["warmup"]), true, true, true, true, true, true}, limit)
	return attest.Result{ObservedProfile: profiles, Isolation: d}, err
}

type fakeRuntimeProbe struct {
	workerExe, runDir, cgroupLeaf string
	ifaces                        []attest.NetInterface
}

func (p *fakeRuntimeProbe) Uname() (string, string, error)         { return "aarch64", "6.17.0-1016-oracle", nil }
func (p *fakeRuntimeProbe) NetInterfaces() ([]attest.NetInterface, error) { return p.ifaces, nil }
func (p *fakeRuntimeProbe) ProcNetNS(int) (string, error)          { return "net:[4026532001]", nil }
func (p *fakeRuntimeProbe) ProcNetRoute(int) ([]byte, error) {
	return []byte("Iface\tDestination\tGateway\nlo\t0000007F\t00000000\n"), nil
}
func (p *fakeRuntimeProbe) ProcNetIPv6Route(int) ([]byte, error) {
	return []byte("00000000000000000000000000000001 80 00000000000000000000000000000000 00 0000000000000000 00000100 00000000 00000000 00000001 lo\n"), nil
}
func (p *fakeRuntimeProbe) ProcNetSockets(int) (map[string][]byte, error) {
	return map[string][]byte{
		"tcp":  []byte("sl  local_address rem_address   st\n"),
		"tcp6": []byte("sl  local_address rem_address   st\n"),
		"udp":  []byte("sl  local_address rem_address   st\n"),
		"udp6": []byte("sl  local_address rem_address   st\n"),
	}, nil
}
func (p *fakeRuntimeProbe) ProcEnviron(int) ([]string, error) {
	return []string{"LC_ALL=C", "TZ=UTC", "HOME=" + p.runDir, "TMPDIR=" + p.runDir}, nil
}
func (p *fakeRuntimeProbe) ProcFDTargets(int) ([]string, error) {
	return []string{"pipe:[1]", "/dev/null", filepath.Join(p.runDir, "s", "u.sock")}, nil
}
func (p *fakeRuntimeProbe) ProcCgroup(int) (string, error) {
	return "0::" + strings.TrimPrefix(p.cgroupLeaf, "/sys/fs/cgroup"), nil
}
func (p *fakeRuntimeProbe) ProcExe(int) (string, error) { return p.workerExe, nil }
func (p *fakeRuntimeProbe) CgroupFile(_ string, name string) ([]byte, error) {
	return nil, errors.New("unexpected CgroupFile without worker PID override: " + name)
}

type boundRuntimeProbe struct {
	*fakeRuntimeProbe
	workerPID int
}

func (p *boundRuntimeProbe) CgroupFile(_ string, name string) ([]byte, error) {
	switch name {
	case "cpuset.cpus.effective":
		return []byte("0-3\n"), nil
	case "cpu.max":
		return []byte("400000 100000\n"), nil
	case "memory.max":
		return []byte("8589934592\n"), nil
	case "cgroup.stat":
		return []byte("nr_descendants 0\n"), nil
	case "cgroup.procs":
		return []byte(strconv.Itoa(p.workerPID) + "\n"), nil
	default:
		return nil, os.ErrNotExist
	}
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

func TestSupervisorProtocol(t *testing.T) { exerciseProtocol(t, "") }

func TestSupervisorProtocolWithPythonReplayCollector(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 required")
	}
	exerciseProtocol(t, python)
}

func TestRealAttestorWithPythonReplayCollector(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires Linux shared monotonic clock and Unix socket permissions")
	}
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 required")
	}
	program := workerBin(t)
	for _, tc := range []struct {
		name, variant string
		failNet       bool
	}{
		{name: "pure-real-attestor", variant: "go-pure-replay"},
		{name: "uds-real-attestor", variant: "go-uds-replay"},
		{name: "uds-fail-closed-eth0", variant: "go-uds-replay", failNet: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base, e := filepath.EvalSymlinks(t.TempDir())
			if e != nil {
				t.Fatal(e)
			}
			planRoot := filepath.Join(base, "plan-root")
			runDir := filepath.Join(base, "run-dir")
			if e := os.MkdirAll(planRoot, 0755); e != nil {
				t.Fatal(e)
			}
			if e := os.MkdirAll(runDir, 0700); e != nil {
				t.Fatal(e)
			}
			if e := os.Mkdir(filepath.Join(runDir, "ctl"), 0700); e != nil {
				t.Fatal(e)
			}

			p, j := unitFixture(t, planRoot, tc.variant, "15e4e8d74f571d433b42c2b8ce4c128e43235f31")
			rawProfiles := map[string]string{
				"traffic": realTrafficJSON,
				"logging": realLoggingJSON,
				"db":      realDBJSON,
				"policy":  realPolicyJSON,
				"host":    realHostJSON,
			}
			p.ProfileArtifacts = map[string]rp.Descriptor{}
			profileSHAs := map[string]string{}
			for k, txt := range rawProfiles {
				d, e := publish(planRoot, "profile-"+k+".json", []byte(txt))
				if e != nil {
					t.Fatal(e)
				}
				p.ProfileArtifacts[k] = d
				profileSHAs[k] = d.SHA
			}
			cfgBytes := []byte(fmt.Sprintf(`{"schemaVersion":1,"variant":%q}`, tc.variant))
			cfgDesc, e := publish(planRoot, "cfg.json", cfgBytes)
			if e != nil {
				t.Fatal(e)
			}
			planBytes := []byte(fmt.Sprintf(`{"schemaVersion":1,"variant":%q}`, tc.variant))
			planDesc, e := publish(planRoot, "plan.json", planBytes)
			if e != nil {
				t.Fatal(e)
			}
			sbDesc, e := putJSON(planRoot, "sandbox.json", map[string]any{
				"schemaVersion":                          1,
				"kind":                                   "reviewed-local-adapter-sandbox",
				"reviewer":                               "namdm-test-lead",
				"planSha256":                             planDesc.SHA,
				"configSha256":                           cfgDesc.SHA,
				"variant":                                tc.variant,
				"disposable":                             true,
				"externalEgressDisabled":                 true,
				"noRealCredentialsOrProductionState":     true,
				"readOnlyApprovedInputs":                 true,
				"privateProcessAndFilesystemContainment": true,
				"outsideCleanupArmed":                    true,
				"preconfiguredCgroupPlacement":           true,
				"authorizedFixtureTransport":             true,
				"instrumentationReviewed":                true,
			}, limit)
			if e != nil {
				t.Fatal(e)
			}
			if _, e := putJSON(planRoot, "approval.json", map[string]any{
				"schemaVersion":                 1,
				"planSha256":                    planDesc.SHA,
				"reviewer":                      "namdm-test-lead",
				"approvedForLocalExecution":     true,
				"noProductionOrExternalNetwork": true,
				"sandboxEgressDisabled":         true,
				"adapterSandboxReceipts":        map[string]any{tc.variant: sbDesc},
			}, limit); e != nil {
				t.Fatal(e)
			}

			j.PlanSHA = planDesc.SHA
			j.Profile.CPUMax = "400000 100000"
			j.Profile.CPUSet = "0-3"
			j.Profile.MemoryMax = "8589934592"
			j.Profile.TrafficSHA = profileSHAs["traffic"]
			j.Profile.LoggingSHA = profileSHAs["logging"]
			j.Profile.DBSHA = profileSHAs["db"]
			j.Profile.PolicySHA = profileSHAs["policy"]
			j.Profile.HostSHA = profileSHAs["host"]
			profileMap := map[string]string{
				"cpuMax": j.Profile.CPUMax, "cpuset": j.Profile.CPUSet, "memoryMax": j.Profile.MemoryMax,
				"trafficSha256": profileSHAs["traffic"], "loggingSha256": profileSHAs["logging"],
				"dbSha256": profileSHAs["db"], "policySha256": profileSHAs["policy"], "hostSha256": profileSHAs["host"],
			}
			rawJob, e := json.Marshal(map[string]any{
				"case": j.Case, "testOnly": true, "variant": j.Variant, "scope": j.Scope,
				"profile": profileMap, "warmupRequests": j.Warmup, "counts": j.Counts,
			})
			if e != nil {
				t.Fatal(e)
			}
			boot, data, path, e := loadFixture(planRoot, p, j)
			if e != nil {
				t.Fatal(e)
			}

			ifaces := []attest.NetInterface{{Name: "lo", Up: true, Loopback: true, Addrs: []string{"127.0.0.1/8"}}}
			if tc.failNet {
				ifaces = append(ifaces, attest.NetInterface{Name: "eth0", Up: true, Loopback: false, Addrs: []string{"10.0.0.2/24"}})
			}
			probe := &boundRuntimeProbe{fakeRuntimeProbe: &fakeRuntimeProbe{
				workerExe: program, runDir: runDir, cgroupLeaf: "/sys/fs/cgroup/gate72-serving", ifaces: ifaces,
			}}
			att, e := attest.NewReplayAttestor(attest.Config{
				PlanPath:          filepath.Join(planRoot, "plan.json"),
				ConfigPath:        filepath.Join(planRoot, "cfg.json"),
				ConfigSHA:         cfgDesc.SHA,
				PlanSHA:           planDesc.SHA,
				Variant:           tc.variant,
				Scope:             j.Scope,
				Case:              j.Case,
				Concurrency:       j.Concurrency,
				WarmupRequests:    j.Warmup,
				MeasuredCount:     j.Counts[j.Case],
				CgroupLeaf:        "/sys/fs/cgroup/gate72-serving",
				WorkerExecutable:  program,
				Profile:           attest.ProfileHashes{Traffic: profileSHAs["traffic"], Logging: profileSHAs["logging"], DB: profileSHAs["db"], Policy: profileSHAs["policy"], Host: profileSHAs["host"], CPUSet: j.Profile.CPUSet, CPUMax: j.Profile.CPUMax, MemMax: j.Profile.MemoryMax},
				ProfileArtifacts:  p.ProfileArtifacts,
				LocalApprovalFile: "approval.json",
				Fixtures:          p.Fixtures,
				FixtureHashes:     j.FixtureHashes[j.Case],
				Probe:             probe,
			})
			if e != nil {
				t.Fatal(e)
			}

			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			s := newSession(ctx, runDir, j, rawJob, boot, data, path, att)
			controlDir := filepath.Join(runDir, "ctl")
			result := make(chan error, 1)
			go func() {
				defer close(result)
				e := control(ctx, controlDir, s, func() (*worker, error) {
					w, e := startWorker(exec.CommandContext(ctx, program, "--worker"), runDir)
					if e == nil {
						probe.workerPID = w.cmd.Process.Pid
					}
					return w, e
				})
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
				raw, _ := json.Marshal(payload)
				if _, e := putJSON(controlDir, fmt.Sprintf("%02d.request.json", seq), envelope{1, seq, rawJob, op, raw}, limit); e != nil {
					t.Fatal(e)
				}
				if !want {
					return nil
				}
				for {
					b, e := os.ReadFile(filepath.Join(controlDir, fmt.Sprintf("%02d.response.json", seq)))
					if e == nil {
						var res envelope
						var out map[string]any
						if json.Unmarshal(b, &res) != nil || res.Op != op || res.Sequence != seq || json.Unmarshal(res.Payload, &out) != nil {
							t.Fatalf("invalid %s reply", op)
						}
						return out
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
			now := func() int64 { n, e := rp.MonotonicNs(); if e != nil { t.Fatal(e) }; return n }
			call(1, "setup", map[string]any{"schedules": map[string][]string{"warmup": {"w_1", "w_2", "w_3", "w_4"}, "measured": {"m_1", "m_2", "m_3", "m_4"}}}, true)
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
			w := window{StartNs: start, EndNs: end, WarmupDrainedNs: warm, MeasuredStartNs: measured, MeasuredDrainedNs: drained}

			if tc.failNet {
				call(6, "collect", w, false)
				if e := <-result; e == nil || !strings.Contains(e.Error(), "non-loopback") {
					t.Fatalf("expected non-loopback rejection, got %v", e)
				}
				if _, err := os.Stat(filepath.Join(controlDir, "06.response.json")); !os.IsNotExist(err) {
					t.Fatal("failed attestor must not emit 06.response.json")
				}
				return
			}
			rr := call(6, "collect", w, true)
			if (rr["ipcTrace"] != nil) != (boot.Mode == "uds") {
				t.Fatal(rr)
			}
			checkPythonCollector(t, python, runDir, w)
			call(7, "shutdown", empty, false)
			if e := <-result; e != nil {
				t.Fatal(e)
			}
		})
	}
}

func exerciseProtocol(t *testing.T, python string) {
	if runtime.GOOS != "linux" {
		t.Skip("requires Linux shared monotonic clock and Unix socket permissions")
	}
	program := workerBin(t)
	for _, v := range []struct {
		name, variant, stop string
		attestor            Attestor
	}{{"pure", "go-pure-replay", "", testAttestor{}}, {"uds", "go-uds-replay", "", testAttestor{}}, {"no-attestor", "go-pure-replay", "", nil}, {"uds-no-attestor", "go-uds-replay", "", nil}, {"bad-window", "go-pure-replay", "window", testAttestor{}}, {"cancel", "go-pure-replay", "cancel", testAttestor{}}} {
		if python != "" {
			if v.name != "pure" && v.name != "uds" {
				continue
			}
			v.attestor = testAttestor{integration: true}
		}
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
			if python != "" {
				profile := map[string]string{"cpuMax": "50000 100000", "cpuset": "0", "memoryMax": "1048576"}
				for _, key := range []string{"traffic", "logging", "db", "policy", "host"} {
					profile[key+"Sha256"] = rp.SHA256Hex([]byte("UNIT TEST ONLY: " + key))
				}
				rawJob, e = json.Marshal(map[string]any{"case": j.Case, "testOnly": true, "variant": j.Variant, "scope": j.Scope, "profile": profile, "warmupRequests": j.Warmup, "counts": j.Counts})
				if e != nil {
					t.Fatal(e)
				}
			}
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
			ready := call(1, "setup", map[string]any{"schedules": map[string][]string{"warmup": {"w_1", "w_2", "w_3", "w_4"}, "measured": {"m_1", "m_2", "m_3", "m_4"}}}, true)
			if excluded, ok := ready["excludedPids"].([]any); !ok || len(excluded) != 0 {
				t.Fatalf("unexpected exclusions: %v", ready)
			}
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
			w := attest.Window{StartNs: start, EndNs: end, WarmupDrainedNs: warm, MeasuredStartNs: measured, MeasuredDrainedNs: drained}
			if v.stop == "window" {
				w.EndNs = w.MeasuredStartNs
				call(6, "collect", w, false)
				if e = <-result; e == nil || !strings.Contains(e.Error(), "window") {
					t.Fatal(e)
				}
				return
			}
			missing := v.attestor == nil
			rr := call(6, "collect", w, !missing)
			if missing {
				if e = <-result; e == nil || !strings.Contains(e.Error(), "missing replay attestor") {
					t.Fatal(e)
				}
				for _, path := range []string{filepath.Join(root, "test-only-attestation.json"), filepath.Join(root, "observation.json"), filepath.Join(controlDir, "06.response.json")} {
					if _, err := os.Stat(path); !os.IsNotExist(err) {
						t.Fatalf("unexpected output %s: %v", path, err)
					}
				}
				if boot.Mode == "uds" {
					if _, err := os.Stat(filepath.Join(root, "ipc-trace.json")); err != nil {
						t.Fatal(err)
					}
				}
			} else {
				if (rr["ipcTrace"] != nil) != (boot.Mode == "uds") {
					t.Fatal(rr)
				}
				if python != "" {
					checkPythonCollector(t, python, root, w)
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

func TestJobPermissionsLinux(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("POSIX permission checks require Linux")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "job.json")
	if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []os.FileMode{0600, 0644, 0664, 0666} {
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		_, j := read(path, limit, readJob)
		_, c := read(path, limit, readControl)
		if (j == nil) != (mode != 0666) || (c == nil) != (mode == 0600) {
			t.Fatalf("mode %o: job=%v control=%v", mode, j, c)
		}
	}
}

// This synthetic consumer test models kernel counters in a private temporary tree.
// It does not invoke admission or produce reviewed runtime evidence.
func checkPythonCollector(t *testing.T, python, root string, w window) {
	t.Helper()
	measure := os.Getenv("GATE72_MEASURE_DIR")
	if measure == "" {
		measure = filepath.Join("..", "..", "measure")
	}
	measure, err := filepath.Abs(measure)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, python, "-I", "-B", "-c", pythonCollectorTest, measure, root, unitSSE, fmt.Sprint(w.StartNs), fmt.Sprint(w.EndNs), fmt.Sprint(w.WarmupDrainedNs), fmt.Sprint(w.MeasuredStartNs), fmt.Sprint(w.MeasuredDrainedNs))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("synthetic Python collector: %v\n%s", err, out)
	}
}

const pythonCollectorTest = `
import json, sys
from pathlib import Path
measure, root = map(Path, sys.argv[1:3])
sys.path[:0] = [str(measure / 'replay'), str(measure)]
import evidence as e
import gate
from main import write_json

def load(name):
    return json.loads((root / name).read_bytes())
payload = load('ctl/06.response.json')['payload']
job = load('ctl/06.response.json')['job']
results, metrics = (load(payload[k]['file']) for k in ('replayResults','metrics'))
worker, client = results['workerPid'], results['clientPid']
window = dict(zip(('startNs','endNs','warmupDrainedNs','measuredStartNs','measuredDrainedNs'), map(int,sys.argv[4:])))
c = e.ReplayCollector.__new__(e.ReplayCollector)
c.run_dir, c.kernel = root, root / 'kernel'
c.kernel.mkdir(mode=0o700)
c.job, c.worker_pid, c.client_pid = job, worker, client
c._claimed, c._finished = set(), False
c.start_ns, c.end_ns, c.total_cpu = window['startNs'], window['endNs'], 37
c._rss_samples = [dict(startNs=c.start_ns,endNs=c.end_ns,rssBytes={worker:8192})]

def save(name, data):
    return c._save(name, data.encode())
leaf = {k:save(k,job['profile'][k]+'\n') for k in ('cpuMax','cpuset','memoryMax')}
group = '/unit-test'
h = c._save_json('hierarchy.json',dict(schemaVersion=1,servingCgroup=group,ancestors=[dict(path='/',cpuMax=None,memoryMax=None,cpuset=leaf['cpuset']),dict(path=group,**leaf)]))
r = c._save_json('workers.json',dict(schemaVersion=1,cgroupStat=save('cg.stat','nr_descendants 0\n'),cgroupProcs=save('cg.procs',str(worker)+'\n'),workers=[dict(pid=worker,role='go',binarySha256='0'*64,procCgroup=save('proc.cgroup','0::'+group+'\n'))]))
p = c._save_json('placement.json',{'testOnly':True})
common = dict(leaf=leaf,hierarchy=h,workers=r,placement=p)
c._before = dict(**common,cpu=save('before.stat','usage_usec 12\nuser_usec 10\nsystem_usec 2\n'))
c._after = dict(**common,cpu=save('after.stat','usage_usec 49\nuser_usec 40\nsystem_usec 9\n'))
raw = sys.argv[3].encode()
case = dict(id=job['case'],route='autoclaw-direct',upstream={'sha256':e.sha(raw)},expectedStatus=200,usageSource='reported',outputTokens=2,upstreamChunks=3)
golden = dict(rawUsage={'prompt_tokens':8,'completion_tokens':2},truncations=[False])
# Independent expected output for this synthetic fixture: normalization adds
# created, and only wire usage gets the prompt buffer and total.
expected = e.frames(raw)
for _, frame in expected[:-1]:
    frame['created'] = 1796200000
expected[1][1]['usage'] = {'prompt_tokens':2008,'completion_tokens':2,'total_tokens':2010}
fixture = (case,[7,12,len(raw)-19],len(raw),golden,expected)
ids = {f'm_{i}':case['id'] for i in range(1,5)}
summary, samples = c.finish(payload,request_ids=ids,fixture=fixture,window=window,worker_window=(metrics['startNs'],metrics['endNs']))
write_json(root/'observation.json',dict(job=job,clientSamples=write_json(root/'client-samples.json',samples),**summary))
row = gate.observation(root,job,{case['id']:case})
alloc = metrics['workers'][0]['allocations']
assert (row['requestCount'],row['tokens'],row['upstreamChunks'],row['cpuUs'],row['allocatedBytes'],row['phaseCpuUs']['other']) == (4,8,12,37,alloc['after']-alloc['before'],37), row
`
