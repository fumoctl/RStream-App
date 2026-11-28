//go:build !linux && !darwin && !windows

package main

import "fmt"

func bindRawSocket(network string, _ uintptr, b *resolvedBinding) error {
	if b == nil || b.Unbound {
		return nil
	}
	return fmt.Errorf("VPN interface socket binding is not supported on this OS (%s)", network)
}

func verifyPlatformRoute(_ *resolvedBinding) error {
	return nil
}
