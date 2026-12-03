//go:build !linux

package replayproto

import "time"

var bootTime = time.Now()

// MonotonicNs is local to this process on non-Linux test builds.
func MonotonicNs() (int64, error) { return time.Since(bootTime).Nanoseconds(), nil }
