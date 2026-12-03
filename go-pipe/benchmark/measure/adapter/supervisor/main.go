package main

import (
	"context"
	"crypto/sha256"
	"debug/buildinfo"
	"debug/elf"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const supervisorTimeout = 30 * time.Minute // The gate imposes its own shorter job timeout.

var errNoBackend = errors.New("approved serving and instrumentation backend not implemented")

// There is no dynamic command, process attachment, or receipt-driven bypass.
// Future reviewed serving integration must replace this compiled backend.
type unavailable struct{}

func (unavailable) Setup(context.Context, setup) (ready, error) { return ready{}, errNoBackend }
func (unavailable) Drain(context.Context, string) error         { return errNoBackend }
func (unavailable) Begin(context.Context, int64) error          { return errNoBackend }
func (unavailable) End(context.Context, int64) error            { return errNoBackend }
func (unavailable) Collect(context.Context, window) (observations, error) {
	return observations{}, errNoBackend
}
func (unavailable) Shutdown(context.Context) error { return errNoBackend }
func (unavailable) Close(context.Context) error    { return nil }

type paths struct{ config, plan, job, evidence, control string }

func parseArgs(args []string) (paths, error) {
	var p paths
	flags := map[string]*string{"--config": &p.config, "--plan": &p.plan, "--job": &p.job, "--evidence": &p.evidence, "--control": &p.control}
	if len(args) != 2*len(flags) {
		return p, errors.New("expected five exact path arguments")
	}
	for i := 0; i < len(args); i += 2 {
		dst, ok := flags[args[i]]
		if !ok || *dst != "" || !filepath.IsAbs(args[i+1]) || filepath.Clean(args[i+1]) != args[i+1] {
			return p, errors.New("invalid absolute path arguments")
		}
		*dst = args[i+1]
	}
	if p.job != filepath.Join(p.evidence, "job.json") || p.control != filepath.Join(p.evidence, "supervisor-control") {
		return p, errors.New("invalid evidence paths")
	}
	return p, nil
}

func readInput(path string) ([]byte, error) {
	if got, err := filepath.EvalSymlinks(path); err != nil || got != path {
		return nil, errors.New("non-canonical input file")
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("input file is not regular")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return readBounded(f, maxMessage)
}

func within(parent, path string) bool {
	relative, err := filepath.Rel(parent, path)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

func preflight(p paths) ([]byte, error) {
	cwd, err := os.Getwd()
	if err != nil || cwd != p.evidence {
		return nil, errors.New("wrong supervisor working directory")
	}
	for _, path := range []string{p.evidence, p.control} {
		got, err := filepath.EvalSymlinks(path)
		if err != nil || got != path {
			return nil, errors.New("non-canonical evidence directory")
		}
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 || !controlOwner(info) {
			return nil, errors.New("evidence directory is not private")
		}
	}
	root := filepath.Dir(p.plan)
	if within(root, p.evidence) || within(p.evidence, root) || !within(root, p.config) || p.plan == p.config {
		return nil, errors.New("plans and runtime config must be separate from evidence")
	}
	plan, err := readInput(p.plan)
	if err != nil {
		return nil, err
	}
	config, err := readInput(p.config)
	if err != nil {
		return nil, err
	}
	job, err := readControl(p.job)
	if err != nil {
		return nil, err
	}
	var j struct {
		Version int    `json:"schemaVersion"`
		PlanSHA string `json:"planSha256"`
		Variant string `json:"variant"`
		Ref     string `json:"ref"`
		Scope   string `json:"scope"`
	}
	clean, err := canonical(job)
	if err != nil {
		return nil, err
	}
	if json.Unmarshal(clean, &j) != nil || j.Version != 1 || j.Ref == "" || j.Scope != "full-request" || j.PlanSHA != fmt.Sprintf("%x", sha256.Sum256(plan)) {
		return nil, errors.New("job does not bind exact plan")
	}
	if j.Variant != "slim" && j.Variant != "gdoa-coalesced" && j.Variant != "go-uds" {
		return nil, errors.New("not a full-request serving variant")
	}
	var cfg struct {
		Version    int    `json:"schemaVersion"`
		Variant    string `json:"variant"`
		Ref        string `json:"ref"`
		Cgroup     string `json:"cgroup"`
		Supervisor struct {
			SHA string `json:"sha256"`
		} `json:"supervisor"`
	}
	if exact(config, &cfg, "schemaVersion", "variant", "ref", "supervisor", "workers", "cgroup", "modules") != nil || cfg.Version != 1 || cfg.Variant != j.Variant || cfg.Ref != j.Ref {
		return nil, errors.New("runtime config does not bind job")
	}
	var pl struct {
		Configs map[string]struct {
			SHA string `json:"sha256"`
		} `json:"adapterRuntimeConfigs"`
	}
	clean, err = canonical(plan)
	if err != nil {
		return nil, err
	}
	if json.Unmarshal(clean, &pl) != nil || pl.Configs[j.Variant].SHA != fmt.Sprintf("%x", sha256.Sum256(config)) {
		return nil, errors.New("runtime config hash not pinned by plan")
	}
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	inspected, err := inspect(executable)
	if err != nil || inspected.SHA != cfg.Supervisor.SHA {
		return nil, errors.New("supervisor executable hash mismatch")
	}
	if err := checkCgroup(cfg.Cgroup); err != nil {
		return nil, err
	}
	return job, nil
}

type elfFacts struct {
	Kind      string   `json:"kind"`
	SHA       string   `json:"sha256"`
	Bytes     int64    `json:"bytes"`
	Class     string   `json:"elfClass"`
	Machine   string   `json:"elfMachine"`
	Type      string   `json:"elfType"`
	GoVersion string   `json:"goVersion"`
	Settings  []string `json:"buildSettings"`
}

func inspect(path string) (elfFacts, error) {
	if !filepath.IsAbs(path) {
		return elfFacts{}, errors.New("ELF path must be absolute")
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 128<<20 {
		return elfFacts{}, errors.New("expected bounded regular ELF")
	}
	f, err := os.Open(path)
	if err != nil {
		return elfFacts{}, err
	}
	defer f.Close()
	h := sha256.New()
	size, err := io.Copy(h, io.LimitReader(f, 128<<20+1))
	if err != nil || size != info.Size() {
		return elfFacts{}, errors.New("ELF length changed")
	}
	binary, err := elf.NewFile(f)
	if err != nil {
		return elfFacts{}, err
	}
	defer binary.Close()
	if (binary.Type != elf.ET_EXEC && binary.Type != elf.ET_DYN) || binary.Entry == 0 {
		return elfFacts{}, errors.New("ELF is not an executable")
	}
	goInfo, err := buildinfo.Read(f)
	if err != nil {
		return elfFacts{}, err
	}
	facts := elfFacts{Kind: "unreviewed-supervisor-build-facts", SHA: fmt.Sprintf("%x", h.Sum(nil)), Bytes: size, Class: binary.Class.String(), Machine: binary.Machine.String(), Type: binary.Type.String(), GoVersion: goInfo.GoVersion}
	for _, s := range goInfo.Settings {
		facts.Settings = append(facts.Settings, s.Key+"="+s.Value)
	}
	return facts, nil
}

func run(args []string) error {
	if len(args) == 2 && args[0] == "--inspect-elf" {
		facts, err := inspect(args[1])
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(facts)
	}
	p, err := parseArgs(args)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, supervisorTimeout)
	defer cancel()
	job, err := preflight(p)
	if err != nil {
		return err
	}
	return serve(ctx, p.control, job, unavailable{})
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "supervisor:", err)
		os.Exit(1)
	}
}
