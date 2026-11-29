package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// exifTag is one ASCII entry for testExifTIFF.
type exifTag struct {
	tag   uint16
	value string
}

// testExifTIFF builds a little-endian TIFF block holding the ifd0 tags in its
// first directory and, when there are any, the exif tags in an Exif SubIFD
// that IFD0 points at. Values of four bytes or fewer, NUL included, are stored
// inline the way a camera stores them; longer ones go in the data area after
// both directories.
func testExifTIFF(ifd0, exif []exifTag) []byte {
	le := binary.LittleEndian
	dirSize := func(entries int) int { return 2 + 12*entries + 4 }
	ifd0Entries := len(ifd0)
	if len(exif) > 0 {
		ifd0Entries++ // the Exif SubIFD pointer
	}
	exifOff := 8 + dirSize(ifd0Entries)
	end := exifOff
	if len(exif) > 0 {
		end += dirSize(len(exif))
	}
	buf := make([]byte, end)
	copy(buf, "II")
	le.PutUint16(buf[2:], 42)
	le.PutUint32(buf[4:], 8)

	writeDir := func(at int, tags []exifTag, pointToExif bool) {
		entries := len(tags)
		if pointToExif {
			entries++
		}
		le.PutUint16(buf[at:], uint16(entries))
		e := at + 2
		for _, tag := range tags {
			value := append([]byte(tag.value), 0)
			le.PutUint16(buf[e:], tag.tag)
			le.PutUint16(buf[e+2:], 2) // ASCII
			le.PutUint32(buf[e+4:], uint32(len(value)))
			if len(value) <= 4 {
				copy(buf[e+8:e+12], value)
			} else {
				le.PutUint32(buf[e+8:], uint32(len(buf)))
				buf = append(buf, value...)
			}
			e += 12
		}
		if pointToExif {
			le.PutUint16(buf[e:], 0x8769)
			le.PutUint16(buf[e+2:], 4) // LONG
			le.PutUint32(buf[e+4:], 1)
			le.PutUint32(buf[e+8:], uint32(exifOff))
			e += 12
		}
		le.PutUint32(buf[e:], 0) // no next IFD
	}
	writeDir(8, ifd0, len(exif) > 0)
	if len(exif) > 0 {
		writeDir(exifOff, exif, false)
	}
	return buf
}

// jpegWithExif wraps a TIFF block in the APP1 segment of a stand-in JPEG,
// padded out to the given number of bytes of image data. Nothing that reads
// capture times decodes the image, only its EXIF.
func jpegWithExif(tiff []byte, imageBytes int) []byte {
	payloadLen := 2 + 6 + len(tiff)
	jpg := []byte{0xFF, 0xD8, 0xFF, 0xE1, byte(payloadLen >> 8), byte(payloadLen)}
	jpg = append(jpg, "Exif\x00\x00"...)
	jpg = append(jpg, tiff...)
	jpg = append(jpg, make([]byte, imageBytes)...)
	return append(jpg, 0xFF, 0xD9)
}

// jpegTakenAt is a stand-in camera JPEG shot at datetime and subsec, with
// the timestamp and its fraction in the Exif SubIFD where cameras put them.
func jpegTakenAt(datetime, subsec string) []byte {
	return jpegWithExif(testExifTIFF(nil, []exifTag{
		{0x9003, datetime},
		{0x9291, subsec},
	}), 0)
}

func mustTime(t *testing.T, value string) time.Time {
	t.Helper()
	parsed, err := time.Parse("2006-01-02 15:04:05.999999999", value)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestParseExifTime(t *testing.T) {
	tests := []struct {
		datetime, subsec string
		want             string // "" for no time
	}{
		{"2026:11:29 10:00:07", "45", "2026-11-29 10:00:07.45"},
		{"2026:11:29 10:00:07", "045", "2026-11-29 10:00:07.045"},
		{"2026:11:29 10:00:07", "7", "2026-11-29 10:00:07.7"},
		{"2026:11:29 10:00:07", "", "2026-11-29 10:00:07"},
		// Padding and junk after the digits are not part of the fraction
		{"2026:11:29 10:00:07", "50  ", "2026-11-29 10:00:07.5"},
		{"2026:11:29 10:00:07", "  ", "2026-11-29 10:00:07"},
		// Placeholders a camera writes when its clock was never set
		{"0000:00:00 00:00:00", "", ""},
		{"    :  :     :  :  ", "", ""},
		{"", "45", ""},
	}
	for _, tt := range tests {
		got, ok := parseExifTime(tt.datetime, tt.subsec)
		if tt.want == "" {
			if ok {
				t.Errorf("parseExifTime(%q, %q) = %v, want no time", tt.datetime, tt.subsec, got)
			}
			continue
		}
		if want := mustTime(t, tt.want); !ok || !got.Equal(want) {
			t.Errorf("parseExifTime(%q, %q) = %v, %v; want %v", tt.datetime, tt.subsec, got, ok, want)
		}
	}
}

func TestParseExifTIFFReadsCaptureTime(t *testing.T) {
	tests := []struct {
		name       string
		ifd0, exif []exifTag
		want       string // "" for no time
	}{
		{
			name: "the shutter time, to the hundredth the camera records",
			ifd0: []exifTag{{0x0132, "2026:11:30 08:00:00"}}, // re-saved later
			exif: []exifTag{{0x9003, "2026:11:29 10:00:07"}, {0x9291, "45"}},
			want: "2026-11-29 10:00:07.45",
		},
		{
			name: "a fraction too long to store inline",
			exif: []exifTag{{0x9003, "2026:11:29 10:00:07"}, {0x9291, "123456"}},
			want: "2026-11-29 10:00:07.123456",
		},
		{
			name: "digitized stands in for an unset original",
			exif: []exifTag{{0x9003, "0000:00:00 00:00:00"}, {0x9004, "2026:11:29 10:00:08"}, {0x9292, "5"}},
			want: "2026-11-29 10:00:08.5",
		},
		{
			name: "IFD0 DateTime is the last resort",
			ifd0: []exifTag{{0x0132, "2026:11:29 10:00:09"}},
			exif: []exifTag{{0x9290, "25"}},
			want: "2026-11-29 10:00:09.25",
		},
		{
			name: "a CR3's CMT2 box keeps the Exif tags in its first directory",
			ifd0: []exifTag{{0x9003, "2026:11:29 10:00:10"}, {0x9291, "03"}},
			want: "2026-11-29 10:00:10.03",
		},
		{
			name: "no timestamp at all",
			exif: []exifTag{{0x9291, "45"}},
		},
	}
	for _, tt := range tests {
		meta, err := parseExifTIFF(testExifTIFF(tt.ifd0, tt.exif))
		if err != nil {
			t.Fatalf("%s: parseExifTIFF() error = %v", tt.name, err)
		}
		if tt.want == "" {
			if !meta.Taken.IsZero() {
				t.Errorf("%s: Taken = %v, want zero", tt.name, meta.Taken)
			}
			continue
		}
		if want := mustTime(t, tt.want); !meta.Taken.Equal(want) {
			t.Errorf("%s: Taken = %v, want %v", tt.name, meta.Taken, want)
		}
	}
}

// A raw file can keep its Exif directory further in than captureHeadBytes.
// Reading only the start of it must fall back to IFD0's DateTime rather than
// misread whatever the out-of-range offset would have landed on.
func TestParseExifTIFFOutOfReachExifFallsBackToDateTime(t *testing.T) {
	tiff := testExifTIFF(
		[]exifTag{{0x0132, "2026:11:29 10:00:11"}},
		[]exifTag{{0x9003, "2026:11:29 10:00:11"}, {0x9291, "45"}},
	)
	// IFD0's second entry is the Exif pointer: aim it past the end.
	binary.LittleEndian.PutUint32(tiff[8+2+12+8:], 1<<30)
	meta, err := parseExifTIFF(tiff)
	if err != nil {
		t.Fatalf("parseExifTIFF() error = %v", err)
	}
	if want := mustTime(t, "2026-11-29 10:00:11"); !meta.Taken.Equal(want) {
		t.Errorf("Taken = %v, want %v", meta.Taken, want)
	}
}

func TestPhotoCaptureTime(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, data []byte) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, data, 0644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	want := mustTime(t, "2026-11-29 10:00:07.45")

	// Only the head of a full-size photo is read, and that is enough.
	big := jpegWithExif(testExifTIFF(nil, []exifTag{{0x9003, "2026:11:29 10:00:07"}, {0x9291, "45"}}), 3*captureHeadBytes)
	if got, ok := photoCaptureTime(write("big.JPG", big)); !ok || !got.Equal(want) {
		t.Errorf("full-size JPEG: got %v, %v; want %v", got, ok, want)
	}
	// A file shorter than the head is read whole.
	if got, ok := photoCaptureTime(write("small.JPG", jpegTakenAt("2026:11:29 10:00:07", "45"))); !ok || !got.Equal(want) {
		t.Errorf("small JPEG: got %v, %v; want %v", got, ok, want)
	}
	// A CR3 keeps the Exif tags in its CMT2 box.
	cr3 := append([]byte("\x00\x00\x00\x18ftypcrx \x00\x00\x00\x01crx isom\x00\x00\x01\x00CMT2"),
		testExifTIFF([]exifTag{{0x9003, "2026:11:29 10:00:07"}, {0x9291, "45"}}, nil)...)
	if got, ok := photoCaptureTime(write("100_IMG_0001.CR3", cr3)); !ok || !got.Equal(want) {
		t.Errorf("CR3: got %v, %v; want %v", got, ok, want)
	}

	for name, data := range map[string][]byte{
		"no-exif.JPG":  {0xFF, 0xD8, 0xFF, 0xD9},
		"no-time.JPG":  jpegWithExif(buildTestExifTIFF(), 0),
		"empty.JPG":    {},
		"pixels.PNG":   []byte("\x89PNG\r\n\x1a\n not a camera photo"),
		"not-here.JPG": nil, // never written
	} {
		path := filepath.Join(dir, name)
		if data != nil {
			path = write(name, data)
		}
		if got, ok := photoCaptureTime(path); ok {
			t.Errorf("%s: got %v, want no time", name, got)
		}
	}
}

func TestGroupScenes(t *testing.T) {
	base := mustTime(t, "2026-11-29 10:00:00")
	at := func(seconds float64) time.Time { return base.Add(time.Duration(seconds * float64(time.Second))) }

	tests := []struct {
		name   string
		photos []string
		taken  map[string]time.Time
		want   [][]string
	}{
		{
			name: "nothing to group",
			want: [][]string{},
		},
		{
			name:   "a burst, a pause, a lone shot, a pause, another burst",
			photos: []string{"a", "b", "c", "d", "e", "f"},
			taken:  map[string]time.Time{"a": at(0), "b": at(0.07), "c": at(0.13), "d": at(4), "e": at(9), "f": at(9.5)},
			want:   [][]string{{"a", "b", "c"}, {"d"}, {"e", "f"}},
		},
		{
			name:   "exactly the max gap still joins, a nanosecond more does not",
			photos: []string{"a", "b", "c"},
			taken:  map[string]time.Time{"a": at(0), "b": at(1), "c": at(2).Add(time.Nanosecond)},
			want:   [][]string{{"a", "b"}, {"c"}},
		},
		{
			name:   "a long burst chains however long it runs",
			photos: []string{"a", "b", "c", "d", "e"},
			taken:  map[string]time.Time{"a": at(0), "b": at(0.9), "c": at(1.8), "d": at(2.7), "e": at(3.6)},
			want:   [][]string{{"a", "b", "c", "d", "e"}},
		},
		{
			// One frame stamped with a fraction of a second, the next without
			name:   "a small step back in time still joins",
			photos: []string{"a", "b", "c"},
			taken:  map[string]time.Time{"a": at(0.95), "b": at(0), "c": at(0.1)},
			want:   [][]string{{"a", "b", "c"}},
		},
		{
			name:   "an undated photo stands alone and splits the run it sits in",
			photos: []string{"a", "b", "x", "c"},
			taken:  map[string]time.Time{"a": at(0), "b": at(0.1), "c": at(0.2)},
			want:   [][]string{{"a", "b"}, {"x"}, {"c"}},
		},
		{
			name:   "two undated photos do not share a scene",
			photos: []string{"x", "y"},
			want:   [][]string{{"x"}, {"y"}},
		},
		{
			// 100CANON filled up mid-burst and the camera moved on to 101CANON
			name:   "a burst carries across a DCIM folder rollover",
			photos: []string{"100_IMG_9998.JPG", "100_IMG_9999.JPG", "101_IMG_0001.JPG"},
			taken:  map[string]time.Time{"100_IMG_9998.JPG": at(0), "100_IMG_9999.JPG": at(0.07), "101_IMG_0001.JPG": at(0.14)},
			want:   [][]string{{"100_IMG_9998.JPG", "100_IMG_9999.JPG", "101_IMG_0001.JPG"}},
		},
	}
	for _, tt := range tests {
		got := groupScenes(tt.photos, tt.taken, time.Second)
		if !reflect.DeepEqual(got, tt.want) {
			t.Errorf("%s: groupScenes() = %v, want %v", tt.name, got, tt.want)
		}
	}
}

// The cadences sceneMaxGap was chosen from, measured on real shoots. Each
// sequence is the gaps between consecutive photos in seconds; every photo of
// it should land in one scene.
func TestSceneMaxGapJoinsRealCadences(t *testing.T) {
	tests := []struct {
		name string
		gaps []float64
	}{
		// Canon R10 continuous shooting
		{"a burst", []float64{0.08, 0.07, 0.08, 0.06, 0.09, 0.08}},
		// Holding a bird in the frame and pressing again between bursts
		{"bursts on one subject", []float64{0.08, 0.07, 0.48, 0.08, 0.82, 0.08, 1.13, 0.08, 1.53, 0.09}},
		// A family group photo at Christmas, one frame per press
		{"a group photo shot frame by frame", []float64{1.90, 1.35, 1.69, 1.34, 1.51, 1.84, 1.45, 1.84, 1.75, 1.40, 1.15}},
		// The moon and a hawk overhead, the same way
		{"single frames of the sky", []float64{1.28, 0.94, 1.78, 0.94, 0.93, 1.87, 1.08, 1.20, 1.84, 1.10}},
	}
	base := mustTime(t, "2026-11-29 10:00:00")
	for _, tt := range tests {
		photos := []string{"0000"}
		taken := map[string]time.Time{"0000": base}
		at := base
		for i, gap := range tt.gaps {
			at = at.Add(time.Duration(gap * float64(time.Second)))
			name := fmt.Sprintf("%04d", i+1)
			photos = append(photos, name)
			taken[name] = at
		}
		if got := groupScenes(photos, taken, sceneMaxGap); len(got) != 1 {
			t.Errorf("%s: split into %d scenes at sceneMaxGap %v, want one: %v", tt.name, len(got), sceneMaxGap, got)
		}
	}

	// Walking on to something new takes longer
	photos := []string{"a", "b"}
	taken := map[string]time.Time{"a": base, "b": base.Add(5 * time.Second)}
	if got := groupScenes(photos, taken, sceneMaxGap); len(got) != 2 {
		t.Errorf("photos 5 s apart grouped as %v, want two scenes", got)
	}
}

func getScenes(t *testing.T, query string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/scenes"+query, nil)
	w := httptest.NewRecorder()
	scenesHandler(w, req)
	return w
}

func TestScenesHandler(t *testing.T) {
	photoBaseDir = t.TempDir()
	directory := "2026-11-29 Marsh"
	dir := filepath.Join(photoBaseDir, directory)
	for name, data := range map[string][]byte{
		// A burst of three at about 15 frames a second
		"100_IMG_0001.JPG": jpegTakenAt("2026:11:29 10:00:00", "10"),
		"100_IMG_0002.JPG": jpegTakenAt("2026:11:29 10:00:00", "17"),
		"100_IMG_0003.JPG": jpegTakenAt("2026:11:29 10:00:00", "24"),
		// A lone shot five seconds later
		"100_IMG_0004.JPG": jpegTakenAt("2026:11:29 10:00:05", "00"),
		// A group photo shot as single frames, the shutter pressed again
		// 1.6 s later
		"100_IMG_0005.JPG": jpegTakenAt("2026:11:29 10:00:09", "50"),
		"100_IMG_0006.JPG": jpegTakenAt("2026:11:29 10:00:11", "10"),
		// No EXIF at all, so it cannot share a scene, and the photo after it,
		// though only 0.1 s after 0006, has no dated neighbour to join
		"100_IMG_0007.PNG": []byte("\x89PNG\r\n\x1a\n"),
		"100_IMG_0008.JPG": jpegTakenAt("2026:11:29 10:00:11", "20"),
	} {
		writeTestFile(t, dir, name)
		if err := os.WriteFile(filepath.Join(dir, name), data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	// Copies in subfolders are not photos of the session, however close in
	// time: this one, half a second before 0004, would otherwise pair with it.
	writeTestFile(t, filepath.Join(dir, "selected"), "100_IMG_0004a.JPG")
	if err := os.WriteFile(filepath.Join(dir, "selected", "100_IMG_0004a.JPG"), jpegTakenAt("2026:11:29 10:00:04", "50"), 0644); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(dir, uneditedDirName), "100_IMG_0002.JPG")

	w := getScenes(t, "?directory=2026-11-29%20Marsh")
	if w.Code != http.StatusOK {
		t.Fatalf("scenes returned %d, want 200: %s", w.Code, w.Body.String())
	}
	var got struct {
		Scenes        [][]string `json:"scenes"`
		MaxGapSeconds float64    `json:"max_gap_seconds"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("could not decode reply %q: %v", w.Body.String(), err)
	}
	// Only the scenes that hold more than one photo are listed
	want := [][]string{
		{"100_IMG_0001.JPG", "100_IMG_0002.JPG", "100_IMG_0003.JPG"},
		{"100_IMG_0005.JPG", "100_IMG_0006.JPG"},
	}
	if !reflect.DeepEqual(got.Scenes, want) {
		t.Errorf("scenes = %v, want %v", got.Scenes, want)
	}
	if got.MaxGapSeconds != 2 {
		t.Errorf("max_gap_seconds = %v, want 2", got.MaxGapSeconds)
	}
}

// The frontend reads the list straight off the reply, so a session of lone
// shots must still answer with an array rather than null.
func TestScenesHandlerWithNoScenes(t *testing.T) {
	photoBaseDir = t.TempDir()
	writeTestFile(t, filepath.Join(photoBaseDir, "2026-11-29 Portraits"), "100_IMG_0001.JPG")

	w := getScenes(t, "?directory=2026-11-29%20Portraits")
	if w.Code != http.StatusOK {
		t.Fatalf("scenes returned %d, want 200: %s", w.Code, w.Body.String())
	}
	var got map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if string(got["scenes"]) != "[]" {
		t.Errorf("scenes = %s, want []", got["scenes"])
	}
}

func TestScenesHandlerRejectsBadRequests(t *testing.T) {
	photoBaseDir = t.TempDir()
	for query, want := range map[string]int{
		"":                       http.StatusBadRequest,
		"?directory=":            http.StatusBadRequest,
		"?directory=.thumbnails": http.StatusBadRequest,
		"?directory=../etc":      http.StatusBadRequest,
		"?directory=missing":     http.StatusNotFound,
	} {
		if w := getScenes(t, query); w.Code != want {
			t.Errorf("GET /api/scenes%s returned %d, want %d", query, w.Code, want)
		}
	}
}
