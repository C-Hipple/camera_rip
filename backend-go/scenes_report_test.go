package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestSceneReport is a tuning harness, not a regression test: it groups a real
// session the way /api/scenes does and prints when every photo was taken, so
// sceneMaxGap, and whatever comes to refine it, can be checked against actual
// shoots rather than the made-up timings in scenes_test.go. It is skipped
// unless SCENE_REPORT_DIR names a session folder:
//
//	SCENE_REPORT_DIR="$HOME/Pictures/photos/2026-05-03 Marsh" go test -count=1 -run TestSceneReport -v .
//
// Each row is tab separated: the scene's number, the photo's place in it, the
// time it was taken, the gap since the photo listed before it, and the file.
// A blank line separates scenes. After them come the gaps between consecutive
// photos as a histogram and a sweep of how each max gap would group the
// session. A burst's frames show as a tight hump under a tenth of a second,
// but the histogram cannot place the threshold on its own: the pauses after a
// burst run on smoothly from 0.2 s, pressing the shutter again on the same
// subject and moving on to a new one mixed together throughout. Judge a max
// gap by opening the photos either side of the gaps it would join or split.
func TestSceneReport(t *testing.T) {
	dir := os.Getenv("SCENE_REPORT_DIR")
	if dir == "" {
		t.Skip("set SCENE_REPORT_DIR to a session folder to group its photos")
	}
	if rest, ok := strings.CutPrefix(dir, "~/"); ok {
		home, err := os.UserHomeDir()
		if err != nil {
			t.Fatal(err)
		}
		dir = filepath.Join(home, rest)
	}

	photos, err := listPhotoFiles(dir)
	if err != nil {
		t.Fatalf("reading %s: %v", dir, err)
	}
	if len(photos) == 0 {
		t.Fatalf("no photos in %s", dir)
	}
	started := time.Now()
	taken := photoCaptureTimes(context.Background(), dir, photos)
	elapsed := time.Since(started)

	formatGap := func(d time.Duration) string {
		if d.Abs() < time.Minute {
			return fmt.Sprintf("%+.2fs", d.Seconds())
		}
		return d.Round(time.Second).String()
	}
	// The gap from each photo to the one listed before it, when both are dated.
	gaps := map[string]time.Duration{}
	for i := 1; i < len(photos); i++ {
		prev, okPrev := taken[photos[i-1]]
		cur, okCur := taken[photos[i]]
		if okPrev && okCur {
			gaps[photos[i]] = cur.Sub(prev)
		}
	}

	scenes := groupScenes(photos, taken, sceneMaxGap)
	fmt.Printf("\nscene\tplace\ttaken\tgap\tfile\n")
	for n, scene := range scenes {
		if n > 0 {
			fmt.Println()
		}
		for i, name := range scene {
			when := "undated"
			if at, ok := taken[name]; ok {
				when = at.Format("2006-01-02 15:04:05.000")
			}
			gap := "-"
			if d, ok := gaps[name]; ok {
				gap = formatGap(d)
			}
			fmt.Printf("%d\t%d/%d\t%s\t%s\t%s\n", n+1, i+1, len(scene), when, gap, name)
		}
	}

	shared, inShared, largest := sceneStats(scenes)
	fmt.Printf("\n%d photos, %d undated, read in %v\n", len(photos), len(photos)-len(taken), elapsed.Round(time.Millisecond))
	fmt.Printf("at sceneMaxGap %v: %d scenes of two or more holding %d photos, the largest %d\n", sceneMaxGap, shared, inShared, largest)

	// How the gaps between consecutive dated photos are spread. A step back in
	// time counts by its size.
	bounds := []time.Duration{
		100 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond,
		time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second,
		30 * time.Second, time.Minute, 5 * time.Minute,
	}
	counts := make([]int, len(bounds)+1)
	for _, d := range gaps {
		bucket := len(bounds)
		for i, bound := range bounds {
			if d.Abs() <= bound {
				bucket = i
				break
			}
		}
		counts[bucket]++
	}
	fmt.Printf("\ngap up to\tphotos\n")
	for i, count := range counts {
		label := "longer"
		if i < len(bounds) {
			label = bounds[i].String()
		}
		bar := 0
		if len(gaps) > 0 {
			bar = (count*60 + len(gaps) - 1) / len(gaps) // rounded up, so a single gap still shows
		}
		fmt.Printf("%s\t%d\t%s\n", label, count, strings.Repeat("#", bar))
	}

	fmt.Printf("\nmax gap\tscenes\tphotos in them\tlargest\n")
	for _, gap := range []time.Duration{
		250 * time.Millisecond, 500 * time.Millisecond, 750 * time.Millisecond,
		time.Second, 1500 * time.Millisecond, 2 * time.Second, 3 * time.Second,
		5 * time.Second, 10 * time.Second, 30 * time.Second,
	} {
		shared, inShared, largest := sceneStats(groupScenes(photos, taken, gap))
		fmt.Printf("%v\t%d\t%d\t%d\n", gap, shared, inShared, largest)
	}
}

// sceneStats counts the scenes of two photos or more, the photos in them, and
// the size of the largest.
func sceneStats(scenes [][]string) (shared, photos, largest int) {
	for _, scene := range scenes {
		if len(scene) > 1 {
			shared++
			photos += len(scene)
		}
		largest = max(largest, len(scene))
	}
	return shared, photos, largest
}
