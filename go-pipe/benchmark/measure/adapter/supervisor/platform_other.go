//go:build !linux

package main

import (
	"errors"
	"os"
)

// Portable protocol tests do not exercise Linux ownership checks. Serving
// preflight is disabled on these platforms by checkCgroup.
func controlOwner(os.FileInfo) bool { return true }
func checkCgroup(string) error      { return errors.New("serving preflight requires Linux/cgroup v2") }
