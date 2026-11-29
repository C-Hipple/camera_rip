package main

// Making a smaller copy of a video before it goes to the gallery, which takes
// clips up to a size limit (100 MB by default) that a few seconds of 4K off the
// card can pass. The work is done by ffmpeg, run as an external program: there
// is no H.264 encoder in Go's standard library or among the pure-Go packages,
// and writing one is not on the table. ffmpeg is optional. Where it (or its
// ffprobe, or its libx264 encoder) is missing, the upload form shows the
// clip's size and the gallery's limit but offers no smaller copies.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	ffmpegPath  string
	ffprobePath string
	// transcodeNote says why smaller copies cannot be made, empty when they
	// can.
	transcodeNote = "ffmpeg is not installed"
)

// ffmpegSearchDirs are looked in when ffmpeg is not on PATH, which is how
// things stand for a binary launched outside a login shell on macOS, where
// Homebrew installs into one of these.
var ffmpegSearchDirs = []string{"/opt/homebrew/bin", "/usr/local/bin"}

func findTool(name string) string {
	if path, err := exec.LookPath(name); err == nil {
		return path
	}
	for _, dir := range ffmpegSearchDirs {
		path := filepath.Join(dir, name)
		if info, err := os.Stat(path); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return path
		}
	}
	return ""
}

// loadFFmpeg finds ffmpeg and ffprobe at startup and checks the ffmpeg has the
// H.264 encoder the smaller copies are made with.
func loadFFmpeg() {
	ffmpegPath, ffprobePath = findTool("ffmpeg"), findTool("ffprobe")
	transcodeNote = ffmpegProblem()
	if transcodeNote != "" {
		log.Printf("Smaller video copies disabled: %s", transcodeNote)
		return
	}
	log.Printf("Smaller video copies enabled: %s", ffmpegPath)
}

func ffmpegProblem() string {
	switch {
	case ffmpegPath == "":
		return "ffmpeg is not installed"
	case ffprobePath == "":
		return "ffmpeg's ffprobe is not installed"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, ffmpegPath, "-hide_banner", "-encoders").Output()
	if err != nil {
		return fmt.Sprintf("ffmpeg could not be run: %v", err)
	}
	if !bytes.Contains(out, []byte("libx264")) {
		return "this ffmpeg was built without the libx264 H.264 encoder"
	}
	return ""
}

func transcodeAvailable() bool { return transcodeNote == "" }

// videoProbe is what ffprobe says about a clip. Width and Height are the
// frame as displayed, after any rotation the file asks for.
type videoProbe struct {
	Width    int     `json:"width"`
	Height   int     `json:"height"`
	Duration float64 `json:"duration"`
	FPS      float64 `json:"fps"`
	Codec    string  `json:"codec"`
	// VideoBitrate is the video stream's own bitrate in bits per second,
	// estimated from the file when ffprobe does not say.
	VideoBitrate int64 `json:"video_bitrate"`
	Audio        bool  `json:"audio"`
	// CreatedAt is the recording time the file carries, passed on to the
	// copy so the gallery can still say when it was recorded.
	CreatedAt string `json:"created_at,omitempty"`
}

// probeVideo runs ffprobe on a clip.
func probeVideo(ctx context.Context, path string) (*videoProbe, error) {
	if ffprobePath == "" {
		return nil, errors.New("ffprobe is not installed")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, ffprobePath, "-v", "error", "-print_format", "json",
		"-show_format", "-show_streams", path).Output()
	if err != nil {
		return nil, fmt.Errorf("ffprobe: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	return parseProbe(out, info.Size())
}

// ffprobeOutput is the part of ffprobe's JSON the probe reads.
type ffprobeOutput struct {
	Streams []struct {
		CodecType    string            `json:"codec_type"`
		CodecName    string            `json:"codec_name"`
		Width        int               `json:"width"`
		Height       int               `json:"height"`
		AvgFrameRate string            `json:"avg_frame_rate"`
		RFrameRate   string            `json:"r_frame_rate"`
		BitRate      string            `json:"bit_rate"`
		Tags         map[string]string `json:"tags"`
		SideData     []struct {
			Rotation float64 `json:"rotation"`
		} `json:"side_data_list"`
	} `json:"streams"`
	Format struct {
		Duration string            `json:"duration"`
		BitRate  string            `json:"bit_rate"`
		Tags     map[string]string `json:"tags"`
	} `json:"format"`
}

func parseProbe(data []byte, size int64) (*videoProbe, error) {
	var raw ffprobeOutput
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("ffprobe's answer was not the expected JSON")
	}
	probe := &videoProbe{}
	probe.Duration, _ = strconv.ParseFloat(raw.Format.Duration, 64)
	probe.CreatedAt = raw.Format.Tags["creation_time"]
	found := false
	var audioBitrate int64
	for _, s := range raw.Streams {
		switch s.CodecType {
		case "video":
			if found || s.Width <= 0 || s.Height <= 0 {
				continue
			}
			found = true
			probe.Width, probe.Height = s.Width, s.Height
			probe.Codec = s.CodecName
			probe.FPS = frameRate(s.AvgFrameRate)
			if probe.FPS == 0 {
				probe.FPS = frameRate(s.RFrameRate)
			}
			probe.VideoBitrate, _ = strconv.ParseInt(s.BitRate, 10, 64)
			rotation := 0.0
			if r, err := strconv.ParseFloat(s.Tags["rotate"], 64); err == nil {
				rotation = r
			}
			for _, sd := range s.SideData {
				if sd.Rotation != 0 {
					rotation = sd.Rotation
				}
			}
			if int(math.Abs(math.Round(rotation)))%180 == 90 {
				probe.Width, probe.Height = probe.Height, probe.Width
			}
		case "audio":
			probe.Audio = true
			audioBitrate, _ = strconv.ParseInt(s.BitRate, 10, 64)
		}
	}
	if !found {
		return nil, errors.New("the file has no video stream")
	}
	if probe.VideoBitrate <= 0 && probe.Duration > 0 {
		// Some containers only give the overall rate; what is not sound is
		// picture.
		total, _ := strconv.ParseInt(raw.Format.BitRate, 10, 64)
		if total <= 0 {
			total = int64(float64(size) * 8 / probe.Duration)
		}
		probe.VideoBitrate = max(total-audioBitrate, total/2)
	}
	return probe, nil
}

// frameRate reads ffprobe's "30000/1001" form.
func frameRate(s string) float64 {
	num, den, ok := strings.Cut(s, "/")
	if !ok {
		v, _ := strconv.ParseFloat(s, 64)
		return v
	}
	n, err1 := strconv.ParseFloat(num, 64)
	d, err2 := strconv.ParseFloat(den, 64)
	if err1 != nil || err2 != nil || d == 0 {
		return 0
	}
	return n / d
}

// videoRung is one size a smaller copy can be made at: its short side, and
// the H.264 bitrate that holds up at that size for 30 fps footage of birds
// and foliage, which is about the hardest thing to compress there is.
type videoRung struct {
	Name    string
	Label   string
	Short   int
	Bitrate int64
}

var videoLadder = []videoRung{
	{"2160p", "4K (2160p)", 2160, 20_000_000},
	{"1440p", "1440p", 1440, 10_000_000},
	{"1080p", "1080p", 1080, 6_000_000},
	{"720p", "720p", 720, 3_000_000},
	{"480p", "480p", 480, 1_500_000},
}

const (
	copyAudioBitrate = 128_000
	// The MP4 boxes around the samples: indexes, headers, the moov.
	containerOverhead = 1.02
	// A copy only earns a place on the list if it is this much smaller than
	// the clip, so the list never offers a re-encode for nothing.
	worthwhileShrink = 0.8
	highFrameRate    = 40
)

// videoOption is one smaller copy the upload form offers.
type videoOption struct {
	Name           string `json:"name"`
	Label          string `json:"label"`
	Width          int    `json:"width"`
	Height         int    `json:"height"`
	VideoBitrate   int64  `json:"video_bitrate"`
	EstimatedBytes int64  `json:"estimated_bytes"`
}

// videoOptions lists the smaller copies worth making of a clip, largest
// first: every rung of the ladder no bigger than the clip itself, as long as
// the copy would come out meaningfully smaller. A copy's bitrate is the
// ladder's for its size (half again for high frame rates), but never more than
// the clip's own bitrate scaled down to the copy's pixels, so a clip that was
// already lean is not inflated. The estimate is that bitrate over the clip's
// length, plus sound and the container; ffmpeg is asked for that average
// rate, so the copy lands close to it, and simpler footage below it.
func videoOptions(probe *videoProbe, size int64) []videoOption {
	if probe == nil || probe.Duration <= 0 || probe.Width <= 0 || probe.Height <= 0 {
		return nil
	}
	short, long := probe.Height, probe.Width
	portrait := probe.Height > probe.Width
	if portrait {
		short, long = probe.Width, probe.Height
	}
	srcPixels := float64(probe.Width) * float64(probe.Height)
	options := []videoOption{}
	for _, rung := range videoLadder {
		if rung.Short > short {
			continue
		}
		scale := float64(rung.Short) / float64(short)
		copyShort := even(float64(short) * scale)
		copyLong := even(float64(long) * scale)
		w, h := copyLong, copyShort
		if portrait {
			w, h = copyShort, copyLong
		}
		bitrate := rung.Bitrate
		if probe.FPS > highFrameRate {
			bitrate = bitrate * 3 / 2
		}
		if probe.VideoBitrate > 0 {
			scaled := int64(float64(probe.VideoBitrate) * float64(w) * float64(h) / srcPixels)
			bitrate = min(bitrate, scaled)
		}
		total := bitrate
		if probe.Audio {
			total += copyAudioBitrate
		}
		estimate := int64(probe.Duration * float64(total) / 8 * containerOverhead)
		if float64(estimate) > float64(size)*worthwhileShrink {
			continue
		}
		options = append(options, videoOption{
			Name: rung.Name, Label: rung.Label, Width: w, Height: h,
			VideoBitrate: bitrate, EstimatedBytes: estimate,
		})
	}
	return options
}

// even rounds to the nearest even number, which H.264 in 4:2:0 needs.
func even(v float64) int {
	return max(2, int(math.Round(v/2))*2)
}

func findVideoOption(options []videoOption, name string) (videoOption, bool) {
	for _, o := range options {
		if o.Name == name {
			return o, true
		}
	}
	return videoOption{}, false
}

// transcodeVideo writes a smaller copy of src to dst: H.264 at the option's
// size and bitrate, AAC sound, the moov up front so the gallery's player can
// start before the whole file has arrived. Everything else the clip says about
// itself (location, the camera's own boxes) is left behind, except the time it
// was recorded. onProgress hears how many seconds of the clip are done.
// Cancelling ctx stops ffmpeg.
func transcodeVideo(ctx context.Context, src, dst string, probe *videoProbe, opt videoOption, onProgress func(done float64)) error {
	if !transcodeAvailable() {
		return errors.New(transcodeNote)
	}
	rate := func(bps int64) string { return strconv.FormatInt(bps, 10) }
	args := []string{
		"-hide_banner", "-nostdin", "-y", "-i", src,
		"-map", "0:v:0", "-map", "0:a:0?",
		"-vf", fmt.Sprintf("scale=%d:%d", opt.Width, opt.Height),
		"-c:v", "libx264", "-preset", "faster", "-pix_fmt", "yuv420p",
		"-b:v", rate(opt.VideoBitrate), "-maxrate", rate(opt.VideoBitrate * 3 / 2), "-bufsize", rate(opt.VideoBitrate * 2),
		"-c:a", "aac", "-b:a", rate(copyAudioBitrate),
		"-map_metadata", "-1", "-map_chapters", "-1",
		"-movflags", "+faststart",
		"-progress", "pipe:1", "-nostats",
	}
	if probe.CreatedAt != "" {
		args = append(args, "-metadata", "creation_time="+probe.CreatedAt)
	}
	args = append(args, dst)

	cmd := exec.CommandContext(ctx, ffmpegPath, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	var stderr tailBuffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		key, value, ok := strings.Cut(scanner.Text(), "=")
		if !ok || key != "out_time_us" || onProgress == nil {
			continue
		}
		if us, err := strconv.ParseInt(value, 10, 64); err == nil && us >= 0 {
			onProgress(float64(us) / 1e6)
		}
	}
	if err := cmd.Wait(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return fmt.Errorf("ffmpeg: %s", lastLine(msg))
		}
		return fmt.Errorf("ffmpeg: %v", err)
	}
	return nil
}

// tailBuffer keeps the last few kilobytes written to it: enough of ffmpeg's
// stderr to say why it failed.
type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > 4096 {
		t.buf = t.buf[len(t.buf)-4096:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}

func lastLine(s string) string {
	if i := strings.LastIndex(s, "\n"); i >= 0 {
		return s[i+1:]
	}
	return s
}

// copyName is the name a smaller copy goes to the gallery under.
func copyName(filename string, opt videoOption) string {
	return strings.TrimSuffix(filename, filepath.Ext(filename)) + "-" + opt.Name + ".mp4"
}

// fetchGalleryLimits asks the gallery how large a video it takes, through its
// public GET /api/limits. Zero means it would not say, as a gallery from
// before the endpoint will not.
func fetchGalleryLimits() int64 {
	if !galleryConfigured() {
		return 0
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(galleryBaseURL + "/api/limits")
	if err != nil {
		return 0
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0
	}
	var limits struct {
		MaxVideoBytes int64 `json:"max_video_bytes"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&limits); err != nil {
		return 0
	}
	return limits.MaxVideoBytes
}

// videoInfoHandler tells the upload form what it needs to offer a smaller
// copy of a clip: the clip's size, what ffprobe makes of it, the copies worth
// making with an estimate of each, and how large a video the gallery takes.
// Without ffmpeg there are no copies, and the note says why.
func videoInfoHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	directory := r.URL.Query().Get("directory")
	filename := r.URL.Query().Get("filename")
	if directory == "" || filename == "" || strings.Contains(filename, "..") || strings.ContainsAny(filename, `/\`) {
		writeJSONError(w, http.StatusBadRequest, "Missing or invalid 'directory' or 'filename'")
		return
	}
	if !isVideoFile(filename) {
		writeJSONError(w, http.StatusBadRequest, "Not a video")
		return
	}
	path, err := safePhotoPath(directory, filename)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid photo path")
		return
	}
	info, err := os.Stat(path)
	if err != nil {
		writeJSONError(w, http.StatusNotFound, "No such video")
		return
	}

	answer := map[string]interface{}{
		"size":                info.Size(),
		"transcode_available": transcodeAvailable(),
		"transcode_note":      transcodeNote,
		"probe":               nil,
		"options":             []videoOption{},
		"gallery_max_bytes":   fetchGalleryLimits(),
	}
	if ffprobePath != "" {
		probe, err := probeVideo(r.Context(), path)
		if err != nil {
			log.Printf("Video info: could not probe %s: %v", path, err)
		} else {
			answer["probe"] = probe
			if transcodeAvailable() {
				answer["options"] = videoOptions(probe, info.Size())
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(answer)
}

// smallerCopy makes the copy of a clip an upload asked for, in a temporary
// file the caller removes, and returns it ready to send. onProgress hears how
// far ffmpeg has got through the clip, in seconds out of the clip's length.
func smallerCopy(ctx context.Context, path, filename, name string, onProgress func(done, total float64)) (*galleryFile, func(), error) {
	if !transcodeAvailable() {
		return nil, nil, fmt.Errorf("a smaller copy needs ffmpeg (%s)", transcodeNote)
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, nil, err
	}
	probe, err := probeVideo(ctx, path)
	if err != nil {
		return nil, nil, err
	}
	opt, ok := findVideoOption(videoOptions(probe, info.Size()), name)
	if !ok {
		return nil, nil, fmt.Errorf("%q is not one of the sizes this clip can be made smaller to", name)
	}
	tmp, err := os.CreateTemp("", "camera-rip-copy-*.mp4")
	if err != nil {
		return nil, nil, err
	}
	tmp.Close()
	cleanup := func() { os.Remove(tmp.Name()) }

	report := func(done float64) {
		if onProgress != nil {
			onProgress(min(done, probe.Duration), probe.Duration)
		}
	}
	if err := transcodeVideo(ctx, path, tmp.Name(), probe, opt, report); err != nil {
		cleanup()
		return nil, nil, err
	}
	copied, err := os.Stat(tmp.Name())
	if err != nil {
		cleanup()
		return nil, nil, err
	}
	log.Printf("Made a %s copy of %s: %d bytes (estimated %d)", opt.Name, filename, copied.Size(), opt.EstimatedBytes)
	file := &galleryFile{
		name:        copyName(filename, opt),
		contentType: "video/mp4",
		size:        copied.Size(),
		video:       true,
		open:        func() (io.ReadCloser, error) { return os.Open(tmp.Name()) },
	}
	return file, cleanup, nil
}
