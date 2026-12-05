package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// maskFixture is a 10 x 8 frame whose channels each run a different pattern
// across it, so every pixel lands somewhere different on the tone curve and
// in the masks. frontend/src/EditModal.test.js builds the same frame.
func maskFixture() *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, 10, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 10; x++ {
			i := img.PixOffset(x, y)
			img.Pix[i] = uint8((x*37 + y*11) % 256)
			img.Pix[i+1] = uint8((x*13 + y*41 + 50) % 256)
			img.Pix[i+2] = uint8((x*7 + y*29 + 100) % 256)
			img.Pix[i+3] = 255
		}
	}
	return img
}

// maskFixtureEdit exercises everything at once: a sky pull, white balance and
// two overlapping masks, one ranged and one inverted with a hole cut in it.
func maskFixtureEdit() photoEdit {
	return photoEdit{
		Exposure: 0.4, Highlights: -30, Temperature: 10, Sky: 50, Horizon: 50,
		Masks: []editMask{
			{
				Shapes:   []maskShape{{Kind: maskShapeEllipse, X: 0.1, Y: 0.1, W: 0.6, H: 0.7, Feather: 60}},
				Exposure: 0.8, Shadows: 30, Range: &toneRange{Min: 10, Max: 80},
			},
			{
				Shapes: []maskShape{
					{Kind: maskShapeRect, X: 0.5, Y: 0, W: 0.5, H: 1, Feather: 30},
					{Kind: maskShapeEllipse, X: 0.6, Y: 0.3, W: 0.3, H: 0.4, Feather: 100, Subtract: true},
				},
				Invert: true, Exposure: -0.6, Tint: 20, Black: 15,
			},
		},
	}
}

// TestMaskReferenceValues pins the mask arithmetic to the same table asserted
// in frontend/src/EditModal.test.js, so the preview selects the same pixels,
// by the same amount, as the render that gets saved.
func TestMaskReferenceValues(t *testing.T) {
	e := maskShape{Kind: maskShapeEllipse, X: 0.2, Y: 0.2, W: 0.4, H: 0.4, Feather: 50}
	r := maskShape{Kind: maskShapeRect, X: 0.1, Y: 0.3, W: 0.6, H: 0.2, Feather: 40}
	hard := maskShape{Kind: maskShapeEllipse, X: 0.2, Y: 0.2, W: 0.4, H: 0.4}
	shapes := []struct {
		s    maskShape
		u, v float64
		want uint8
	}{
		{e, 0.4, 0.4, 255},  // the centre is in the full-strength core
		{e, 0.56, 0.4, 90},  // out in the feather
		{e, 0.5, 0.5, 160},  // diagonally, on the same ellipse distance
		{e, 0.6, 0.4, 0},    // the drawn edge is the outer edge
		{e, 0.3, 0.25, 26},  // near the rim
		{r, 0.4, 0.4, 255},  // a rectangle's core
		{r, 0.65, 0.4, 96},  // its feather along one axis
		{r, 0.65, 0.48, 48}, // and both at once
		{r, 0.15, 0.31, 15}, // the corner
		{hard, 0.59, 0.4, 255},
		{hard, 0.61, 0.4, 0}, // no feather is a hard edge
	}
	for _, tt := range shapes {
		if got := quantizeWeight(shapeWeight(tt.s, tt.u, tt.v)); got != tt.want {
			t.Errorf("shapeWeight(%+v, %v, %v) = %d, want %d", tt.s, tt.u, tt.v, got, tt.want)
		}
	}

	// A soft hole cut out of the middle of e, and the same mask inverted.
	m := editMask{Shapes: []maskShape{e, {Kind: maskShapeEllipse, X: 0.35, Y: 0.35, W: 0.1, H: 0.1, Feather: 100, Subtract: true}}}
	inv := m
	inv.Invert = true
	for _, tt := range []struct {
		u, v      float64
		want, inv uint8
	}{
		{0.4, 0.4, 0, 255},
		{0.42, 0.4, 90, 165},
		{0.3, 0.3, 160, 95},
		{0.9, 0.9, 0, 255},
	} {
		if got := quantizeWeight(m.coverage(tt.u, tt.v)); got != tt.want {
			t.Errorf("coverage(%v, %v) = %d, want %d", tt.u, tt.v, got, tt.want)
		}
		if got := quantizeWeight(inv.coverage(tt.u, tt.v)); got != tt.inv {
			t.Errorf("inverted coverage(%v, %v) = %d, want %d", tt.u, tt.v, got, tt.inv)
		}
	}

	lut := toneRangeWeights(&toneRange{Min: 20, Max: 60})
	for level, want := range map[int]uint8{0: 0, 26: 0, 40: 154, 51: 255, 100: 255, 153: 255, 166: 124, 179: 0, 255: 0} {
		if lut[level] != want {
			t.Errorf("tone range 20-60 at %d = %d, want %d", level, lut[level], want)
		}
	}
	if all := toneRangeWeights(nil); all[0] != 255 || all[255] != 255 {
		t.Error("no tone range should take every level in full")
	}
	if full := toneRangeWeights(&toneRange{Min: 0, Max: 100}); full[0] != 255 || full[255] != 255 {
		t.Error("a 0-100 tone range should take black and white in full")
	}

	for _, tt := range []struct{ r, g, b, want uint8 }{{200, 100, 50, 117}, {255, 255, 255, 255}, {0, 0, 255, 19}, {12, 240, 99, 181}} {
		if got := maskLuma(tt.r, tt.g, tt.b); got != tt.want {
			t.Errorf("maskLuma(%d, %d, %d) = %d, want %d", tt.r, tt.g, tt.b, got, tt.want)
		}
	}
	for _, tt := range []struct{ a, b, w, want uint8 }{{100, 200, 128, 150}, {200, 100, 128, 150}, {10, 250, 1, 11}, {10, 250, 254, 249}, {77, 77, 200, 77}} {
		if got := blendWeighted(tt.a, tt.b, tt.w); got != tt.want {
			t.Errorf("blendWeighted(%d, %d, %d) = %d, want %d", tt.a, tt.b, tt.w, got, tt.want)
		}
	}
	if mulWeights(255, 255) != 255 || mulWeights(128, 128) != 64 || mulWeights(200, 3) != 2 {
		t.Error("mulWeights is off")
	}
}

// TestMaskedRenderReferenceValues runs the whole tone pass, masks and all,
// over a fixture the frontend test builds too, and pins the result: the two
// pipelines share every rounding step, so they must agree to the level.
func TestMaskedRenderReferenceValues(t *testing.T) {
	img := maskFixture()
	applyTone(img, maskFixtureEdit())

	sum := 0
	for i, v := range img.Pix {
		sum = (sum*31 + int(v) + i) % 1000000007
	}
	if sum != 223787197 {
		t.Errorf("checksum of the masked render = %d, want 223787197", sum)
	}
	for _, tt := range []struct {
		x, y int
		want [3]uint8
	}{
		{0, 0, [3]uint8{0, 36, 82}},
		{3, 3, [3]uint8{122, 152, 154}},
		{5, 4, [3]uint8{224, 32, 228}},
		{9, 7, [3]uint8{155, 186, 102}},
		{6, 1, [3]uint8{212, 159, 157}},
		{2, 6, [3]uint8{131, 51, 20}},
	} {
		i := img.PixOffset(tt.x, tt.y)
		if got := [3]uint8{img.Pix[i], img.Pix[i+1], img.Pix[i+2]}; got != tt.want {
			t.Errorf("pixel (%d, %d) = %v, want %v", tt.x, tt.y, got, tt.want)
		}
	}

	// Which only means something if the masks moved those pixels.
	plain := maskFixture()
	edit := maskFixtureEdit()
	edit.Masks = nil
	applyTone(plain, edit)
	if bytes.Equal(plain.Pix, img.Pix) {
		t.Fatal("the masks changed nothing in the fixture")
	}
}

// greyFrame is a w x h grey PNG with a darker block — the "bird" — whose
// corners are given; everything else is the background level.
func greyFrame(t *testing.T, w, h int, background, bird uint8, bx0, by0, bx1, by1 int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			v := background
			if x >= bx0 && x < bx1 && y >= by0 && y < by1 {
				v = bird
			}
			img.Set(x, y, color.RGBA{R: v, G: v, B: v, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func render(t *testing.T, src []byte, edit photoEdit) image.Image {
	t.Helper()
	out, err := renderEdit(src, edit)
	if err != nil {
		t.Fatalf("renderEdit() error = %v", err)
	}
	return decodeBytes(t, out)
}

// birdEllipse is a loose ellipse around the bird in greyFrame(…, 16, 16, 24, 24)
// on a 40 x 40 frame, with its full-strength core covering the bird.
var birdEllipse = maskShape{Kind: maskShapeEllipse, X: 0.25, Y: 0.25, W: 0.5, H: 0.5, Feather: 40}

func TestMaskBrightensTheBirdAndNothingElse(t *testing.T) {
	src := greyFrame(t, 40, 40, 150, 60, 16, 16, 24, 24)
	out := render(t, src, photoEdit{Masks: []editMask{{Shapes: []maskShape{birdEllipse}, Exposure: 1}}})

	if bird := greyAt(t, out, 20, 20); bird <= 70 {
		t.Errorf("bird = %d, want it lifted well above the 60 it was", bird)
	}
	// The corners lie outside the drawn ellipse, which is the outer edge.
	for _, p := range [][2]int{{0, 0}, {39, 0}, {0, 39}, {39, 39}, {2, 20}} {
		if got := greyAt(t, out, p[0], p[1]); got != 150 {
			t.Errorf("background at %v = %d, want the 150 it was shot at", p, got)
		}
	}
	// Inside the ellipse but outside the bird, the background is lifted too:
	// that is the halo the tone range exists to stop.
	if halo := greyAt(t, out, 14, 20); halo <= 150 {
		t.Errorf("background inside the ellipse = %d, want it lifted without a tone range", halo)
	}
}

func TestMaskToneRangeKeepsTheSkyOutOfTheEllipse(t *testing.T) {
	src := greyFrame(t, 40, 40, 220, 60, 16, 16, 24, 24)
	mask := editMask{Shapes: []maskShape{birdEllipse}, Exposure: 1, Range: &toneRange{Min: 0, Max: 50}}
	out := render(t, src, photoEdit{Masks: []editMask{mask}})

	if bird := greyAt(t, out, 20, 20); bird <= 70 {
		t.Errorf("bird = %d, want it lifted", bird)
	}
	for _, p := range [][2]int{{14, 20}, {20, 13}, {0, 0}} {
		if got := greyAt(t, out, p[0], p[1]); got != 220 {
			t.Errorf("sky at %v = %d, want it left at 220 — it is brighter than the range", p, got)
		}
	}
}

// TestInvertedMaskGivesTheBackgroundBackExactly is the "vice versa" case: the
// whole photo is lifted a stop for the bird, which clips the sky, and an
// inverted mask on the bird at −1 hands the sky back exactly as it was shot.
func TestInvertedMaskGivesTheBackgroundBackExactly(t *testing.T) {
	src := greyFrame(t, 40, 40, 200, 60, 16, 16, 24, 24)
	lifted := render(t, src, photoEdit{Exposure: 1})
	if got := greyAt(t, lifted, 0, 0); got != 255 {
		t.Fatalf("sky after +1 stop = %d, want it clipped for the test to mean anything", got)
	}

	out := render(t, src, photoEdit{
		Exposure: 1,
		Masks:    []editMask{{Shapes: []maskShape{birdEllipse}, Invert: true, Exposure: -1}},
	})
	for _, p := range [][2]int{{0, 0}, {39, 39}, {2, 20}} {
		if got := greyAt(t, out, p[0], p[1]); got != 200 {
			t.Errorf("sky at %v = %d, want the 200 it was shot at", p, got)
		}
	}
	if bird, want := greyAt(t, out, 20, 20), greyAt(t, lifted, 20, 20); bird != want {
		t.Errorf("bird = %d, want the %d the whole-photo lift gave it", bird, want)
	}
}

func TestMaskSubtractHiddenAndOverlap(t *testing.T) {
	src := greyFrame(t, 40, 40, 100, 100, 0, 0, 0, 0)

	// A hole cut out of the middle of a box leaves the middle alone.
	holed := editMask{
		Shapes: []maskShape{
			{Kind: maskShapeRect, X: 0, Y: 0, W: 1, H: 1},
			{Kind: maskShapeEllipse, X: 0.25, Y: 0.25, W: 0.5, H: 0.5, Subtract: true},
		},
		Exposure: 1,
	}
	out := render(t, src, photoEdit{Masks: []editMask{holed}})
	if got := greyAt(t, out, 20, 20); got != 100 {
		t.Errorf("inside the subtracted ellipse = %d, want 100", got)
	}
	if got := greyAt(t, out, 1, 1); got <= 100 {
		t.Errorf("outside the hole = %d, want it lifted", got)
	}

	// A hidden mask is kept but does nothing — and nothing else is identity.
	holed.Hidden = true
	if !(photoEdit{Masks: []editMask{holed}}).isIdentity() {
		t.Error("an edit whose only mask is hidden should count as no edit")
	}
	if (photoEdit{Masks: []editMask{{Shapes: []maskShape{birdEllipse}, Shadows: 20}}}).isIdentity() {
		t.Error("an edit with an active mask is not identity")
	}
	if !(photoEdit{Masks: []editMask{{Shapes: []maskShape{birdEllipse}}}}).isIdentity() {
		t.Error("a mask with no adjustments changes nothing")
	}
	if !(photoEdit{Masks: []editMask{{Exposure: 1}}}).isIdentity() {
		t.Error("a mask with no shapes, not inverted, covers nothing")
	}

	// Where two full masks overlap, the later one wins.
	both := render(t, src, photoEdit{Masks: []editMask{
		{Shapes: []maskShape{{Kind: maskShapeRect, X: 0, Y: 0, W: 1, H: 1}}, Exposure: 1},
		{Shapes: []maskShape{{Kind: maskShapeRect, X: 0, Y: 0, W: 1, H: 1}}, Exposure: -1},
	}})
	alone := render(t, src, photoEdit{Exposure: -1})
	if got, want := greyAt(t, both, 20, 20), greyAt(t, alone, 20, 20); got != want {
		t.Errorf("overlap = %d, want the top mask's %d", got, want)
	}
}

func TestMaskAddsToTheWholePhotoSettings(t *testing.T) {
	base := photoEdit{Exposure: 0.5, Shadows: 40, Highlights: -80, Temperature: 90, Black: 10, Sky: 30, Horizon: 60}
	got := base.throughMask(editMask{Exposure: 0.5, Shadows: -60, Highlights: -50, Temperature: 30, Black: -10})
	if got.Exposure != 1 || got.Shadows != 0 || got.Highlights != -100 || got.Temperature != 100 || got.Black != 0 {
		t.Errorf("throughMask = %+v, want the sums held to each slider's range", got)
	}
	if got.Sky != 30 || got.Horizon != 60 {
		t.Errorf("throughMask = %+v, want the sky pull left as the whole photo's", got)
	}
}

// TestToneCurveIsMonotone sweeps the slider grid, masks included: a curve that
// doubled back would render a brighter patch darker than a dimmer one, a sky
// with its gradient running backwards. EditModal.test.js sweeps the same grid.
func TestToneCurveIsMonotone(t *testing.T) {
	for _, pull := range []float64{0, 1, 2} {
		for _, exposure := range []float64{-2, 0, 1.5} {
			for _, highlights := range []float64{-100, 0, 100} {
				for _, shadows := range []float64{0, 1} {
					for _, black := range []float64{-100, 0, 100} {
						for _, gain := range []float64{0.5, 1, 2} {
							p := toneParams{channelGain: gain, exposure: exposure, skyPull: pull,
								highlights: highlights, shadows: shadows, black: black}
							lut := buildToneLUT(p)
							for i := 0; i < 255; i++ {
								if lut[i+1] < lut[i] {
									t.Fatalf("%+v: %d -> %d then %d -> %d", p, i, lut[i], i+1, lut[i+1])
								}
							}
						}
					}
				}
			}
		}
	}

	// A mask blends two monotone curves at a weight that does not depend on the
	// value, so whatever the mask's own sliders say, the composite holds too.
	whole := buildToneLUT(toneParams{channelGain: 1, exposure: 1, highlights: -60})
	for _, exposure := range []float64{-3, -1, 0, 2} {
		for _, black := range []float64{-100, 0, 100} {
			mask := buildToneLUT(toneParams{channelGain: 1, exposure: 1 + exposure, highlights: -60, black: black})
			for _, w := range []uint8{0, 1, 64, 128, 200, 254, 255} {
				for i := 0; i < 255; i++ {
					if blendWeighted(whole[i+1], mask[i+1], w) < blendWeighted(whole[i], mask[i], w) {
						t.Fatalf("mask exposure %v black %v weight %d: blend falls at %d", exposure, black, w, i)
					}
				}
			}
		}
	}
}

func TestValidateMasks(t *testing.T) {
	ok := editMask{Name: "Bird", Shapes: []maskShape{birdEllipse}, Exposure: 1, Shadows: -40, Range: &toneRange{Min: 0, Max: 60}}
	if err := validateEdit("a.jpg", photoEdit{Masks: []editMask{ok}}); err != nil {
		t.Fatalf("a valid mask was refused: %v", err)
	}
	offFrame := ok
	offFrame.Shapes = []maskShape{{Kind: maskShapeEllipse, X: -0.3, Y: 0.8, W: 0.6, H: 0.6, Feather: 50}}
	if err := validateEdit("a.jpg", photoEdit{Masks: []editMask{offFrame}}); err != nil {
		t.Errorf("a shape hanging off the edge was refused: %v", err)
	}

	bad := map[string]func(m *editMask){
		"unknown kind":    func(m *editMask) { m.Shapes = []maskShape{{Kind: "star", W: 0.5, H: 0.5}} },
		"tiny shape":      func(m *editMask) { m.Shapes = []maskShape{{Kind: maskShapeRect, W: 0.001, H: 0.5}} },
		"far off frame":   func(m *editMask) { m.Shapes = []maskShape{{Kind: maskShapeRect, X: 1.8, W: 0.5, H: 0.5}} },
		"feather":         func(m *editMask) { m.Shapes = []maskShape{{Kind: maskShapeRect, W: 0.5, H: 0.5, Feather: 120}} },
		"backwards range": func(m *editMask) { m.Range = &toneRange{Min: 70, Max: 20} },
		"range past 100":  func(m *editMask) { m.Range = &toneRange{Min: 0, Max: 140} },
		"exposure":        func(m *editMask) { m.Exposure = 6 },
		"shadows":         func(m *editMask) { m.Shadows = -101 },
		"tint":            func(m *editMask) { m.Tint = 101 },
		"long name":       func(m *editMask) { m.Name = strings.Repeat("x", maxMaskNameLength+1) },
		"too many shapes": func(m *editMask) { m.Shapes = make([]maskShape, maxMaskShapes+1) },
	}
	for name, spoil := range bad {
		m := ok
		spoil(&m)
		if err := validateEdit("a.jpg", photoEdit{Masks: []editMask{m}}); err == nil {
			t.Errorf("%s: want the mask refused", name)
		}
	}
	if err := validateEdit("a.jpg", photoEdit{Masks: make([]editMask, maxMasks+1)}); err == nil {
		t.Error("too many masks: want the edit refused")
	}
}

// TestEditPhotoHandlerRecordsMasks saves an edit with a mask through the HTTP
// handler and reads it back the way the editor does when it reopens.
func TestEditPhotoHandlerRecordsMasks(t *testing.T) {
	directory := withTestSession(t, "bird.png", greyFrame(t, 40, 40, 150, 60, 16, 16, 24, 24))

	w := postJSON(t, editPhotoHandler, "/api/edit-photo",
		`{"directory":"`+directory+`","photo":"bird.png","exposure":0.2,"masks":[`+
			`{"name":"Bird","shapes":[{"kind":"ellipse","x":0.25,"y":0.25,"w":0.5,"h":0.5,"feather":40}],`+
			`"range":{"min":0,"max":60},"exposure":1,"shadows":-10}]}`)
	if w.Code != http.StatusOK {
		t.Fatalf("edit returned %d: %s", w.Code, w.Body.String())
	}
	data, _ := os.ReadFile(filepath.Join(photoBaseDir, directory, "bird.png"))
	out := decodeBytes(t, data)
	corner, bird := greyAt(t, out, 0, 0), greyAt(t, out, 20, 20)
	wholeOnly := render(t, greyFrame(t, 40, 40, 150, 60, 16, 16, 24, 24), photoEdit{Exposure: 0.2})
	if corner != greyAt(t, wholeOnly, 0, 0) || bird <= greyAt(t, wholeOnly, 20, 20) {
		t.Errorf("corner %d, bird %d: want the corner as the whole-photo edit left it and the bird lifted past it", corner, bird)
	}

	rec := httptest.NewRecorder()
	editsHandler(rec, httptest.NewRequest("GET", "/api/edits?directory="+directory, nil))
	var edits map[string]photoEdit
	if err := json.Unmarshal(rec.Body.Bytes(), &edits); err != nil {
		t.Fatal(err)
	}
	got := edits["bird.png"]
	if len(got.Masks) != 1 || got.Masks[0].Name != "Bird" || got.Masks[0].Exposure != 1 ||
		got.Masks[0].Range == nil || got.Masks[0].Range.Max != 60 || len(got.Masks[0].Shapes) != 1 ||
		got.Masks[0].Shapes[0].Feather != 40 {
		t.Errorf("recorded masks = %+v", got.Masks)
	}

	bad := postJSON(t, editPhotoHandler, "/api/edit-photo",
		`{"directory":"`+directory+`","photo":"bird.png","masks":[{"shapes":[{"kind":"blob","x":0,"y":0,"w":0.5,"h":0.5}],"exposure":1}]}`)
	if bad.Code != http.StatusBadRequest {
		t.Errorf("an unknown shape got %d, want 400", bad.Code)
	}
}
