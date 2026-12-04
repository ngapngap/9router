//go:build !linux

package main

import (
	"context"
	"errors"
	"os"
)

func dirOwner(os.FileInfo) bool     { return false }
func jobOwner(os.FileInfo) bool     { return false }
func controlOwner(os.FileInfo) bool { return false }
func checkCgroup(string) error      { return errors.New("replay supervision requires Linux cgroup v2") }
func spawnWorker(context.Context, string, string, string) (*worker, error) {
	return nil, errors.New("worker placement requires Linux cgroup v2")
}
