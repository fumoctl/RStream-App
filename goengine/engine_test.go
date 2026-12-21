package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
)

func TestRingStoragePinsEndsAndEvictsOldPieces(t *testing.T) {
	const pieceLen = 256 * 1024 // 256 KiB
	const numPieces = 32        // 8 MiB total
	// Budget = 5 MiB (20 pieces): 8 head + 8 tail pinned (16 pieces = 4 MiB) + 4 sliding pieces.
	rs := NewRingStorage(20 * pieceLen)
	rs.PinFileEnds(0, numPieces*pieceLen, pieceLen, numPieces)

	var evictedMu sync.Mutex
	evictedSet := make(map[int]bool)
	rs.SetEvictCallback(func(idx int) {
		evictedMu.Lock()
		evictedSet[idx] = true
		evictedMu.Unlock()
	})

	writePiece := func(idx int, fill byte) {
		rp := &ringPiece{rs: rs, index: idx, length: pieceLen}
		buf := bytes.Repeat([]byte{fill}, pieceLen)
		if _, err := rp.WriteAt(buf, 0); err != nil {
			t.Fatalf("WriteAt(%d): %v", idx, err)
		}
		if err := rp.MarkComplete(); err != nil {
			t.Fatalf("MarkComplete(%d): %v", idx, err)
		}
	}

	// Fill pinned head (0..7) and pinned tail (24..31).
	for i := 0; i < 8; i++ {
		writePiece(i, byte(i+1))
	}
	for i := 24; i < 32; i++ {
		writePiece(i, byte(i+1))
	}

	// Stream middle pieces 8..23 while advancing playhead.
	for i := 8; i < 24; i++ {
		rs.UpdatePlayhead(int64(i)*pieceLen, pieceLen, 2*pieceLen)
		writePiece(i, byte(i+1))
	}

	if rs.UsedBytes() > 20*pieceLen {
		t.Fatalf("ring exceeded budget: got %d > %d", rs.UsedBytes(), 20*pieceLen)
	}

	// Verify ALL pinned head (0..7) and tail (24..31) pieces remained complete and readable!
	checkComplete := func(idx int) {
		rp := &ringPiece{rs: rs, index: idx, length: pieceLen}
		if !rp.Completion().Complete {
			t.Fatalf("pinned piece %d was evicted!", idx)
		}
		got := make([]byte, 16)
		if _, err := rp.ReadAt(got, 0); err != nil || got[0] != byte(idx+1) {
			t.Fatalf("pinned piece %d corrupted or unreadable: err=%v", idx, err)
		}
	}
	for i := 0; i < 8; i++ {
		checkComplete(i)
	}
	for i := 24; i < 32; i++ {
		checkComplete(i)
	}

	// Verify an early unpinned middle piece (8) was evicted and marked incomplete for backward seek re-fetch.
	rp8 := &ringPiece{rs: rs, index: 8, length: pieceLen}
	if rp8.Completion().Complete {
		t.Fatalf("expected unpinned old piece 8 to be evicted and marked incomplete")
	}

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		evictedMu.Lock()
		seen8 := evictedSet[8]
		evictedMu.Unlock()
		if seen8 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	evictedMu.Lock()
	if !evictedSet[8] {
		t.Fatalf("expected async eviction callback for piece 8")
	}
	evictedMu.Unlock()
}

func TestVpnKillswitchFailClosedAndInterfaceValidation(t *testing.T) {
	defer func() {
		testInterfacesMu.Lock()
		testInterfacesSet = false
		testInterfacesList = nil
		testInterfacesMu.Unlock()
	}()

	// Case 1: Only LAN interface up, no VPN -> Killswitch MUST fail closed!
	testInterfacesMu.Lock()
	testInterfacesSet = true
	testInterfacesList = []NetworkInterface{
		{Name: "eth0", Addrs: []string{"192.168.1.20"}, IsUp: true, IsVpnLike: false, ifIndex: 2},
	}
	testInterfacesMu.Unlock()

	if _, err := resolveBinding(VpnPolicy{Killswitch: true}); err == nil {
		t.Fatal("expected killswitch with no VPN interface to fail closed")
	}

	// Case 2: ULA IPv6 sinkhole only (e.g. fd58::1 without global unicast or IPv4) -> MUST fail closed!
	if isGlobalUnicastV6(net.ParseIP("fd58::1")) {
		t.Fatal("ULA fd58::1 must NOT be treated as global unicast IPv6")
	}
	if isGlobalUnicastV6(net.ParseIP("fe80::1")) {
		t.Fatal("link-local fe80::1 must NOT be treated as global unicast IPv6")
	}
	if !isGlobalUnicastV6(net.ParseIP("2606:4700:4700::1111")) {
		t.Fatal("2606:4700:4700::1111 must be treated as global unicast IPv6")
	}

	// Case 3: Active WireGuard interface wg0 with usable IP -> Killswitch succeeds and binds wg0!
	testInterfacesMu.Lock()
	testInterfacesList = []NetworkInterface{
		{Name: "eth0", Addrs: []string{"192.168.1.20"}, IsUp: true, IsVpnLike: false, ifIndex: 2},
		{Name: "wg0", Addrs: []string{"10.66.66.2"}, IsUp: true, IsVpnLike: true, ifIndex: 9},
	}
	testInterfacesMu.Unlock()

	b, err := resolveBinding(VpnPolicy{Killswitch: true})
	if err != nil {
		t.Fatalf("expected killswitch with wg0 up to succeed: %v", err)
	}
	if b.IfaceName != "wg0" || !b.IPv4.Equal(net.IPv4(10, 66, 66, 2)) {
		t.Fatalf("unexpected resolved binding: %+v", b)
	}

	// Case 4: wg0 drops -> checkBindingStillValid immediately trips killswitch!
	testInterfacesMu.Lock()
	testInterfacesList = []NetworkInterface{
		{Name: "eth0", Addrs: []string{"192.168.1.20"}, IsUp: true, IsVpnLike: false, ifIndex: 2},
	}
	testInterfacesMu.Unlock()
	if err := checkBindingStillValid(VpnPolicy{Killswitch: true}, b); err == nil {
		t.Fatal("expected checkBindingStillValid to fail when wg0 drops")
	}

	// Case 5: Windows AmneziaVPN / AmneziaWG adapter names and descriptions are detected as VPN-like.
	for _, vpnName := range []string{"AmneziaVPN", "AmneziaWG Tunnel", "WireGuard Tunnel", "Wintun Userspace Tunnel"} {
		if !isVpnInterfaceName(vpnName) {
			t.Fatalf("expected %q to be classified as VPN-like", vpnName)
		}
	}
	if isVpnInterfaceName("Ethernet") || isVpnInterfaceName("Wi-Fi") {
		t.Fatal("LAN/Wi-Fi names must not be classified as VPN-like")
	}
}

func TestLoopbackSwarmRingStreamAndResumableDownload(t *testing.T) {
	tmp := t.TempDir()
	seedDir := filepath.Join(tmp, "seeder")
	if err := os.MkdirAll(seedDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Create a synthetic 1 MiB .mp4 file to seed locally over 127.0.0.1.
	payload := make([]byte, 1024*1024)
	for i := range payload {
		payload[i] = byte((i * 31) ^ (i >> 8))
	}
	videoPath := filepath.Join(seedDir, "Sample.Show.S01E02.1080p.mp4")
	if err := os.WriteFile(videoPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	info := metainfo.Info{
		PieceLength: 64 * 1024,
	}
	if err := info.BuildFromFilePath(videoPath); err != nil {
		t.Fatal(err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	mi := metainfo.MetaInfo{InfoBytes: infoBytes}
	infoHash := mi.HashInfoBytes()

	seedCfg := torrent.NewDefaultClientConfig()
	seedCfg.DataDir = seedDir
	seedCfg.DefaultStorage = storage.NewFile(seedDir)
	seedCfg.Seed = true
	seedCfg.NoDHT = true
	seedCfg.DisableIPv6 = true
	seedCfg.NoDefaultPortForwarding = true
	seedCfg.SetListenAddr("127.0.0.1:0")

	seeder, err := torrent.NewClient(seedCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer seeder.Close()

	st, err := seeder.AddTorrent(&mi)
	if err != nil {
		t.Fatal(err)
	}
	st.VerifyDataContext(context.Background())

	// Spin up a tiny local HTTP tracker that returns the seeder's 127.0.0.1:<port> compact peer!
	seedPort := seeder.LocalPort()
	trackerLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer trackerLn.Close()
	peerCompact := []byte{127, 0, 0, 1, byte(seedPort >> 8), byte(seedPort & 0xff)}
	trackerSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			respBytes, _ := bencode.Marshal(map[string]any{
				"interval": 60,
				"peers":    peerCompact,
			})
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(respBytes)
		}),
	}
	go func() { _ = trackerSrv.Serve(trackerLn) }()
	defer trackerSrv.Close()

	trackerURL := fmt.Sprintf("http://%s/announce", trackerLn.Addr().String())

	// 1) Test ring-buffered HTTP Range streaming via dispatchTorrentRPC("prepare", ...)
	prepReq := fmt.Sprintf(
		`{"engine_id":"test-stream","stream":{"infoHash":%q,"sources":[%q],"episodeHint":"S01E02","ringBudgetBytes":524288,"metadataTimeoutSecs":15}}`,
		infoHash.HexString(),
		"tracker:"+trackerURL,
	)
	outJSON, status := dispatchTorrentRPC("prepare", prepReq)
	if status != 200 {
		t.Fatalf("prepare failed (%d): %s", status, outJSON)
	}

	eng := getEngine("test-stream")
	defer eng.stopAll()
	streamURL := eng.activeLease.response["url"].(string)

	// Fetch a middle byte range (HTTP 206 Partial Content) to verify Range streaming + moov/seek!
	req, err := http.NewRequest(http.MethodGet, streamURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Range", "bytes=100000-299999")
	httpResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer httpResp.Body.Close()
	if httpResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("expected 206 Partial Content, got %d", httpResp.StatusCode)
	}
	sliceData, err := io.ReadAll(httpResp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(sliceData, payload[100000:300000]) {
		t.Fatal("streamed HTTP Range bytes did not match seeded file!")
	}

	// 2) Test resumable file download via dispatchTorrentRPC("download_start", ...)
	destPath := filepath.Join(tmp, "out", "saved.mp4")
	dlCache := filepath.Join(tmp, "dl-cache")
	dlReq := fmt.Sprintf(
		`{"engine_id":"test-dl","job_id":"job-1","cache_dir":%q,"dest_path":%q,"stream":{"infoHash":%q,"sources":[%q],"metadataTimeoutSecs":15}}`,
		dlCache, destPath, infoHash.HexString(), trackerURL,
	)
	if out, stCode := dispatchTorrentRPC("download_start", dlReq); stCode != 200 {
		t.Fatalf("download_start failed (%d): %s", stCode, out)
	}

	deadline := time.Now().Add(15 * time.Second)
	finished := false
	for time.Now().Before(deadline) {
		downloadsMu.Lock()
		job := downloads["job-1"]
		downloadsMu.Unlock()
		job.mu.Lock()
		done := job.finished
		errStr := job.errStr
		job.mu.Unlock()
		if errStr != "" {
			t.Fatalf("download failed: %s", errStr)
		}
		if done {
			finished = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !finished {
		t.Fatal("timed out waiting for download_start to finish")
	}

	gotSaved, err := os.ReadFile(destPath)
	if err != nil {
		t.Fatalf("failed reading saved file: %v", err)
	}
	if !bytes.Equal(gotSaved, payload) {
		t.Fatal("downloaded file content mismatch!")
	}
}

func TestPickTargetPathAnimePacksAndKitsuHints(t *testing.T) {
	paths := []string{
		"Series Alpha (Seasons 1-2 + OVAs)/Extras/[GroupA] Series Alpha - NCOP1 [1080p].mkv",
		"Series Alpha (Seasons 1-2 + OVAs)/Extras/[GroupA] Series Alpha - SP02 [1080p].mkv",
		"Series Alpha (Seasons 1-2 + OVAs)/Series Alpha/[GroupA] Series Alpha - 01 [1080p].mkv",
		"Series Alpha (Seasons 1-2 + OVAs)/Series Alpha/[GroupA] Series Alpha - 02 [1080p].mkv",
		"Series Alpha (Seasons 1-2 + OVAs)/Series Alpha Sequel/[GroupA] Series Alpha Sequel - 01 [1080p].mkv",
		"Series Alpha (Seasons 1-2 + OVAs)/Series Alpha Sequel/[GroupA] Series Alpha Sequel - 02 [1080p].mkv",
		"Series Alpha (Seasons 1-2 + OVAs)/Movie/Series Alpha The Motion Picture 2007 1080p.mkv",
	}
	// Make the feature and Season 2 files larger so fallback-to-largest would pick the wrong file!
	lengths := []int64{
		90_000_000,
		250_000_000,
		280_000_000,
		240_000_000,
		310_000_000,
		320_000_000,
		2_000_000_000,
	}

	if idx, err := pickTargetPath(paths, lengths, nil, "S01E02"); err != nil || idx != 3 {
		t.Fatalf("expected S01E02 -> idx 3 (%s), got %d (err=%v)", paths[3], idx, err)
	}
	if idx, err := pickTargetPath(paths, lengths, nil, "S02E02"); err != nil || idx != 5 {
		t.Fatalf("expected S02E02 -> idx 5 (%s), got %d (err=%v)", paths[5], idx, err)
	}
	if idx, err := pickTargetPath(paths, lengths, nil, "kitsu:101:2"); err != nil || (idx != 3 && idx != 5) {
		t.Fatalf("expected kitsu:101:2 to match episode 2 (never S101 fallback to feature idx 6), got %d (err=%v)", idx, err)
	}

	folderSeasons := []string{
		"Show [S01-S02]/Season 1/02.mkv",
		"Show [S01-S02]/Season 2/02.mkv",
	}
	folderLens := []int64{200_000_000, 350_000_000}
	if idx, err := pickTargetPath(folderSeasons, folderLens, nil, "S01E02"); err != nil || idx != 0 {
		t.Fatalf("expected Season 1/02.mkv -> idx 0, got %d (err=%v)", idx, err)
	}
	if idx, err := pickTargetPath(folderSeasons, folderLens, nil, "S02E02"); err != nil || idx != 1 {
		t.Fatalf("expected Season 2/02.mkv -> idx 1, got %d (err=%v)", idx, err)
	}

	continuousPack := []string{
		"[Batch] Series Gamma/[GroupA] Series Gamma - 01 (1080p).mkv",
		"[Batch] Series Gamma/[GroupA] Series Gamma - 25 (1080p).mkv",
	}
	contLens := []int64{1_400_000_000, 1_350_000_000}
	if idx, err := pickTargetPath(continuousPack, contLens, nil, "S02E01#25"); err != nil || idx != 1 {
		t.Fatalf("expected S02E01#25 -> idx 1 (- 25), got %d (err=%v)", idx, err)
	}
}
