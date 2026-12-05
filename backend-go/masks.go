package main

// Masks: local adjustments, for brightening a bird and leaving the background
// as it was, or the other way round.
//
// A mask is a selection drawn on the photo — feathered ellipses and rectangles,
// added together or cut out of one another, optionally inverted and narrowed to
// a band of tones — carrying its own set of the editor's adjustments. Those
// adjustments are offsets on top of the whole-photo settings: inside a mask a
// pixel is rendered as though the sliders read whole-photo plus mask, and
// outside it exactly as the whole-photo settings alone would render it.
//
// Rendering both and blending between them by the mask's weight, rather than
// running a second tone pass over the first one's output, is what lets a mask
// hand something back exactly. Lift the whole photo a stop for the bird and an
// inverted mask at −1 gives the sky behind it back bit for bit, highlights the
// lift had pushed past white included, which a pass over an already clipped
// render could never recover.
//
// Where masks overlap, the later one is blended over the earlier, the way a
// stack of layers reads. Every blend is a weighted average of two monotone
// curves at a weight that does not depend on the pixel's value, so the
// composite stays monotone too.

import (
	"fmt"
	"image"
	"math"
	"net/http"
)

const (
	maxMasks      = 8
	maxMaskShapes = 16

	maskShapeEllipse = "ellipse"
	maskShapeRect    = "rect"

	// A shape smaller than this fraction of a side is a stray click.
	minMaskShape = 0.005

	// How far past either end of a mask's tone range it takes to fade out, as
	// a fraction of the full range. Wide enough that the mask's edge on a bird
	// is soft rather than a contour, narrow enough that a sky two stops
	// brighter than the bird can still be told apart from it.
	maskRangeSoftness = 0.1

	maxMaskNameLength = 60
)

// maskShape is one feathered ellipse or rectangle, in fractions of the upright
// photo like a crop. The drawn box is the outer edge: nothing outside it moves,
// and the feather fades the mask in from that edge, so 0 is a hard edge and 100
// fades all the way in to the centre. A subtracting shape cuts itself out of
// whatever the shapes before it selected.
type maskShape struct {
	Kind     string  `json:"kind"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	W        float64 `json:"w"`
	H        float64 `json:"h"`
	Feather  float64 `json:"feather"`
	Subtract bool    `json:"subtract,omitempty"`
}

// toneRange narrows a mask to the pixels whose brightness, as shot, lies
// between Min and Max (each 0-100 of the display range).
type toneRange struct {
	Min float64 `json:"min"`
	Max float64 `json:"max"`
}

// editMask is one local adjustment: where it applies, and what it does there.
// The adjustments are offsets added to the whole-photo settings.
type editMask struct {
	Name        string      `json:"name,omitempty"`
	Shapes      []maskShape `json:"shapes"`
	Invert      bool        `json:"invert,omitempty"`
	Hidden      bool        `json:"hidden,omitempty"`
	Range       *toneRange  `json:"range,omitempty"`
	Temperature float64     `json:"temperature"`
	Tint        float64     `json:"tint"`
	Exposure    float64     `json:"exposure"`
	Black       float64     `json:"black"`
	Highlights  float64     `json:"highlights"`
	Shadows     float64     `json:"shadows"`
}

func (s maskShape) valid() bool {
	return (s.Kind == maskShapeEllipse || s.Kind == maskShapeRect) &&
		s.W >= minMaskShape && s.H >= minMaskShape && s.W <= 3 && s.H <= 3 &&
		s.X >= -1 && s.Y >= -1 && s.X+s.W <= 2 && s.Y+s.H <= 2 &&
		s.Feather >= 0 && s.Feather <= 100
}

// adjusts reports whether the mask's own sliders move anything.
func (m editMask) adjusts() bool {
	return m.Temperature != 0 || m.Tint != 0 || m.Exposure != 0 ||
		m.Black != 0 || m.Highlights != 0 || m.Shadows != 0
}

// active reports whether the mask changes the render at all: it is shown, it
// covers something (an inverted mask with no shapes covers the whole frame),
// and it adjusts something.
func (m editMask) active() bool {
	return !m.Hidden && (len(m.Shapes) > 0 || m.Invert) && m.adjusts()
}

func clampRange(v, lo, hi float64) float64 {
	return math.Max(lo, math.Min(hi, v))
}

// throughMask is the whole-photo edit with a mask's offsets added on top: what
// the sliders would read for a pixel the mask covers completely. Each sum is
// held to the slider's own range, so a mask can take the shadow lift back to
// nothing but never below it. The sky pull and horizon are the whole photo's.
func (e photoEdit) throughMask(m editMask) photoEdit {
	out := e
	out.Masks = nil
	out.Temperature = clampRange(e.Temperature+m.Temperature, -100, 100)
	out.Tint = clampRange(e.Tint+m.Tint, -100, 100)
	out.Exposure = e.Exposure + m.Exposure
	out.Black = clampRange(e.Black+m.Black, -100, 100)
	out.Highlights = clampRange(e.Highlights+m.Highlights, -100, 100)
	out.Shadows = clampRange(e.Shadows+m.Shadows, 0, 100)
	return out
}

// shapeWeight is how strongly a shape covers the point (u, v), from 1 inside
// its full-strength core to 0 at and beyond its edge. Distances are measured in
// units of the shape's own half-width and half-height, so the feather is a
// share of the shape's size along each axis.
func shapeWeight(s maskShape, u, v float64) float64 {
	rx, ry := s.W/2, s.H/2
	dx := (u - (s.X + rx)) / rx
	dy := (v - (s.Y + ry)) / ry
	f := clamp01(s.Feather / 100)
	edge := func(d float64) float64 {
		if f <= 0 {
			if d <= 1 {
				return 1
			}
			return 0
		}
		return 1 - smoothstep(1-f, 1, d)
	}
	if s.Kind == maskShapeRect {
		return edge(math.Abs(dx)) * edge(math.Abs(dy))
	}
	return edge(math.Sqrt(dx*dx + dy*dy))
}

// coverage combines a mask's shapes at (u, v): an adding shape takes the
// stronger of itself and what came before, a subtracting one scales what came
// before down by its own weight. Inverting happens after, so a subtracted hole
// in an inverted mask is a patch the mask does reach.
func (m editMask) coverage(u, v float64) float64 {
	w := 0.0
	for _, s := range m.Shapes {
		sw := shapeWeight(s, u, v)
		if s.Subtract {
			w *= 1 - sw
		} else if sw > w {
			w = sw
		}
	}
	if m.Invert {
		w = 1 - w
	}
	return w
}

// quantizeWeight turns a 0-1 weight into the 0-255 the blend works in. The
// preview does the same, so the two agree to the level.
func quantizeWeight(w float64) uint8 {
	return uint8(math.Round(clamp01(w) * 255))
}

// maskLuma is a pixel's brightness for the tone range: Rec. 709 weights in
// integer form (54 + 183 + 19 = 256), so the preview's arithmetic is exact.
func maskLuma(r, g, b uint8) uint8 {
	return uint8((54*uint32(r) + 183*uint32(g) + 19*uint32(b) + 128) >> 8)
}

// toneRangeWeights is the tone range as a weight per brightness level: full
// strength between Min and Max, easing out over maskRangeSoftness past either
// end. A range from 0 to 100, or none at all, takes every level in full.
func toneRangeWeights(r *toneRange) [256]uint8 {
	var lut [256]uint8
	for i := range lut {
		lut[i] = 255
	}
	if r == nil {
		return lut
	}
	lo, hi := r.Min/100, r.Max/100
	for i := range lut {
		l := float64(i) / 255
		w := smoothstep(lo-maskRangeSoftness, lo, l) * (1 - smoothstep(hi, hi+maskRangeSoftness, l))
		lut[i] = quantizeWeight(w)
	}
	return lut
}

// mulWeights multiplies two 0-255 weights, rounding to nearest.
func mulWeights(a, b uint8) uint8 {
	return uint8((uint32(a)*uint32(b) + 127) / 255)
}

// blendWeighted moves from a towards b by w/255, rounding to nearest. Integer
// throughout, so the preview lands on the same value.
func blendWeighted(a, b, w uint8) uint8 {
	return uint8((uint32(a)*(255-uint32(w)) + uint32(b)*uint32(w) + 127) / 255)
}

// lutCache hands out the channel LUTs for one set of settings at a row's
// share of the sky pull. The pull is flat above the horizon and gone below the
// feather, so only the rows in between ever need a fresh trio.
type lutCache struct {
	edit      photoEdit
	flat      rowLUTs
	graded    rowLUTs
	gradedFor float64
}

func newLUTCache(edit photoEdit) *lutCache {
	return &lutCache{edit: edit, flat: buildRowLUTs(edit, 0), gradedFor: -1}
}

func (c *lutCache) at(pull float64) *rowLUTs {
	if pull <= 0 {
		return &c.flat
	}
	if pull != c.gradedFor {
		c.graded = buildRowLUTs(c.edit, pull)
		c.gradedFor = pull
	}
	return &c.graded
}

// maskLayer is a mask made ready to render: its LUTs, its tone range, and the
// box its adding shapes can reach. Outside that box the shapes cover nothing,
// so the coverage there is known without asking them — all or nothing,
// depending on whether the mask is inverted.
type maskLayer struct {
	mask                   editMask
	luts                   *lutCache
	tones                  [256]uint8
	minU, maxU, minV, maxV float64
	outside                uint8
}

func newMaskLayer(edit photoEdit, m editMask) *maskLayer {
	l := &maskLayer{
		mask:  m,
		luts:  newLUTCache(edit.throughMask(m)),
		tones: toneRangeWeights(m.Range),
		minU:  math.Inf(1), maxU: math.Inf(-1),
		minV: math.Inf(1), maxV: math.Inf(-1),
	}
	for _, s := range m.Shapes {
		if s.Subtract {
			continue
		}
		l.minU, l.maxU = math.Min(l.minU, s.X), math.Max(l.maxU, s.X+s.W)
		l.minV, l.maxV = math.Min(l.minV, s.Y), math.Max(l.maxV, s.Y+s.H)
	}
	if m.Invert {
		l.outside = 255
	}
	return l
}

// coverageAt is the mask's shape coverage at (u, v), before the tone range.
func (l *maskLayer) coverageAt(u, v float64) uint8 {
	if u < l.minU || u > l.maxU || v < l.minV || v > l.maxV {
		return l.outside
	}
	return quantizeWeight(l.mask.coverage(u, v))
}

// weightAt is the share of the mask's render a pixel takes, given where it is
// and how bright it was as shot.
func (l *maskLayer) weightAt(u, v float64, luma uint8) uint8 {
	cov := l.coverageAt(u, v)
	if cov == 0 {
		return 0
	}
	return mulWeights(cov, l.tones[luma])
}

// maskLayers readies every mask that changes something, in stacking order.
func (e photoEdit) maskLayers() []*maskLayer {
	var layers []*maskLayer
	for _, m := range e.Masks {
		if m.active() {
			layers = append(layers, newMaskLayer(e, m))
		}
	}
	return layers
}

// applyMaskedRow renders one row through the whole-photo LUTs and then blends
// in each mask's own render by its weight. Every lookup reads the pixel as
// shot, which is what makes a mask's render exactly the whole-photo render
// with its offsets added, and its tone range a property of the photo rather
// than of whatever the sliders have done to it.
func applyMaskedRow(row []uint8, base *rowLUTs, layers []*maskLayer, pull, v float64, width int) {
	luts := make([]*rowLUTs, len(layers))
	reached := false
	for i, l := range layers {
		luts[i] = l.luts.at(pull)
		if l.outside != 0 || (v >= l.minV && v <= l.maxV) {
			reached = true
		}
	}
	if !reached {
		applyToneLUT(row, base)
		return
	}
	for x := 0; x < width; x++ {
		i := x * 4
		r, g, b := row[i], row[i+1], row[i+2]
		or, og, ob := base.r[r], base.g[g], base.b[b]
		luma := maskLuma(r, g, b)
		u := (float64(x) + 0.5) / float64(width)
		for li, l := range layers {
			w := l.weightAt(u, v, luma)
			if w == 0 {
				continue
			}
			lr := luts[li]
			or = blendWeighted(or, lr.r[r], w)
			og = blendWeighted(og, lr.g[g], w)
			ob = blendWeighted(ob, lr.b[b], w)
		}
		row[i], row[i+1], row[i+2] = or, og, ob
	}
}

// maskWeights is a mask's weight at every pixel of img, a picture of `region`
// of the upright photo, judged on img's own pixels for the tone range. The
// agent interface uses it to measure a mask's pixels before and after.
func maskWeights(img *image.RGBA, region cropRect, m editMask) []uint8 {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	l := newMaskLayer(photoEdit{}, m)
	out := make([]uint8, w*h)
	for y := 0; y < h; y++ {
		v := region.Y + (float64(y)+0.5)/float64(h)*region.H
		row := img.Pix[img.PixOffset(b.Min.X, b.Min.Y+y):]
		for x := 0; x < w; x++ {
			u := region.X + (float64(x)+0.5)/float64(w)*region.W
			i := x * 4
			out[y*w+x] = l.weightAt(u, v, maskLuma(row[i], row[i+1], row[i+2]))
		}
	}
	return out
}

// validateMasks checks the masks of an edit against what the pipeline accepts.
func validateMasks(masks []editMask) error {
	if len(masks) > maxMasks {
		return failEdit(http.StatusBadRequest, fmt.Sprintf("At most %d masks", maxMasks))
	}
	for i, m := range masks {
		n := i + 1
		if len(m.Name) > maxMaskNameLength {
			return failEdit(http.StatusBadRequest, fmt.Sprintf("Mask %d's name is too long", n))
		}
		if len(m.Shapes) > maxMaskShapes {
			return failEdit(http.StatusBadRequest, fmt.Sprintf("Mask %d has more than %d shapes", n, maxMaskShapes))
		}
		for _, s := range m.Shapes {
			if !s.valid() {
				return failEdit(http.StatusBadRequest, fmt.Sprintf("Invalid shape in mask %d", n))
			}
		}
		if r := m.Range; r != nil && !(r.Min >= 0 && r.Min <= r.Max && r.Max <= 100) {
			return failEdit(http.StatusBadRequest, fmt.Sprintf("Invalid tone range in mask %d", n))
		}
		if !(math.Abs(m.Exposure) <= 5 && math.Abs(m.Black) <= 100 && math.Abs(m.Highlights) <= 100 &&
			math.Abs(m.Shadows) <= 100 && math.Abs(m.Temperature) <= 100 && math.Abs(m.Tint) <= 100) {
			return failEdit(http.StatusBadRequest, fmt.Sprintf("Adjustment out of range in mask %d", n))
		}
	}
	return nil
}
