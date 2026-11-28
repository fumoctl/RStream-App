//go:build android

package main

/*
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>

typedef int (*fn_android_setsocknetwork)(uint64_t network, int fd);

static int rstream_bind_android_socket(uint64_t net_handle, int fd) {
	if (net_handle == 0) {
		return 0;
	}
	static void* lib = NULL;
	static fn_android_setsocknetwork sym = NULL;
	static int resolved = 0;
	if (!resolved) {
		lib = dlopen("libandroid.so", RTLD_NOW | RTLD_LOCAL);
		if (lib) {
			sym = (fn_android_setsocknetwork)dlsym(lib, "android_setsocknetwork");
		}
		resolved = 1;
	}
	if (!sym) {
		return 0;
	}
	return sym(net_handle, fd);
}
*/
import "C"

import (
	"fmt"
	"net"
	"syscall"
)

func bindRawSocket(network string, fd uintptr, b *resolvedBinding) error {
	if b == nil || b.Unbound {
		return nil
	}
	if b.AndroidNetHandle != 0 {
		rc := int(C.rstream_bind_android_socket(C.uint64_t(b.AndroidNetHandle), C.int(fd)))
		if rc != 0 {
			errno := syscall.Errno(-rc)
			if rc > 0 {
				errno = syscall.Errno(rc)
			}
			// Android VpnService networks omit NET_CAPABILITY_NOT_VPN, causing android_setsocknetwork
			// to return EPERM/EACCES without privileged system permissions when the app is routed
			// via VpnService UID rules. LocalAddr + verifyPlatformRoute strictly enforces the tun IP.
			if errno != syscall.EPERM && errno != syscall.EACCES {
				return fmt.Errorf("android_setsocknetwork(%d) on %s failed: %w", b.AndroidNetHandle, network, errno)
			}
		}
	}
	return nil
}

// verifyPlatformRoute performs a zero-packet kernel route check (UDP connect) to confirm
// outbound traffic routes via the VPN interface IP before admitting any torrent session.
func verifyPlatformRoute(b *resolvedBinding) error {
	if b == nil || b.Unbound {
		return nil
	}
	if b.IPv4 != nil {
		conn, err := net.DialUDP("udp4", &net.UDPAddr{IP: b.IPv4, Port: 0}, &net.UDPAddr{IP: net.IPv4(1, 1, 1, 1), Port: 53})
		if err != nil {
			return fmt.Errorf("android VPN IPv4 route check failed: %w", err)
		}
		localIP := conn.LocalAddr().(*net.UDPAddr).IP
		_ = conn.Close()
		if !localIP.Equal(b.IPv4) {
			return fmt.Errorf("android VPN route mismatch: expected %s, got %s", b.IPv4, localIP)
		}
		return nil
	}
	if b.IPv6 != nil {
		conn, err := net.DialUDP("udp6", &net.UDPAddr{IP: b.IPv6, Port: 0}, &net.UDPAddr{IP: net.ParseIP("2606:4700:4700::1111"), Port: 53})
		if err != nil {
			return fmt.Errorf("android VPN IPv6 route check failed: %w", err)
		}
		localIP := conn.LocalAddr().(*net.UDPAddr).IP
		_ = conn.Close()
		if !localIP.Equal(b.IPv6) {
			return fmt.Errorf("android VPN route mismatch: expected %s, got %s", b.IPv6, localIP)
		}
		return nil
	}
	return fmt.Errorf("android VPN interface has no usable IP address")
}
