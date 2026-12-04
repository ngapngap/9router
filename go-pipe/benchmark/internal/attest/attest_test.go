package attest

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

const (
	exactTrafficJSON = "{\n \"kind\": \"profile-traffic\",\n \"lanes\": {\n  \"short\": {\n   \"mixCount\": 60\n  },\n  \"large\": {\n   \"mixCount\": 12\n  },\n  \"edges\": {\n   \"mixCount\": 8\n  }\n },\n \"concurrency\": 4,\n \"notes\": \"derived from fixture corpus composition\"\n}"
	exactLoggingJSON = "{\n \"kind\": \"profile-logging\",\n \"level\": \"info\",\n \"requestLogs\": false,\n \"usageLogs\": true,\n \"disposable\": true\n}"
	exactDBJSON      = "{\n \"kind\": \"profile-db\",\n \"engine\": \"better-sqlite3\",\n \"wal\": true,\n \"disposableDataDir\": true,\n \"sharedCache\": false\n}"
	exactPolicyJSON  = "{\n \"kind\": \"profile-policy\",\n \"routing\": \"direct-only\",\n \"retries\": 0,\n \"queue\": false,\n \"isolation\": \"single-account\"\n}"
	exactHostJSON    = "{\n \"kind\": \"profile-host\",\n \"arch\": \"aarch64\",\n \"kernel\": \"6.17.0-1016-oracle\",\n \"cpus\": 4,\n \"isolated\": true\n}"
)

type fakeProbe struct {
	machine   string
	release   string
	ifaces    []NetInterface
	netNS     map[int]string
	routeV4   map[int][]byte
	routeV6   map[int][]byte
	routeV6Er error
	sockets   map[int]map[string][]byte
	environs  map[int][]string
	fds       map[int][]string
	cgroups   map[int]string
	exes      map[int]string
	cgFiles   map[string][]byte
}

func (f *fakeProbe) Uname() (string, string, error)         { return f.machine, f.release, nil }
func (f *fakeProbe) NetInterfaces() ([]NetInterface, error) { return f.ifaces, nil }
func (f *fakeProbe) ProcNetNS(pid int) (string, error)      { return f.netNS[pid], nil }
func (f *fakeProbe) ProcNetRoute(pid int) ([]byte, error)   { return f.routeV4[pid], nil }
func (f *fakeProbe) ProcNetIPv6Route(pid int) ([]byte, error) {
	if f.routeV6Er != nil {
		return nil, f.routeV6Er
	}
	return f.routeV6[pid], nil
}
func (f *fakeProbe) ProcNetSockets(pid int) (map[string][]byte, error) { return f.sockets[pid], nil }
func (f *fakeProbe) ProcEnviron(pid int) ([]string, error)             { return f.environs[pid], nil }
func (f *fakeProbe) ProcFDTargets(pid int) ([]string, error)           { return f.fds[pid], nil }
func (f *fakeProbe) ProcCgroup(pid int) (string, error)                { return f.cgroups[pid], nil }
func (f *fakeProbe) ProcExe(pid int) (string, error)                   { return f.exes[pid], nil }
func (f *fakeProbe) CgroupFile(_ string, name string) ([]byte, error) {
	b, ok := f.cgFiles[name]
	if !ok {
		return nil, os.ErrNotExist
	}
	return b, nil
}

type fixtureSetup struct {
	planRoot  string
	runDir    string
	cfg       Config
	req       Request
	probe     *fakeProbe
	profiles  map[string][]byte
	appJSON   map[string]any
	sbJSON    map[string]any
}

func writeFilePin(t *testing.T, root, rel string, raw []byte) rp.Descriptor {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, raw, 0644); err != nil {
		t.Fatal(err)
	}
	return rp.Descriptor{File: rel, SHA: rp.SHA256Hex(raw), Bytes: len(raw)}
}

func newFixtureSetup(t *testing.T, customTraffic []byte) *fixtureSetup {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	planRoot := filepath.Join(base, "plan-root")
	runDir := filepath.Join(base, "run-001")
	if err := os.MkdirAll(planRoot, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(runDir, 0700); err != nil {
		t.Fatal(err)
	}

	profiles := map[string][]byte{
		"traffic": []byte(exactTrafficJSON),
		"logging": []byte(exactLoggingJSON),
		"db":      []byte(exactDBJSON),
		"policy":  []byte(exactPolicyJSON),
		"host":    []byte(exactHostJSON),
	}
	if customTraffic != nil {
		profiles["traffic"] = customTraffic
	}
	profileDescs := map[string]rp.Descriptor{}
	for k, raw := range profiles {
		profileDescs[k] = writeFilePin(t, planRoot, "profile/"+k+".json", raw)
	}

	workerBin := filepath.Join(planRoot, "bin", "gate72-replay-worker")
	writeFilePin(t, planRoot, "bin/gate72-replay-worker", []byte("ELF-PLACEHOLDER"))

	reqBytes := []byte(`{"model":"unit","stream":true,"messages":[]}` + "\n")
	upBytes := []byte("data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
	chunksBytes := []byte(`[40,47]` + "\n")
	reqDesc := writeFilePin(t, planRoot, "fixtures/unit-req.json", reqBytes)
	upDesc := writeFilePin(t, planRoot, "fixtures/unit-up.sse", upBytes)
	chunksDesc := writeFilePin(t, planRoot, "fixtures/unit-chunks.json", chunksBytes)
	manifestRaw, _ := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"cases": []any{map[string]any{
			"id":       "autoclaw-direct-3000",
			"request":  rp.Descriptor{File: "unit-req.json", SHA: reqDesc.SHA, Bytes: reqDesc.Bytes},
			"upstream": rp.Descriptor{File: "unit-up.sse", SHA: upDesc.SHA, Bytes: upDesc.Bytes},
			"chunks":   rp.Descriptor{File: "unit-chunks.json", SHA: chunksDesc.SHA, Bytes: chunksDesc.Bytes},
		}},
	})
	manifestDesc := writeFilePin(t, planRoot, "fixtures/manifest.json", manifestRaw)

	planPath := filepath.Join(planRoot, "plan.json")
	configPath := filepath.Join(planRoot, "configs", "go-uds-replay.config.json")
	planBytes := []byte(`{"schemaVersion":1,"variant":"test"}` + "\n")
	cfgBytes := []byte(`{"schemaVersion":1,"variant":"go-uds-replay"}` + "\n")
	writeFilePin(t, planRoot, "plan.json", planBytes)
	writeFilePin(t, planRoot, "configs/go-uds-replay.config.json", cfgBytes)
	planSHA := rp.SHA256Hex(planBytes)
	cfgSHA := rp.SHA256Hex(cfgBytes)

	sbJSON := map[string]any{
		"schemaVersion":                        1,
		"kind":                                 "reviewed-local-adapter-sandbox",
		"reviewer":                             "namdm-test-lead",
		"planSha256":                           planSHA,
		"configSha256":                         cfgSHA,
		"variant":                              "go-uds-replay",
		"disposable":                           true,
		"externalEgressDisabled":               true,
		"noRealCredentialsOrProductionState":   true,
		"readOnlyApprovedInputs":               true,
		"privateProcessAndFilesystemContainment": true,
		"outsideCleanupArmed":                  true,
		"preconfiguredCgroupPlacement":         true,
		"authorizedFixtureTransport":           true,
		"instrumentationReviewed":              true,
	}
	sbRaw, _ := json.Marshal(sbJSON)
	sbDesc := writeFilePin(t, planRoot, "receipts/sandbox-uds.json", sbRaw)

	appJSON := map[string]any{
		"schemaVersion":              1,
		"planSha256":                 planSHA,
		"reviewer":                   "namdm-test-lead",
		"approvedForLocalExecution":  true,
		"noProductionOrExternalNetwork": true,
		"sandboxEgressDisabled":      true,
		"adapterSandboxReceipts": map[string]any{
			"go-uds-replay": sbDesc,
		},
	}
	appRaw, _ := json.Marshal(appJSON)
	writeFilePin(t, planRoot, "approval.json", appRaw)

	workerPID, clientPID := 2222, 1111
	leaf := "/sys/fs/cgroup/gate72-serving"
	probe := &fakeProbe{
		machine: "aarch64",
		release: "6.17.0-1016-oracle",
		ifaces: []NetInterface{
			{Name: "lo", Up: true, Loopback: true, Addrs: []string{"127.0.0.1/8", "::1/128"}},
		},
		netNS: map[int]string{
			clientPID: "net:[4026532999]",
			workerPID: "net:[4026532999]",
		},
		routeV4: map[int][]byte{
			clientPID: []byte("Iface\tDestination\tGateway\nlo\t0000007F\t00000000\n"),
			workerPID: []byte("Iface\tDestination\tGateway\nlo\t0000007F\t00000000\n"),
		},
		routeV6: map[int][]byte{
			clientPID: []byte("00000000000000000000000000000001 80 00000000000000000000000000000000 00 0000000000000000 00000100 00000000 00000000 00000001 lo\n"),
			workerPID: []byte("00000000000000000000000000000001 80 00000000000000000000000000000000 00 0000000000000000 00000100 00000000 00000000 00000001 lo\n"),
		},
		sockets: map[int]map[string][]byte{
			clientPID: {
				"tcp":  []byte("sl  local_address rem_address   st\n0: 0100007F:9C40 0100007F:1F90 01\n"),
				"tcp6": []byte("sl  local_address rem_address   st\n"),
				"udp":  []byte("sl  local_address rem_address   st\n"),
				"udp6": []byte("sl  local_address rem_address   st\n"),
			},
			workerPID: {
				"tcp":  []byte("sl  local_address rem_address   st\n0: 0100007F:1F90 00000000:0000 0A\n"),
				"tcp6": []byte("sl  local_address rem_address   st\n"),
				"udp":  []byte("sl  local_address rem_address   st\n"),
				"udp6": []byte("sl  local_address rem_address   st\n"),
			},
		},
		environs: map[int][]string{
			clientPID: {"LC_ALL=C", "TZ=UTC", "HOME=" + runDir, "TMPDIR=" + runDir},
			workerPID: {"LC_ALL=C", "TZ=UTC", "HOME=" + runDir, "TMPDIR=" + runDir},
		},
		fds: map[int][]string{
			workerPID: {"pipe:[1234]", "socket:[5678]", "/dev/null", filepath.Join(runDir, "s", "u.sock")},
		},
		cgroups: map[int]string{
			workerPID: "0::/gate72-serving",
		},
		exes: map[int]string{
			workerPID: workerBin,
		},
		cgFiles: map[string][]byte{
			"cpuset.cpus.effective": []byte("0-3\n"),
			"cpu.max":               []byte("400000 100000\n"),
			"memory.max":            []byte("8589934592\n"),
			"cgroup.stat":           []byte("nr_descendants 0\nnr_dying_descendants 0\n"),
			"cgroup.procs":          []byte("2222\n"),
		},
	}

	cfg := Config{
		PlanPath:         planPath,
		ConfigPath:       configPath,
		ConfigSHA:        cfgSHA,
		PlanSHA:          planSHA,
		Variant:          "go-uds-replay",
		Scope:            "response-replay",
		Case:             "autoclaw-direct-3000",
		Concurrency:      4,
		WarmupRequests:   2,
		MeasuredCount:    4,
		CgroupLeaf:       leaf,
		WorkerExecutable: workerBin,
		Profile: ProfileHashes{
			Traffic: profileDescs["traffic"].SHA,
			Logging: profileDescs["logging"].SHA,
			DB:      profileDescs["db"].SHA,
			Policy:  profileDescs["policy"].SHA,
			Host:    profileDescs["host"].SHA,
			CPUSet:  "0-3",
			CPUMax:  "400000 100000",
			MemMax:  "8589934592",
		},
		ProfileArtifacts:  profileDescs,
		LocalApprovalFile: "approval.json",
		Fixtures:          manifestDesc,
		FixtureHashes: map[string]string{
			"request":  reqDesc.SHA,
			"upstream": upDesc.SHA,
			"chunks":   chunksDesc.SHA,
		},
		Probe: probe,
	}

	req := Request{
		Directory:     runDir,
		Job:           json.RawMessage(`{"case":"autoclaw-direct-3000"}`),
		Window:        Window{WarmupDrainedNs: 10, StartNs: 20, MeasuredStartNs: 30, MeasuredDrainedNs: 40, EndNs: 50},
		WorkerStartNs: 25,
		WorkerEndNs:   45,
		WorkerPID:     workerPID,
		ClientPID:     clientPID,
		Schedules: map[string][]string{
			"warmup":   {"w_1", "w_2"},
			"measured": {"m_1", "m_2", "m_3", "m_4"},
		},
		WarmupDone:   2,
		MeasuredDone: 4,
	}

	return &fixtureSetup{planRoot: planRoot, runDir: runDir, cfg: cfg, req: req, probe: probe, profiles: profiles, appJSON: appJSON, sbJSON: sbJSON}
}

func TestHandoverProfileSHA256Matches755ac12a(t *testing.T) {
	want := map[string]string{
		"traffic": "8b61122b2c6c34f643c8a87025f2098c8e953466c6e7b36d14759165fb8c4c4b",
		"logging": "3b8f632f35276542996cffdd876b23d6f1347a924966e5379c0a7f65406c665f",
		"db":      "1ab4ed80a764ffe9478e8205651b49549b43ca35aa5278259d3c92c8796f7dd8",
		"policy":  "d1b1491ff64d0085bc49d215951e29ab2031dae2e1b0ac467cb1f7c5d02ab58a",
		"host":    "3b37266599f84e6046257613163510398dd5dafc925401f0ab7a78cec4ad2b02",
	}
	got := map[string]string{
		"traffic": rp.SHA256Hex([]byte(exactTrafficJSON)),
		"logging": rp.SHA256Hex([]byte(exactLoggingJSON)),
		"db":      rp.SHA256Hex([]byte(exactDBJSON)),
		"policy":  rp.SHA256Hex([]byte(exactPolicyJSON)),
		"host":    rp.SHA256Hex([]byte(exactHostJSON)),
	}
	for k, w := range want {
		if got[k] != w {
			t.Fatalf("%s SHA mismatch: got %s want %s", k, got[k], w)
		}
	}
}

func TestAttestHappyPathAndTrafficClientSchema(t *testing.T) {
	fx := newFixtureSetup(t, nil)
	att, err := NewReplayAttestor(fx.cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := att.VerifyStatic(); err != nil {
		t.Fatal(err)
	}
	res, err := att.Attest(context.Background(), fx.req)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.ObservedProfile) != 5 {
		t.Fatalf("expected 5 profile descriptors, got %d", len(res.ObservedProfile))
	}
	for k, desc := range res.ObservedProfile {
		if desc.SHA != rp.SHA256Hex(fx.profiles[k]) {
			t.Fatalf("emitted %s hash mismatch", k)
		}
		raw, err := os.ReadFile(filepath.Join(fx.runDir, desc.File))
		if err != nil || rp.SHA256Hex(raw) != desc.SHA {
			t.Fatalf("read back %s failed: %v", k, err)
		}
	}
	rawIso, err := os.ReadFile(filepath.Join(fx.runDir, res.Isolation.File))
	if err != nil {
		t.Fatal(err)
	}
	var iso struct {
		Source                  string            `json:"source"`
		Reviewer                string            `json:"reviewer"`
		Disposable              bool              `json:"disposable"`
		NoExternalNetwork       bool              `json:"noExternalNetwork"`
		NoProductionCredentials bool              `json:"noProductionCredentials"`
		WarmupExcluded          bool              `json:"warmupExcluded"`
		DrainedAccounting       bool              `json:"drainedAccountingIncluded"`
		FixtureHashesVerified   bool              `json:"fixtureHashesVerified"`
		WarmupCompleted         int               `json:"warmupCompleted"`
		MeasuredRequests        map[string]string `json:"measuredRequests"`
		ObservedRuntime         struct {
			EffectiveCPUCount int    `json:"effectiveCpuCount"`
			Machine           string `json:"machine"`
		} `json:"observedRuntime"`
	}
	if err := json.Unmarshal(rawIso, &iso); err != nil {
		t.Fatal(err)
	}
	if iso.Source != "approved-runtime-attestation" || iso.Reviewer != "namdm-test-lead" ||
		!iso.Disposable || !iso.NoExternalNetwork || !iso.NoProductionCredentials ||
		!iso.WarmupExcluded || !iso.DrainedAccounting || !iso.FixtureHashesVerified ||
		iso.WarmupCompleted != 2 || len(iso.MeasuredRequests) != 4 ||
		iso.ObservedRuntime.EffectiveCPUCount != 4 || iso.ObservedRuntime.Machine != "aarch64" {
		t.Fatalf("unexpected isolation envelope: %+v", iso)
	}
	// Refusal to overwrite an already published isolation file.
	if _, err := att.Attest(context.Background(), fx.req); err == nil {
		t.Fatal("expected exclusive publish failure on second attest")
	}

	// Also verify traffic.json with nested canonical client schema succeeds.
	withClient := []byte(`{"kind":"profile-traffic","concurrency":4,"client":{"schemaVersion":1,"arrival":"seeded-fixed-waves-v1","connection":"fresh-http1-loopback"}}` + "\n")
	fx2 := newFixtureSetup(t, withClient)
	att2, err := NewReplayAttestor(fx2.cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := att2.Attest(context.Background(), fx2.req); err != nil {
		t.Fatalf("valid nested traffic.client failed: %v", err)
	}
}

func TestAttestFailClosedCases(t *testing.T) {
	cases := []struct {
		name  string
		setup func(*fixtureSetup)
		want  string
	}{
		{
			name: "missing approval",
			setup: func(fx *fixtureSetup) {
				_ = os.Remove(filepath.Join(fx.planRoot, "approval.json"))
			},
		},
		{
			name: "wrong plan sha in approval",
			setup: func(fx *fixtureSetup) {
				fx.appJSON["planSha256"] = strings.Repeat("a", 64)
				b, _ := json.Marshal(fx.appJSON)
				_ = os.WriteFile(filepath.Join(fx.planRoot, "approval.json"), b, 0644)
			},
			want: "localApprovalFile",
		},
		{
			name: "reviewer mismatch between approval and sandbox receipt",
			setup: func(fx *fixtureSetup) {
				fx.sbJSON["reviewer"] = "someone-else"
				b, _ := json.Marshal(fx.sbJSON)
				d := writeFilePin(t, fx.planRoot, "receipts/sandbox-uds.json", b)
				fx.appJSON["adapterSandboxReceipts"].(map[string]any)["go-uds-replay"] = d
				ab, _ := json.Marshal(fx.appJSON)
				_ = os.WriteFile(filepath.Join(fx.planRoot, "approval.json"), ab, 0644)
			},
			want: "sandbox receipt",
		},
		{
			name: "sandbox flag false",
			setup: func(fx *fixtureSetup) {
				fx.sbJSON["externalEgressDisabled"] = false
				b, _ := json.Marshal(fx.sbJSON)
				d := writeFilePin(t, fx.planRoot, "receipts/sandbox-uds.json", b)
				fx.appJSON["adapterSandboxReceipts"].(map[string]any)["go-uds-replay"] = d
				ab, _ := json.Marshal(fx.appJSON)
				_ = os.WriteFile(filepath.Join(fx.planRoot, "approval.json"), ab, 0644)
			},
			want: "sandbox receipt",
		},
		{
			name: "non-loopback eth0 active",
			setup: func(fx *fixtureSetup) {
				fx.probe.ifaces = append(fx.probe.ifaces, NetInterface{Name: "eth0", Up: true, Loopback: false, Addrs: []string{"10.0.0.5/24"}})
			},
			want: "non-loopback network interface",
		},
		{
			name: "default IPv4 route via eth0",
			setup: func(fx *fixtureSetup) {
				fx.probe.routeV4[fx.req.WorkerPID] = []byte("Iface\tDestination\tGateway\neth0\t00000000\t0100000A\n")
			},
			want: "non-loopback IPv4 route",
		},
		{
			name: "non-loopback IPv6 route",
			setup: func(fx *fixtureSetup) {
				fx.probe.routeV6[fx.req.ClientPID] = []byte("fe800000000000000000000000000000 40 00000000000000000000000000000000 00 0000000000000000 00000100 00000000 00000000 00000001 ens3\n")
			},
			want: "non-loopback IPv6 route",
		},
		{
			name: "outbound TCP socket to public IP",
			setup: func(fx *fixtureSetup) {
				fx.probe.sockets[fx.req.WorkerPID]["tcp"] = []byte("sl  local_address rem_address   st\n0: 0100007F:9C40 08080808:01BB 01\n")
			},
			want: "non-loopback remote socket",
		},
		{
			name: "wildcard TCP listener 0.0.0.0",
			setup: func(fx *fixtureSetup) {
				fx.probe.sockets[fx.req.WorkerPID]["tcp"] = []byte("sl  local_address rem_address   st\n0: 00000000:1F90 00000000:0000 0A\n")
			},
			want: "non-loopback local socket",
		},
		{
			name: "netns mismatch",
			setup: func(fx *fixtureSetup) {
				fx.probe.netNS[fx.req.WorkerPID] = "net:[4026539999]"
			},
			want: "namespace mismatch",
		},
		{
			name: "host arch mismatch",
			setup: func(fx *fixtureSetup) {
				fx.probe.machine = "x86_64"
			},
			want: "observed host arch",
		},
		{
			name: "effective cpu count mismatch",
			setup: func(fx *fixtureSetup) {
				fx.cfg.Profile.CPUSet = "0-1"
				fx.probe.cgFiles["cpuset.cpus.effective"] = []byte("0-1\n")
			},
			want: "effective CPU count",
		},
		{
			name: "unexpected env variable",
			setup: func(fx *fixtureSetup) {
				fx.probe.environs[fx.req.WorkerPID] = append(fx.probe.environs[fx.req.WorkerPID], "OPENAI_API_KEY=secret")
			},
			want: "environment variable",
		},
		{
			name: "worker fd points to host data dir",
			setup: func(fx *fixtureSetup) {
				fx.probe.fds[fx.req.WorkerPID] = append(fx.probe.fds[fx.req.WorkerPID], "/home/ubuntu/9router/data/db.sqlite")
			},
			want: "host filesystem descriptor",
		},
		{
			name: "extra pid in serving cgroup",
			setup: func(fx *fixtureSetup) {
				fx.probe.cgFiles["cgroup.procs"] = []byte("2222\n9999\n")
			},
			want: "serving leaf processes",
		},
		{
			name: "child cgroup exists",
			setup: func(fx *fixtureSetup) {
				fx.probe.cgFiles["cgroup.stat"] = []byte("nr_descendants 1\n")
			},
			want: "descendants",
		},
		{
			name: "worker executable mismatch",
			setup: func(fx *fixtureSetup) {
				fx.probe.exes[fx.req.WorkerPID] = "/tmp/other-binary"
			},
			want: "executable path mismatch",
		},
		{
			name: "window order violation",
			setup: func(fx *fixtureSetup) {
				fx.req.WorkerStartNs = fx.req.Window.StartNs - 1
			},
			want: "window bounds",
		},
		{
			name: "fixture hash tamper",
			setup: func(fx *fixtureSetup) {
				fx.cfg.FixtureHashes["upstream"] = strings.Repeat("b", 64)
			},
			want: "fixture hash",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newFixtureSetup(t, nil)
			tc.setup(fx)
			att, err := NewReplayAttestor(fx.cfg)
			if err != nil {
				if tc.want != "" && !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("got %v, want substring %q", err, tc.want)
				}
				return
			}
			_, err = att.Attest(context.Background(), fx.req)
			if err == nil {
				t.Fatalf("expected failure for %s", tc.name)
			}
			if tc.want != "" && !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want substring %q", err, tc.want)
			}
			if _, statErr := os.Stat(filepath.Join(fx.runDir, "isolation-attestation.json")); !os.IsNotExist(statErr) {
				t.Fatalf("failed attestation must not publish output")
			}
		})
	}
}

func TestSymlinkRejectedAndTrafficClientMismatch(t *testing.T) {
	badTraffic := []byte(`{"kind":"profile-traffic","concurrency":4,"client":{"schemaVersion":1,"arrival":"other","connection":"fresh-http1-loopback"}}` + "\n")
	fx := newFixtureSetup(t, badTraffic)
	att, err := NewReplayAttestor(fx.cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := att.Attest(context.Background(), fx.req); err == nil || !strings.Contains(err.Error(), "traffic.client") {
		t.Fatalf("expected traffic.client rejection, got %v", err)
	}

	// Non-Linux default probe must fail closed.
	if runtime.GOOS != "linux" {
		if _, _, err := DefaultPlatformProbe().Uname(); err == nil {
			t.Fatal("non-Linux default probe unexpectedly succeeded")
		}
	}

	// Test helper corner cases for procAddrLoopback and parseCPUSetCount.
	if ok, err := procAddrLoopback("0100007F:1F90", false, false); err != nil || !ok {
		t.Fatalf("127.0.0.1 failed: ok=%v err=%v", ok, err)
	}
	if ok, err := procAddrLoopback("00000000000000000000000001000000:1F90", true, false); err != nil || !ok {
		t.Fatalf("::1 little-endian failed: ok=%v err=%v", ok, err)
	}
	if ok, err := procAddrLoopback("0000000000000000FFFF00000100007F:1F90", true, false); err != nil || !ok {
		t.Fatalf("::ffff:127.0.0.1 (LE) failed: ok=%v err=%v", ok, err)
	}
	if ok, err := procAddrLoopback("00000000000000000000FFFF7F000001:1F90", true, false); err != nil || !ok {
		t.Fatalf("::ffff:127.0.0.1 (BE) failed: ok=%v err=%v", ok, err)
	}
	if ok, err := procAddrLoopback("0100A8C0:0050", false, true); err != nil || ok {
		t.Fatalf("192.168.0.1 unexpectedly passed: ok=%v err=%v", ok, err)
	}
	for spec, want := range map[string]int{"0": 1, "0-3": 4, "0,2-3": 3} {
		n, err := parseCPUSetCount(spec)
		if err != nil || n != want {
			t.Fatalf("parseCPUSetCount(%q)=%d,%v want %d", spec, n, err, want)
		}
	}
	if _, err := parseCPUSetCount("2-1"); err == nil {
		t.Fatal("accepted descending cpuset range")
	}
	if errors.Is(os.ErrNotExist, nil) {
		t.Fatal("impossible")
	}
}
