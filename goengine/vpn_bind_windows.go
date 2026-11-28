//go:build windows

package main

import (
	"encoding/binary"
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	winIPUnicastIf   = 31 // IP_UNICAST_IF (network byte order on Windows)
	winIPv6UnicastIf = 31 // IPV6_UNICAST_IF (host byte order on Windows)
)

func init() {
	platformVpnIfaces = windowsVpnAdapterIndices
}

func windowsVpnAdapterIndices() map[int]bool {
	const flags = windows.GAA_FLAG_SKIP_UNICAST | windows.GAA_FLAG_SKIP_ANYCAST |
		windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_DNS_SERVER
	size := uint32(15000)
	var buf []byte
	for i := 0; i < 4; i++ {
		buf = make([]byte, size)
		err := windows.GetAdaptersAddresses(windows.AF_UNSPEC, flags, 0, (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])), &size)
		if err == nil {
			break
		}
		if err != windows.ERROR_BUFFER_OVERFLOW || size <= uint32(len(buf)) {
			return nil
		}
	}
	if len(buf) == 0 || size == 0 {
		return nil
	}
	out := make(map[int]bool)
	for aa := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])); aa != nil; aa = aa.Next {
		idx := aa.IfIndex
		if idx == 0 {
			idx = aa.Ipv6IfIndex
		}
		if idx == 0 {
			continue
		}
		desc := windows.UTF16PtrToString(aa.Description)
		if aa.IfType == windows.IF_TYPE_TUNNEL || aa.IfType == windows.IF_TYPE_PPP || isVpnInterfaceName(desc) {
			out[int(idx)] = true
		}
	}
	return out
}

func htonl(v uint32) uint32 {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], v)
	return *(*uint32)(unsafe.Pointer(&b[0]))
}

func bindRawSocket(network string, fd uintptr, b *resolvedBinding) error {
	if b == nil || b.Unbound {
		return nil
	}
	if b.IfIndex <= 0 {
		return fmt.Errorf("windows VPN socket bind missing interface index for %q", b.IfaceName)
	}
	h := windows.Handle(fd)
	if strings.HasSuffix(network, "6") {
		if err := windows.SetsockoptInt(h, windows.IPPROTO_IPV6, winIPv6UnicastIf, b.IfIndex); err != nil {
			return fmt.Errorf("IPV6_UNICAST_IF(%d) on %s failed: %w", b.IfIndex, network, err)
		}
		return nil
	}
	netIdx := int(htonl(uint32(b.IfIndex)))
	if err := windows.SetsockoptInt(h, windows.IPPROTO_IP, winIPUnicastIf, netIdx); err != nil {
		return fmt.Errorf("IP_UNICAST_IF(%d) on %s failed: %w", b.IfIndex, network, err)
	}
	return nil
}

func verifyPlatformRoute(_ *resolvedBinding) error {
	return nil
}
