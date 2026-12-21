package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
)

const (
	defaultMetadataTimeout = 90 * time.Second
	streamReadaheadBytes   = 16 * 1024 * 1024 // 16 MiB
)

var publicTrackers = []string{
	"udp://tracker.opentrackr.org:1337/announce",
	"http://tracker.opentrackr.org:1337/announce",
	"udp://open.demonii.com:1337/announce",
	"udp://open.stealth.si:80/announce",
	"udp://exodus.desync.com:6969/announce",
	"udp://tracker.torrent.eu.org:451/announce",
	"udp://tracker.openbittorrent.com:6969/announce",
	"udp://opentracker.io:6969/announce",
	"udp://explodie.org:6969/announce",
	"udp://tracker.dler.org:6969/announce",
	"https://tracker.tamersunion.org:443/announce",
}

var videoExtensions = map[string]string{
	".mkv":  "video/x-matroska",
	".mp4":  "video/mp4",
	".m4v":  "video/mp4",
	".webm": "video/webm",
	".avi":  "video/x-msvideo",
	".mov":  "video/quicktime",
	".ts":   "video/mp2t",
	".m2ts": "video/mp2t",
	".mpg":  "video/mpeg",
	".mpeg": "video/mpeg",
	".wmv":  "video/x-ms-wmv",
	".flv":  "video/x-flv",
	".ogv":  "video/ogg",
	".3gp":  "video/3gpp",
}

type engineInstance struct {
	mu          sync.Mutex
	policy      VpnPolicy
	prepMu      sync.Mutex
	prepCancel  context.CancelFunc
	prepEpoch   uint64
	activeLease *streamLease
	probeMu     sync.Mutex
	probe       leakProbeState
}

type leakProbeState struct {
	status    LeakProbeStatus
	expiresAt time.Time
	cancel    context.CancelFunc
	runID     uint64
}

type streamLease struct {
	leaseID  string
	session  *boundSession
	ring     *RingStorage
	httpSrv  *http.Server
	listener net.Listener
	response map[string]any
}

func (sl *streamLease) Close() {
	if sl == nil {
		return
	}
	if sl.httpSrv != nil {
		_ = sl.httpSrv.Close()
	}
	if sl.listener != nil {
		_ = sl.listener.Close()
	}
	if sl.session != nil {
		sl.session.Close()
	}
	if sl.ring != nil {
		_ = sl.ring.Close()
	}
}

type activeDownloadJob struct {
	mu          sync.Mutex
	closeOnce   sync.Once
	jobID       string
	engineID    string
	resumeDir   string
	destPath    string
	session     *boundSession
	fileStorage storage.ClientImplCloser
	pieceComp   storage.PieceCompletion
	cancel      context.CancelFunc
	active      bool
	finished    bool
	paused      bool
	cancelled   bool
	downloaded  uint64
	total       uint64
	finalBytes  uint64
	errStr      string
}

var (
	enginesMu   sync.Mutex
	enginesMap  = make(map[string]*engineInstance)
	downloadsMu sync.Mutex
	downloads   = make(map[string]*activeDownloadJob)
)

func getEngine(engineID string) *engineInstance {
	if strings.TrimSpace(engineID) == "" {
		engineID = "default"
	}
	enginesMu.Lock()
	defer enginesMu.Unlock()
	eng, ok := enginesMap[engineID]
	if !ok {
		eng = &engineInstance{}
		enginesMap[engineID] = eng
	}
	return eng
}

func shutdownAllTorrentEngines() {
	enginesMu.Lock()
	list := make([]*engineInstance, 0, len(enginesMap))
	for _, e := range enginesMap {
		list = append(list, e)
	}
	enginesMu.Unlock()

	for _, e := range list {
		e.stopAll()
		e.stopLeakProbe("engine shutdown")
	}

	downloadsMu.Lock()
	jobs := make([]*activeDownloadJob, 0, len(downloads))
	for _, j := range downloads {
		jobs = append(jobs, j)
	}
	downloadsMu.Unlock()
	for _, j := range jobs {
		stopDownloadJob(j.jobID, true)
	}
}

func (e *engineInstance) getPolicy() VpnPolicy {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.policy
}

func (e *engineInstance) setPolicy(p VpnPolicy) {
	p = normalizePolicy(p)
	e.mu.Lock()
	changed := e.policy != p
	e.policy = p
	e.mu.Unlock()
	if !changed {
		return
	}
	e.stopAll()
	e.stopLeakProbe("VPN policy changed; leak probe stopped")

	// Also stop any running downloads owned by this engine if VPN policy changed mid-flight.
	downloadsMu.Lock()
	var affected []string
	for id, job := range downloads {
		job.mu.Lock()
		if job.engineID == "" || job.active {
			affected = append(affected, id)
		}
		job.mu.Unlock()
	}
	downloadsMu.Unlock()
	for _, id := range affected {
		stopDownloadJob(id, true)
	}
}

func (e *engineInstance) stopAll() {
	e.prepMu.Lock()
	e.prepEpoch++
	if e.prepCancel != nil {
		e.prepCancel()
		e.prepCancel = nil
	}
	e.prepMu.Unlock()

	e.mu.Lock()
	lease := e.activeLease
	e.activeLease = nil
	e.mu.Unlock()
	if lease != nil {
		lease.Close()
	}
}

func (e *engineInstance) stopLease(leaseID string) {
	if strings.TrimSpace(leaseID) == "" {
		return
	}
	e.mu.Lock()
	var target *streamLease
	if e.activeLease != nil && e.activeLease.leaseID == leaseID {
		target = e.activeLease
		e.activeLease = nil
	}
	e.mu.Unlock()
	if target != nil {
		target.Close()
	}
}

type streamInput struct {
	InfoHash        string   `json:"infoHash"`
	FileIdx         *int     `json:"fileIdx"`
	Sources         []string `json:"sources"`
	EpisodeHint     string   `json:"episodeHint"`
	RingBudgetBytes int64    `json:"ringBudgetBytes"`
	MetadataTimeout int      `json:"metadataTimeoutSecs"`
}

func parseStreamSpec(in streamInput) (metainfo.Hash, [][]string, []string, error) {
	raw := strings.ToLower(strings.TrimSpace(in.InfoHash))
	if len(raw) != 40 {
		return metainfo.Hash{}, nil, nil, errors.New("infoHash must be a 40-character hex SHA-1 digest")
	}
	hb, err := hex.DecodeString(raw)
	if err != nil || len(hb) != 20 {
		return metainfo.Hash{}, nil, nil, errors.New("infoHash is not valid hexadecimal")
	}
	var h metainfo.Hash
	copy(h[:], hb)

	seen := make(map[string]bool)
	var trackers []string
	var ignored []string
	for _, src := range in.Sources {
		s := strings.TrimSpace(src)
		if s == "" {
			continue
		}
		if strings.HasPrefix(s, "tracker:") {
			s = strings.TrimSpace(strings.TrimPrefix(s, "tracker:"))
		}
		if strings.HasPrefix(s, "udp://") || strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://") {
			if !seen[s] {
				seen[s] = true
				trackers = append(trackers, s)
			}
		} else {
			ignored = append(ignored, src)
		}
	}
	for _, pub := range publicTrackers {
		if !seen[pub] {
			seen[pub] = true
			trackers = append(trackers, pub)
		}
	}
	tiers := make([][]string, 0, len(trackers))
	for _, tr := range trackers {
		tiers = append(tiers, []string{tr})
	}
	return h, tiers, ignored, nil
}

func isVideoFileName(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	_, ok := videoExtensions[ext]
	return ok
}

func mimeForFileName(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if m, ok := videoExtensions[ext]; ok {
		return m
	}
	if m := mime.TypeByExtension(ext); m != "" {
		return m
	}
	return "application/octet-stream"
}

var (
	reAnimeIDHint     = regexp.MustCompile(`(?i)^(?:kitsu|mal|anilist|anidb):[^:]+:0*(\d+)$`)
	reSeasonEpHint    = regexp.MustCompile(`(?i)s0*(\d+)[\s._-]*e0*(\d+)`)
	reColonEpHint     = regexp.MustCompile(`:(\d+):(\d+)$`)
	reEpOnlyHint      = regexp.MustCompile(`(?i)^(?:e(?:p(?:isode)?)?[\s._-]*)?0*(\d+)$`)
	reMultiSeasonPath = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:s|seasons?)\s*0*\d{1,2}\s*(?:[-~+&/]|to)\s*s?0*\d{1,2}(?:$|[^a-z0-9])`)
	rePathSeasonWord  = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:season|saison)\s*0*(\d{1,2})(?:$|[^a-z0-9])|(?:^|[^a-z0-9])0*(\d{1,2})(?:st|nd|rd|th)\s+season(?:$|[^a-z0-9])`)
	rePathSOnly       = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])s0*(\d{1,2})(?:v\d+)?(?:$|[^a-z0-9])`)
	reAnimeExtraBase  = regexp.MustCompile(`(?i)(?:^|[\s._\-\[\(])(?:ncop|nced|op|ed|pv|cm|sp|ova|oad|oav)\d{0,2}(?:v\d+)?(?:$|[\s._\-\]\)])|(?:^|[\s._\-\[\(])(?:recap|preview|menu|trailer|special(?:\s*\d+)?)(?:$|[\s._\-\]\)])|\b(?:the[\s._-]+)?(?:movie|motion[\s._-]+picture|bdmv)\b`)
	reBracketOrParen  = regexp.MustCompile(`\[[^\[\]]*\]|\([^\(\)]*\)`)
	reEpKeywordBase   = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:ep\.?|episode|capitulo)[\s._-]*0*(\d{1,4})(?:v\d+)?(?:$|[^a-z0-9])`)
	reNonAlnumSplit   = regexp.MustCompile(`[^a-zA-Z0-9]+`)
	reTechTokenGo     = regexp.MustCompile(`(?i)^(?:480p|576p|720p|1080p|1440p|2160p|4k|8k|uhd|fhd|hd|\d{3,4}x\d{3,4}|bd|bdrip|brrip|bluray|blu|web|webdl|webrip|hdtv|dvdrip|remux|bdremux|x264|x265|h264|h265|hevc|avc|av1|10bit|hi10p|hi10|8bit|hdr\d*|dv|dovi|sdr|aac\d*|flac\d*|flacx\d|opus\d*|ac3|eac3|ddp?\d*|dts|truehd|dual|multi|dub|sub|subs|subbed)$`)
)

func detectSegmentSeason(seg string) (int, bool) {
	if reMultiSeasonPath.MatchString(seg) {
		return 0, false
	}
	if m := rePathSeasonWord.FindStringSubmatch(seg); len(m) == 3 {
		raw := m[1]
		if raw == "" {
			raw = m[2]
		}
		if n, err := strconv.Atoi(raw); err == nil {
			return n, true
		}
	}
	if m := rePathSOnly.FindStringSubmatch(seg); len(m) == 2 {
		if n, err := strconv.Atoi(m[1]); err == nil {
			return n, true
		}
	}
	return 0, false
}

func detectPathSeason(relPath string) (int, bool) {
	parts := strings.Split(strings.ReplaceAll(relPath, "\\", "/"), "/")
	// Walk from innermost file/subfolder outward so a root multi-season pack folder never shadows a `Season 1/` subfolder.
	for i := len(parts) - 1; i >= 0; i-- {
		if s, ok := detectSegmentSeason(parts[i]); ok {
			return s, true
		}
	}
	return 0, false
}

func parseAnimeBaseEpisode(baseName string) (ep int, stem string, ok bool) {
	ext := filepath.Ext(baseName)
	noExt := strings.TrimSuffix(baseName, ext)
	if m := reEpKeywordBase.FindStringSubmatchIndex(noExt); m != nil {
		num, err := strconv.Atoi(noExt[m[2]:m[3]])
		if err == nil && num > 0 {
			pref := reBracketOrParen.ReplaceAllString(noExt[:m[0]], " ")
			toks := reNonAlnumSplit.Split(strings.ToLower(pref), -1)
			var clean []string
			for _, tk := range toks {
				if tk != "" {
					clean = append(clean, tk)
				}
			}
			return num, strings.Join(clean, " "), true
		}
	}
	cleaned := reBracketOrParen.ReplaceAllString(noExt, " ")
	rawToks := reNonAlnumSplit.Split(cleaned, -1)
	var cut []string
	for _, tk := range rawToks {
		if tk == "" {
			continue
		}
		if len(cut) > 0 && reTechTokenGo.MatchString(tk) {
			break
		}
		cut = append(cut, tk)
	}
	for len(cut) > 1 {
		last := strings.ToLower(cut[len(cut)-1])
		if last == "rev" || last == "proper" || last == "repack" || (strings.HasPrefix(last, "v") && len(last) <= 3 && last[1] >= '0' && last[1] <= '9') {
			cut = cut[:len(cut)-1]
			continue
		}
		break
	}
	if len(cut) >= 2 {
		if val, err := strconv.Atoi(cut[len(cut)-1]); err == nil && val > 0 && val <= 1999 && !(val >= 1900 && val <= 2099) {
			var stemToks []string
			for _, tk := range cut[:len(cut)-1] {
				if y, yerr := strconv.Atoi(tk); yerr == nil && y >= 1900 && y <= 2099 && len(stemToks) > 0 {
					continue
				}
				stemToks = append(stemToks, strings.ToLower(tk))
			}
			return val, strings.Join(stemToks, " "), true
		}
	}
	// Standalone numeric filename inside a season folder (e.g. `Season 1/02.mkv`).
	if len(cut) == 1 {
		if val, err := strconv.Atoi(cut[0]); err == nil && val > 0 && val <= 999 {
			return val, "", true
		}
	}
	return 0, "", false
}

func pickTargetPath(paths []string, lengths []int64, fileIdx *int, episodeHint string) (int, error) {
	if len(paths) == 0 {
		return -1, errors.New("torrent contains no files")
	}
	if fileIdx != nil && *fileIdx >= 0 && *fileIdx < len(paths) {
		if len(paths) == 1 || isVideoFileName(paths[*fileIdx]) || lengths[*fileIdx] > 0 {
			return *fileIdx, nil
		}
	}

	hint := strings.TrimSpace(episodeHint)
	if hint != "" {
		var season, ep, absEp int
		hasSE := false
		if baseHint, absPart, ok := strings.Cut(hint, "#"); ok {
			hint = strings.TrimSpace(baseHint)
			absEp, _ = strconv.Atoi(strings.TrimSpace(absPart))
		}
		if m := reAnimeIDHint.FindStringSubmatch(hint); len(m) == 2 {
			ep, _ = strconv.Atoi(m[1])
		} else if m := reSeasonEpHint.FindStringSubmatch(hint); len(m) == 3 {
			season, _ = strconv.Atoi(m[1])
			ep, _ = strconv.Atoi(m[2])
			hasSE = true
		} else if m := reColonEpHint.FindStringSubmatch(hint); len(m) == 3 {
			season, _ = strconv.Atoi(m[1])
			ep, _ = strconv.Atoi(m[2])
			hasSE = true
		} else if m := reEpOnlyHint.FindStringSubmatch(hint); len(m) == 2 {
			ep, _ = strconv.Atoi(m[1])
		}

		if hasSE && ep > 0 {
			pat := regexp.MustCompile(fmt.Sprintf(`(?i)(?:^|[^a-z0-9])(?:s0*%d[\s._-]*e0*%d|0*%dx0*%d)(?:v\d+)?(?:$|[^a-z0-9])`, season, ep, season, ep))
			bestIdx := -1
			for idx, p := range paths {
				if isVideoFileName(p) && pat.MatchString(p) {
					if bestIdx < 0 || lengths[idx] > lengths[bestIdx] {
						bestIdx = idx
					}
				}
			}
			if bestIdx >= 0 {
				return bestIdx, nil
			}
			if absEp > ep {
				absPat := regexp.MustCompile(fmt.Sprintf(`(?i)(?:^|[^a-z0-9])s0*(?:1|%d)[\s._-]*e0*%d(?:v\d+)?(?:$|[^a-z0-9])`, season, absEp))
				for idx, p := range paths {
					if isVideoFileName(p) && absPat.MatchString(p) {
						if bestIdx < 0 || lengths[idx] > lengths[bestIdx] {
							bestIdx = idx
						}
					}
				}
				if bestIdx >= 0 {
					return bestIdx, nil
				}
			}
		}

		if ep > 0 {
			type cand struct {
				idx         int
				seasonExact bool
				isAbsMatch  bool
				stem        string
				length      int64
			}
			var cands []cand
			shortestStem := -1
			for idx, p := range paths {
				if !isVideoFileName(p) {
					continue
				}
				base := filepath.Base(strings.ReplaceAll(p, "\\", "/"))
				noExt := strings.TrimSuffix(base, filepath.Ext(base))
				if (!hasSE || season > 0) && reAnimeExtraBase.MatchString(noExt) {
					continue
				}
				pSeason, pHasSeason := detectPathSeason(p)
				gotEp, stem, ok := parseAnimeBaseEpisode(base)
				if !ok {
					continue
				}
				isAbs := absEp > ep && gotEp == absEp
				if gotEp != ep && !isAbs {
					continue
				}
				if hasSE && pHasSeason && pSeason != season && !(isAbs && pSeason == 1) {
					continue
				}
				if stem != "" && (shortestStem < 0 || len(stem) < shortestStem) {
					shortestStem = len(stem)
				}
				cands = append(cands, cand{
					idx:         idx,
					seasonExact: hasSE && pHasSeason && pSeason == season,
					isAbsMatch:  isAbs,
					stem:        stem,
					length:      lengths[idx],
				})
			}
			if len(cands) > 0 {
				best := cands[0]
				better := func(a, b cand) bool {
					if a.seasonExact != b.seasonExact {
						return a.seasonExact
					}
					if a.isAbsMatch != b.isAbsMatch {
						return a.isAbsMatch
					}
					if hasSE && shortestStem > 0 && a.stem != "" && b.stem != "" && len(a.stem) != len(b.stem) {
						if season <= 1 {
							return len(a.stem) < len(b.stem)
						}
						aSeq := len(a.stem) > shortestStem
						bSeq := len(b.stem) > shortestStem
						if aSeq != bSeq {
							return aSeq
						}
					}
					return a.length > b.length
				}
				for _, c := range cands[1:] {
					if better(c, best) {
						best = c
					}
				}
				return best.idx, nil
			}
		}
	}

	bestVideoIdx := -1
	largestAnyIdx := 0
	for idx, p := range paths {
		if lengths[idx] > lengths[largestAnyIdx] {
			largestAnyIdx = idx
		}
		if isVideoFileName(p) {
			if bestVideoIdx < 0 || lengths[idx] > lengths[bestVideoIdx] {
				bestVideoIdx = idx
			}
		}
	}
	if bestVideoIdx >= 0 {
		return bestVideoIdx, nil
	}
	return largestAnyIdx, nil
}

func selectTargetFile(t *torrent.Torrent, fileIdx *int, episodeHint string) (*torrent.File, int, error) {
	files := t.Files()
	paths := make([]string, len(files))
	lengths := make([]int64, len(files))
	for i, f := range files {
		paths[i] = f.DisplayPath()
		lengths[i] = f.Length()
	}
	idx, err := pickTargetPath(paths, lengths, fileIdx, episodeHint)
	if err != nil {
		return nil, -1, err
	}
	return files[idx], idx, nil
}

type ringTrackingReadSeeker struct {
	reader      torrent.Reader
	ring        *RingStorage
	fileOffset  int64
	fileLength  int64
	pieceLength int64
	curPos      int64
}

func (r *ringTrackingReadSeeker) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if n > 0 {
		r.curPos += int64(n)
		r.ring.UpdatePlayhead(r.fileOffset+r.curPos, r.pieceLength, streamReadaheadBytes)
	}
	return n, err
}

func (r *ringTrackingReadSeeker) Seek(offset int64, whence int) (int64, error) {
	pos, err := r.reader.Seek(offset, whence)
	if err == nil {
		r.curPos = pos
		r.ring.UpdatePlayhead(r.fileOffset+pos, r.pieceLength, streamReadaheadBytes)
	}
	return pos, err
}

func randomHexToken(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (e *engineInstance) prepare(in streamInput) (map[string]any, error) {
	infoHash, trackers, ignored, err := parseStreamSpec(in)
	if err != nil {
		return nil, err
	}
	policy := e.getPolicy()
	// Fail-closed check upfront before tearing down or allocating anything.
	if _, err := resolveBinding(policy); err != nil {
		return nil, err
	}

	e.prepMu.Lock()
	if e.prepCancel != nil {
		e.prepCancel()
	}
	e.prepEpoch++
	myEpoch := e.prepEpoch
	timeout := defaultMetadataTimeout
	if in.MetadataTimeout > 0 {
		timeout = time.Duration(in.MetadataTimeout) * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	e.prepCancel = cancel
	e.prepMu.Unlock()
	defer cancel()

	// Tear down any previous streaming lease on this engine before binding the new one.
	e.mu.Lock()
	prev := e.activeLease
	e.activeLease = nil
	e.mu.Unlock()
	if prev != nil {
		prev.Close()
	}

	if ctx.Err() != nil {
		return nil, errors.New("torrent preparation cancelled")
	}

	budget := in.RingBudgetBytes
	if budget <= 0 {
		if runtime.GOOS == "android" {
			budget = defaultAndroidRingBudget
		} else {
			budget = defaultDesktopRingBudget
		}
	}
	ring := NewRingStorage(budget)
	cfg := torrent.NewDefaultClientConfig()
	cfg.DefaultStorage = ring
	cfg.Seed = false

	sess, err := newBoundTorrentClient(ctx, cfg, policy)
	if err != nil {
		_ = ring.Close()
		return nil, err
	}

	t, _ := sess.client.AddTorrentOpt(torrent.AddTorrentOpts{
		InfoHash:  infoHash,
		Storage:   ring,
		ChunkSize: 16 * 1024,
	})
	t.AddTrackers(trackers)

	ring.SetEvictCallback(func(pieceIdx int) {
		if pieceIdx >= 0 && pieceIdx < t.NumPieces() {
			t.Piece(pieceIdx).UpdateCompletion()
		}
	})

	select {
	case <-ctx.Done():
		sess.Close()
		_ = ring.Close()
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, errors.New("torrent metadata timeout (no peers responded in time)")
		}
		return nil, errors.New("torrent preparation cancelled")
	case <-sess.closedCh:
		_ = ring.Close()
		if kerr := sess.KillError(); kerr != nil {
			return nil, kerr
		}
		return nil, errors.New("torrent session closed during preparation")
	case <-t.GotInfo():
	}

	targetFile, selectedIdx, err := selectTargetFile(t, in.FileIdx, in.EpisodeHint)
	if err != nil {
		sess.Close()
		_ = ring.Close()
		return nil, err
	}

	info := t.Info()
	pieceLen := info.PieceLength
	ring.PinFileEnds(targetFile.Offset(), targetFile.Length(), pieceLen, t.NumPieces())
	ring.UpdatePlayhead(targetFile.Offset(), pieceLen, streamReadaheadBytes)

	// Start loopback HTTP Range server on 127.0.0.1:0.
	httpLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		sess.Close()
		_ = ring.Close()
		return nil, err
	}
	leaseID := randomHexToken(16)
	streamPath := "/stream/" + leaseID
	fileName := filepath.Base(targetFile.DisplayPath())
	mimeType := mimeForFileName(fileName)
	fileLen := targetFile.Length()
	fileOff := targetFile.Offset()

	mux := http.NewServeMux()
	mux.HandleFunc(streamPath, func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodGet && req.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		select {
		case <-sess.closedCh:
			http.Error(w, "VPN killswitch closed torrent stream", http.StatusServiceUnavailable)
			return
		default:
		}
		w.Header().Set("Content-Type", mimeType)
		w.Header().Set("Accept-Ranges", "bytes")
		if req.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.FormatInt(fileLen, 10))
			w.WriteHeader(http.StatusOK)
			return
		}

		tr := targetFile.NewReader()
		defer tr.Close()
		tr.SetResponsive()
		tr.SetReadahead(streamReadaheadBytes)
		tr.SetContext(req.Context())

		seeker := &ringTrackingReadSeeker{
			reader:      tr,
			ring:        ring,
			fileOffset:  fileOff,
			fileLength:  fileLen,
			pieceLength: pieceLen,
		}
		http.ServeContent(w, req, fileName, time.Time{}, seeker)
	})

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		_ = srv.Serve(httpLn)
	}()

	authority := httpLn.Addr().String()
	resp := map[string]any{
		"url":                  fmt.Sprintf("http://%s%s", authority, streamPath),
		"lease_id":             leaseID,
		"mime_type":            mimeType,
		"file_name":            fileName,
		"file_length":          fileLen,
		"file_index":           selectedIdx,
		"info_hash":            strings.ToLower(strings.TrimSpace(in.InfoHash)),
		"transport":            "bittorrent-v1",
		"cache_reserved_bytes": budget,
		"ignored_sources":      ignored,
	}

	lease := &streamLease{
		leaseID:  leaseID,
		session:  sess,
		ring:     ring,
		httpSrv:  srv,
		listener: httpLn,
		response: resp,
	}

	// Verify we weren't superseded or stopped while finishing setup.
	e.prepMu.Lock()
	stale := e.prepEpoch != myEpoch
	e.prepMu.Unlock()
	if stale {
		lease.Close()
		return nil, errors.New("torrent preparation cancelled")
	}

	e.mu.Lock()
	if e.activeLease != nil {
		e.activeLease.Close()
	}
	e.activeLease = lease
	e.mu.Unlock()

	return resp, nil
}

// --- Resumable Persistent File Downloads ---

type downloadStartRequest struct {
	EngineID    string      `json:"engine_id"`
	JobID       string      `json:"job_id"`
	CacheDir    string      `json:"cache_dir"`
	DestPath    string      `json:"dest_path"`
	Stream      streamInput `json:"stream"`
	EpisodeHint string      `json:"episode_hint"`
}

func resumableDirForJob(cacheDir, jobID string) string {
	sum := sha256.Sum256([]byte(jobID))
	return filepath.Join(cacheDir, "torrent-v1", "resumable-"+hex.EncodeToString(sum[:24]))
}

func copyFileAtomic(src, dst string) (uint64, error) {
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return 0, err
	}
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()

	tmp := dst + ".tmp-commit"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(out, in)
	if err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return 0, err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return 0, err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return 0, err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return 0, err
	}
	return uint64(n), nil
}

func startDownloadJob(req downloadStartRequest) error {
	if strings.TrimSpace(req.JobID) == "" {
		return errors.New("job_id must not be empty")
	}
	if strings.TrimSpace(req.DestPath) == "" {
		return errors.New("dest_path must not be empty")
	}
	infoHash, trackers, _, err := parseStreamSpec(req.Stream)
	if err != nil {
		return err
	}
	eng := getEngine(req.EngineID)
	policy := eng.getPolicy()
	if _, err := resolveBinding(policy); err != nil {
		return err
	}

	// Ensure any prior instance of this jobID is cleanly stopped before re-opening BoltDB.
	stopDownloadJob(req.JobID, true)

	resumeDir := resumableDirForJob(req.CacheDir, req.JobID)
	if err := os.MkdirAll(resumeDir, 0o700); err != nil {
		return err
	}
	pc, err := storage.NewBoltPieceCompletion(resumeDir)
	if err != nil {
		return fmt.Errorf("failed to open resumable piece database: %w", err)
	}
	fileStore := storage.NewFileOpts(storage.NewFileClientOpts{
		ClientBaseDir:   resumeDir,
		PieceCompletion: pc,
		DisableMmap:     true,
	})

	ctx, cancel := context.WithCancel(context.Background())
	cfg := torrent.NewDefaultClientConfig()
	cfg.DataDir = resumeDir
	cfg.DefaultStorage = fileStore
	cfg.Seed = false

	sess, err := newBoundTorrentClient(ctx, cfg, policy)
	if err != nil {
		cancel()
		_ = fileStore.Close()
		_ = pc.Close()
		return err
	}

	job := &activeDownloadJob{
		jobID:       req.JobID,
		engineID:    req.EngineID,
		resumeDir:   resumeDir,
		destPath:    req.DestPath,
		session:     sess,
		fileStorage: fileStore,
		pieceComp:   pc,
		cancel:      cancel,
		active:      true,
	}

	downloadsMu.Lock()
	downloads[req.JobID] = job
	downloadsMu.Unlock()

	epHint := strings.TrimSpace(req.EpisodeHint)
	if epHint == "" {
		epHint = req.Stream.EpisodeHint
	}

	go runDownloadJob(ctx, job, infoHash, trackers, req.Stream.FileIdx, epHint, req.Stream.MetadataTimeout)
	return nil
}

func closeDownloadResources(job *activeDownloadJob) {
	job.closeOnce.Do(func() {
		if job.session != nil {
			job.session.Close()
		}
		if job.fileStorage != nil {
			_ = job.fileStorage.Close()
		}
		if job.pieceComp != nil {
			_ = job.pieceComp.Close()
		}
	})
}

func runDownloadJob(
	ctx context.Context,
	job *activeDownloadJob,
	infoHash metainfo.Hash,
	trackers [][]string,
	fileIdx *int,
	epHint string,
	metaTimeoutSecs int,
) {
	defer closeDownloadResources(job)

	finishErr := func(err error) {
		job.mu.Lock()
		defer job.mu.Unlock()
		job.active = false
		if !job.paused && !job.cancelled && job.errStr == "" && err != nil {
			job.errStr = err.Error()
		}
	}

	t, _ := job.session.client.AddTorrentOpt(torrent.AddTorrentOpts{
		InfoHash:  infoHash,
		Storage:   job.fileStorage,
		ChunkSize: 16 * 1024,
	})
	t.AddTrackers(trackers)

	timeout := defaultMetadataTimeout
	if metaTimeoutSecs > 0 {
		timeout = time.Duration(metaTimeoutSecs) * time.Second
	}
	metaTimer := time.NewTimer(timeout)
	select {
	case <-ctx.Done():
		metaTimer.Stop()
		finishErr(errors.New("torrent download stopped"))
		return
	case <-job.session.closedCh:
		metaTimer.Stop()
		if kerr := job.session.KillError(); kerr != nil {
			finishErr(kerr)
		} else {
			finishErr(errors.New("torrent session closed"))
		}
		return
	case <-metaTimer.C:
		finishErr(errors.New("torrent metadata timeout"))
		return
	case <-t.GotInfo():
		metaTimer.Stop()
	}

	targetFile, _, err := selectTargetFile(t, fileIdx, epHint)
	if err != nil {
		finishErr(err)
		return
	}

	totalLen := uint64(targetFile.Length())
	job.mu.Lock()
	job.total = totalLen
	job.downloaded = uint64(targetFile.BytesCompleted())
	job.mu.Unlock()

	// Download ONLY the selected file (leaving other episodes in a season pack at PriorityNone).
	targetFile.Download()

	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()

	for {
		doneBytes := uint64(targetFile.BytesCompleted())
		job.mu.Lock()
		job.downloaded = doneBytes
		job.mu.Unlock()

		if doneBytes >= totalLen {
			break
		}

		select {
		case <-ctx.Done():
			finishErr(errors.New("torrent download stopped"))
			return
		case <-job.session.closedCh:
			if kerr := job.session.KillError(); kerr != nil {
				finishErr(kerr)
			} else {
				finishErr(errors.New("torrent session closed"))
			}
			return
		case <-ticker.C:
		}
	}

	// Locate the downloaded file inside resumeDir and atomically commit to destPath.
	srcRel := filepath.FromSlash(targetFile.Path())
	info := t.Info()
	candidates := []string{
		filepath.Join(job.resumeDir, info.BestName(), srcRel),
		filepath.Join(job.resumeDir, srcRel),
		filepath.Join(job.resumeDir, filepath.FromSlash(targetFile.DisplayPath())),
	}
	var srcPath string
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			srcPath = c
			break
		}
	}
	if srcPath == "" {
		finishErr(errors.New("completed torrent file missing on disk"))
		return
	}

	n, err := copyFileAtomic(srcPath, job.destPath)
	if err != nil {
		finishErr(err)
		return
	}

	// Clean up resumable staging directory after successful commit.
	closeDownloadResources(job)
	_ = os.RemoveAll(job.resumeDir)

	job.mu.Lock()
	job.downloaded = n
	job.finalBytes = n
	job.finished = true
	job.active = false
	job.mu.Unlock()
}

func stopDownloadJob(jobID string, keepPartial bool) {
	downloadsMu.Lock()
	job, ok := downloads[jobID]
	downloadsMu.Unlock()
	if !ok {
		return
	}
	job.mu.Lock()
	if keepPartial {
		job.paused = true
	} else {
		job.cancelled = true
	}
	cancel := job.cancel
	resumeDir := job.resumeDir
	job.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	closeDownloadResources(job)

	// Wait briefly for goroutine to exit before removing directory on cancel.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		job.mu.Lock()
		stillActive := job.active
		job.mu.Unlock()
		if !stillActive {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !keepPartial && resumeDir != "" {
		_ = os.RemoveAll(resumeDir)
	}
}

// --- Leak Probe Lifecycle on engineInstance ---

func (e *engineInstance) startLeakProbe(magnetURI string) error {
	parsed, err := parseLeakProbeMagnet(magnetURI)
	if err != nil {
		return err
	}
	policy := e.getPolicy()
	binding, err := resolveBinding(policy)
	if err != nil {
		return err
	}

	var ifacePtr *string
	ifaceLabel := "default route"
	if !binding.Unbound && binding.IfaceName != "" {
		cp := binding.IfaceName
		ifacePtr = &cp
		ifaceLabel = cp
	} else if avpn := getAndroidVpnState(); avpn.active && avpn.iface != "" {
		cp := avpn.iface
		ifacePtr = &cp
		ifaceLabel = cp
	}

	controlFn := makeSocketControl(binding)
	resolver := newBoundResolver(binding, controlFn)
	dialCtx := func(ctx context.Context, network, addr string) (net.Conn, error) {
		if binding.Unbound {
			d := net.Dialer{Timeout: 6 * time.Second}
			return d.DialContext(ctx, network, addr)
		}
		if binding.IPv4 != nil {
			d4 := &boundTCPDialer{network: "tcp4", localIP: binding.IPv4, b: binding, resolver: resolver, controlFn: controlFn}
			return d4.DialContext(ctx, "tcp4", addr)
		}
		d6 := &boundTCPDialer{network: "tcp6", localIP: binding.IPv6, b: binding, resolver: resolver, controlFn: controlFn}
		return d6.DialContext(ctx, "tcp6", addr)
	}
	httpClient := &http.Client{
		Timeout: 6 * time.Second,
		Transport: &http.Transport{
			DialContext:       dialCtx,
			DisableKeepAlives: true,
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	expiresAt := time.Now().Add(leakProbeDuration)
	total := len(parsed.trackers)

	e.probeMu.Lock()
	if e.probe.cancel != nil {
		e.probe.cancel()
	}
	e.probe.runID++
	runID := e.probe.runID
	e.probe.expiresAt = expiresAt
	e.probe.cancel = cancel
	e.probe.status = LeakProbeStatus{
		Active:            true,
		BoundInterface:    ifacePtr,
		TrackersTotal:     total,
		TrackersContacted: 0,
		TrackersOk:        0,
		RemainingSecs:     uint64(leakProbeDuration.Seconds()),
		Summary:           fmt.Sprintf("Probing %d tracker(s) via %s (60s left)…", total, ifaceLabel),
	}
	e.probeMu.Unlock()

	go func() {
		defer cancel()
		var peerID [20]byte
		copy(peerID[:8], []byte("-RS0100-"))
		_, _ = rand.Read(peerID[8:])

		unreg := func() {}
		if !binding.Unbound && (runtime.GOOS == "android" || binding.AndroidNetHandle != 0) {
			unreg = registerAndroidVpnWatcher(func() {
				if checkBindingStillValid(policy, binding) != nil {
					cancel()
				}
			})
		}
		defer unreg()

		contacted := make(map[string]bool)
		succeeded := make(map[string]bool)

		runRound := func() error {
			if err := checkBindingStillValid(policy, binding); err != nil {
				return err
			}
			var wg sync.WaitGroup
			var mu sync.Mutex
			for _, tr := range parsed.trackers {
				wg.Add(1)
				go func(trURL string) {
					defer wg.Done()
					rctx, rcancel := context.WithTimeout(ctx, 6*time.Second)
					defer rcancel()
					var aerr error
					if strings.HasPrefix(strings.ToLower(trURL), "udp://") {
						aerr = announceUDPTrackerBound(rctx, trURL, parsed.infoHash, peerID, binding, resolver, controlFn)
					} else {
						aerr = announceHTTPTrackerBound(rctx, trURL, parsed.infoHash, peerID, httpClient)
					}
					mu.Lock()
					contacted[trURL] = true
					if aerr == nil {
						succeeded[trURL] = true
					}
					cCount := len(contacted)
					okCount := len(succeeded)
					mu.Unlock()

					e.probeMu.Lock()
					if e.probe.runID == runID && e.probe.status.Active {
						rem := uint64(0)
						if d := time.Until(expiresAt); d > 0 {
							rem = uint64(d.Seconds())
						}
						e.probe.status.TrackersContacted = cCount
						e.probe.status.TrackersOk = okCount
						e.probe.status.RemainingSecs = rem
						e.probe.status.Summary = fmt.Sprintf(
							"Announced to %d/%d tracker(s) via %s (%ds left).",
							okCount, total, ifaceLabel, rem,
						)
					}
					e.probeMu.Unlock()
				}(tr)
			}
			wg.Wait()
			return nil
		}

		if err := runRound(); err != nil {
			e.abortLeakProbeRun(runID, fmt.Sprintf("VPN killswitch stopped leak probe: %v", err))
			return
		}

		announceTick := time.NewTicker(leakProbeAnnounceInterval)
		watchTick := time.NewTicker(vpnWatchInterval)
		expTimer := time.NewTimer(time.Until(expiresAt))
		defer announceTick.Stop()
		defer watchTick.Stop()
		defer expTimer.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case <-watchTick.C:
				if err := checkBindingStillValid(policy, binding); err != nil {
					e.abortLeakProbeRun(runID, fmt.Sprintf("VPN killswitch stopped leak probe: %v", err))
					return
				}
			case <-announceTick.C:
				if err := runRound(); err != nil {
					e.abortLeakProbeRun(runID, fmt.Sprintf("VPN killswitch stopped leak probe: %v", err))
					return
				}
			case <-expTimer.C:
				e.probeMu.Lock()
				if e.probe.runID == runID && e.probe.status.Active {
					e.probe.status.Active = false
					e.probe.status.RemainingSecs = 0
					e.probe.status.Summary = fmt.Sprintf(
						"Leak probe finished (%d/%d tracker(s) responded via %s).",
						e.probe.status.TrackersOk, total, ifaceLabel,
					)
				}
				e.probeMu.Unlock()
				return
			}
		}
	}()
	return nil
}

func (e *engineInstance) abortLeakProbeRun(runID uint64, reason string) {
	e.probeMu.Lock()
	defer e.probeMu.Unlock()
	if e.probe.runID != runID {
		return
	}
	if e.probe.cancel != nil {
		e.probe.cancel()
		e.probe.cancel = nil
	}
	e.probe.status.Active = false
	e.probe.status.RemainingSecs = 0
	e.probe.status.Error = &reason
	e.probe.status.Summary = reason
}

func (e *engineInstance) stopLeakProbe(customReason string) {
	e.probeMu.Lock()
	defer e.probeMu.Unlock()
	if e.probe.cancel != nil {
		e.probe.cancel()
		e.probe.cancel = nil
	}
	wasActive := e.probe.status.Active
	e.probe.status.Active = false
	e.probe.status.RemainingSecs = 0
	if wasActive {
		if customReason != "" {
			cp := customReason
			e.probe.status.Error = &cp
			e.probe.status.Summary = customReason
		} else {
			e.probe.status.Summary = fmt.Sprintf(
				"Leak probe stopped (%d/%d tracker(s) responded).",
				e.probe.status.TrackersOk, e.probe.status.TrackersTotal,
			)
		}
	}
}

func (e *engineInstance) getLeakProbeStatus() LeakProbeStatus {
	e.probeMu.Lock()
	defer e.probeMu.Unlock()
	st := e.probe.status
	if st.Active {
		if d := time.Until(e.probe.expiresAt); d > 0 {
			st.RemainingSecs = uint64(d.Seconds())
		} else {
			st.RemainingSecs = 0
		}
	}
	return st
}

// --- JSON-RPC Dispatcher for TorrentRPC ---

func jsonOK(v any) (string, int) {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf(`{"error":%q}`, err.Error()), 500
	}
	return string(b), 200
}

func jsonErr(status int, err error) (string, int) {
	msg := "unknown error"
	if err != nil {
		msg = err.Error()
	}
	b, _ := json.Marshal(map[string]string{"error": msg})
	return string(b), status
}

func dispatchTorrentRPC(method, inputJSON string) (string, int) {
	switch method {
	case "list_interfaces":
		return jsonOK(listInterfacesInternal())

	case "set_android_vpn_state":
		var req struct {
			Active     bool     `json:"active"`
			Iface      string   `json:"iface"`
			NetHandle  uint64   `json:"net_handle"`
			Addrs      []string `json:"addrs"`
			DNSServers []string `json:"dns_servers"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		setAndroidVpnState(req.Active, req.Iface, req.NetHandle, req.Addrs, req.DNSServers)
		return jsonOK(map[string]bool{"ok": true})

	case "android_vpn_state":
		st := getAndroidVpnState()
		var ifacePtr *string
		if st.iface != "" {
			cp := st.iface
			ifacePtr = &cp
		}
		return jsonOK(map[string]any{
			"active":     st.active,
			"iface":      ifacePtr,
			"net_handle": st.netHandle,
			"addrs":      st.addrs,
		})

	case "set_vpn_policy":
		var req struct {
			EngineID string    `json:"engine_id"`
			Policy   VpnPolicy `json:"policy"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		getEngine(req.EngineID).setPolicy(req.Policy)
		return jsonOK(map[string]bool{"ok": true})

	case "prepare":
		var req struct {
			EngineID string      `json:"engine_id"`
			Stream   streamInput `json:"stream"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		res, err := getEngine(req.EngineID).prepare(req.Stream)
		if err != nil {
			return jsonErr(500, err)
		}
		return jsonOK(res)

	case "stop":
		var req struct {
			EngineID string `json:"engine_id"`
		}
		_ = json.Unmarshal([]byte(inputJSON), &req)
		getEngine(req.EngineID).stopAll()
		return jsonOK(map[string]bool{"ok": true})

	case "stop_lease":
		var req struct {
			EngineID string `json:"engine_id"`
			LeaseID  string `json:"lease_id"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		getEngine(req.EngineID).stopLease(req.LeaseID)
		return jsonOK(map[string]bool{"ok": true})

	case "download_start":
		var req downloadStartRequest
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		if err := startDownloadJob(req); err != nil {
			return jsonErr(500, err)
		}
		return jsonOK(map[string]bool{"ok": true})

	case "download_status":
		var req struct {
			JobID string `json:"job_id"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		downloadsMu.Lock()
		job, ok := downloads[req.JobID]
		downloadsMu.Unlock()
		if !ok {
			return jsonErr(404, errors.New("download job not found"))
		}
		job.mu.Lock()
		var errPtr *string
		if job.errStr != "" {
			cp := job.errStr
			errPtr = &cp
		}
		resp := map[string]any{
			"active":      job.active,
			"finished":    job.finished,
			"paused":      job.paused,
			"cancelled":   job.cancelled,
			"downloaded":  job.downloaded,
			"total":       job.total,
			"final_bytes": job.finalBytes,
			"error":       errPtr,
		}
		job.mu.Unlock()
		return jsonOK(resp)

	case "download_stop":
		var req struct {
			JobID       string `json:"job_id"`
			KeepPartial bool   `json:"keep_partial"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		stopDownloadJob(req.JobID, req.KeepPartial)
		return jsonOK(map[string]bool{"ok": true})

	case "cleanup_resumable":
		var req struct {
			CacheDir string `json:"cache_dir"`
			JobID    string `json:"job_id"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		stopDownloadJob(req.JobID, false)
		if req.CacheDir != "" && req.JobID != "" {
			_ = os.RemoveAll(resumableDirForJob(req.CacheDir, req.JobID))
		}
		return jsonOK(map[string]bool{"ok": true})

	case "leak_probe_start":
		var req struct {
			EngineID  string `json:"engine_id"`
			MagnetURI string `json:"magnet_uri"`
		}
		if err := json.Unmarshal([]byte(inputJSON), &req); err != nil {
			return jsonErr(400, err)
		}
		if err := getEngine(req.EngineID).startLeakProbe(req.MagnetURI); err != nil {
			return jsonErr(500, err)
		}
		return jsonOK(map[string]bool{"ok": true})

	case "leak_probe_stop":
		var req struct {
			EngineID string `json:"engine_id"`
		}
		_ = json.Unmarshal([]byte(inputJSON), &req)
		getEngine(req.EngineID).stopLeakProbe("")
		return jsonOK(map[string]bool{"ok": true})

	case "leak_probe_status":
		var req struct {
			EngineID string `json:"engine_id"`
		}
		_ = json.Unmarshal([]byte(inputJSON), &req)
		return jsonOK(getEngine(req.EngineID).getLeakProbeStatus())

	default:
		return jsonErr(404, fmt.Errorf("unknown torrent RPC method %q", method))
	}
}
