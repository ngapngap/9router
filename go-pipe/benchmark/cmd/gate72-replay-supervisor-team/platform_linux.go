//go:build linux

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	rp "nine-router/go-pipe/benchmark/internal/replayproto"
)

func owner(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid()
}
func dirOwner(info os.FileInfo) bool     { return owner(info) && info.Mode().Perm() == 0700 }
func controlOwner(info os.FileInfo) bool { return owner(info) && info.Mode().Perm()&0077 == 0 }

// Gate creates job.json inside the verified private directory using its own umask.
func jobOwner(info os.FileInfo) bool { return owner(info) && info.Mode().Perm()&0002 == 0 }
func kernelRead(path string) (string, error) {
	f, e := os.Open(path)
	if e != nil {
		return "", e
	}
	defer f.Close()
	raw, e := rp.ReadBounded(f, 65536)
	return strings.TrimSpace(string(raw)), e
}
func checkCgroup(path string) error {
	const root = "/sys/fs/cgroup"
	if !strings.HasPrefix(path, root+"/") || filepath.Clean(path) != path {
		return errors.New("expected canonical cgroup leaf")
	}
	canon, e := filepath.EvalSymlinks(path)
	if e != nil || canon != path {
		return errors.New("cgroup path is absent or noncanonical")
	}
	for current := path; ; current = filepath.Dir(current) {
		s, e := os.Stat(current)
		if e != nil || !s.IsDir() {
			return errors.New("invalid cgroup directory")
		}
		var fs syscall.Statfs_t
		if e = syscall.Statfs(current, &fs); e != nil || fs.Type != 0x63677270 {
			return errors.New("cgroup v2 required")
		}
		if current == root {
			break
		}
	}
	rows, e := os.ReadDir(path)
	if e != nil {
		return e
	}
	for _, r := range rows {
		if r.IsDir() || r.Type()&os.ModeSymlink != 0 {
			return errors.New("cgroup has descendants")
		}
	}
	own, e := kernelRead("/proc/self/cgroup")
	if e != nil || !strings.HasPrefix(own, "0::/") || strings.Contains(own, "\n") {
		return errors.New("invalid supervisor membership")
	}
	group := strings.TrimPrefix(path, root)
	own = strings.TrimPrefix(own, "0::")
	if own == group || strings.HasPrefix(own, group+"/") {
		return errors.New("supervisor inside serving leaf")
	}
	procs, e := kernelRead(filepath.Join(path, "cgroup.procs"))
	if e != nil || procs != "" {
		return errors.New("serving leaf not empty")
	}
	events, e := kernelRead(filepath.Join(path, "cgroup.events"))
	if e != nil || !strings.Contains("\n"+events+"\n", "\npopulated 0\n") {
		return errors.New("serving leaf population unknown")
	}
	cpu, e := kernelRead(filepath.Join(path, "cpu.stat"))
	if e != nil {
		return e
	}
	keys := map[string]bool{}
	for _, line := range strings.Split(cpu, "\n") {
		key, v, ok := strings.Cut(line, " ")
		if _, e := strconv.ParseUint(v, 10, 64); !ok || e != nil || keys[key] {
			return errors.New("malformed cgroup CPU counters")
		}
		keys[key] = true
	}
	if !keys["usage_usec"] || !keys["user_usec"] || !keys["system_usec"] {
		return errors.New("missing required CPU counters")
	}
	return nil
}
func spawnWorker(ctx context.Context, program, leaf, dir string) (*worker, error) {
	if e := checkCgroup(leaf); e != nil {
		return nil, e
	}
	fd, e := syscall.Open(leaf, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if e != nil {
		return nil, e
	}
	defer syscall.Close(fd)
	cmd := exec.CommandContext(ctx, program, "--worker")
	cmd.SysProcAttr = &syscall.SysProcAttr{UseCgroupFD: true, CgroupFD: fd, Pdeathsig: syscall.SIGKILL}
	return startWorker(cmd, dir)
}
