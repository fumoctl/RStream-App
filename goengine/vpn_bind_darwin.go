//go:build darwin

package main

import (
	"fmt"
	"strings"

	"golang.org/x/sys/unix"
)

func bindRawSocket(network string, fd uintptr, b *resolvedBinding) error {
	if b == nil || b.Unbound {
		return nil
	}
	if b.IfIndex <= 0 {
		return fmt.Errorf("darwin VPN socket bind missing interface index for %q", b.IfaceName)
	}
	if strings.HasSuffix(network, "6") {
		if err := unix.SetsockoptInt(int(fd), unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF, b.IfIndex); err != nil {
			return fmt.Errorf("IPV6_BOUND_IF(%d) on %s failed: %w", b.IfIndex, network, err)
		}
		return nil
	}
	if err := unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_BOUND_IF, b.IfIndex); err != nil {
		return fmt.Errorf("IP_BOUND_IF(%d) on %s failed: %w", b.IfIndex, network, err)
	}
	return nil
}

func verifyPlatformRoute(_ *resolvedBinding) error {
	return nil
}
