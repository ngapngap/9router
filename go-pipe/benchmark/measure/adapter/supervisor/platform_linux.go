package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func controlOwner(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	// main.py request and job files use the sandbox umask; no group/other write.
	// Their enclosing evidence and control directories must both be mode 0700.
	return ok && int(stat.Uid) == os.Geteuid() && info.Mode().Perm()&0022 == 0
}

func kernelRead(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	b, err := readBounded(f, 65536)
	return strings.TrimSpace(string(b)), err
}

func checkCgroup(path string) error {
	const root = "/sys/fs/cgroup"
	const cgroupV2Magic = 0x63677270
	if !strings.HasPrefix(path, root+"/") || filepath.Clean(path) != path {
		return errors.New("expected canonical serving leaf below cgroup root")
	}
	got, err := filepath.EvalSymlinks(path)
	if err != nil || got != path {
		return errors.New("prearranged serving leaf absent or non-canonical")
	}
	for current := path; ; current = filepath.Dir(current) {
		info, err := os.Stat(current)
		if err != nil || !info.IsDir() {
			return errors.New("invalid cgroup directory")
		}
		var fs syscall.Statfs_t
		if err := syscall.Statfs(current, &fs); err != nil || fs.Type != cgroupV2Magic {
			return errors.New("expected unified cgroup v2")
		}
		if current == root {
			break
		}
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, ent := range entries {
		if ent.IsDir() || ent.Type()&os.ModeSymlink != 0 {
			return errors.New("serving cgroup must be a leaf")
		}
	}
	// Read membership from both perspectives. Never create, move, or attach a PID.
	own, err := kernelRead("/proc/self/cgroup")
	if err != nil || !strings.HasPrefix(own, "0::/") || strings.Contains(own, "\n") {
		return errors.New("unexpected supervisor cgroup membership")
	}
	if strings.TrimPrefix(own, "0::") == strings.TrimPrefix(path, root) {
		return errors.New("supervisor must be outside serving leaf")
	}
	procs, err := kernelRead(filepath.Join(path, "cgroup.procs"))
	if err != nil || procs != "" {
		return errors.New("serving leaf must initially be empty")
	}
	events, err := kernelRead(filepath.Join(path, "cgroup.events"))
	if err != nil || !strings.Contains("\n"+events+"\n", "\npopulated 0\n") {
		return errors.New("serving leaf population could not be verified")
	}
	cpu, err := kernelRead(filepath.Join(path, "cpu.stat"))
	if err != nil {
		return err
	}
	for _, line := range strings.Split(cpu, "\n") {
		key, value, ok := strings.Cut(line, " ")
		if ok && key == "usage_usec" {
			if _, err := strconv.ParseUint(value, 10, 64); err == nil {
				return nil
			}
		}
	}
	return errors.New("serving leaf has no readable cpu usage")
}
