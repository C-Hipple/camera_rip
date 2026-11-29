// The gallery shows a video as a still until it plays: its poster frame. The
// gallery has no decoder of its own, so the frame comes from here, drawn off
// the <video> the viewer is already showing, wherever the user paused it.

// Big enough for the gallery's largest rendition, and no bigger.
export const POSTER_MAX = 3200;

// captureVideoFrame draws the frame a video element is showing and returns it
// as a JPEG data URL with the moment it was taken from, or null when there is
// no frame to draw yet or the browser will not hand the pixels over.
export function captureVideoFrame(video, max = POSTER_MAX) {
    if (!video || video.readyState < 2) return null; // HAVE_CURRENT_DATA
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return null;
    const scale = Math.min(1, max / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    try {
        const context = canvas.getContext('2d');
        if (!context) return null;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        // A video from another origin without CORS taints the canvas, and
        // reading it back throws.
        const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
        if (!dataUrl.startsWith('data:image/jpeg')) return null;
        return { dataUrl, time: video.currentTime || 0, width: canvas.width, height: canvas.height };
    } catch (e) {
        return null;
    }
}

// findViewerVideo returns the viewer's <video> for a clip, preferring the one
// with the most loaded when it is on screen twice (the fullscreen view, or a
// pinned comparison).
export function findViewerVideo(photoName) {
    const candidates = Array.from(document.querySelectorAll('video[data-photo-name]'))
        .filter(video => video.dataset.photoName === photoName);
    candidates.sort((a, b) => (b.readyState || 0) - (a.readyState || 0));
    return candidates[0] || null;
}

// formatClipTime writes a position in a clip the way a player shows it: 0:03.
export function formatClipTime(seconds) {
    const whole = Math.max(0, Math.floor(seconds || 0));
    const mins = Math.floor(whole / 60);
    const secs = String(whole % 60).padStart(2, '0');
    if (mins >= 60) {
        return `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}:${secs}`;
    }
    return `${mins}:${secs}`;
}
