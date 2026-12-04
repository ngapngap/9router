// Package attest provides fail-closed static receipt and live Linux isolation
// attestation for Gate #72 response-replay jobs.
package attest

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

var (
	hex64    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	nameSeg  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	reqIDRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,119}$`)
	profileK = []string{"traffic", "logging", "db", "policy", "host"}
)

// Window holds monotonic nanosecond anchors around warmup, measured traffic, and drain.
type Window struct {
	StartNs           int64 `json:"startNs"`
	EndNs             int64 `json:"endNs"`
	WarmupDrainedNs   int64 `json:"warmupDrainedNs"`
	MeasuredStartNs   int64 `json:"measuredStartNs"`
	MeasuredDrainedNs int64 `json:"measuredDrainedNs"`
}

// ProfileHashes binds the expected profile artifact SHA-256 digests and cgroup controls.
type ProfileHashes struct {
	Traffic string `json:"trafficSha256"`
	Logging string `json:"loggingSha256"`
	DB      string `json:"dbSha256"`
	Policy  string `json:"policySha256"`
	Host    string `json:"hostSha256"`
	CPUSet  string `json:"cpuset"`
	CPUMax  string `json:"cpuMax"`
	MemMax  string `json:"memoryMax"`
}

// NetInterface describes an interface observed inside the active network namespace.
type NetInterface struct {
	Name     string   `json:"name"`
	Up       bool     `json:"up"`
	Loopback bool     `json:"loopback"`
	Addrs    []string `json:"addrs"`
}

// PlatformProbe reads host, cgroup, network namespace, and procfs runtime state.
type PlatformProbe interface {
	Uname() (machine, release string, err error)
	NetInterfaces() ([]NetInterface, error)
	ProcNetNS(pid int) (string, error)
	ProcNetRoute(pid int) ([]byte, error)
	ProcNetIPv6Route(pid int) ([]byte, error)
	ProcNetSockets(pid int) (map[string][]byte, error)
	ProcEnviron(pid int) ([]string, error)
	ProcFDTargets(pid int) ([]string, error)
	ProcCgroup(pid int) (string, error)
	ProcExe(pid int) (string, error)
	CgroupFile(leaf, name string) ([]byte, error)
}

// Config binds all static plan, config, fixture, and cgroup expectations for a job.
type Config struct {
	PlanPath          string
	ConfigPath        string
	ConfigSHA         string
	PlanSHA           string
	Variant           string
	Scope             string
	Case              string
	Concurrency       int
	WarmupRequests    int
	MeasuredCount     int
	CgroupLeaf        string
	WorkerExecutable  string
	Profile           ProfileHashes
	ProfileArtifacts  map[string]rp.Descriptor
	LocalApprovalFile string
	Fixtures          rp.Descriptor
	FixtureHashes     map[string]string
	Probe             PlatformProbe
}

// Request passes job-specific runtime anchors and process identities at collect time.
type Request struct {
	Directory     string
	Job           json.RawMessage
	Window        Window
	WorkerStartNs int64
	WorkerEndNs   int64
	WorkerPID     int
	ClientPID     int
	Schedules     map[string][]string
	WarmupDone    int
	MeasuredDone  int
}

// Result contains the run-local descriptors emitted into the job evidence directory.
type Result struct {
	ObservedProfile map[string]rp.Descriptor `json:"observedProfile"`
	Isolation       rp.Descriptor            `json:"isolation"`
}

// ReplayAttestor verifies static reviewer approvals/receipts and live Linux isolation
// before exclusively publishing observed profile snapshots and the isolation receipt.
type ReplayAttestor struct {
	cfg   Config
	probe PlatformProbe
}

// NewReplayAttestor validates static configuration inputs and returns a ReplayAttestor.
func NewReplayAttestor(cfg Config) (*ReplayAttestor, error) {
	if cfg.Variant != "go-pure-replay" && cfg.Variant != "go-uds-replay" {
		return nil, errors.New("unsupported replay variant for attestor")
	}
	if cfg.Scope != "response-replay" || cfg.Case == "" || cfg.Concurrency < 1 || cfg.WarmupRequests < 1 || cfg.MeasuredCount < 1 {
		return nil, errors.New("invalid replay job scope or counts")
	}
	if !filepath.IsAbs(cfg.PlanPath) || !filepath.IsAbs(cfg.ConfigPath) || !filepath.IsAbs(cfg.WorkerExecutable) || cfg.LocalApprovalFile == "" {
		return nil, errors.New("attestor requires canonical paths and local approval reference")
	}
	if !hex64.MatchString(cfg.PlanSHA) || !hex64.MatchString(cfg.ConfigSHA) {
		return nil, errors.New("attestor requires pinned plan and config SHA-256")
	}
	if cfg.Profile.CPUSet == "" || cfg.Profile.CPUMax == "" || cfg.Profile.MemMax == "" {
		return nil, errors.New("missing planned cgroup controls")
	}
	if len(cfg.ProfileArtifacts) != len(profileK) {
		return nil, errors.New("incomplete profileArtifacts map")
	}
	for _, k := range profileK {
		if _, ok := cfg.ProfileArtifacts[k]; !ok {
			return nil, errors.New("missing profileArtifact entry: " + k)
		}
	}
	for _, k := range []string{"request", "upstream", "chunks"} {
		if !hex64.MatchString(cfg.FixtureHashes[k]) {
			return nil, errors.New("missing fixture hash pin: " + k)
		}
	}
	probe := cfg.Probe
	if probe == nil {
		probe = DefaultPlatformProbe()
	}
	return &ReplayAttestor{cfg: cfg, probe: probe}, nil
}

type localApproval struct {
	SchemaVersion               int                      `json:"schemaVersion"`
	PlanSHA256                  string                   `json:"planSha256"`
	Reviewer                    string                   `json:"reviewer"`
	ApprovedForLocalExecution   bool                     `json:"approvedForLocalExecution"`
	NoProductionOrExternalNet   bool                     `json:"noProductionOrExternalNetwork"`
	SandboxEgressDisabled       bool                     `json:"sandboxEgressDisabled"`
	AdapterSandboxReceipts      map[string]rp.Descriptor `json:"adapterSandboxReceipts"`
}

type sandboxReceipt struct {
	SchemaVersion int    `json:"schemaVersion"`
	Kind          string `json:"kind"`
	Reviewer      string `json:"reviewer"`
	PlanSHA256    string `json:"planSha256"`
	ConfigSHA256  string `json:"configSha256"`
	Variant       string `json:"variant"`

	Disposable                         bool `json:"disposable"`
	ExternalEgressDisabled             bool `json:"externalEgressDisabled"`
	NoRealCredentialsOrProductionState bool `json:"noRealCredentialsOrProductionState"`
	ReadOnlyApprovedInputs             bool `json:"readOnlyApprovedInputs"`
	PrivateProcessAndFilesystemContain bool `json:"privateProcessAndFilesystemContainment"`
	OutsideCleanupArmed                bool `json:"outsideCleanupArmed"`
	PreconfiguredCgroupPlacement       bool `json:"preconfiguredCgroupPlacement"`
	AuthorizedFixtureTransport         bool `json:"authorizedFixtureTransport"`
	InstrumentationReviewed            bool `json:"instrumentationReviewed"`
}

type staticState struct {
	planRoot    string
	reviewer    string
	approvalSHA string
	sandboxSHA  string
	profiles    map[string][]byte
	profileObjs map[string]map[string]any
}

// VerifyStatic validates localApprovalFile, adapterSandboxReceipts, profileArtifacts, and fixture pins.
func (a *ReplayAttestor) VerifyStatic() error {
	_, err := a.loadStatic()
	return err
}

func (a *ReplayAttestor) loadStatic() (*staticState, error) {
	planRoot, err := filepath.EvalSymlinks(filepath.Dir(a.cfg.PlanPath))
	if err != nil {
		return nil, err
	}
	if err := verifyFileDigest(a.cfg.PlanPath, planRoot, a.cfg.PlanSHA, 0, rp.MaxControlFrame); err != nil {
		return nil, errors.New("plan binding mismatch: " + err.Error())
	}
	if err := verifyFileDigest(a.cfg.ConfigPath, planRoot, a.cfg.ConfigSHA, 0, rp.MaxControlFrame); err != nil {
		return nil, errors.New("config binding mismatch: " + err.Error())
	}

	approvalPath, err := resolveRelative(planRoot, a.cfg.LocalApprovalFile)
	if err != nil {
		return nil, errors.New("unsafe localApprovalFile path")
	}
	approvalRaw, err := readRegularNoSymlink(approvalPath, planRoot, rp.MaxControlFrame)
	if err != nil {
		return nil, err
	}
	var app localApproval
	if err := rp.DecodeStrictJSON(approvalRaw, &app, rp.MaxControlFrame); err != nil {
		return nil, errors.New("invalid localApprovalFile JSON")
	}
	reviewer := strings.TrimSpace(app.Reviewer)
	if app.SchemaVersion != 1 || app.PlanSHA256 != a.cfg.PlanSHA || reviewer == "" || len(app.Reviewer) > 256 ||
		!app.ApprovedForLocalExecution || !app.NoProductionOrExternalNet || !app.SandboxEgressDisabled {
		return nil, errors.New("localApprovalFile rejected or unbound")
	}
	sandboxDesc, ok := app.AdapterSandboxReceipts[a.cfg.Variant]
	if !ok {
		return nil, errors.New("missing adapterSandboxReceipts for variant")
	}
	sandboxRaw, err := readDescriptor(planRoot, sandboxDesc, rp.MaxControlFrame)
	if err != nil {
		return nil, errors.New("invalid adapter sandbox receipt descriptor: " + err.Error())
	}
	var sb sandboxReceipt
	if err := rp.DecodeStrictJSON(sandboxRaw, &sb, rp.MaxControlFrame); err != nil {
		return nil, errors.New("invalid adapter sandbox receipt JSON")
	}
	if sb.SchemaVersion != 1 || sb.Kind != "reviewed-local-adapter-sandbox" ||
		sb.PlanSHA256 != a.cfg.PlanSHA || sb.ConfigSHA256 != a.cfg.ConfigSHA || sb.Variant != a.cfg.Variant ||
		sb.Reviewer != app.Reviewer ||
		!sb.Disposable || !sb.ExternalEgressDisabled || !sb.NoRealCredentialsOrProductionState ||
		!sb.ReadOnlyApprovedInputs || !sb.PrivateProcessAndFilesystemContain || !sb.OutsideCleanupArmed ||
		!sb.PreconfiguredCgroupPlacement || !sb.AuthorizedFixtureTransport || !sb.InstrumentationReviewed {
		return nil, errors.New("adapter sandbox receipt rejected or mismatched")
	}

	expectedProfile := a.expectedProfileMap()
	profiles := make(map[string][]byte, len(profileK))
	profileObjs := make(map[string]map[string]any, len(profileK))
	for _, k := range profileK {
		desc := a.cfg.ProfileArtifacts[k]
		if !hex64.MatchString(expectedProfile[k]) || desc.SHA != expectedProfile[k] {
			return nil, errors.New("profile hash pin mismatch: " + k)
		}
		raw, err := readDescriptor(planRoot, desc, rp.MaxControlFrame)
		if err != nil {
			return nil, errors.New("profile artifact unreadable: " + k)
		}
		var obj map[string]any
		if err := rp.DecodeStrictJSON(raw, &obj, rp.MaxControlFrame); err != nil || obj == nil {
			return nil, errors.New("profile artifact must be a JSON object: " + k)
		}
		profiles[k] = raw
		profileObjs[k] = obj
	}

	if err := verifyFixtureHashes(planRoot, a.cfg.Fixtures, a.cfg.Case, a.cfg.FixtureHashes); err != nil {
		return nil, err
	}

	return &staticState{
		planRoot:    planRoot,
		reviewer:    app.Reviewer,
		approvalSHA: rp.SHA256Hex(approvalRaw),
		sandboxSHA:  rp.SHA256Hex(sandboxRaw),
		profiles:    profiles,
		profileObjs: profileObjs,
	}, nil
}

func (a *ReplayAttestor) expectedProfileMap() map[string]string {
	return map[string]string{
		"traffic": a.cfg.Profile.Traffic,
		"logging": a.cfg.Profile.Logging,
		"db":      a.cfg.Profile.DB,
		"policy":  a.cfg.Profile.Policy,
		"host":    a.cfg.Profile.Host,
	}
}

// Attest re-verifies static approvals, inspects live isolation/host/cgroup state,
// matches observed runtime state against the five profile schemas, and atomically emits
// run-local observed profile files plus the approved-runtime-attestation envelope.
func (a *ReplayAttestor) Attest(ctx context.Context, req Request) (Result, error) {
	if ctx != nil && ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if req.WorkerPID < 2 || req.ClientPID < 2 || req.WorkerPID == req.ClientPID {
		return Result{}, errors.New("invalid worker or client PID")
	}
	if !filepath.IsAbs(req.Directory) {
		return Result{}, errors.New("attestation directory must be absolute")
	}
	dirCanon, err := filepath.EvalSymlinks(req.Directory)
	if err != nil || dirCanon != req.Directory {
		return Result{}, errors.New("noncanonical attestation directory")
	}
	static, err := a.loadStatic()
	if err != nil {
		return Result{}, err
	}
	if withinRoot(static.planRoot, dirCanon) || withinRoot(dirCanon, static.planRoot) {
		return Result{}, errors.New("plan root and run directory must be disjoint")
	}

	w := req.Window
	if !(0 < w.WarmupDrainedNs && w.WarmupDrainedNs <= w.StartNs && w.StartNs <= req.WorkerStartNs &&
		req.WorkerStartNs <= w.MeasuredStartNs && w.MeasuredStartNs < w.MeasuredDrainedNs &&
		w.MeasuredDrainedNs <= req.WorkerEndNs && req.WorkerEndNs <= w.EndNs) {
		return Result{}, errors.New("monotonic measurement window bounds violated")
	}
	measuredIDs, err := validateSchedules(req.Schedules, a.cfg.Case, a.cfg.WarmupRequests, a.cfg.MeasuredCount, req.WarmupDone, req.MeasuredDone)
	if err != nil {
		return Result{}, err
	}

	obs, err := a.inspectLive(static, dirCanon, req.WorkerPID, req.ClientPID)
	if err != nil {
		return Result{}, err
	}
	if err := validateObservedProfiles(static.profileObjs, a.cfg.Concurrency, obs); err != nil {
		return Result{}, err
	}

	observedDescs := make(map[string]rp.Descriptor, len(profileK))
	for _, k := range profileK {
		desc, err := publishExclusive(dirCanon, "observed-profile-"+k+".json", static.profiles[k])
		if err != nil {
			return Result{}, err
		}
		observedDescs[k] = desc
	}

	doc := struct {
		Window
		SchemaVersion              int               `json:"schemaVersion"`
		Job                        json.RawMessage   `json:"job"`
		Source                     string            `json:"source"`
		Reviewer                   string            `json:"reviewer"`
		MeasuredRequests           map[string]string `json:"measuredRequests"`
		WarmupCompleted            int               `json:"warmupCompleted"`
		Disposable                 bool              `json:"disposable"`
		NoExternalNetwork          bool              `json:"noExternalNetwork"`
		NoProductionCredentials    bool              `json:"noProductionCredentials"`
		WarmupExcluded             bool              `json:"warmupExcluded"`
		DrainedAccountingIncluded  bool              `json:"drainedAccountingIncluded"`
		FixtureHashesVerified      bool              `json:"fixtureHashesVerified"`
		ApprovalReceiptSHA256      string            `json:"approvalReceiptSha256"`
		SandboxReceiptSHA256       string            `json:"sandboxReceiptSha256"`
		UnexercisedServerProfiles  []string          `json:"unexercisedServerProfiles"`
		ObservedRuntime            *runtimeSnapshot  `json:"observedRuntime"`
	}{
		Window:                    w,
		SchemaVersion:             1,
		Job:                       req.Job,
		Source:                    "approved-runtime-attestation",
		Reviewer:                  static.reviewer,
		MeasuredRequests:          measuredIDs,
		WarmupCompleted:           req.WarmupDone,
		Disposable:                true,
		NoExternalNetwork:         true,
		NoProductionCredentials:   true,
		WarmupExcluded:            true,
		DrainedAccountingIncluded: true,
		FixtureHashesVerified:     true,
		ApprovalReceiptSHA256:     static.approvalSHA,
		SandboxReceiptSHA256:      static.sandboxSHA,
		UnexercisedServerProfiles: []string{"logging", "db", "policy"},
		ObservedRuntime:           obs,
	}
	rawIsolation, err := json.Marshal(doc)
	if err != nil {
		return Result{}, err
	}
	rawIsolation = append(rawIsolation, '\n')
	if len(rawIsolation) > rp.MaxArtifact {
		return Result{}, errors.New("isolation attestation exceeds budget")
	}
	isoDesc, err := publishExclusive(dirCanon, "isolation-attestation.json", rawIsolation)
	if err != nil {
		return Result{}, err
	}
	return Result{ObservedProfile: observedDescs, Isolation: isoDesc}, nil
}

type runtimeSnapshot struct {
	Machine           string   `json:"machine"`
	Release           string   `json:"release"`
	EffectiveCPUSet   string   `json:"effectiveCpuset"`
	EffectiveCPUCount int      `json:"effectiveCpuCount"`
	CPUMax            string   `json:"cpuMax"`
	MemoryMax         string   `json:"memoryMax"`
	CgroupLeaf        string   `json:"cgroupLeaf"`
	WorkerCgroup      string   `json:"workerCgroup"`
	WorkerExecutable  string   `json:"workerExecutable"`
	NetNamespace      string   `json:"netNamespace"`
	UpInterfaces      []string `json:"upInterfaces"`
	WorkerPID         int      `json:"workerPid"`
	ClientPID         int      `json:"clientPid"`
}

func (a *ReplayAttestor) inspectLive(static *staticState, runDir string, workerPID, clientPID int) (*runtimeSnapshot, error) {
	machine, release, err := a.probe.Uname()
	if err != nil || strings.TrimSpace(machine) == "" || strings.TrimSpace(release) == "" {
		return nil, errors.New("failed to query host uname")
	}

	cpusetRaw, err := a.probe.CgroupFile(a.cfg.CgroupLeaf, "cpuset.cpus.effective")
	if err != nil {
		return nil, errors.New("failed to read cgroup cpuset.cpus.effective")
	}
	cpuset := strings.TrimSpace(string(cpusetRaw))
	cpuCount, err := parseCPUSetCount(cpuset)
	if err != nil || cpuset != a.cfg.Profile.CPUSet {
		return nil, errors.New("effective cpuset differs from planned profile")
	}

	cpuMaxRaw, err := a.probe.CgroupFile(a.cfg.CgroupLeaf, "cpu.max")
	if err != nil || strings.TrimSpace(string(cpuMaxRaw)) != a.cfg.Profile.CPUMax {
		return nil, errors.New("effective cpu.max differs from planned profile")
	}

	memMaxRaw, err := a.probe.CgroupFile(a.cfg.CgroupLeaf, "memory.max")
	if err != nil || strings.TrimSpace(string(memMaxRaw)) != a.cfg.Profile.MemMax {
		return nil, errors.New("effective memory.max differs from planned profile")
	}

	statRaw, err := a.probe.CgroupFile(a.cfg.CgroupLeaf, "cgroup.stat")
	if err != nil || !hasLine(string(statRaw), "nr_descendants 0") {
		return nil, errors.New("cgroup leaf has descendants or unreadable cgroup.stat")
	}

	procsRaw, err := a.probe.CgroupFile(a.cfg.CgroupLeaf, "cgroup.procs")
	if err != nil {
		return nil, errors.New("failed to read cgroup.procs")
	}
	procs := strings.Fields(string(procsRaw))
	if len(procs) != 1 || procs[0] != strconv.Itoa(workerPID) {
		return nil, errors.New("serving leaf processes do not match worker PID")
	}

	expectedGroup := "0::" + strings.TrimPrefix(a.cfg.CgroupLeaf, "/sys/fs/cgroup")
	workerCg, err := a.probe.ProcCgroup(workerPID)
	if err != nil || strings.TrimSpace(workerCg) != expectedGroup {
		return nil, errors.New("worker process cgroup membership mismatch")
	}

	workerExe, err := a.probe.ProcExe(workerPID)
	if err != nil || workerExe != a.cfg.WorkerExecutable {
		return nil, errors.New("worker executable path mismatch")
	}

	clientNS, err := a.probe.ProcNetNS(clientPID)
	if err != nil || strings.TrimSpace(clientNS) == "" {
		return nil, errors.New("failed to inspect client network namespace")
	}
	workerNS, err := a.probe.ProcNetNS(workerPID)
	if err != nil || workerNS != clientNS {
		return nil, errors.New("worker and client network namespace mismatch")
	}

	ifaces, err := a.probe.NetInterfaces()
	if err != nil {
		return nil, errors.New("failed to list network interfaces")
	}
	upIfaces := make([]string, 0, len(ifaces))
	for _, iface := range ifaces {
		if !iface.Loopback && (iface.Up || len(iface.Addrs) > 0) {
			return nil, errors.New("non-loopback network interface active or configured: " + iface.Name)
		}
		if iface.Up {
			upIfaces = append(upIfaces, iface.Name)
		}
	}
	slices.Sort(upIfaces)

	for _, pid := range []int{clientPID, workerPID} {
		if err := checkRoutes(a.probe, pid); err != nil {
			return nil, err
		}
		if err := checkSockets(a.probe, pid); err != nil {
			return nil, err
		}
		if err := checkEnviron(a.probe, pid, runDir); err != nil {
			return nil, err
		}
	}

	if err := checkWorkerFDs(a.probe, workerPID, runDir, static.planRoot); err != nil {
		return nil, err
	}

	return &runtimeSnapshot{
		Machine:           machine,
		Release:           release,
		EffectiveCPUSet:   cpuset,
		EffectiveCPUCount: cpuCount,
		CPUMax:            strings.TrimSpace(string(cpuMaxRaw)),
		MemoryMax:         strings.TrimSpace(string(memMaxRaw)),
		CgroupLeaf:        a.cfg.CgroupLeaf,
		WorkerCgroup:      expectedGroup,
		WorkerExecutable:  workerExe,
		NetNamespace:      clientNS,
		UpInterfaces:      upIfaces,
		WorkerPID:         workerPID,
		ClientPID:         clientPID,
	}, nil
}

func validateObservedProfiles(objs map[string]map[string]any, concurrency int, obs *runtimeSnapshot) error {
	host := objs["host"]
	if v, ok := host["arch"]; ok {
		s, ok := v.(string)
		if !ok || s != obs.Machine {
			return errors.New("observed host arch differs from profile")
		}
	}
	if v, ok := host["kernel"]; ok {
		s, ok := v.(string)
		if !ok || s != obs.Release {
			return errors.New("observed host kernel differs from profile")
		}
	}
	if v, ok := host["cpus"]; ok {
		n, ok := jsonInt(v)
		if !ok || n != int64(obs.EffectiveCPUCount) {
			return errors.New("observed effective CPU count differs from profile")
		}
	}
	if v, ok := host["isolated"]; ok {
		b, ok := v.(bool)
		if !ok || !b {
			return errors.New("host profile requires isolated=true")
		}
	}

	traffic := objs["traffic"]
	if v, ok := traffic["concurrency"]; ok {
		n, ok := jsonInt(v)
		if !ok || n != int64(concurrency) {
			return errors.New("observed concurrency differs from traffic profile")
		}
	}
	if v, ok := traffic["client"]; ok {
		c, ok := v.(map[string]any)
		if !ok {
			return errors.New("invalid client object in traffic profile")
		}
		sv, ok1 := jsonInt(c["schemaVersion"])
		arr, ok2 := c["arrival"].(string)
		conn, ok3 := c["connection"].(string)
		if !ok1 || sv != 1 || !ok2 || arr != "seeded-fixed-waves-v1" || !ok3 || conn != "fresh-http1-loopback" {
			return errors.New("traffic.client profile contract mismatch")
		}
	}

	if v, ok := objs["logging"]["disposable"]; ok {
		if b, ok := v.(bool); !ok || !b {
			return errors.New("logging profile requires disposable=true")
		}
	}
	if v, ok := objs["db"]["disposableDataDir"]; ok {
		if b, ok := v.(bool); !ok || !b {
			return errors.New("db profile requires disposableDataDir=true")
		}
	}
	return nil
}

func validateSchedules(schedules map[string][]string, caseID string, wantWarm, wantMeasured, warmDone, measuredDone int) (map[string]string, error) {
	if len(schedules) != 2 {
		return nil, errors.New("expected warmup and measured schedules")
	}
	warm := schedules["warmup"]
	meas := schedules["measured"]
	if len(warm) != wantWarm || warmDone != wantWarm || len(meas) != wantMeasured || measuredDone != wantMeasured {
		return nil, errors.New("incomplete warmup or measured execution")
	}
	seen := make(map[string]bool, len(warm)+len(meas))
	for _, id := range warm {
		if !reqIDRe.MatchString(id) || seen[id] {
			return nil, errors.New("invalid or duplicate warmup request ID")
		}
		seen[id] = true
	}
	out := make(map[string]string, len(meas))
	for _, id := range meas {
		if !reqIDRe.MatchString(id) || seen[id] {
			return nil, errors.New("invalid or duplicate measured request ID")
		}
		seen[id] = true
		out[id] = caseID
	}
	return out, nil
}

func checkRoutes(probe PlatformProbe, pid int) error {
	raw, err := probe.ProcNetRoute(pid)
	if err != nil {
		return errors.New("failed to inspect /proc/pid/net/route")
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) < 1 || strings.TrimSpace(lines[0]) == "" {
		return errors.New("malformed /proc/pid/net/route header")
	}
	for _, line := range lines[1:] {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if fields[0] != "lo" {
			return errors.New("non-loopback IPv4 route detected: " + fields[0])
		}
	}

	raw6, err := probe.ProcNetIPv6Route(pid)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return errors.New("failed to inspect /proc/pid/net/ipv6_route")
	}
	for _, line := range strings.Split(strings.TrimSpace(string(raw6)), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if len(fields) < 10 || fields[9] != "lo" {
			return errors.New("non-loopback IPv6 route detected")
		}
	}
	return nil
}

func checkSockets(probe PlatformProbe, pid int) error {
	tables, err := probe.ProcNetSockets(pid)
	if err != nil {
		return errors.New("failed to inspect proc net sockets")
	}
	for kind, raw := range tables {
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if len(lines) < 1 || strings.TrimSpace(lines[0]) == "" {
			return errors.New("malformed socket table: " + kind)
		}
		isV6 := strings.HasSuffix(kind, "6")
		for _, line := range lines[1:] {
			fields := strings.Fields(line)
			if len(fields) < 4 {
				continue
			}
			localOK, err := procAddrLoopback(fields[1], isV6, false)
			if err != nil || !localOK {
				return errors.New("non-loopback local socket address in " + kind)
			}
			remOK, err := procAddrLoopback(fields[2], isV6, true)
			if err != nil || !remOK {
				return errors.New("non-loopback remote socket address in " + kind)
			}
		}
	}
	return nil
}

// procAddrLoopback parses Linux /proc/net/{tcp,udp}[6] addr:port hex tuples.
// When allowZero is true, all-zero address + port 0 (remote of listening/unconnected socket) is permitted.
func procAddrLoopback(addrPort string, isV6, allowZero bool) (bool, error) {
	hexIP, hexPort, ok := strings.Cut(addrPort, ":")
	if !ok || len(hexPort) != 4 {
		return false, errors.New("malformed proc socket tuple")
	}
	portVal, err := strconv.ParseUint(hexPort, 16, 16)
	if err != nil {
		return false, err
	}
	raw, err := hex.DecodeString(hexIP)
	if err != nil {
		return false, err
	}
	if !isV6 {
		if len(raw) != 4 {
			return false, errors.New("invalid IPv4 hex length")
		}
		// /proc/net/{tcp,udp} prints each 32-bit IPv4 word in host byte order.
		// On both little-endian ARM64/AMD64 and big-endian, net.IP(bytes) varies by endianness,
		// so parse as native uint32 or accept both canonical loopback encodings carefully:
		// on Linux little-endian (arm64/amd64), 127.0.0.1 is 0100007F (raw[3]==0x7f, raw[0]==0x01).
		// Check little-endian uint32 top byte (127.x.x.x) and all-zero 0.0.0.0:0000.
		if raw[0] == 0 && raw[1] == 0 && raw[2] == 0 && raw[3] == 0 {
			return allowZero && portVal == 0, nil
		}
		return raw[3] == 127, nil
	}
	if len(raw) != 16 {
		return false, errors.New("invalid IPv6 hex length")
	}
	var allZero bool = true
	for _, b := range raw {
		if b != 0 {
			allZero = false
			break
		}
	}
	if allZero {
		return allowZero && portVal == 0, nil
	}
	// Linux prints 4 32-bit words in host endianness. On little-endian, ::1 has word3=0x01000000 -> bytes [0..15] ending in 00,00,00,01 or word3=[0,0,0,1] i.e. raw[12]==1.
	// Also handle ::ffff:127.x.x.x mapped IPv4 in case Go opens dual-stack loopback.
	v6Loopback := true
	for i := 0; i < 12; i++ {
		if raw[i] != 0 {
			v6Loopback = false
			break
		}
	}
	if v6Loopback {
		return (raw[12] == 1 && raw[13] == 0 && raw[14] == 0 && raw[15] == 0) ||
			(raw[12] == 0 && raw[13] == 0 && raw[14] == 0 && raw[15] == 1), nil
	}
	// ::ffff:127.x.x.x on little-endian: word2=ffff0000 (00 00 ff ff), word3=127.x.x.x little-endian (xx xx xx 7f).
	v4Mapped := true
	for i := 0; i < 10; i++ {
		if raw[i] != 0 {
			v4Mapped = false
			break
		}
	}
	if v4Mapped && raw[10] == 0xff && raw[11] == 0xff {
		return raw[12] == 127, nil
	}
	if raw[0] == 0 && raw[1] == 0 && raw[2] == 0 && raw[3] == 0 &&
		raw[4] == 0 && raw[5] == 0 && raw[6] == 0 && raw[7] == 0 &&
		raw[8] == 0xff && raw[9] == 0xff && raw[10] == 0 && raw[11] == 0 {
		return raw[15] == 127, nil
	}
	return false, nil
}

func checkEnviron(probe PlatformProbe, pid int, runDir string) error {
	env, err := probe.ProcEnviron(pid)
	if err != nil {
		return errors.New("failed to inspect process environment")
	}
	allowed := map[string]string{
		"LC_ALL": "C",
		"TZ":     "UTC",
		"HOME":   runDir,
		"TMPDIR": runDir,
	}
	seen := map[string]bool{}
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			return errors.New("malformed environment entry")
		}
		want, allowedKey := allowed[k]
		if !allowedKey || v != want || seen[k] {
			return errors.New("unexpected or unisolated environment variable: " + k)
		}
		seen[k] = true
	}
	if len(seen) != len(allowed) {
		return errors.New("incomplete sanitized environment")
	}
	return nil
}

func checkWorkerFDs(probe PlatformProbe, workerPID int, runDir, planRoot string) error {
	targets, err := probe.ProcFDTargets(workerPID)
	if err != nil {
		return errors.New("failed to inspect worker open file descriptors")
	}
	for _, t := range targets {
		if !strings.HasPrefix(t, "/") {
			// Anonymous pipe:[...], socket:[...], anon_inode:...
			continue
		}
		if t == "/dev/null" || t == "/dev/zero" || t == "/dev/urandom" || t == "/dev/random" {
			continue
		}
		clean := filepath.Clean(t)
		if withinRoot(runDir, clean) || withinRoot(planRoot, clean) {
			continue
		}
		return errors.New("worker holds unexpected host filesystem descriptor")
	}
	return nil
}

func parseCPUSetCount(spec string) (int, error) {
	if spec == "" {
		return 0, errors.New("empty cpuset")
	}
	total := 0
	prevEnd := -2
	for _, part := range strings.Split(spec, ",") {
		loStr, hiStr, hasDash := strings.Cut(part, "-")
		lo, err := strconv.Atoi(loStr)
		if err != nil || lo < 0 {
			return 0, errors.New("invalid cpuset start")
		}
		hi := lo
		if hasDash {
			hi, err = strconv.Atoi(hiStr)
			if err != nil || hi < lo {
				return 0, errors.New("invalid cpuset range")
			}
		}
		if lo <= prevEnd+1 {
			return 0, errors.New("overlapping or noncanonical cpuset")
		}
		total += hi - lo + 1
		prevEnd = hi
	}
	if total < 1 {
		return 0, errors.New("empty cpuset count")
	}
	return total, nil
}

func jsonInt(v any) (int64, bool) {
	switch n := v.(type) {
	case json.Number:
		val, err := strconv.ParseInt(n.String(), 10, 64)
		return val, err == nil
	case int64:
		return n, true
	case int:
		return int64(n), true
	default:
		return 0, false
	}
}

func hasLine(text, want string) bool {
	for _, line := range strings.Split(text, "\n") {
		if strings.TrimSpace(line) == want {
			return true
		}
	}
	return false
}

func withinRoot(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func resolveRelative(root, relPath string) (string, error) {
	parts := strings.Split(relPath, "/")
	if len(parts) == 0 || len(parts) > 12 {
		return "", errors.New("invalid relative descriptor path")
	}
	for _, part := range parts {
		if !nameSeg.MatchString(part) || strings.HasSuffix(part, ".") {
			return "", errors.New("unsafe relative path component")
		}
	}
	return filepath.Join(append([]string{root}, parts...)...), nil
}

func readRegularNoSymlink(path, root string, limit int64) ([]byte, error) {
	cur := root
	rel, err := filepath.Rel(root, path)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, errors.New("path escapes approved root")
	}
	for _, seg := range strings.Split(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, seg)
		info, err := os.Lstat(cur)
		if err != nil {
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("symlink is not permitted in approved inputs")
		}
	}
	canon, err := filepath.EvalSymlinks(path)
	if err != nil || canon != path {
		return nil, errors.New("noncanonical file path")
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > limit {
		return nil, errors.New("expected bounded regular file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !os.SameFile(info, actual) || actual.Size() != info.Size() {
		return nil, errors.New("file changed while reading")
	}
	b, err := rp.ReadBounded(f, limit)
	if err != nil || int64(len(b)) != info.Size() {
		return nil, errors.New("file read size mismatch")
	}
	return b, nil
}

func readDescriptor(root string, d rp.Descriptor, limit int64) ([]byte, error) {
	if !hex64.MatchString(d.SHA) {
		return nil, errors.New("invalid descriptor SHA-256")
	}
	path, err := resolveRelative(root, d.File)
	if err != nil {
		return nil, err
	}
	b, err := readRegularNoSymlink(path, root, limit)
	if err != nil {
		return nil, err
	}
	if rp.SHA256Hex(b) != d.SHA || (d.Bytes != 0 && d.Bytes != len(b)) {
		return nil, errors.New("descriptor pin mismatch")
	}
	return b, nil
}

func verifyFileDigest(path, root, wantSHA string, wantBytes int, limit int64) error {
	b, err := readRegularNoSymlink(path, root, limit)
	if err != nil {
		return err
	}
	if rp.SHA256Hex(b) != wantSHA || (wantBytes != 0 && len(b) != wantBytes) {
		return errors.New("SHA-256 mismatch")
	}
	return nil
}

func verifyFixtureHashes(planRoot string, fixturesDesc rp.Descriptor, caseID string, expected map[string]string) error {
	manifestPath, err := resolveRelative(planRoot, fixturesDesc.File)
	if err != nil {
		return errors.New("invalid fixtures manifest path")
	}
	mRaw, err := readDescriptor(planRoot, fixturesDesc, rp.MaxControlFrame)
	if err != nil {
		return errors.New("fixtures manifest pin mismatch")
	}
	var manifest struct {
		SchemaVersion int `json:"schemaVersion"`
		Cases         []struct {
			ID       string        `json:"id"`
			Request  rp.Descriptor `json:"request"`
			Upstream rp.Descriptor `json:"upstream"`
			Chunks   rp.Descriptor `json:"chunks"`
		} `json:"cases"`
	}
	if err := rp.DecodeStrictJSON(mRaw, &manifest, rp.MaxControlFrame); err != nil || manifest.SchemaVersion != 1 {
		return errors.New("invalid fixtures manifest")
	}
	manifestDir := filepath.Dir(manifestPath)
	found := false
	for _, c := range manifest.Cases {
		if c.ID != caseID {
			continue
		}
		found = true
		descs := map[string]rp.Descriptor{
			"request":  c.Request,
			"upstream": c.Upstream,
			"chunks":   c.Chunks,
		}
		for k, desc := range descs {
			if desc.SHA != expected[k] || desc.Bytes <= 0 {
				return errors.New("fixture hash differs from manifest: " + k)
			}
			limit := int64(rp.MaxControlFrame)
			if k == "upstream" {
				limit = rp.MaxArtifact - 1
			}
			if _, err := readDescriptor(manifestDir, desc, limit); err != nil {
				return errors.New("fixture file verification failed: " + k)
			}
		}
		break
	}
	if !found {
		return errors.New("fixture case missing from manifest")
	}
	return nil
}

func publishExclusive(dir, file string, raw []byte) (rp.Descriptor, error) {
	if len(raw) == 0 || len(raw) > rp.MaxArtifact {
		return rp.Descriptor{}, errors.New("invalid publish payload size")
	}
	f, err := os.CreateTemp(dir, ".publish-")
	if err != nil {
		return rp.Descriptor{}, err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0600); err != nil {
		_ = f.Close()
		return rp.Descriptor{}, err
	}
	_, wErr := f.Write(raw)
	cErr := f.Close()
	if err := errors.Join(wErr, cErr); err != nil {
		return rp.Descriptor{}, err
	}
	dest := filepath.Join(dir, file)
	if err := os.Link(tmp, dest); err != nil {
		return rp.Descriptor{}, err
	}
	if _, err := bytes.NewReader(raw).Read(make([]byte, 1)); err != nil {
		return rp.Descriptor{}, err
	}
	return rp.Descriptor{File: file, SHA: rp.SHA256Hex(raw), Bytes: len(raw)}, nil
}
