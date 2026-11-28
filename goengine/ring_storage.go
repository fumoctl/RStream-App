package main

import (
	"context"
	"io"
	"sync"

	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
)

const (
	defaultDesktopRingBudget = 384 * 1024 * 1024 // 384 MiB
	defaultAndroidRingBudget = 128 * 1024 * 1024 // 128 MiB
	pinnedEndsBytes          = 2 * 1024 * 1024   // 2 MiB head + 2 MiB tail for MP4 moov / MKV Cues
)

// RingStorage implements an in-memory piece ring-buffer for streaming playback.
// Head/tail container index pieces are pinned, a sliding playhead window is protected,
// and older pieces are evicted under memory pressure and marked incomplete so backward
// seeks cleanly re-fetch them from the swarm.
type RingStorage struct {
	mu           sync.Mutex
	budgetBytes  int64
	usedBytes    int64
	clock        uint64
	pieces       map[int]*ringPieceData
	pinned       map[int]bool
	playheadMin  int
	playheadMax  int
	closed       bool
	onEvictPiece func(pieceIndex int)
}

type ringPieceData struct {
	buf        []byte
	complete   bool
	lastTouch  uint64
	writtenEnd int
}

func NewRingStorage(budgetBytes int64) *RingStorage {
	if budgetBytes <= 0 {
		budgetBytes = defaultDesktopRingBudget
	}
	return &RingStorage{
		budgetBytes: budgetBytes,
		pieces:      make(map[int]*ringPieceData),
		pinned:      make(map[int]bool),
		playheadMin: -1,
		playheadMax: -1,
	}
}

func (rs *RingStorage) SetEvictCallback(fn func(pieceIndex int)) {
	rs.mu.Lock()
	rs.onEvictPiece = fn
	rs.mu.Unlock()
}

// PinFileEnds pins pieces overlapping the first and last pinnedEndsBytes of the selected file.
func (rs *RingStorage) PinFileEnds(fileOffset, fileLength, pieceLength int64, numPieces int) {
	if pieceLength <= 0 || numPieces <= 0 || fileLength <= 0 {
		return
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()

	pinSpan := int64(pinnedEndsBytes)
	if pinSpan > fileLength {
		pinSpan = fileLength
	}
	headStart := int(fileOffset / pieceLength)
	headEnd := int((fileOffset + pinSpan - 1) / pieceLength)
	for i := headStart; i <= headEnd && i < numPieces; i++ {
		if i >= 0 {
			rs.pinned[i] = true
		}
	}

	tailByteStart := fileOffset + fileLength - pinSpan
	if tailByteStart < fileOffset {
		tailByteStart = fileOffset
	}
	tailStart := int(tailByteStart / pieceLength)
	tailEnd := int((fileOffset + fileLength - 1) / pieceLength)
	for i := tailStart; i <= tailEnd && i < numPieces; i++ {
		if i >= 0 {
			rs.pinned[i] = true
		}
	}
}

// UpdatePlayhead shifts the protected window around the active HTTP reader byte offset.
func (rs *RingStorage) UpdatePlayhead(absTorrentByteOffset, pieceLength int64, readaheadBytes int64) {
	if pieceLength <= 0 {
		return
	}
	curPiece := int(absTorrentByteOffset / pieceLength)
	aheadPieces := int((readaheadBytes + pieceLength - 1) / pieceLength)
	if aheadPieces < 4 {
		aheadPieces = 4
	}
	rs.mu.Lock()
	rs.playheadMin = curPiece - 2
	if rs.playheadMin < 0 {
		rs.playheadMin = 0
	}
	rs.playheadMax = curPiece + aheadPieces
	if entry, ok := rs.pieces[curPiece]; ok {
		rs.clock++
		entry.lastTouch = rs.clock
	}
	rs.mu.Unlock()
}

func (rs *RingStorage) UsedBytes() int64 {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return rs.usedBytes
}

func (rs *RingStorage) Close() error {
	rs.mu.Lock()
	rs.closed = true
	rs.pieces = make(map[int]*ringPieceData)
	rs.usedBytes = 0
	rs.mu.Unlock()
	return nil
}

func (rs *RingStorage) OpenTorrent(_ context.Context, _ *metainfo.Info, _ metainfo.Hash) (storage.TorrentImpl, error) {
	return storage.TorrentImpl{
		Piece: func(p metainfo.Piece) storage.PieceImpl {
			return &ringPiece{
				rs:     rs,
				index:  p.Index(),
				length: int(p.Length()),
			}
		},
		Close: rs.Close,
	}, nil
}

func (rs *RingStorage) evictIfNeededLocked(excludeIdx int) []int {
	var evicted []int
	for rs.usedBytes > rs.budgetBytes {
		victim := -1
		var oldest uint64 = ^uint64(0)

		// Pass 1: evict oldest piece that is neither pinned nor inside the active playhead window.
		for idx, entry := range rs.pieces {
			if idx == excludeIdx || len(entry.buf) == 0 || rs.pinned[idx] {
				continue
			}
			if idx >= rs.playheadMin && idx <= rs.playheadMax {
				continue
			}
			if entry.lastTouch < oldest {
				oldest = entry.lastTouch
				victim = idx
			}
		}

		// Pass 2: if playhead window alone exceeds budget, evict oldest unpinned piece ahead/behind excludeIdx.
		if victim == -1 {
			oldest = ^uint64(0)
			for idx, entry := range rs.pieces {
				if idx == excludeIdx || len(entry.buf) == 0 || rs.pinned[idx] {
					continue
				}
				if entry.lastTouch < oldest {
					oldest = entry.lastTouch
					victim = idx
				}
			}
		}

		if victim == -1 {
			break
		}
		entry := rs.pieces[victim]
		rs.usedBytes -= int64(len(entry.buf))
		wasComplete := entry.complete
		delete(rs.pieces, victim)
		if wasComplete {
			evicted = append(evicted, victim)
		}
	}
	return evicted
}

type ringPiece struct {
	rs     *RingStorage
	index  int
	length int
}

func (rp *ringPiece) ReadAt(p []byte, off int64) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	rp.rs.mu.Lock()
	defer rp.rs.mu.Unlock()
	if rp.rs.closed {
		return 0, io.EOF
	}
	entry, ok := rp.rs.pieces[rp.index]
	if !ok || len(entry.buf) == 0 {
		return 0, io.ErrUnexpectedEOF
	}
	if off < 0 || int(off) >= len(entry.buf) {
		return 0, io.EOF
	}
	rp.rs.clock++
	entry.lastTouch = rp.rs.clock
	avail := entry.writtenEnd
	if entry.complete {
		avail = len(entry.buf)
	}
	if int(off) >= avail {
		return 0, io.ErrUnexpectedEOF
	}
	n := copy(p, entry.buf[int(off):avail])
	if n < len(p) {
		return n, io.ErrUnexpectedEOF
	}
	return n, nil
}

func (rp *ringPiece) WriteAt(p []byte, off int64) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if off < 0 || int(off)+len(p) > rp.length {
		return 0, io.ErrShortWrite
	}

	var evicted []int
	var evictCb func(int)

	rp.rs.mu.Lock()
	if rp.rs.closed {
		rp.rs.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	entry, ok := rp.rs.pieces[rp.index]
	if !ok || len(entry.buf) != rp.length {
		if ok {
			rp.rs.usedBytes -= int64(len(entry.buf))
		}
		entry = &ringPieceData{
			buf: make([]byte, rp.length),
		}
		rp.rs.pieces[rp.index] = entry
		rp.rs.usedBytes += int64(rp.length)
	}
	copy(entry.buf[int(off):], p)
	end := int(off) + len(p)
	if end > entry.writtenEnd {
		entry.writtenEnd = end
	}
	rp.rs.clock++
	entry.lastTouch = rp.rs.clock
	evicted = rp.rs.evictIfNeededLocked(rp.index)
	evictCb = rp.rs.onEvictPiece
	rp.rs.mu.Unlock()

	if evictCb != nil && len(evicted) > 0 {
		// Notify torrent client asynchronously outside storage mutex to avoid lock inversion.
		go func(indices []int) {
			for _, idx := range indices {
				evictCb(idx)
			}
		}(evicted)
	}
	return len(p), nil
}

func (rp *ringPiece) MarkComplete() error {
	rp.rs.mu.Lock()
	defer rp.rs.mu.Unlock()
	entry, ok := rp.rs.pieces[rp.index]
	if !ok || len(entry.buf) != rp.length {
		return io.ErrUnexpectedEOF
	}
	entry.complete = true
	entry.writtenEnd = rp.length
	rp.rs.clock++
	entry.lastTouch = rp.rs.clock
	return nil
}

func (rp *ringPiece) MarkNotComplete() error {
	rp.rs.mu.Lock()
	defer rp.rs.mu.Unlock()
	if entry, ok := rp.rs.pieces[rp.index]; ok {
		entry.complete = false
	}
	return nil
}

func (rp *ringPiece) Completion() storage.Completion {
	rp.rs.mu.Lock()
	defer rp.rs.mu.Unlock()
	entry, ok := rp.rs.pieces[rp.index]
	return storage.Completion{
		Complete: ok && entry.complete,
		Ok:       true,
	}
}
