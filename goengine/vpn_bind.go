package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/anacrolix/dht/v2"
	"github.com/anacrolix/torrent"
)

const (
	vpnWatchInterval          = 250 * time.Millisecond
	leakProbeDuration         = 60 * time.Second
	leakProbeAnnounceInterval = 15 * time.Second
)

var dhtBootstrapHosts = []struct {
	host string
	port int
}{
	{"dht.transmissionbt.com", 6881},
	{"router.bittorrent.com", 6881},
	{"dht.libtorrent.org", 25401},
}

type VpnPolicy struct {
	Killswitch    bool   `json:"killswitch"`
	BindInterface string `json:"bind_interface,omitempty"`
}

type NetworkInterface struct {
	Name      string   `json:"name"`
	Addrs     []string `json:"addrs"`
	IsUp      bool     `json:"is_up"`
	IsVpnLike bool     `json:"is_vpn_like"`
	ifIndex   int
}

type LeakProbeStatus struct {
	Active            bool    `json:"active"`
	BoundInterface    *string `json:"bound_interface"`
	TrackersTotal     int     `json:"trackers_total"`
	TrackersContacted int     `json:"trackers_contacted"`
	TrackersOk        int     `json:"trackers_ok"`
	RemainingSecs     uint64  `json:"remaining_secs"`
	Summary           string  `json:"summary"`
	Error             *string `json:"error"`
}

type androidVpnSnapshot struct {
	active     bool
	iface      string
	netHandle  uint64
	addrs      []string
	dnsServers []net.IP
}

type resolvedBinding struct {
	Unbound          bool
	IfaceName        string
	IfIndex          int
	IPv4             net.IP
	IPv6             net.IP
	AndroidNetHandle uint64
	DNSServers       []net.IP
}

var (
	androidVpnMu       sync.RWMutex
	androidVpnCur      androidVpnSnapshot
	androidWatchersMu  sync.Mutex
	androidWatchers    map[uint64]func()
	androidWatcherSeq  uint64
	testInterfacesMu   sync.RWMutex
	testInterfacesList []NetworkInterface
	testInterfacesSet  bool
	platformVpnIfaces  = func() map[int]bool { return nil }
)

func normalizePolicy(p VpnPolicy) VpnPolicy {
	return VpnPolicy{
		Killswitch:    p.Killswitch,
		BindInterface: strings.TrimSpace(p.BindInterface),
	}
}

// isGlobalUnicastV6 strictly matches RFC 4291 global unicast IPv6 (2000::/3),
// rejecting fe80::/10 link-local and fc00::/7 ULA sinkholes (e.g. AmneziaVPN fd58::).
func isGlobalUnicastV6(ip net.IP) bool {
	v6 := ip.To16()
	if v6 == nil || ip.To4() != nil {
		return false
	}
	return (v6[0] & 0xe0) == 0x20
}

func isUsableIP(ip net.IP) (isV4 bool, ok bool) {
	if v4 := ip.To4(); v4 != nil {
		if v4.IsLoopback() || v4.IsUnspecified() || v4.IsLinkLocalUnicast() {
			return false, false
		}
		return true, true
	}
	if isGlobalUnicastV6(ip) {
		return false, true
	}
	return false, false
}

func isVpnInterfaceName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	for _, prefix := range []string{"tun", "tap", "wg", "utun", "ppp", "amn", "awg"} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	for _, kw := range []string{
		"wireguard", "amnezia", "wintun", "wintap", "openvpn", "tap-windows",
		"proton", "mullvad", "nordlynx", "tailscale", "zerotier", "warp", "vpn", "tunnel",
	} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func setAndroidVpnState(active bool, iface string, netHandle uint64, linkAddrs []string, dnsServers []string) {
	iface = strings.TrimSpace(iface)
	if !active {
		netHandle = 0
		linkAddrs = nil
		dnsServers = nil
	}
	var cleanAddrs []string
	seen := make(map[string]bool)
	for _, raw := range linkAddrs {
		host := strings.TrimSpace(strings.Split(raw, "/")[0])
		ip := net.ParseIP(host)
		if ip == nil {
			continue
		}
		if _, ok := isUsableIP(ip); ok {
			canon := ip.String()
			if !seen[canon] {
				seen[canon] = true
				cleanAddrs = append(cleanAddrs, canon)
			}
		}
	}
	var cleanDNS []net.IP
	for _, raw := range dnsServers {
		ip := net.ParseIP(strings.TrimSpace(raw))
		if ip == nil {
			continue
		}
		if _, ok := isUsableIP(ip); ok {
			cleanDNS = append(cleanDNS, ip)
		}
	}

	androidVpnMu.Lock()
	androidVpnCur = androidVpnSnapshot{
		active:     active,
		iface:      iface,
		netHandle:  netHandle,
		addrs:      cleanAddrs,
		dnsServers: cleanDNS,
	}
	androidVpnMu.Unlock()

	androidWatchersMu.Lock()
	cbs := make([]func(), 0, len(androidWatchers))
	for _, cb := range androidWatchers {
		cbs = append(cbs, cb)
	}
	androidWatchersMu.Unlock()
	for _, cb := range cbs {
		cb()
	}
}

func getAndroidVpnState() androidVpnSnapshot {
	androidVpnMu.RLock()
	defer androidVpnMu.RUnlock()
	cp := androidVpnCur
	cp.addrs = append([]string(nil), androidVpnCur.addrs...)
	cp.dnsServers = append([]net.IP(nil), androidVpnCur.dnsServers...)
	return cp
}

func registerAndroidVpnWatcher(cb func()) func() {
	androidWatchersMu.Lock()
	if androidWatchers == nil {
		androidWatchers = make(map[uint64]func())
	}
	androidWatcherSeq++
	id := androidWatcherSeq
	androidWatchers[id] = cb
	androidWatchersMu.Unlock()
	return func() {
		androidWatchersMu.Lock()
		delete(androidWatchers, id)
		androidWatchersMu.Unlock()
	}
}

func listInterfacesInternal() []NetworkInterface {
	testInterfacesMu.RLock()
	if testInterfacesSet {
		out := make([]NetworkInterface, len(testInterfacesList))
		for i, it := range testInterfacesList {
			it.Addrs = append([]string(nil), it.Addrs...)
			out[i] = it
		}
		testInterfacesMu.RUnlock()
		return out
	}
	testInterfacesMu.RUnlock()

	sysIfaces, _ := net.Interfaces()
	platVpn := platformVpnIfaces()
	byName := make(map[string]*NetworkInterface)
	var order []string

	for _, nif := range sysIfaces {
		if (nif.Flags&net.FlagLoopback) != 0 || nif.Name == "lo" || strings.TrimSpace(nif.Name) == "" {
			continue
		}
		var usable []string
		seen := make(map[string]bool)
		addrs, _ := nif.Addrs()
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			if _, ok := isUsableIP(ip); ok {
				s := ip.String()
				if !seen[s] {
					seen[s] = true
					usable = append(usable, s)
				}
			}
		}
		isUp := (nif.Flags & net.FlagUp) != 0
		item := &NetworkInterface{
			Name:      nif.Name,
			Addrs:     usable,
			IsUp:      isUp,
			IsVpnLike: isVpnInterfaceName(nif.Name) || (nif.Flags&net.FlagPointToPoint) != 0 || platVpn[nif.Index],
			ifIndex:   nif.Index,
		}
		byName[nif.Name] = item
		order = append(order, nif.Name)
	}

	// Merge Android ConnectivityManager VPN snapshot (essential on Android 11+ where getifaddrs is blocked by SELinux).
	avpn := getAndroidVpnState()
	if avpn.active {
		name := avpn.iface
		if name == "" {
			name = "tun0"
		}
		if existing, ok := byName[name]; ok {
			existing.IsUp = true
			existing.IsVpnLike = true
			for _, a := range avpn.addrs {
				found := false
				for _, cur := range existing.Addrs {
					if cur == a {
						found = true
						break
					}
				}
				if !found {
					existing.Addrs = append(existing.Addrs, a)
				}
			}
		} else {
			byName[name] = &NetworkInterface{
				Name:      name,
				Addrs:     append([]string(nil), avpn.addrs...),
				IsUp:      true,
				IsVpnLike: true,
			}
			order = append(order, name)
		}
	}

	sort.Strings(order)
	out := make([]NetworkInterface, 0, len(order))
	for _, name := range order {
		it := byName[name]
		if it.Addrs == nil {
			it.Addrs = []string{}
		}
		out = append(out, *it)
	}
	return out
}

func resolveBinding(policy VpnPolicy) (*resolvedBinding, error) {
	policy = normalizePolicy(policy)
	if !policy.Killswitch && policy.BindInterface == "" {
		return &resolvedBinding{Unbound: true}, nil
	}

	ifaces := listInterfacesInternal()
	avpn := getAndroidVpnState()

	var chosen *NetworkInterface
	if policy.BindInterface != "" {
		for i := range ifaces {
			if ifaces[i].Name == policy.BindInterface {
				chosen = &ifaces[i]
				break
			}
		}
		if chosen == nil {
			return nil, fmt.Errorf("VPN killswitch blocked: bound interface %q does not exist", policy.BindInterface)
		}
		if !chosen.IsUp || len(chosen.Addrs) == 0 {
			return nil, fmt.Errorf("VPN killswitch blocked: bound interface %q is down or has no usable IP address", policy.BindInterface)
		}
	} else {
		// Killswitch enabled without explicit interface: pick active VPN interface, fail closed if none.
		for i := range ifaces {
			if ifaces[i].IsVpnLike && ifaces[i].IsUp && len(ifaces[i].Addrs) > 0 {
				chosen = &ifaces[i]
				break
			}
		}
		if chosen == nil {
			return nil, errors.New("VPN killswitch blocked torrent traffic: no active VPN tunnel interface found")
		}
	}

	b := &resolvedBinding{
		Unbound:   false,
		IfaceName: chosen.Name,
		IfIndex:   chosen.ifIndex,
	}
	for _, s := range chosen.Addrs {
		ip := net.ParseIP(s)
		if ip == nil {
			continue
		}
		if v4 := ip.To4(); v4 != nil && b.IPv4 == nil {
			b.IPv4 = v4
		} else if isGlobalUnicastV6(ip) && b.IPv6 == nil {
			b.IPv6 = ip.To16()
		}
	}
	if b.IPv4 == nil && b.IPv6 == nil {
		return nil, fmt.Errorf("VPN interface %q has no usable IPv4 or global unicast IPv6 address", chosen.Name)
	}

	if avpn.active && (avpn.iface == "" || avpn.iface == chosen.Name) {
		b.AndroidNetHandle = avpn.netHandle
		b.DNSServers = append(b.DNSServers, avpn.dnsServers...)
	}

	if err := verifyPlatformRoute(b); err != nil {
		return nil, err
	}
	return b, nil
}

func checkBindingStillValid(policy VpnPolicy, initial *resolvedBinding) error {
	if initial == nil || initial.Unbound {
		return nil
	}
	cur, err := resolveBinding(policy)
	if err != nil {
		return err
	}
	if cur.IfaceName != initial.IfaceName {
		return fmt.Errorf("active VPN interface changed from %q to %q", initial.IfaceName, cur.IfaceName)
	}
	if initial.AndroidNetHandle != 0 && cur.AndroidNetHandle != initial.AndroidNetHandle {
		return fmt.Errorf("Android VPN network handle changed")
	}
	if initial.IPv4 != nil && (cur.IPv4 == nil || !cur.IPv4.Equal(initial.IPv4)) {
		return fmt.Errorf("VPN IPv4 address changed on %q", initial.IfaceName)
	}
	if initial.IPv6 != nil && (cur.IPv6 == nil || !cur.IPv6.Equal(initial.IPv6)) {
		return fmt.Errorf("VPN IPv6 address changed on %q", initial.IfaceName)
	}
	return nil
}

func makeSocketControl(b *resolvedBinding) func(network, address string, c syscall.RawConn) error {
	if b == nil || b.Unbound {
		return nil
	}
	return func(network, _ string, c syscall.RawConn) error {
		var sockErr error
		ctrlErr := c.Control(func(fd uintptr) {
			sockErr = bindRawSocket(network, fd, b)
		})
		if sockErr != nil {
			return sockErr
		}
		return ctrlErr
	}
}

func newBoundResolver(b *resolvedBinding, controlFn func(string, string, syscall.RawConn) error) *net.Resolver {
	if b == nil || b.Unbound {
		return net.DefaultResolver
	}
	var servers []string
	for _, dnsIP := range b.DNSServers {
		if dnsIP.To4() != nil && b.IPv4 != nil {
			servers = append(servers, net.JoinHostPort(dnsIP.String(), "53"))
		} else if dnsIP.To4() == nil && b.IPv6 != nil {
			servers = append(servers, net.JoinHostPort(dnsIP.String(), "53"))
		}
	}
	if b.IPv4 != nil {
		servers = append(servers, "1.1.1.1:53", "9.9.9.9:53")
	}
	if b.IPv6 != nil {
		servers = append(servers, "[2606:4700:4700::1111]:53", "[2620:fe::fe]:53")
	}

	var rr uint32
	return &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			if len(servers) == 0 {
				return nil, errors.New("no VPN-compatible DNS server available")
			}
			idx := int(atomic.AddUint32(&rr, 1)-1) % len(servers)
			target := servers[idx]
			host, _, _ := net.SplitHostPort(target)
			targetIP := net.ParseIP(host)
			useV6 := targetIP != nil && targetIP.To4() == nil
			isTCP := strings.HasPrefix(network, "tcp")

			d := net.Dialer{
				Timeout:       4 * time.Second,
				FallbackDelay: -1,
				Control:       controlFn,
			}
			if useV6 {
				if isTCP {
					d.LocalAddr = &net.TCPAddr{IP: b.IPv6, Port: 0}
					return d.DialContext(ctx, "tcp6", target)
				}
				d.LocalAddr = &net.UDPAddr{IP: b.IPv6, Port: 0}
				return d.DialContext(ctx, "udp6", target)
			}
			if isTCP {
				d.LocalAddr = &net.TCPAddr{IP: b.IPv4, Port: 0}
				return d.DialContext(ctx, "tcp4", target)
			}
			d.LocalAddr = &net.UDPAddr{IP: b.IPv4, Port: 0}
			return d.DialContext(ctx, "udp4", target)
		},
	}
}

func resolveHostBound(ctx context.Context, resolver *net.Resolver, b *resolvedBinding, host string) ([]net.IP, error) {
	if ip := net.ParseIP(host); ip != nil {
		if ip.To4() != nil {
			if b != nil && !b.Unbound && b.IPv4 == nil {
				return nil, errors.New("IPv4 disabled on IPv6-only VPN interface")
			}
			return []net.IP{ip.To4()}, nil
		}
		if b != nil && !b.Unbound && b.IPv6 == nil {
			return nil, errors.New("IPv6 disabled on IPv4-only VPN interface")
		}
		return []net.IP{ip.To16()}, nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	recs, err := resolver.LookupIPAddr(lookupCtx, host)
	if err != nil {
		return nil, err
	}
	var out []net.IP
	for _, r := range recs {
		if v4 := r.IP.To4(); v4 != nil {
			if b == nil || b.Unbound || b.IPv4 != nil {
				out = append(out, v4)
			}
		} else if isGlobalUnicastV6(r.IP) {
			if b == nil || b.Unbound || b.IPv6 != nil {
				out = append(out, r.IP.To16())
			}
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no usable address family records for %q on bound VPN interface", host)
	}
	return out, nil
}

// resolvingPacketConn ensures UDP WriteTo resolves hostnames strictly via the bound VPN resolver
// and rejects mismatched address families so packets never leak or fall back.
type resolvingPacketConn struct {
	net.PacketConn
	isV6     bool
	b        *resolvedBinding
	resolver *net.Resolver
}

func (rpc *resolvingPacketConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	if ua, ok := addr.(*net.UDPAddr); ok && ua.IP != nil {
		if rpc.isV6 && ua.IP.To4() != nil {
			return 0, syscall.EAFNOSUPPORT
		}
		if !rpc.isV6 && ua.IP.To4() == nil {
			return 0, syscall.EAFNOSUPPORT
		}
		return rpc.PacketConn.WriteTo(p, ua)
	}
	host, portStr, err := net.SplitHostPort(addr.String())
	if err != nil {
		return 0, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return 0, err
	}
	ips, err := resolveHostBound(context.Background(), rpc.resolver, rpc.b, host)
	if err != nil {
		return 0, err
	}
	for _, ip := range ips {
		if rpc.isV6 && ip.To4() == nil {
			return rpc.PacketConn.WriteTo(p, &net.UDPAddr{IP: ip, Port: port})
		}
		if !rpc.isV6 && ip.To4() != nil {
			return rpc.PacketConn.WriteTo(p, &net.UDPAddr{IP: ip, Port: port})
		}
	}
	return 0, syscall.EAFNOSUPPORT
}

type boundTCPDialer struct {
	network   string
	localIP   net.IP
	b         *resolvedBinding
	resolver  *net.Resolver
	controlFn func(string, string, syscall.RawConn) error
}

func (d *boundTCPDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return nil, err
	}
	ips, err := resolveHostBound(ctx, d.resolver, d.b, host)
	if err != nil {
		return nil, err
	}
	wantV6 := strings.HasSuffix(d.network, "6") || strings.HasSuffix(network, "6")
	var lastErr error
	for _, ip := range ips {
		if wantV6 && ip.To4() != nil {
			continue
		}
		if !wantV6 && ip.To4() == nil {
			continue
		}
		nd := net.Dialer{
			Timeout:       8 * time.Second,
			FallbackDelay: -1,
			KeepAlive:     -1,
			LocalAddr:     &net.TCPAddr{IP: d.localIP, Port: 0},
			Control:       d.controlFn,
		}
		targetNet := "tcp4"
		if wantV6 {
			targetNet = "tcp6"
		}
		conn, dialErr := nd.DialContext(ctx, targetNet, net.JoinHostPort(ip.String(), strconv.Itoa(port)))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, syscall.EAFNOSUPPORT
}

type boundSession struct {
	client     *torrent.Client
	binding    *resolvedBinding
	policy     VpnPolicy
	closeOnce  sync.Once
	closedCh   chan struct{}
	killErrMu  sync.Mutex
	killErr    error
	closersMu  sync.Mutex
	closers    []io.Closer
	unregWatch func()
}

func (bs *boundSession) addCloser(c io.Closer) {
	bs.closersMu.Lock()
	bs.closers = append(bs.closers, c)
	bs.closersMu.Unlock()
}

func (bs *boundSession) tripKillswitch(err error) {
	bs.killErrMu.Lock()
	if bs.killErr == nil {
		bs.killErr = err
	}
	bs.killErrMu.Unlock()
	bs.Close()
}

func (bs *boundSession) KillError() error {
	bs.killErrMu.Lock()
	defer bs.killErrMu.Unlock()
	return bs.killErr
}

func (bs *boundSession) Close() {
	bs.closeOnce.Do(func() {
		close(bs.closedCh)
		if bs.unregWatch != nil {
			bs.unregWatch()
		}
		if bs.client != nil {
			bs.client.Close()
		}
		bs.closersMu.Lock()
		closers := append([]io.Closer(nil), bs.closers...)
		bs.closersMu.Unlock()
		for _, c := range closers {
			_ = c.Close()
		}
	})
}

// newBoundTorrentClient constructs an anacrolix/torrent Client keeping TCP (in+out),
// uTP (in+out), UDP trackers, HTTP/S trackers, WebSeeds, and Mainline DHT all active
// and strictly bound to the VPN interface when policy requires it.
func newBoundTorrentClient(ctx context.Context, cfg *torrent.ClientConfig, policy VpnPolicy) (*boundSession, error) {
	policy = normalizePolicy(policy)
	binding, err := resolveBinding(policy)
	if err != nil {
		return nil, err
	}

	cfg.NoDefaultPortForwarding = true
	cfg.DisableWebtorrent = true
	cfg.AcceptPeerConnections = true
	cfg.HTTPUserAgent = "RStream/0.1"
	cfg.ExtendedHandshakeClientVersion = "RStream 0.1"

	sess := &boundSession{
		binding:  binding,
		policy:   policy,
		closedCh: make(chan struct{}),
	}

	if binding.Unbound {
		cfg.ListenPort = 0
		cl, err := torrent.NewClient(cfg)
		if err != nil {
			return nil, err
		}
		sess.client = cl
		return sess, nil
	}

	controlFn := makeSocketControl(binding)
	resolver := newBoundResolver(binding, controlFn)
	listenCfg := net.ListenConfig{
		KeepAlive: -1,
		Control:   controlFn,
	}

	var tcpListeners []net.Listener
	var sharedUDP4 net.PacketConn
	var sharedUDP6 net.PacketConn
	var listenPort int

	cleanupInit := func() {
		for _, l := range tcpListeners {
			_ = l.Close()
		}
		if sharedUDP4 != nil {
			_ = sharedUDP4.Close()
		}
		if sharedUDP6 != nil {
			_ = sharedUDP6.Close()
		}
	}

	if binding.IPv4 != nil {
		ln4, err := listenCfg.Listen(ctx, "tcp4", net.JoinHostPort(binding.IPv4.String(), "0"))
		if err != nil {
			cleanupInit()
			return nil, fmt.Errorf("failed to bind VPN TCPv4 listener on %s: %w", binding.IfaceName, err)
		}
		tcpListeners = append(tcpListeners, ln4)
		listenPort = ln4.Addr().(*net.TCPAddr).Port

		pc4, err := listenCfg.ListenPacket(ctx, "udp4", net.JoinHostPort(binding.IPv4.String(), strconv.Itoa(listenPort)))
		if err != nil {
			// Fallback to OS-assigned UDP port on the same VPN IP if exact port is taken.
			pc4, err = listenCfg.ListenPacket(ctx, "udp4", net.JoinHostPort(binding.IPv4.String(), "0"))
			if err != nil {
				cleanupInit()
				return nil, fmt.Errorf("failed to bind VPN UDPv4 uTP/DHT socket on %s: %w", binding.IfaceName, err)
			}
		}
		sharedUDP4 = &resolvingPacketConn{PacketConn: pc4, isV6: false, b: binding, resolver: resolver}
	}

	if binding.IPv6 != nil {
		portStr := strconv.Itoa(listenPort)
		ln6, err := listenCfg.Listen(ctx, "tcp6", net.JoinHostPort(binding.IPv6.String(), portStr))
		if err != nil && listenPort != 0 {
			ln6, err = listenCfg.Listen(ctx, "tcp6", net.JoinHostPort(binding.IPv6.String(), "0"))
		}
		if err != nil && binding.IPv4 == nil {
			cleanupInit()
			return nil, fmt.Errorf("failed to bind VPN TCPv6 listener on %s: %w", binding.IfaceName, err)
		}
		if ln6 != nil {
			tcpListeners = append(tcpListeners, ln6)
			if listenPort == 0 {
				listenPort = ln6.Addr().(*net.TCPAddr).Port
			}
			pc6, err := listenCfg.ListenPacket(ctx, "udp6", net.JoinHostPort(binding.IPv6.String(), strconv.Itoa(listenPort)))
			if err != nil {
				pc6, err = listenCfg.ListenPacket(ctx, "udp6", net.JoinHostPort(binding.IPv6.String(), "0"))
			}
			if err != nil && binding.IPv4 == nil {
				cleanupInit()
				return nil, fmt.Errorf("failed to bind VPN UDPv6 uTP/DHT socket on %s: %w", binding.IfaceName, err)
			}
			if pc6 != nil {
				sharedUDP6 = &resolvingPacketConn{PacketConn: pc6, isV6: true, b: binding, resolver: resolver}
			}
		}
	}

	// Disable ONLY anacrolix's default unbound TCP socket setup; we attach our bound
	// TCP listener(s) and bound TCP dialer(s) right after NewClient!
	cfg.DisableTCP = true
	cfg.DisableUTP = false
	cfg.NoDHT = false
	cfg.DialForPeerConns = true
	cfg.DisableIPv6 = binding.IPv6 == nil || sharedUDP6 == nil
	cfg.DisableIPv4 = binding.IPv4 == nil
	cfg.DisableIPv4Peers = binding.IPv4 == nil
	cfg.PublicIp4 = binding.IPv4
	cfg.PublicIp6 = binding.IPv6
	cfg.ListenPort = listenPort
	cfg.ListenHost = func(network string) string {
		if strings.HasSuffix(network, "6") && binding.IPv6 != nil {
			return binding.IPv6.String()
		}
		if binding.IPv4 != nil {
			return binding.IPv4.String()
		}
		return binding.IPv6.String()
	}

	var usedUDP4, usedUDP6 atomic.Bool
	cfg.ListenPacket = func(network, _ string) (net.PacketConn, error) {
		if strings.HasSuffix(network, "6") {
			if sharedUDP6 == nil {
				return nil, syscall.EAFNOSUPPORT
			}
			if usedUDP6.CompareAndSwap(false, true) {
				return sharedUDP6, nil
			}
			pc, err := listenCfg.ListenPacket(context.Background(), "udp6", net.JoinHostPort(binding.IPv6.String(), "0"))
			if err != nil {
				return nil, err
			}
			wrapped := &resolvingPacketConn{PacketConn: pc, isV6: true, b: binding, resolver: resolver}
			sess.addCloser(wrapped)
			return wrapped, nil
		}
		if sharedUDP4 == nil {
			return nil, syscall.EAFNOSUPPORT
		}
		if usedUDP4.CompareAndSwap(false, true) {
			return sharedUDP4, nil
		}
		pc, err := listenCfg.ListenPacket(context.Background(), "udp4", net.JoinHostPort(binding.IPv4.String(), "0"))
		if err != nil {
			return nil, err
		}
		wrapped := &resolvingPacketConn{PacketConn: pc, isV6: false, b: binding, resolver: resolver}
		sess.addCloser(wrapped)
		return wrapped, nil
	}

	// UDP Trackers: strictly bound to the VPN interface + bound DNS resolution.
	cfg.TrackerListenPacket = func(network, _ string) (net.PacketConn, error) {
		if strings.HasSuffix(network, "6") {
			if binding.IPv6 == nil {
				return nil, syscall.EAFNOSUPPORT
			}
			pc, err := listenCfg.ListenPacket(context.Background(), "udp6", net.JoinHostPort(binding.IPv6.String(), "0"))
			if err != nil {
				return nil, err
			}
			return &resolvingPacketConn{PacketConn: pc, isV6: true, b: binding, resolver: resolver}, nil
		}
		if binding.IPv4 == nil {
			return nil, syscall.EAFNOSUPPORT
		}
		pc, err := listenCfg.ListenPacket(context.Background(), "udp4", net.JoinHostPort(binding.IPv4.String(), "0"))
		if err != nil {
			return nil, err
		}
		return &resolvingPacketConn{PacketConn: pc, isV6: false, b: binding, resolver: resolver}, nil
	}

	cfg.LookupTrackerIp = func(u *url.URL) ([]net.IP, error) {
		return resolveHostBound(context.Background(), resolver, binding, u.Hostname())
	}

	// HTTP/HTTPS Trackers + WebSeeds: strictly bound TCP dialer + bound DNS resolution.
	multiDialCtx := func(dialCtx context.Context, network, addr string) (net.Conn, error) {
		if strings.HasSuffix(network, "6") || binding.IPv4 == nil {
			if binding.IPv6 == nil {
				return nil, syscall.EAFNOSUPPORT
			}
			d6 := &boundTCPDialer{network: "tcp6", localIP: binding.IPv6, b: binding, resolver: resolver, controlFn: controlFn}
			return d6.DialContext(dialCtx, "tcp6", addr)
		}
		d4 := &boundTCPDialer{network: "tcp4", localIP: binding.IPv4, b: binding, resolver: resolver, controlFn: controlFn}
		conn, err := d4.DialContext(dialCtx, "tcp4", addr)
		if err != nil && network == "tcp" && binding.IPv6 != nil {
			d6 := &boundTCPDialer{network: "tcp6", localIP: binding.IPv6, b: binding, resolver: resolver, controlFn: controlFn}
			return d6.DialContext(dialCtx, "tcp6", addr)
		}
		return conn, err
	}
	cfg.TrackerDialContext = multiDialCtx
	cfg.HTTPDialContext = multiDialCtx
	cfg.WebTransport = &http.Transport{
		DialContext:           multiDialCtx,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   8 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
	}

	// Mainline DHT bootstrap nodes: resolved strictly via VPN DNS (zero system DNS leak).
	cfg.DhtStartingNodes = func(network string) dht.StartingNodesGetter {
		wantV6 := strings.HasSuffix(network, "6")
		return func() ([]dht.Addr, error) {
			var nodes []dht.Addr
			for _, node := range dhtBootstrapHosts {
				ips, err := resolveHostBound(context.Background(), resolver, binding, node.host)
				if err != nil {
					continue
				}
				for _, ip := range ips {
					if wantV6 && ip.To4() == nil {
						nodes = append(nodes, dht.NewAddr(&net.UDPAddr{IP: ip, Port: node.port}))
					} else if !wantV6 && ip.To4() != nil {
						nodes = append(nodes, dht.NewAddr(&net.UDPAddr{IP: ip, Port: node.port}))
					}
				}
			}
			return nodes, nil
		}
	}

	cl, err := torrent.NewClient(cfg)
	if err != nil {
		cleanupInit()
		return nil, err
	}
	sess.client = cl
	for _, ln := range tcpListeners {
		sess.addCloser(ln)
		cl.AddListener(ln)
	}
	if sharedUDP4 != nil {
		sess.addCloser(sharedUDP4)
	}
	if sharedUDP6 != nil {
		sess.addCloser(sharedUDP6)
	}
	if binding.IPv4 != nil {
		d4 := &boundTCPDialer{network: "tcp4", localIP: binding.IPv4, b: binding, resolver: resolver, controlFn: controlFn}
		cl.AddDialer(torrent.NetworkDialer{Network: "tcp4", Dialer: d4})
	}
	if binding.IPv6 != nil {
		d6 := &boundTCPDialer{network: "tcp6", localIP: binding.IPv6, b: binding, resolver: resolver, controlFn: controlFn}
		cl.AddDialer(torrent.NetworkDialer{Network: "tcp6", Dialer: d6})
	}

	// Register instant Android VPN drop callback + 250ms cross-platform interface watcher.
	if runtime.GOOS == "android" || binding.AndroidNetHandle != 0 {
		sess.unregWatch = registerAndroidVpnWatcher(func() {
			if err := checkBindingStillValid(policy, binding); err != nil {
				slog.Warn("VPN killswitch tripped via Android callback", "err", err)
				sess.tripKillswitch(fmt.Errorf("VPN killswitch tripped: %w", err))
			}
		})
	}
	go func() {
		ticker := time.NewTicker(vpnWatchInterval)
		defer ticker.Stop()
		for {
			select {
			case <-sess.closedCh:
				return
			case <-ticker.C:
				if err := checkBindingStillValid(policy, binding); err != nil {
					slog.Warn("VPN killswitch tripped", "err", err)
					sess.tripKillswitch(fmt.Errorf("VPN killswitch tripped: %w", err))
					return
				}
			}
		}
	}()

	return sess, nil
}

// --- Ephemeral 60-second RAM-only Magnet Leak Probe (ipleak.net compatible) ---

type parsedProbeMagnet struct {
	infoHash [20]byte
	trackers []string
}

func parseLeakProbeMagnet(rawURI string) (*parsedProbeMagnet, error) {
	rawURI = strings.TrimSpace(rawURI)
	if !strings.HasPrefix(strings.ToLower(rawURI), "magnet:?") {
		return nil, errors.New("invalid magnet link: must start with magnet:?")
	}
	u, err := url.Parse(rawURI)
	if err != nil {
		return nil, fmt.Errorf("invalid magnet link: %w", err)
	}
	q := u.Query()
	var hashHex string
	for _, xt := range q["xt"] {
		lower := strings.ToLower(strings.TrimSpace(xt))
		if strings.HasPrefix(lower, "urn:btih:") {
			h := strings.TrimPrefix(lower, "urn:btih:")
			if len(h) == 40 {
				hashHex = h
				break
			}
		}
	}
	if hashHex == "" {
		return nil, errors.New("magnet link missing 40-char hex urn:btih infoHash")
	}
	hb, err := hex.DecodeString(hashHex)
	if err != nil || len(hb) != 20 {
		return nil, errors.New("magnet link has malformed hex infoHash")
	}
	var out parsedProbeMagnet
	copy(out.infoHash[:], hb)

	seen := make(map[string]bool)
	for _, tr := range q["tr"] {
		tr = strings.TrimSpace(tr)
		if tr == "" || seen[tr] {
			continue
		}
		tu, err := url.Parse(tr)
		if err != nil {
			continue
		}
		scheme := strings.ToLower(tu.Scheme)
		if (scheme == "udp" || scheme == "http" || scheme == "https") && tu.Host != "" {
			seen[tr] = true
			out.trackers = append(out.trackers, tr)
		}
	}
	if len(out.trackers) == 0 {
		return nil, errors.New("magnet link contains no UDP or HTTP(S) tracker URLs (tr=)")
	}
	return &out, nil
}

func percentEncodeRaw20(b [20]byte) string {
	var sb strings.Builder
	for _, c := range b {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			sb.WriteByte(c)
		} else {
			fmt.Fprintf(&sb, "%%%02X", c)
		}
	}
	return sb.String()
}

func announceUDPTrackerBound(ctx context.Context, trURL string, infoHash, peerID [20]byte, b *resolvedBinding, resolver *net.Resolver, controlFn func(string, string, syscall.RawConn) error) error {
	u, err := url.Parse(trURL)
	if err != nil {
		return err
	}
	host := u.Hostname()
	portStr := u.Port()
	if portStr == "" {
		portStr = "80"
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return err
	}
	ips, err := resolveHostBound(ctx, resolver, b, host)
	if err != nil {
		return err
	}
	targetIP := ips[0]
	useV6 := targetIP.To4() == nil

	listenCfg := net.ListenConfig{Control: controlFn}
	network := "udp4"
	localAddr := "0.0.0.0:0"
	if useV6 {
		network = "udp6"
		localAddr = "[::]:0"
		if !b.Unbound && b.IPv6 != nil {
			localAddr = net.JoinHostPort(b.IPv6.String(), "0")
		}
	} else if !b.Unbound && b.IPv4 != nil {
		localAddr = net.JoinHostPort(b.IPv4.String(), "0")
	}

	pc, err := listenCfg.ListenPacket(ctx, network, localAddr)
	if err != nil {
		return err
	}
	defer pc.Close()
	_ = pc.SetDeadline(time.Now().Add(5 * time.Second))

	dst := &net.UDPAddr{IP: targetIP, Port: port}
	var txIDBytes [4]byte
	_, _ = rand.Read(txIDBytes[:])
	txID := binary.BigEndian.Uint32(txIDBytes[:])

	// BEP-15 Connect Request (16 bytes)
	var connReq [16]byte
	binary.BigEndian.PutUint64(connReq[0:8], 0x41727101980)
	binary.BigEndian.PutUint32(connReq[8:12], 0)
	binary.BigEndian.PutUint32(connReq[12:16], txID)
	if _, err := pc.WriteTo(connReq[:], dst); err != nil {
		return err
	}

	var resp [64]byte
	n, _, err := pc.ReadFrom(resp[:])
	if err != nil {
		return err
	}
	if n < 16 || binary.BigEndian.Uint32(resp[0:4]) != 0 || binary.BigEndian.Uint32(resp[4:8]) != txID {
		return errors.New("invalid UDP tracker connect response")
	}
	connID := binary.BigEndian.Uint64(resp[8:16])

	// BEP-15 Announce Request (98 bytes)
	_, _ = rand.Read(txIDBytes[:])
	txID = binary.BigEndian.Uint32(txIDBytes[:])
	var annReq [98]byte
	binary.BigEndian.PutUint64(annReq[0:8], connID)
	binary.BigEndian.PutUint32(annReq[8:12], 1) // announce
	binary.BigEndian.PutUint32(annReq[12:16], txID)
	copy(annReq[16:36], infoHash[:])
	copy(annReq[36:56], peerID[:])
	binary.BigEndian.PutUint64(annReq[56:64], 0)     // downloaded
	binary.BigEndian.PutUint64(annReq[64:72], 16384) // left
	binary.BigEndian.PutUint64(annReq[72:80], 0)     // uploaded
	binary.BigEndian.PutUint32(annReq[80:84], 2)     // started
	binary.BigEndian.PutUint32(annReq[84:88], 0)     // IP default
	binary.BigEndian.PutUint32(annReq[88:92], txID^0xa5a5a5a5)
	binary.BigEndian.PutUint32(annReq[92:96], 10)
	localPort := uint16(pc.LocalAddr().(*net.UDPAddr).Port)
	binary.BigEndian.PutUint16(annReq[96:98], localPort)

	if _, err := pc.WriteTo(annReq[:], dst); err != nil {
		return err
	}
	n, _, err = pc.ReadFrom(resp[:])
	if err != nil {
		return err
	}
	if n < 8 || binary.BigEndian.Uint32(resp[0:4]) != 1 || binary.BigEndian.Uint32(resp[4:8]) != txID {
		return errors.New("invalid UDP tracker announce response")
	}
	return nil
}

func announceHTTPTrackerBound(ctx context.Context, trURL string, infoHash, peerID [20]byte, httpClient *http.Client) error {
	sep := "?"
	if strings.Contains(trURL, "?") {
		sep = "&"
	}
	fullURL := fmt.Sprintf(
		"%s%sinfo_hash=%s&peer_id=%s&port=6881&uploaded=0&downloaded=0&left=16384&compact=1&event=started",
		trURL,
		sep,
		percentEncodeRaw20(infoHash),
		percentEncodeRaw20(peerID),
	)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "RStream/0.1")
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 8192))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP tracker status %d", resp.StatusCode)
	}
	return nil
}
