package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"

	pipe "nine-router/go-pipe/benchmark"
	"nine-router/go-pipe/benchmark/internal/attest"
	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

const limit = rp.ControlFrameBudget
const maxRequests = 8192

var pin = regexp.MustCompile(`^[a-f0-9]{64}$`)
var name = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)
var caseID = regexp.MustCompile(`^[a-z][a-z0-9-]{0,79}$`)
var reqID = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,119}$`)
var checkLeaf = checkCgroup

type locations struct{ config, plan, job, evidence, control string }
type job struct {
	Version       int                          `json:"schemaVersion"`
	Variant       string                       `json:"variant"`
	Scope         string                       `json:"scope"`
	Ref           string                       `json:"ref"`
	PlanSHA       string                       `json:"planSha256"`
	Case          string                       `json:"case"`
	Counts        map[string]int               `json:"counts"`
	FixtureHashes map[string]map[string]string `json:"fixtureHashes"`
	Concurrency   int                          `json:"concurrency"`
	Warmup        int                          `json:"warmupRequests"`
	Profile       struct {
		Coalesce   int    `json:"goCoalesceUs"`
		CPUMax     string `json:"cpuMax"`
		CPUSet     string `json:"cpuset"`
		MemoryMax  string `json:"memoryMax"`
		TrafficSHA string `json:"trafficSha256"`
		LoggingSHA string `json:"loggingSha256"`
		DBSHA      string `json:"dbSha256"`
		PolicySHA  string `json:"policySha256"`
		HostSHA    string `json:"hostSha256"`
	} `json:"profile"`
}
type config struct {
	Version    int           `json:"schemaVersion"`
	Variant    string        `json:"variant"`
	Ref        string        `json:"ref"`
	Cgroup     string        `json:"cgroup"`
	Supervisor rp.Descriptor `json:"supervisor"`
	Workers    map[string]struct {
		Executable rp.Descriptor `json:"executable"`
	} `json:"workers"`
}
type inputPlan struct {
	Configs           map[string]rp.Descriptor `json:"adapterRuntimeConfigs"`
	Fixtures          rp.Descriptor            `json:"fixtures"`
	ProfileArtifacts  map[string]rp.Descriptor `json:"profileArtifacts"`
	LocalApprovalFile string                   `json:"localApprovalFile"`
	Review            struct {
		Parity rp.Descriptor `json:"parity"`
	} `json:"review"`
	Timeout int `json:"timeoutSeconds"`
}
type fixture struct {
	ID          string            `json:"id"`
	Route       string            `json:"route"`
	Origin      string            `json:"origin"`
	Status      int               `json:"expectedStatus"`
	Usage       string            `json:"usageSource"`
	Tokens      int64             `json:"outputTokens"`
	ChunksCount int               `json:"upstreamChunks"`
	Comparison  json.RawMessage   `json:"comparison"`
	Tools       []string          `json:"customToolNames"`
	Names       map[string]string `json:"toolNameMap"`
	Lift        bool              `json:"liftReasoningAliases"`
	Request     rp.Descriptor     `json:"request"`
	Upstream    rp.Descriptor     `json:"upstream"`
	Chunks      rp.Descriptor     `json:"chunks"`
}

type readMode int

const (
	readAny readMode = iota
	readJob
	readControl
)

func read(path string, max int64, mode readMode) ([]byte, error) {
	canon, e := filepath.EvalSymlinks(path)
	if e != nil {
		return nil, e
	}
	if canon != path {
		return nil, errors.New("noncanonical input")
	}
	st, e := os.Lstat(path)
	if e != nil {
		return nil, e
	}
	if !st.Mode().IsRegular() || st.Size() == 0 || st.Size() > max || (mode == readJob && !jobOwner(st)) || (mode == readControl && !controlOwner(st)) {
		return nil, errors.New("unsafe input type, owner, or length")
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	actual, e := f.Stat()
	if e != nil || !os.SameFile(st, actual) || actual.Size() != st.Size() {
		return nil, errors.New("input changed")
	}
	b, e := rp.ReadBounded(f, max)
	if e != nil || int64(len(b)) != st.Size() {
		return nil, errors.New("input size changed")
	}
	return b, nil
}
func descPath(root string, d rp.Descriptor) (string, error) {
	parts := strings.Split(d.File, "/")
	if len(parts) > 12 || !pin.MatchString(d.SHA) {
		return "", errors.New("invalid input descriptor")
	}
	for _, p := range parts {
		if !name.MatchString(p) || strings.HasSuffix(p, ".") {
			return "", errors.New("nonlocal descriptor")
		}
	}
	return filepath.Join(append([]string{root}, parts...)...), nil
}
func pinned(root string, d rp.Descriptor, max int64) (string, []byte, error) {
	path, e := descPath(root, d)
	if e != nil {
		return "", nil, e
	}
	b, e := read(path, max, readAny)
	if e != nil {
		return "", nil, e
	}
	if rp.SHA256Hex(b) != d.SHA || (d.Bytes != 0 && d.Bytes != len(b)) {
		return "", nil, errors.New("input pin mismatch")
	}
	return path, b, nil
}
func within(root, path string) bool {
	rel, e := filepath.Rel(root, path)
	return e == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
func parseArgs(args []string) (locations, error) {
	var p locations
	flags := map[string]*string{"--config": &p.config, "--plan": &p.plan, "--job": &p.job, "--evidence": &p.evidence, "--control": &p.control}
	if len(args) != 10 {
		return p, errors.New("expected five canonical absolute path options")
	}
	for i := 0; i < len(args); i += 2 {
		dst, ok := flags[args[i]]
		v := args[i+1]
		if !ok || *dst != "" || !filepath.IsAbs(v) || filepath.Clean(v) != v {
			return p, errors.New("invalid path option")
		}
		*dst = v
	}
	if p.job != filepath.Join(p.evidence, "job.json") || p.control != filepath.Join(p.evidence, "supervisor-control") {
		return p, errors.New("job or control outside evidence layout")
	}
	return p, nil
}
func preflight(p locations) (job, inputPlan, config, string, string, string, []byte, error) {
	var j job
	var plan inputPlan
	var c config
	var exactJob []byte
	var planSHA, configSHA string
	e := func() error {
		wd, e := os.Getwd()
		if e != nil || wd != p.evidence {
			return errors.New("wrong evidence directory")
		}
		for _, dir := range []string{p.evidence, p.control} {
			canon, e := filepath.EvalSymlinks(dir)
			st, se := os.Lstat(dir)
			if e != nil || se != nil || canon != dir || !st.IsDir() || !dirOwner(st) {
				return errors.New("expected private evidence/control directory")
			}
		}
		root := filepath.Dir(p.plan)
		if within(root, p.evidence) || within(p.evidence, root) || !within(root, p.config) || p.config == p.plan {
			return errors.New("inputs and evidence must be separate")
		}
		raw, e := read(p.plan, limit, readAny)
		if e != nil {
			return e
		}
		planSHA = rp.SHA256Hex(raw)
		if e = rp.DecodeStrictJSON(raw, &plan, limit); e != nil {
			return e
		}
		jraw, e := read(p.job, limit, readJob)
		if e != nil {
			return e
		}
		exactJob = jraw
		if e = rp.DecodeStrictJSON(jraw, &j, limit); e != nil {
			return e
		}
		if j.Version != 1 || j.Scope != "response-replay" || (j.Variant != "go-pure-replay" && j.Variant != "go-uds-replay") || j.Ref == "" || j.PlanSHA != planSHA || !caseID.MatchString(j.Case) || len(j.Counts) != 1 || j.Counts[j.Case] < j.Concurrency || j.Counts[j.Case] > maxRequests || j.Warmup < 1 || j.Warmup > maxRequests || j.Concurrency < 1 || j.Concurrency > 256 || j.Profile.Coalesce < 1 || j.Profile.Coalesce > 3000 || j.Profile.CPUMax == "" || j.Profile.CPUSet == "" || j.Profile.MemoryMax == "" || !pin.MatchString(j.Profile.TrafficSHA) || !pin.MatchString(j.Profile.LoggingSHA) || !pin.MatchString(j.Profile.DBSHA) || !pin.MatchString(j.Profile.PolicySHA) || !pin.MatchString(j.Profile.HostSHA) || len(plan.ProfileArtifacts) != 5 || plan.LocalApprovalFile == "" || plan.Timeout < 1 || plan.Timeout > 3600 {
			return errors.New("invalid replay job or limits")
		}
		path, craw, e := pinned(root, plan.Configs[j.Variant], limit)
		if e != nil || path != p.config {
			return errors.New("configuration not pinned")
		}
		configSHA = rp.SHA256Hex(craw)
		if e = rp.ExactJSON(craw, &c, "schemaVersion", "variant", "ref", "supervisor", "workers", "cgroup", "modules"); e != nil {
			return e
		}
		if c.Version != 1 || c.Variant != j.Variant || c.Ref != j.Ref || len(c.Workers) != 1 {
			return errors.New("configuration binding mismatch")
		}
		self, e := os.Executable()
		if e != nil {
			return e
		}
		self, e = filepath.EvalSymlinks(self)
		if e != nil {
			return e
		}
		path, e = descPath(root, c.Supervisor)
		if e != nil || path != self {
			return errors.New("supervisor path mismatch")
		}
		if e = elfPin(self, c.Supervisor); e != nil {
			return e
		}
		goWorker, ok := c.Workers["go"]
		if !ok {
			return errors.New("missing Go worker")
		}
		worker := goWorker.Executable
		path, e = descPath(root, worker)
		if e != nil {
			return e
		}
		if e = elfPin(path, worker); e != nil {
			return e
		}
		return checkLeaf(c.Cgroup)
	}()
	if e != nil {
		return j, plan, c, "", "", "", nil, e
	}
	worker, _ := descPath(filepath.Dir(p.plan), c.Workers["go"].Executable)
	raw, e := read(p.job, limit, readJob)
	if e != nil {
		return j, plan, c, "", "", "", nil, e
	}
	if !bytes.Equal(exactJob, raw) {
		return j, plan, c, "", "", "", nil, errors.New("job changed")
	}
	return j, plan, c, worker, planSHA, configSHA, raw, nil
}
func elfPin(path string, d rp.Descriptor) error {
	canon, e := filepath.EvalSymlinks(path)
	if e != nil || canon != path {
		return errors.New("noncanonical ELF path")
	}
	st, e := os.Stat(path)
	if e != nil || st.Mode().Perm()&0111 == 0 {
		return errors.New("pinned file not executable")
	}
	f, e := rp.InspectELF(path, "")
	machine := map[string]string{"arm64": "EM_AARCH64", "amd64": "EM_X86_64"}[runtime.GOARCH]
	if e != nil || f.Class != "ELFCLASS64" || machine == "" || f.Machine != machine || f.SHA != d.SHA || d.Bytes != 0 && int64(d.Bytes) != f.Bytes {
		return errors.New("native ELF pin mismatch")
	}
	return nil
}
func loadFixture(root string, plan inputPlan, j job) (rp.Bootstrap, []byte, string, error) {
	var b rp.Bootstrap
	mpath, m, e := pinned(root, plan.Fixtures, limit)
	if e != nil {
		return b, nil, "", e
	}
	var manifest struct {
		Version int       `json:"schemaVersion"`
		Cases   []fixture `json:"cases"`
	}
	if e = rp.DecodeStrictJSON(m, &manifest, limit); e != nil || manifest.Version != 1 || len(manifest.Cases) > 1024 {
		return b, nil, "", errors.New("invalid fixture manifest")
	}
	var f fixture
	ids := map[string]bool{}
	for _, row := range manifest.Cases {
		if !caseID.MatchString(row.ID) || ids[row.ID] {
			return b, nil, "", errors.New("duplicate or invalid fixture ID")
		}
		ids[row.ID] = true
		if row.ID == j.Case {
			f = row
		}
	}
	if f.ID == "" || f.Status != 200 || f.Usage != "reported" || f.Tokens < 1 || f.Comparison != nil || (f.Origin != "synthetic" && f.Origin != "authorized-redacted") || (f.Route != pipe.RouteAutoClaw && f.Route != pipe.RouteResponses) {
		return b, nil, "", errors.New("replay requires an eligible reported stream")
	}
	h := j.FixtureHashes[j.Case]
	for key, d := range map[string]rp.Descriptor{"request": f.Request, "upstream": f.Upstream, "chunks": f.Chunks} {
		if h[key] != d.SHA || d.Bytes < 1 {
			return b, nil, "", errors.New("job fixture pin mismatch")
		}
	}
	dir := filepath.Dir(mpath)
	_, req, e := pinned(dir, f.Request, rp.MaxControlFrame)
	if e != nil {
		return b, nil, "", e
	}
	path, up, e := pinned(dir, f.Upstream, rp.MaxArtifact-1)
	if e != nil {
		return b, nil, "", e
	}
	_, chunks, e := pinned(dir, f.Chunks, limit)
	if e != nil {
		return b, nil, "", e
	}
	if e = rp.DecodeStrictJSON(chunks, &b.Segments, limit); e != nil || len(b.Segments) != f.ChunksCount || rp.ValidateSegments(b.Segments, len(up)) != nil {
		return b, nil, "", errors.New("invalid replay segments")
	}
	_, par, e := pinned(root, plan.Review.Parity, limit)
	if e != nil {
		return b, nil, "", e
	}
	var parity struct {
		Golden rp.Descriptor `json:"goldenReport"`
	}
	if e = rp.DecodeStrictJSON(par, &parity, limit); e != nil {
		return b, nil, "", e
	}
	_, g, e := pinned(root, parity.Golden, limit)
	if e != nil {
		return b, nil, "", e
	}
	var golden struct {
		Version  int    `json:"schemaVersion"`
		Source   string `json:"sourceRef"`
		Scope    string `json:"scope"`
		Clock    int64  `json:"captureClockMs"`
		Manifest string `json:"fixtureManifestSha256"`
	}
	if e = rp.DecodeStrictJSON(g, &golden, limit); e != nil || golden.Version != 1 || golden.Source != "15e4e8d74f571d433b42c2b8ce4c128e43235f31" || golden.Scope != "in-memory post-P1 Node stream oracle; not quota, DB, policy, HTTP, or timed benchmark evidence" || golden.Clock != 1796200000000 || golden.Manifest != plan.Fixtures.SHA {
		return b, nil, "", errors.New("golden source binding mismatch")
	}
	if e = rp.RequestOptions(req, &b.Opts); e != nil {
		return b, nil, "", e
	}
	if len(f.Tools) > 0 {
		b.Opts.CustomTools = f.Tools
	}
	b.Opts.Route, b.Opts.ToolNames, b.Opts.LiftAliases, b.Opts.Created, b.Opts.Coalesce = f.Route, f.Names, f.Lift, time.UnixMilli(golden.Clock), time.Duration(j.Profile.Coalesce)*time.Microsecond
	b.Mode = "pure"
	if j.Variant == "go-uds-replay" {
		b.Mode = "uds"
	}
	b.Concurrency, b.UpstreamBytes, b.UpstreamSHA = j.Concurrency, len(up), f.Upstream.SHA
	return b, up, path, nil
}
func run(args []string) error {
	if len(args) == 2 && args[0] == "--inspect-elf" {
		f, e := rp.InspectELF(args[1], "unreviewed-replay-supervisor-build-facts")
		if e != nil {
			return e
		}
		return json.NewEncoder(os.Stdout).Encode(f)
	}
	p, e := parseArgs(args)
	if e != nil {
		return e
	}
	j, plan, c, program, planSHA, configSHA, raw, e := preflight(p)
	if e != nil {
		return e
	}
	att, e := attest.NewReplayAttestor(attest.Config{
		PlanPath:         p.plan,
		ConfigPath:       p.config,
		ConfigSHA:        configSHA,
		PlanSHA:          planSHA,
		Variant:          j.Variant,
		Scope:            j.Scope,
		Case:             j.Case,
		Concurrency:      j.Concurrency,
		WarmupRequests:   j.Warmup,
		MeasuredCount:    j.Counts[j.Case],
		CgroupLeaf:       c.Cgroup,
		WorkerExecutable: program,
		Profile: attest.ProfileHashes{
			Traffic: j.Profile.TrafficSHA,
			Logging: j.Profile.LoggingSHA,
			DB:      j.Profile.DBSHA,
			Policy:  j.Profile.PolicySHA,
			Host:    j.Profile.HostSHA,
			CPUSet:  j.Profile.CPUSet,
			CPUMax:  j.Profile.CPUMax,
			MemMax:  j.Profile.MemoryMax,
		},
		ProfileArtifacts:  plan.ProfileArtifacts,
		LocalApprovalFile: plan.LocalApprovalFile,
		Fixtures:          plan.Fixtures,
		FixtureHashes:     j.FixtureHashes[j.Case],
		Probe:             attest.DefaultPlatformProbe(),
	})
	if e != nil {
		return e
	}
	if e = att.VerifyStatic(); e != nil {
		return e
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, time.Duration(plan.Timeout)*time.Second)
	defer cancel()
	b, up, path, e := loadFixture(filepath.Dir(p.plan), plan, j)
	if e != nil {
		return e
	}
	s := newSession(ctx, p.evidence, j, raw, b, up, path, att)
	defer s.close()
	return control(ctx, p.control, s, func() (*worker, error) { return spawnWorker(ctx, program, c.Cgroup, p.evidence) })
}
func main() {
	if e := run(os.Args[1:]); e != nil {
		fmt.Fprintln(os.Stderr, "replay supervisor:", e)
		os.Exit(1)
	}
}
