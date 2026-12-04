//go:build !linux

package attest

import (
	"errors"
	"os"
)

var errLinuxRequired = errors.New("runtime attestation requires Linux")

type unsupportedProbe struct{}

// DefaultPlatformProbe returns a fail-closed probe on non-Linux hosts.
func DefaultPlatformProbe() PlatformProbe { return unsupportedProbe{} }

func (unsupportedProbe) Uname() (string, string, error)       { return "", "", errLinuxRequired }
func (unsupportedProbe) NetInterfaces() ([]NetInterface, error) { return nil, errLinuxRequired }
func (unsupportedProbe) ProcNetNS(int) (string, error)          { return "", errLinuxRequired }
func (unsupportedProbe) ProcNetRoute(int) ([]byte, error)       { return nil, errLinuxRequired }
func (unsupportedProbe) ProcNetIPv6Route(int) ([]byte, error)   { return nil, errLinuxRequired }
func (unsupportedProbe) ProcNetSockets(int) (map[string][]byte, error) {
	return nil, errLinuxRequired
}
func (unsupportedProbe) ProcEnviron(int) ([]string, error)    { return nil, errLinuxRequired }
func (unsupportedProbe) ProcFDTargets(int) ([]string, error)  { return nil, errLinuxRequired }
func (unsupportedProbe) ProcCgroup(int) (string, error)       { return "", errLinuxRequired }
func (unsupportedProbe) ProcExe(int) (string, error)          { return "", errLinuxRequired }
func (unsupportedProbe) CgroupFile(string, string) ([]byte, error) {
	return nil, os.ErrPermission
}
