//go:build linux && !android

package main

import (
	"fmt"
	"syscall"

	"golang.org/x/sys/unix"
)

func bindRawSocket(network string, fd uintptr, b *resolvedBinding) error {
	if b == nil || b.Unbound {
		return nil
	}
	if b.IfaceName == "" {
		return fmt.Errorf("linux VPN socket bind missing interface name")
	}
	if err := unix.SetsockoptString(int(fd), unix.SOL_SOCKET, unix.SO_BINDTODEVICE, b.IfaceName); err != nil {
		return fmt.Errorf("SO_BINDTODEVICE(%s) on %s failed: %w", b.IfaceName, network, err)
	}
	return nil
}

func verifyPlatformRoute(_ *resolvedBinding) error {
	return nil
}

var _ = syscall.RawConn(nil)
