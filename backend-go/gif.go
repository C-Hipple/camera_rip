package main

// Animated GIFs: a handful of photos, usually the frames of one burst, played
// in film strip order as a looping GIF. The frontend picks the frames and the
// timing and previews the animation itself; this encodes the result and writes
// it to {session}/gifs/, a subfolder, so listPhotoFiles never takes a GIF for
// one of the session's photos.
//
// Every frame is shrunk to the GIF's size before anything else, so the work
// and the memory scale with the GIF rather than the camera. The frames share
// one palette, median cut from all of them: a static background then maps to
// the same colours in every frame instead of shimmering between per-frame
// palettes, and the encoder writes the colour table once.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/gif"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"github.com/nfnt/resize"
)

const (
	// gifFolder is the session subfolder the GIFs are written to.
	gifFolder = "gifs"
	// gifMaxFrames bounds a request; the frames are held in memory at the
	// GIF's size until the palette has seen them all.
	gifMaxFrames = 100
	// gifMinDelay and gifMaxDelay bound the frame time, in hundredths of a
	// second as the format stores it. Browsers play a delay under 2 as 10,
	// so 2 (50 fps) is the fastest that plays as asked.
	gifMinDelay = 2
	gifMaxDelay = 1000
	// gifMinSize and gifMaxSize bound the long side, in pixels.
	gifMinSize = 64
	gifMaxSize = 1080
	// gifPaletteSamples caps the pixels the palette is cut from; more than
	// that only slows the sort down.
	gifPaletteSamples = 1 << 18
	// maxGIFWorkers caps the photos decoded at once: each holds a full-size
	// decode while it is shrunk.
	maxGIFWorkers = 4
)

// gifRequest is the body of /api/make-gif.
type gifRequest struct {
	Directory string   `json:"directory"`
	Files     []string `json:"files"`
	// Delay is the time each frame shows, in hundredths of a second.
	Delay int `json:"delay"`
	// Size is the GIF's long side in pixels. A smaller first photo keeps its
	// own size: frames are never enlarged.
	Size int `json:"size"`
	// Bounce plays the frames forwards and then back again.
	Bounce bool `json:"bounce"`
	// Once plays the animation a single time instead of looping forever.
	Once bool `json:"once"`
}

// validate checks the request and returns the frames to read, in order.
func (req gifRequest) validate() error {
	if !validDirName(req.Directory) {
		return fmt.Errorf("invalid directory")
	}
	if len(req.Files) < 2 {
		return fmt.Errorf("pick at least two photos for a GIF")
	}
	if len(req.Files) > gifMaxFrames {
		return fmt.Errorf("a GIF can have at most %d frames", gifMaxFrames)
	}
	for _, name := range req.Files {
		if !validPhotoName(name) {
			return fmt.Errorf("invalid photo name %q", name)
		}
		if isVideoFile(name) {
			return fmt.Errorf("%s is a video and cannot be a GIF frame", name)
		}
	}
	if req.Delay < gifMinDelay || req.Delay > gifMaxDelay {
		return fmt.Errorf("frame delay must be between %d and %d hundredths of a second", gifMinDelay, gifMaxDelay)
	}
	if req.Size < gifMinSize || req.Size > gifMaxSize {
		return fmt.Errorf("size must be between %d and %d pixels", gifMinSize, gifMaxSize)
	}
	return nil
}

// gifSequence is the order the frames play in: as given, then for a bounce
// back down again without repeating either end, so the loop never stutters on
// a doubled frame.
func gifSequence(n int, bounce bool) []int {
	seq := make([]int, 0, 2*n)
	for i := 0; i < n; i++ {
		seq = append(seq, i)
	}
	if bounce {
		for i := n - 2; i > 0; i-- {
			seq = append(seq, i)
		}
	}
	return seq
}

// gifCanvasSize is the GIF's size for a first frame of w x h: its long side
// brought down to size, never up. The frontend's preview mirrors this.
func gifCanvasSize(w, h, size int) (int, int) {
	scale := math.Min(1, float64(size)/float64(max(w, h)))
	return max(1, int(math.Round(float64(w)*scale))), max(1, int(math.Round(float64(h)*scale)))
}

// gifFitRect is where a w x h frame lands on a cw x ch canvas: as large as
// fits whole, centred, so a frame of another shape is letterboxed rather than
// cropped.
func gifFitRect(w, h, cw, ch int) image.Rectangle {
	scale := math.Min(float64(cw)/float64(w), float64(ch)/float64(h))
	fw := min(cw, max(1, int(math.Round(float64(w)*scale))))
	fh := min(ch, max(1, int(math.Round(float64(h)*scale))))
	x, y := (cw-fw)/2, (ch-fh)/2
	return image.Rect(x, y, x+fw, y+fh)
}

// gifSourceBytes returns the image the browser is shown for a photo: the file
// itself, or a raw file's embedded JPEG.
func gifSourceBytes(path string) ([]byte, error) {
	if isRawFile(path) {
		return extractEmbeddedJPEG(path)
	}
	return os.ReadFile(path)
}

// uprightSize is the size of an image once its EXIF orientation is applied.
func uprightSize(w, h, orientation int) (int, int) {
	if orientation >= 5 {
		return h, w
	}
	return w, h
}

// gifFirstFrameSize reads the upright size of the photo the GIF is sized by,
// without decoding its pixels.
func gifFirstFrameSize(path string) (int, int, error) {
	data, err := gifSourceBytes(path)
	if err != nil {
		return 0, 0, err
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return 0, 0, err
	}
	w, h := uprightSize(cfg.Width, cfg.Height, exifOrientation(data))
	return w, h, nil
}

// gifFrame decodes one photo and fits it onto a cw x ch canvas, upright and on
// black. The photo is shrunk before it is turned, so the rotation only ever
// touches the small image.
func gifFrame(path string, cw, ch int) (*image.RGBA, error) {
	data, err := gifSourceBytes(path)
	if err != nil {
		return nil, err
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	orientation := exifOrientation(data)
	b := img.Bounds()
	uw, uh := uprightSize(b.Dx(), b.Dy(), orientation)
	dst := gifFitRect(uw, uh, cw, ch)
	rw, rh := uprightSize(dst.Dx(), dst.Dy(), orientation)
	if rw != b.Dx() || rh != b.Dy() {
		img = resize.Resize(uint(rw), uint(rh), img, resize.Lanczos3)
	}
	img = applyOrientation(img, orientation)

	canvas := image.NewRGBA(image.Rect(0, 0, cw, ch))
	draw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.Black), image.Point{}, draw.Src)
	draw.Draw(canvas, dst, img, img.Bounds().Min, draw.Over)
	return canvas, nil
}

// medianCutPalette builds a palette of at most n colours from a sample of the
// frames' pixels. The box split next is the one with the most pixels times its
// widest channel range: population alone spends the palette on a big flat
// sky, range alone on a few stray pixels, and the product keeps both a smooth
// background and a small bright subject.
func medianCutPalette(frames []*image.RGBA, n int) color.Palette {
	total := 0
	for _, f := range frames {
		total += f.Bounds().Dx() * f.Bounds().Dy()
	}
	stride := max(1, total/gifPaletteSamples)
	samples := make([][3]uint8, 0, total/stride+1)
	k := 0
	for _, f := range frames {
		for i := 0; i+3 < len(f.Pix); i += 4 {
			if k%stride == 0 {
				samples = append(samples, [3]uint8{f.Pix[i], f.Pix[i+1], f.Pix[i+2]})
			}
			k++
		}
	}
	if len(samples) == 0 {
		return color.Palette{color.Black}
	}

	type box struct {
		px    [][3]uint8
		axis  int
		span  int
		score float64
	}
	measure := func(px [][3]uint8) box {
		lo := [3]uint8{255, 255, 255}
		hi := [3]uint8{}
		for _, p := range px {
			for c := 0; c < 3; c++ {
				lo[c] = min(lo[c], p[c])
				hi[c] = max(hi[c], p[c])
			}
		}
		b := box{px: px}
		for c := 0; c < 3; c++ {
			if s := int(hi[c]) - int(lo[c]); s > b.span {
				b.span, b.axis = s, c
			}
		}
		b.score = float64(len(px)) * float64(b.span)
		return b
	}

	boxes := []box{measure(samples)}
	for len(boxes) < n {
		best := -1
		for i, b := range boxes {
			if len(b.px) > 1 && b.span > 0 && (best < 0 || b.score > boxes[best].score) {
				best = i
			}
		}
		if best < 0 {
			break
		}
		b := boxes[best]
		axis := b.axis
		sort.Slice(b.px, func(i, j int) bool { return b.px[i][axis] < b.px[j][axis] })
		// Cut at the median, moved to the nearest change of value so one
		// colour never ends up on both sides and fills the palette with
		// copies of itself.
		cut := medianCut(b.px, axis)
		boxes[best] = measure(b.px[:cut])
		boxes = append(boxes, measure(b.px[cut:]))
	}

	palette := make(color.Palette, 0, len(boxes))
	for _, b := range boxes {
		var sum [3]int
		for _, p := range b.px {
			sum[0] += int(p[0])
			sum[1] += int(p[1])
			sum[2] += int(p[2])
		}
		count := len(b.px)
		palette = append(palette, color.RGBA{
			R: uint8((sum[0] + count/2) / count),
			G: uint8((sum[1] + count/2) / count),
			B: uint8((sum[2] + count/2) / count),
			A: 255,
		})
	}
	return palette
}

// medianCut is where to split px, sorted along axis: the index nearest the
// middle at which the value changes. px must span more than one value.
func medianCut(px [][3]uint8, axis int) int {
	mid := len(px) / 2
	for d := 0; d < len(px); d++ {
		for _, i := range [2]int{mid - d, mid + d} {
			if i > 0 && i < len(px) && px[i-1][axis] != px[i][axis] {
				return i
			}
		}
	}
	return mid
}

// encodeGIF quantizes the frames to one shared palette with Floyd-Steinberg
// dithering and encodes them in the order seq gives. onFrame is called as each
// frame is prepared for the palette pass to report progress. ctx stops the work.
func encodeGIF(ctx context.Context, paths []string, size, delay int, bounce, once bool, onFrame func(done int)) ([]byte, int, int, error) {
	cw, ch, err := gifFirstFrameSize(paths[0])
	if err != nil {
		return nil, 0, 0, fmt.Errorf("reading %s: %w", filepath.Base(paths[0]), err)
	}
	cw, ch = gifCanvasSize(cw, ch, size)

	frames := make([]*image.RGBA, len(paths))
	errs := make([]error, len(paths))
	jobs := make(chan int)
	var wg sync.WaitGroup
	var mu sync.Mutex
	done := 0
	for w := 0; w < min(runtime.NumCPU(), maxGIFWorkers, len(paths)); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				frames[i], errs[i] = gifFrame(paths[i], cw, ch)
				mu.Lock()
				done++
				if onFrame != nil {
					onFrame(done)
				}
				mu.Unlock()
			}
		}()
	}
feed:
	for i := range paths {
		select {
		case jobs <- i:
		case <-ctx.Done():
			break feed
		}
	}
	close(jobs)
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, 0, 0, err
	}
	for i, err := range errs {
		if err != nil {
			return nil, 0, 0, fmt.Errorf("reading %s: %w", filepath.Base(paths[i]), err)
		}
	}

	palette := medianCutPalette(frames, 256)
	paletted := make([]*image.Paletted, len(frames))
	var dither sync.WaitGroup
	for i, f := range frames {
		dither.Add(1)
		go func() {
			defer dither.Done()
			pm := image.NewPaletted(f.Bounds(), palette)
			draw.FloydSteinberg.Draw(pm, pm.Bounds(), f, image.Point{})
			paletted[i] = pm
		}()
	}
	dither.Wait()
	if err := ctx.Err(); err != nil {
		return nil, 0, 0, err
	}

	anim := &gif.GIF{
		Config: image.Config{ColorModel: palette, Width: cw, Height: ch},
	}
	if once {
		anim.LoopCount = -1
	}
	for _, i := range gifSequence(len(paletted), bounce) {
		anim.Image = append(anim.Image, paletted[i])
		anim.Delay = append(anim.Delay, delay)
	}
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, anim); err != nil {
		return nil, 0, 0, fmt.Errorf("encoding GIF: %w", err)
	}
	return buf.Bytes(), cw, ch, nil
}

// gifFileName names a GIF after its first frame and how many frames it has,
// with a number added if that name is taken: a GIF is never overwritten, so
// trying another speed keeps the last one to compare.
func gifFileName(dir, first string, frames int) string {
	base := strings.TrimSuffix(first, filepath.Ext(first))
	name := fmt.Sprintf("%s_%df.gif", base, frames)
	for n := 2; ; n++ {
		if _, err := os.Stat(filepath.Join(dir, name)); os.IsNotExist(err) {
			return name
		}
		name = fmt.Sprintf("%s_%df-%d.gif", base, frames, n)
	}
}

// makeGIFHandler turns the photos posted as {directory, files, delay, size,
// bounce, once} into an animated GIF in the session's gifs/ folder. It streams
// NDJSON like an import: {"type":"start","total":n}, a "progress" event as
// each frame is read, "encoding" while the palette is cut and the frames are
// dithered, then {"type":"done", file, path, bytes, width, height, frames} or
// {"type":"error", error}. Closing the request stops the work.
func makeGIFHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req gifRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}
	if err := req.validate(); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	sessionDir, err := safePhotoPath(req.Directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	paths := make([]string, len(req.Files))
	for i, name := range req.Files {
		paths[i] = filepath.Join(sessionDir, name)
		if info, err := os.Stat(paths[i]); err != nil || info.IsDir() {
			http.Error(w, fmt.Sprintf("%s not found", name), http.StatusNotFound)
			return
		}
	}

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	flusher, _ := w.(http.Flusher)
	enc := json.NewEncoder(w)
	emit := func(event map[string]interface{}) {
		if err := enc.Encode(event); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
	}

	total := len(paths)
	emit(map[string]interface{}{"type": "start", "total": total})
	ctx := r.Context()
	data, width, height, err := encodeGIF(ctx, paths, req.Size, req.Delay, req.Bounce, req.Once, func(done int) {
		emit(map[string]interface{}{"type": "progress", "done": done, "total": total})
		if done == total {
			emit(map[string]interface{}{"type": "encoding"})
		}
	})
	if ctx.Err() != nil {
		log.Printf("GIF from %s cancelled", req.Directory)
		return
	}
	if err != nil {
		log.Printf("GIF from %s failed: %v", req.Directory, err)
		emit(map[string]interface{}{"type": "error", "error": err.Error()})
		return
	}

	outDir := filepath.Join(sessionDir, gifFolder)
	if err := os.MkdirAll(outDir, 0755); err != nil {
		emit(map[string]interface{}{"type": "error", "error": "could not create the gifs folder"})
		return
	}
	name := gifFileName(outDir, req.Files[0], total)
	if err := writeFileAtomic(filepath.Join(outDir, name), data); err != nil {
		log.Printf("Writing GIF %s: %v", name, err)
		emit(map[string]interface{}{"type": "error", "error": "could not write the GIF"})
		return
	}
	log.Printf("Made GIF %s/%s/%s: %d frames, %dx%d, %d bytes", req.Directory, gifFolder, name, total, width, height, len(data))
	emit(map[string]interface{}{
		"type":   "done",
		"file":   name,
		"path":   filepath.Join(sessionDir, gifFolder, name),
		"bytes":  len(data),
		"width":  width,
		"height": height,
		"frames": total,
	})
}
