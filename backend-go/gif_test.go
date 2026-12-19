package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// gifTestJPEG writes a w x h JPEG painted by paint into dir, with an EXIF
// orientation tag when orientation is above 1.
func gifTestJPEG(t *testing.T, dir, name string, w, h, orientation int, paint func(x, y int) color.RGBA) {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, paint(x, y))
		}
	}
	var body bytes.Buffer
	if err := jpeg.Encode(&body, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	data := body.Bytes()
	if orientation > 1 {
		tiff := buildTestExifTIFFWithOrientation(orientation)
		payloadLen := 2 + 6 + len(tiff)
		segment := []byte{0xFF, 0xE1, byte(payloadLen >> 8), byte(payloadLen)}
		segment = append(segment, []byte("Exif\x00\x00")...)
		segment = append(segment, tiff...)
		data = jpegInsertExif(data, segment)
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), data, 0644); err != nil {
		t.Fatal(err)
	}
}

func solid(c color.RGBA) func(x, y int) color.RGBA {
	return func(x, y int) color.RGBA { return c }
}

// postGIF calls the handler and returns its events, the last one first.
func postGIF(t *testing.T, body interface{}) (*httptest.ResponseRecorder, []map[string]interface{}) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	makeGIFHandler(w, httptest.NewRequest("POST", "/api/make-gif", bytes.NewReader(raw)))
	var events []map[string]interface{}
	if w.Code != http.StatusOK {
		return w, nil
	}
	scanner := bufio.NewScanner(bytes.NewReader(w.Body.Bytes()))
	for scanner.Scan() {
		var evt map[string]interface{}
		if err := json.Unmarshal(scanner.Bytes(), &evt); err != nil {
			t.Fatalf("bad event %q: %v", scanner.Text(), err)
		}
		events = append(events, evt)
	}
	return w, events
}

func TestGIFSequence(t *testing.T) {
	cases := []struct {
		n      int
		bounce bool
		want   []int
	}{
		{3, false, []int{0, 1, 2}},
		// Back down without repeating either end, so the loop never stalls.
		{4, true, []int{0, 1, 2, 3, 2, 1}},
		{2, true, []int{0, 1}},
	}
	for _, c := range cases {
		if got := gifSequence(c.n, c.bounce); !reflect.DeepEqual(got, c.want) {
			t.Errorf("gifSequence(%d, %v) = %v, want %v", c.n, c.bounce, got, c.want)
		}
	}
}

func TestGIFCanvasSizeAndFit(t *testing.T) {
	if w, h := gifCanvasSize(6000, 4000, 640); w != 640 || h != 427 {
		t.Errorf("landscape canvas = %dx%d, want 640x427", w, h)
	}
	if w, h := gifCanvasSize(4000, 6000, 640); w != 427 || h != 640 {
		t.Errorf("portrait canvas = %dx%d, want 427x640", w, h)
	}
	// A photo smaller than the asked-for size is never blown up.
	if w, h := gifCanvasSize(300, 200, 640); w != 300 || h != 200 {
		t.Errorf("small canvas = %dx%d, want 300x200", w, h)
	}
	// A portrait frame on a landscape canvas is pillarboxed, centred.
	if r := gifFitRect(4000, 6000, 640, 427); r != image.Rect(177, 0, 462, 427) {
		t.Errorf("portrait on landscape = %v", r)
	}
	if r := gifFitRect(6000, 4000, 640, 427); r != image.Rect(0, 0, 640, 427) {
		t.Errorf("same shape = %v, want the whole canvas", r)
	}
}

func TestMedianCutPaletteFindsTheColours(t *testing.T) {
	frame := image.NewRGBA(image.Rect(0, 0, 40, 40))
	for y := 0; y < 40; y++ {
		for x := 0; x < 40; x++ {
			c := color.RGBA{200, 30, 30, 255}
			if x >= 20 {
				c = color.RGBA{20, 40, 220, 255}
			}
			// A small bright subject must still get a colour of its own.
			if x < 3 && y < 3 {
				c = color.RGBA{250, 250, 0, 255}
			}
			frame.SetRGBA(x, y, c)
		}
	}
	palette := medianCutPalette([]*image.RGBA{frame}, 256)
	if len(palette) != 3 {
		t.Fatalf("palette has %d colours, want exactly the 3 in the frame: %v", len(palette), palette)
	}
	for _, want := range []color.RGBA{{200, 30, 30, 255}, {20, 40, 220, 255}, {250, 250, 0, 255}} {
		if palette[palette.Index(want)] != want {
			t.Errorf("palette %v lacks %v", palette, want)
		}
	}

	flat := image.NewRGBA(image.Rect(0, 0, 8, 8))
	if got := medianCutPalette([]*image.RGBA{flat}, 256); len(got) != 1 {
		t.Errorf("a flat frame gave %d colours, want 1", len(got))
	}
}

func TestMakeGIFWritesTheAnimation(t *testing.T) {
	photoBaseDir = t.TempDir()
	session := filepath.Join(photoBaseDir, "2026-01-01 Burst")
	// The first frame is stored on its side, red on the left, and tagged to be
	// turned 90° clockwise: upright it is 30x60 with red on top, and the GIF
	// takes that shape.
	gifTestJPEG(t, session, "100_IMG_0001.JPG", 60, 30, 6, func(x, y int) color.RGBA {
		if x < 30 {
			return color.RGBA{220, 20, 20, 255}
		}
		return color.RGBA{20, 20, 220, 255}
	})
	gifTestJPEG(t, session, "100_IMG_0002.JPG", 30, 60, 1, solid(color.RGBA{20, 200, 20, 255}))
	// A landscape frame lands letterboxed in the portrait GIF.
	gifTestJPEG(t, session, "100_IMG_0003.JPG", 60, 30, 1, solid(color.RGBA{230, 230, 230, 255}))

	w, events := postGIF(t, map[string]interface{}{
		"directory": "2026-01-01 Burst",
		"files":     []string{"100_IMG_0001.JPG", "100_IMG_0002.JPG", "100_IMG_0003.JPG"},
		"delay":     8,
		"size":      640,
		"bounce":    true,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("make-gif returned %d: %s", w.Code, w.Body.String())
	}
	if events[0]["type"] != "start" || events[0]["total"] != float64(3) {
		t.Errorf("first event = %v, want start of 3", events[0])
	}
	done := events[len(events)-1]
	if done["type"] != "done" {
		t.Fatalf("last event = %v, want done", done)
	}
	if done["file"] != "100_IMG_0001_3f.gif" || done["width"] != float64(30) || done["height"] != float64(60) {
		t.Errorf("done = %v, want 100_IMG_0001_3f.gif at 30x60", done)
	}

	data, err := os.ReadFile(filepath.Join(session, gifFolder, "100_IMG_0001_3f.gif"))
	if err != nil {
		t.Fatal(err)
	}
	if int(done["bytes"].(float64)) != len(data) {
		t.Errorf("reported %v bytes, file has %d", done["bytes"], len(data))
	}
	anim, err := gif.DecodeAll(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	// Three frames bounced: 0 1 2 1.
	if len(anim.Image) != 4 {
		t.Fatalf("GIF has %d frames, want 4", len(anim.Image))
	}
	for i, d := range anim.Delay {
		if d != 8 {
			t.Errorf("frame %d delay = %d, want 8", i, d)
		}
	}
	if anim.LoopCount != 0 {
		t.Errorf("LoopCount = %d, want 0 (forever)", anim.LoopCount)
	}

	near := func(got color.Color, want color.RGBA) bool {
		r, g, b, _ := got.RGBA()
		d := func(a uint32, b uint8) int { return int(a>>8) - int(b) }
		return d(r, want.R)*d(r, want.R)+d(g, want.G)*d(g, want.G)+d(b, want.B)*d(b, want.B) < 40*40
	}
	if c := anim.Image[0].At(15, 10); !near(c, color.RGBA{220, 20, 20, 255}) {
		t.Errorf("top of the turned first frame = %v, want red", c)
	}
	if c := anim.Image[0].At(15, 50); !near(c, color.RGBA{20, 20, 220, 255}) {
		t.Errorf("bottom of the turned first frame = %v, want blue", c)
	}
	if c := anim.Image[1].At(15, 30); !near(c, color.RGBA{20, 200, 20, 255}) {
		t.Errorf("second frame = %v, want green", c)
	}
	if c := anim.Image[2].At(15, 30); !near(c, color.RGBA{230, 230, 230, 255}) {
		t.Errorf("middle of the letterboxed frame = %v, want the photo", c)
	}
	if c := anim.Image[2].At(15, 2); !near(c, color.RGBA{0, 0, 0, 255}) {
		t.Errorf("letterbox = %v, want black", c)
	}
	if anim.Image[3] != anim.Image[1] && !reflect.DeepEqual(anim.Image[3].Pix, anim.Image[1].Pix) {
		t.Errorf("the bounce does not replay the second frame")
	}

	// The GIF stays out of the session's photos.
	photos, err := listPhotoFiles(session)
	if err != nil {
		t.Fatal(err)
	}
	if len(photos) != 3 {
		t.Errorf("session lists %v, want only the three photos", photos)
	}

	// A second GIF from the same frames never overwrites the first.
	_, events = postGIF(t, map[string]interface{}{
		"directory": "2026-01-01 Burst",
		"files":     []string{"100_IMG_0001.JPG", "100_IMG_0002.JPG", "100_IMG_0003.JPG"},
		"delay":     20,
		"size":      320,
		"once":      true,
	})
	done = events[len(events)-1]
	if done["file"] != "100_IMG_0001_3f-2.gif" {
		t.Errorf("second GIF named %v, want 100_IMG_0001_3f-2.gif", done["file"])
	}
	data, err = os.ReadFile(filepath.Join(session, gifFolder, "100_IMG_0001_3f-2.gif"))
	if err != nil {
		t.Fatal(err)
	}
	anim, err = gif.DecodeAll(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	if len(anim.Image) != 3 || anim.LoopCount != -1 {
		t.Errorf("play-once GIF has %d frames and LoopCount %d, want 3 and -1", len(anim.Image), anim.LoopCount)
	}
}

func TestMakeGIFRejectsBadRequests(t *testing.T) {
	photoBaseDir = t.TempDir()
	session := filepath.Join(photoBaseDir, "s")
	gifTestJPEG(t, session, "a.JPG", 8, 8, 1, solid(color.RGBA{1, 2, 3, 255}))
	gifTestJPEG(t, session, "b.JPG", 8, 8, 1, solid(color.RGBA{1, 2, 3, 255}))
	writeTestFile(t, session, "clip.MP4")

	good := func() map[string]interface{} {
		return map[string]interface{}{"directory": "s", "files": []string{"a.JPG", "b.JPG"}, "delay": 10, "size": 320}
	}
	cases := []struct {
		name   string
		change func(map[string]interface{})
		status int
		says   string
	}{
		{"one frame", func(b map[string]interface{}) { b["files"] = []string{"a.JPG"} }, 400, "at least two"},
		{"video", func(b map[string]interface{}) { b["files"] = []string{"a.JPG", "clip.MP4"} }, 400, "video"},
		{"traversal", func(b map[string]interface{}) { b["files"] = []string{"a.JPG", "../s/b.JPG"} }, 400, "invalid photo"},
		{"bad session", func(b map[string]interface{}) { b["directory"] = "../etc" }, 400, "invalid directory"},
		{"too fast", func(b map[string]interface{}) { b["delay"] = 1 }, 400, "delay"},
		{"too big", func(b map[string]interface{}) { b["size"] = 4000 }, 400, "size"},
		{"missing", func(b map[string]interface{}) { b["files"] = []string{"a.JPG", "gone.JPG"} }, 404, "gone.JPG"},
	}
	for _, c := range cases {
		body := good()
		c.change(body)
		w, _ := postGIF(t, body)
		if w.Code != c.status || !strings.Contains(w.Body.String(), c.says) {
			t.Errorf("%s: got %d %q, want %d mentioning %q", c.name, w.Code, w.Body.String(), c.status, c.says)
		}
	}
	if _, err := os.Stat(filepath.Join(session, gifFolder)); !os.IsNotExist(err) {
		t.Errorf("a refused request left a gifs folder behind")
	}

	w := httptest.NewRecorder()
	makeGIFHandler(w, httptest.NewRequest("GET", "/api/make-gif", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET returned %d, want 405", w.Code)
	}
}
