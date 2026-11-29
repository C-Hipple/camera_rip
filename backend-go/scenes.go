package main

// Scene grouping: finds the runs of near-identical shots a camera fires in
// continuous mode, so that once the best frame of a burst has been selected
// the rest of it can be marked for deletion in one go. Nothing here touches a
// file. The frontend brackets each scene in the film strip and marks only what
// the user asks it to; deleting still goes through the usual review.
//
// For now a scene is decided by timing alone: consecutive photos taken no
// more than sceneMaxGap apart belong together. Looking at what the photos
// show, to split a long burst whose subject changed or join two bursts of the
// same pose, is meant to refine these runs later rather than replace them.
//
// Scenes are runs of consecutive photos in the order the session lists them,
// the order the film strip shows them in, so each one is a single unbroken
// stretch of the strip. Within one camera that order is also the order the
// photos were taken: the file counter climbs with every shot, and the DCIM
// folder prefix keeps it climbing across a folder rollover.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

const (
	// The longest pause between two consecutive photos of one scene. The
	// frames of one burst are a fraction of a second apart: 0.05 to 0.1 s on
	// a Canon R10, and across 29,000 photos no burst ever slowed to wait on
	// the card (not one gap fell between 0.12 and 0.2 s). But letting go of
	// the shutter does not end a scene. Pressed again on the same bird or
	// the same group, it fires 0.2 to 2 s later, and a group
	// photo or the moon is often shot as single frames 1.2 to 1.9 s apart, so
	// a one-second limit left those as a row of lone shots. Checked by eye on
	// real shoots, pauses up to 2 s were almost always the same subject and
	// framing, and from 3 s about half were a new moment. Two seconds groups
	// what goes together without chaining a session together: across those
	// photos the longest scene it built spanned 20 s. Cameras that record no
	// fraction of a second stamp a burst's frames with the same or the next
	// whole second, which this still joins.
	sceneMaxGap = 2 * time.Second

	// How much of each photo is read for the time it was taken. A JPEG's EXIF
	// block comes before its image data and is at most 64 KiB, and a CR3
	// keeps its Exif tags in the CMT2 box a few KiB in, so this is plenty and
	// spares reading 10 MB a photo across a session of thousands. A TIFF-based
	// raw (ORF) can keep its Exif directory further in; it then falls back to
	// IFD0's DateTime, which is whole seconds, or reads as undated.
	captureHeadBytes = 256 << 10

	// Photos whose capture time is read at once. The work is waiting on the
	// disk, not the CPU, so this mostly keeps a spinning drive from thrashing.
	maxCaptureWorkers = 8
)

// photoCaptureTime reads when the photo at path was taken from the first
// captureHeadBytes of it. ok is false when it does not say.
func photoCaptureTime(path string) (taken time.Time, ok bool) {
	file, err := os.Open(path)
	if err != nil {
		return time.Time{}, false
	}
	defer file.Close()
	head := make([]byte, captureHeadBytes)
	n, err := io.ReadFull(file, head)
	if err != nil && err != io.ErrUnexpectedEOF {
		return time.Time{}, false
	}
	meta, err := parsePhotoMetadata(head[:n], path)
	if err != nil || meta.Taken.IsZero() {
		return time.Time{}, false
	}
	return meta.Taken, true
}

// photoCaptureTimes reads when each of the named photos in dir was taken,
// several at a time. Photos that do not say are left out of the map. It
// stops early, with what it has, once ctx is done.
func photoCaptureTimes(ctx context.Context, dir string, names []string) map[string]time.Time {
	type reading struct {
		name  string
		taken time.Time
		ok    bool
	}
	jobs := make(chan string)
	results := make(chan reading)
	go func() {
		defer close(jobs)
		for _, name := range names {
			select {
			case jobs <- name:
			case <-ctx.Done():
				return
			}
		}
	}()
	var wg sync.WaitGroup
	for i := 0; i < min(runtime.NumCPU(), maxCaptureWorkers, len(names)); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for name := range jobs {
				taken, ok := photoCaptureTime(filepath.Join(dir, name))
				results <- reading{name: name, taken: taken, ok: ok}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(results)
	}()

	times := make(map[string]time.Time, len(names))
	for r := range results {
		if r.ok {
			times[r.name] = r.taken
		}
	}
	return times
}

// groupScenes splits photos, in the order given, into scenes: runs in which
// each photo was taken within maxGap of the one before it, either way, so a
// burst whose fractions of a second were recorded unevenly still holds
// together. A photo missing from taken has no known time and is a scene of
// its own. Every photo lands in exactly one scene, in order, so joining the
// scenes gives back photos.
func groupScenes(photos []string, taken map[string]time.Time, maxGap time.Duration) [][]string {
	scenes := [][]string{}
	var scene []string
	var last time.Time
	lastKnown := false
	for _, name := range photos {
		t, known := taken[name]
		if len(scene) > 0 && !(known && lastKnown && t.Sub(last).Abs() <= maxGap) {
			scenes = append(scenes, scene)
			scene = nil
		}
		scene = append(scene, name)
		last, lastKnown = t, known
	}
	if len(scene) > 0 {
		scenes = append(scenes, scene)
	}
	return scenes
}

// sessionScenes lists the photos of the session in dir the way /api/photos
// does and groups them into scenes, every photo in exactly one of them.
func sessionScenes(ctx context.Context, dir string) ([][]string, error) {
	photos, err := listPhotoFiles(dir)
	if err != nil {
		return nil, err
	}
	return groupScenes(photos, photoCaptureTimes(ctx, dir, photos), sceneMaxGap), nil
}

// scenesHandler answers GET /api/scenes?directory=... with the session's
// scenes of two photos or more, each listed in film strip order:
//
//	{"scenes": [["100_IMG_0001.JPG", "100_IMG_0002.JPG"], ...], "max_gap_seconds": 2}
//
// A photo that is in none of them shares its moment with no other.
func scenesHandler(w http.ResponseWriter, r *http.Request) {
	directory := r.URL.Query().Get("directory")
	if !validDirName(directory) {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	dir, err := safePhotoPath(directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	scenes, err := sessionScenes(r.Context(), dir)
	if err != nil {
		if os.IsNotExist(err) {
			http.Error(w, "Directory not found", http.StatusNotFound)
		} else {
			http.Error(w, "Failed to read photo directory", http.StatusInternalServerError)
		}
		return
	}
	if r.Context().Err() != nil {
		return // the page moved on; a partial reading would split scenes wrongly
	}

	shared := [][]string{}
	for _, scene := range scenes {
		if len(scene) > 1 {
			shared = append(shared, scene)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"scenes":          shared,
		"max_gap_seconds": sceneMaxGap.Seconds(),
	})
}
