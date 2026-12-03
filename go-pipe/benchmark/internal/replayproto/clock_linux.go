//go:build linux

package replayproto

import (
	"syscall"
	"unsafe"
)

// MonotonicNs uses the same Linux clock as Python time.monotonic_ns.
func MonotonicNs() (int64, error) {
	var ts syscall.Timespec
	_, _, e := syscall.Syscall(syscall.SYS_CLOCK_GETTIME, 1, uintptr(unsafe.Pointer(&ts)), 0)
	if e != 0 {
		return 0, e
	}
	return ts.Nano(), nil
}
