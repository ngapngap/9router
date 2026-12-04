//go:build linux

package attest

import (
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

type linuxProbe struct{}

// DefaultPlatformProbe returns the live Linux /proc and /sys/fs/cgroup probe.
func DefaultPlatformProbe() PlatformProbe { return linuxProbe{} }

func utsString[T int8 | uint8](b []T) string {
	out := make([]byte, 0, len(b))
	for _, c := range b {
		if c == 0 {
			break
		}
		out = append(out, byte(c))
	}
	return string(out)
}

func (linuxProbe) Uname() (string, string, error) {
	var u syscall.Utsname
	if err := syscall.Uname(&u); err != nil {
		return "", "", err
	}
	return utsString(u.Machine[:]), utsString(u.Release[:]), nil
}

func (linuxProbe) NetInterfaces() ([]NetInterface, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	out := make([]NetInterface, 0, len(ifaces))
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			return nil, err
		}
		strs := make([]string, 0, len(addrs))
		for _, a := range addrs {
			strs = append(strs, a.String())
		}
		out = append(out, NetInterface{
			Name:     iface.Name,
			Up:       iface.Flags&net.FlagUp != 0,
			Loopback: iface.Flags&net.FlagLoopback != 0,
			Addrs:    strs,
		})
	}
	return out, nil
}

func (linuxProbe) ProcNetNS(pid int) (string, error) {
	return os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "ns", "net"))
}

func (linuxProbe) ProcNetRoute(pid int) ([]byte, error) {
	return readProcFile(filepath.Join("/proc", strconv.Itoa(pid), "net", "route"), 1<<20)
}

func (linuxProbe) ProcNetIPv6Route(pid int) ([]byte, error) {
	return readProcFile(filepath.Join("/proc", strconv.Itoa(pid), "net", "ipv6_route"), 1<<20)
}

func (linuxProbe) ProcNetSockets(pid int) (map[string][]byte, error) {
	out := map[string][]byte{}
	for _, kind := range []string{"tcp", "tcp6", "udp", "udp6"} {
		data, err := readProcFile(filepath.Join("/proc", strconv.Itoa(pid), "net", kind), 4<<20)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) && (kind == "tcp6" || kind == "udp6") {
				continue
			}
			return nil, err
		}
		out[kind] = data
	}
	return out, nil
}

func (linuxProbe) ProcEnviron(pid int) ([]string, error) {
	raw, err := readProcFile(filepath.Join("/proc", strconv.Itoa(pid), "environ"), 1<<20)
	if err != nil {
		return nil, err
	}
	parts := strings.Split(string(raw), "\x00")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p != "" {
			out = append(out, p)
		}
	}
	return out, nil
}

func (linuxProbe) ProcFDTargets(pid int) ([]string, error) {
	dir := filepath.Join("/proc", strconv.Itoa(pid), "fd")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	self := pid == os.Getpid()
	targets := make([]string, 0, len(entries))
	for _, entry := range entries {
		target, err := os.Readlink(filepath.Join(dir, entry.Name()))
		if err != nil {
			if self && errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		targets = append(targets, target)
	}
	return targets, nil
}

func (linuxProbe) ProcCgroup(pid int) (string, error) {
	raw, err := readProcFile(filepath.Join("/proc", strconv.Itoa(pid), "cgroup"), 65536)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}

func (linuxProbe) ProcExe(pid int) (string, error) {
	return os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "exe"))
}

func (linuxProbe) CgroupFile(leaf, name string) ([]byte, error) {
	const root = "/sys/fs/cgroup"
	if !strings.HasPrefix(leaf, root+"/") || filepath.Clean(leaf) != leaf || strings.ContainsAny(name, `/\`) {
		return nil, errors.New("invalid cgroup file request")
	}
	return readProcFile(filepath.Join(leaf, name), 65536)
}

func readProcFile(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, limit+1)
	var total []byte
	for int64(len(total)) <= limit {
		n, err := f.Read(buf[:limit+1-int64(len(total))])
		if n > 0 {
			total = append(total, buf[:n]...)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}
		if n == 0 {
			break
		}
	}
	if int64(len(total)) > limit {
		return nil, errors.New("kernel file exceeds limit")
	}
	return total, nil
}
