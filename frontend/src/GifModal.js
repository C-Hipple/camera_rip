import React, { useState, useEffect, useRef } from 'react';
import './ConfirmModal.css';
import './GifModal.css';
import { readNDJSON } from './ndjson';

const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:5001';

// Frame rates on offer, slowest first. A GIF stores each frame's time in
// hundredths of a second, so a rate is rounded to that (frameDelay), and the
// preview plays the rounded time so it matches the file exactly.
export const FPS_STEPS = [0.5, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30];
export const DEFAULT_FPS = 10;

// The GIF's long side. GIFs are 256 colours a frame and grow fast with size,
// so the default suits a message or a web page rather than a print.
export const SIZE_OPTIONS = [320, 480, 640, 800, 1080];
export const DEFAULT_SIZE = 640;

// The preview frames are drawn at most this big, whatever the GIF's size:
// enough for the modal, and a long burst stays a few megabytes of canvases.
const PREVIEW_SIDE = 640;
// Photos decoded at once while the preview loads. Each is a full-size photo
// until it has been drawn small.
const LOAD_CONCURRENCY = 4;

// A frame's time in hundredths of a second, the unit a GIF stores. Browsers
// play anything under 2 as 10, so 2 is as fast as it goes.
export const frameDelay = (fps) => Math.max(2, Math.min(1000, Math.round(100 / fps)));

// The GIF's size for a first frame of w x h: its long side brought down to
// size, never up. Mirrors gifCanvasSize() in backend-go/gif.go.
export const gifCanvasSize = (w, h, size) => {
    const scale = Math.min(1, size / Math.max(w, h));
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
};

// Where a w x h frame lands on a cw x ch canvas: as large as fits whole,
// centred, so a frame of another shape is letterboxed. Mirrors gifFitRect().
export const gifFitRect = (w, h, cw, ch) => {
    const scale = Math.min(cw / w, ch / h);
    const fw = Math.min(cw, Math.max(1, Math.round(w * scale)));
    const fh = Math.min(ch, Math.max(1, Math.round(h * scale)));
    return { x: Math.floor((cw - fw) / 2), y: Math.floor((ch - fh) / 2), width: fw, height: fh };
};

// The order the frames play in: as given, then for a bounce back down again
// without repeating either end. Mirrors gifSequence().
export const gifSequence = (n, bounce) => {
    const seq = [];
    for (let i = 0; i < n; i++) seq.push(i);
    if (bounce) {
        for (let i = n - 2; i > 0; i--) seq.push(i);
    }
    return seq;
};

const formatSize = (bytes) => {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

const photoUrl = (directory, name, version) =>
    `${API_URL}/photos/${encodeURIComponent(directory)}/${encodeURIComponent(name)}${version ? `?v=${version}` : ''}`;

const thumbUrl = (directory, name, version) =>
    `${API_URL}/thumbnail/${encodeURIComponent(directory)}/${encodeURIComponent(name)}${version ? `?v=${version}` : ''}`;

const loadImage = (src) => new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
});

// The GIF maker: the frames picked with g, in film strip order, played at the
// chosen rate so the timing can be judged before anything is written, then
// encoded by the backend into the session's gifs/ folder. The preview draws
// each photo once, small, and flips between those, so it keeps up at 30 fps
// even for a burst of 24 MP frames. The browser turns a photo upright before
// drawing it, as the backend does.
function GifModal({ isOpen, onClose, directory, frames, versions = {}, onRemoveFrame, onClear }) {
    const [fps, setFps] = useState(DEFAULT_FPS);
    const [size, setSize] = useState(DEFAULT_SIZE);
    const [bounce, setBounce] = useState(false);
    const [loop, setLoop] = useState(true);
    // How far the preview has loaded: {loaded, failed, total} and, once the
    // first frame is in, the shape everything is fitted to.
    const [preview, setPreview] = useState({ loaded: 0, failed: 0, total: 0, first: null });
    const [playing, setPlaying] = useState(true);
    const [position, setPosition] = useState(0);
    const [job, setJob] = useState(null);
    const [result, setResult] = useState(null);
    const [error, setError] = useState('');
    const canvasRef = useRef(null);
    // The small drawn frames, in order; null where a photo failed to load.
    const framesRef = useRef([]);
    // Drawn frames by photo and size, so removing one frame doesn't redraw the rest.
    const cacheRef = useRef(new Map());
    const abortRef = useRef(null);

    const delay = frameDelay(fps);
    const sequence = gifSequence(frames.length, bounce);
    const ready = preview.total > 0 && preview.loaded + preview.failed === preview.total && preview.first;
    const frameKey = frames.map(name => `${name}?${versions[name] || ''}`).join('|');

    // Load and draw the preview frames whenever the set changes.
    useEffect(() => {
        if (!isOpen || frames.length === 0) {
            framesRef.current = [];
            setPreview({ loaded: 0, failed: 0, total: 0, first: null });
            return undefined;
        }
        let cancelled = false;
        const total = frames.length;
        framesRef.current = new Array(total).fill(null);
        setPreview({ loaded: 0, failed: 0, total, first: null });
        setPosition(0);
        setResult(null);
        setError('');

        const drawFrame = (img, dims) => {
            const canvas = document.createElement('canvas');
            canvas.width = dims.width;
            canvas.height = dims.height;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, dims.width, dims.height);
            const r = gifFitRect(img.naturalWidth, img.naturalHeight, dims.width, dims.height);
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, r.x, r.y, r.width, r.height);
            return canvas;
        };

        const run = async () => {
            // The first photo sets the shape, so it loads alone.
            const firstImg = await loadImage(photoUrl(directory, frames[0], versions[frames[0]]));
            if (cancelled) return;
            if (!firstImg) {
                setPreview({ loaded: 0, failed: total, total, first: null });
                return;
            }
            const first = { width: firstImg.naturalWidth, height: firstImg.naturalHeight };
            const dims = gifCanvasSize(first.width, first.height, PREVIEW_SIDE);
            const cache = cacheRef.current;
            const keyOf = (i) => `${directory}/${frames[i]}?${versions[frames[i]] || ''}@${dims.width}x${dims.height}`;
            let loaded = 0;
            let failed = 0;
            const settle = (i, canvas) => {
                if (cancelled) return;
                framesRef.current[i] = canvas;
                if (canvas) {
                    cache.set(keyOf(i), canvas);
                    loaded++;
                } else {
                    failed++;
                }
                setPreview({ loaded, failed, total, first });
            };
            settle(0, cache.get(keyOf(0)) || drawFrame(firstImg, dims));

            let next = 1;
            const worker = async () => {
                while (!cancelled && next < total) {
                    const i = next++;
                    const cached = cache.get(keyOf(i));
                    if (cached) {
                        settle(i, cached);
                        continue;
                    }
                    const img = await loadImage(photoUrl(directory, frames[i], versions[frames[i]]));
                    if (cancelled) return;
                    settle(i, img ? drawFrame(img, dims) : null);
                }
            };
            await Promise.all(Array.from({ length: LOAD_CONCURRENCY }, worker));
        };
        run();
        return () => { cancelled = true; };
        // frameKey stands in for frames and versions.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, directory, frameKey]);

    // Show the frame at the current position, and step on after one frame time.
    useEffect(() => {
        if (!isOpen || !ready || sequence.length === 0) return undefined;
        const at = Math.min(position, sequence.length - 1);
        const frame = framesRef.current[sequence[at]];
        const canvas = canvasRef.current;
        const ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null;
        if (ctx) {
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            if (frame) ctx.drawImage(frame, 0, 0);
        }
        if (!playing) return undefined;
        const id = setTimeout(() => {
            if (at + 1 < sequence.length) {
                setPosition(at + 1);
            } else if (loop) {
                setPosition(0);
            } else {
                setPlaying(false);
            }
        }, delay * 10);
        return () => clearTimeout(id);
    }, [isOpen, ready, position, playing, delay, loop, sequence.length, frameKey, bounce]); // eslint-disable-line react-hooks/exhaustive-deps

    const cancelJob = () => {
        if (abortRef.current) abortRef.current.abort();
    };

    const close = () => {
        cancelJob();
        onClose();
    };

    // Escape closes, as the other dialogs do.
    useEffect(() => {
        if (!isOpen) return undefined;
        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                close();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    });

    // Stop a running encode if the modal is closed from outside.
    useEffect(() => {
        if (!isOpen && abortRef.current) abortRef.current.abort();
    }, [isOpen]);

    if (!isOpen) return null;

    const togglePlay = () => {
        if (!playing && position >= sequence.length - 1 && !loop) setPosition(0);
        setPlaying(p => !p);
    };

    const step = (by) => {
        setPlaying(false);
        setPosition(p => (Math.min(p, sequence.length - 1) + by + sequence.length) % sequence.length);
    };

    const create = async () => {
        const controller = new AbortController();
        abortRef.current = controller;
        setJob({ stage: 'reading', done: 0, total: frames.length });
        setError('');
        setResult(null);
        try {
            const response = await fetch(`${API_URL}/api/make-gif`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ directory, files: frames, delay, size, bounce, once: !loop }),
                signal: controller.signal,
            });
            if (!response.ok) {
                const text = await response.text();
                setError(text.trim() || 'The GIF could not be made.');
                return;
            }
            let done = null;
            let failure = null;
            await readNDJSON(response, (evt) => {
                if (evt.type === 'progress') {
                    setJob({ stage: 'reading', done: evt.done, total: evt.total });
                } else if (evt.type === 'encoding') {
                    setJob(j => ({ ...j, stage: 'encoding' }));
                } else if (evt.type === 'done') {
                    done = evt;
                } else if (evt.type === 'error') {
                    failure = evt.error;
                }
            });
            if (done) {
                setResult(done);
            } else {
                setError(failure ? `The GIF could not be made: ${failure}` : 'The GIF stopped before it finished.');
            }
        } catch (err) {
            if (err.name !== 'AbortError') setError('The GIF could not be made: the server did not answer.');
        } finally {
            if (abortRef.current === controller) abortRef.current = null;
            setJob(null);
        }
    };

    const fpsIndex = Math.max(0, FPS_STEPS.indexOf(fps));
    const shown = preview.first ? gifCanvasSize(preview.first.width, preview.first.height, size) : null;
    const drawn = preview.first ? gifCanvasSize(preview.first.width, preview.first.height, PREVIEW_SIDE) : null;
    const duration = (sequence.length * delay) / 100;
    const tooFew = frames.length < 2;
    const resultUrl = result ? `${API_URL}/photos/${encodeURIComponent(directory)}/gifs/${encodeURIComponent(result.file)}` : null;
    const jobPercent = job ? (job.stage === 'encoding' ? 100 : Math.round((job.done / Math.max(1, job.total)) * 100)) : 0;

    return (
        <div className="modal-overlay" onClick={job ? undefined : close}>
            <div className="modal-content gif-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Make a GIF">
                <h2 className="modal-title gif-modal-title">Make a GIF</h2>

                <div className="gif-preview" aria-label="GIF preview">
                    {ready && shown ? (
                        <canvas
                            ref={canvasRef}
                            width={drawn.width}
                            height={drawn.height}
                            style={{ width: `${shown.width}px` }}
                            className="gif-preview-canvas"
                        />
                    ) : (
                        <div className="gif-preview-loading">
                            {tooFew
                                ? 'Pick at least two photos with g to make a GIF.'
                                : preview.total > 0 && preview.failed === preview.total
                                    ? 'The photos could not be loaded.'
                                    : `Loading frames ${preview.loaded + preview.failed} / ${frames.length}…`}
                        </div>
                    )}
                </div>
                <div className="gif-transport">
                    <button className="modal-button modal-button-cancel" onClick={() => step(-1)} disabled={!ready} title="Previous frame">◀</button>
                    <button className="modal-button modal-button-cancel gif-play" onClick={togglePlay} disabled={!ready}>
                        {playing ? 'Pause' : 'Play'}
                    </button>
                    <button className="modal-button modal-button-cancel" onClick={() => step(1)} disabled={!ready} title="Next frame">▶</button>
                    <span className="gif-transport-info">
                        {ready
                            ? `Frame ${sequence[Math.min(position, sequence.length - 1)] + 1} / ${frames.length} · ${duration.toFixed(duration < 10 ? 1 : 0)} s a loop`
                            : ''}
                        {preview.failed > 0 && preview.failed < preview.total ? ` · ${preview.failed} could not be loaded` : ''}
                    </span>
                </div>

                <label className="modal-field-label" htmlFor="gif-fps">
                    Speed: <strong className="gif-fps-value">{fps} fps</strong>
                    <span className="gif-fps-detail"> · {delay * 10} ms a frame</span>
                </label>
                <input
                    id="gif-fps"
                    type="range"
                    className="gif-fps-slider"
                    min={0}
                    max={FPS_STEPS.length - 1}
                    step={1}
                    value={fpsIndex}
                    onChange={(e) => setFps(FPS_STEPS[Number(e.target.value)])}
                    aria-valuetext={`${fps} frames per second`}
                />

                <div className="gif-options">
                    <label className="gif-option">
                        <span className="modal-field-label">Size</span>
                        <select
                            className="modal-input gif-size-select"
                            value={size}
                            onChange={(e) => setSize(Number(e.target.value))}
                            aria-label="Size"
                        >
                            {SIZE_OPTIONS.map(s => (
                                <option key={s} value={s}>{s} px</option>
                            ))}
                        </select>
                    </label>
                    <label className="gif-option gif-check">
                        <input type="checkbox" checked={bounce} onChange={(e) => { setBounce(e.target.checked); setPosition(0); }} />
                        <span>Bounce (play forwards, then back)</span>
                    </label>
                    <label className="gif-option gif-check">
                        <input type="checkbox" checked={loop} onChange={(e) => { setLoop(e.target.checked); if (e.target.checked) setPlaying(true); }} />
                        <span>Loop forever</span>
                    </label>
                </div>
                {shown && (
                    <p className="modal-hint gif-size-hint">
                        {shown.width} × {shown.height} px, {sequence.length} frame{sequence.length === 1 ? '' : 's'}
                        {size > Math.max(preview.first.width, preview.first.height) ? ' (the photos are smaller than this, so they are kept at their own size)' : ''}
                    </p>
                )}

                <div className="gif-frames">
                    <div className="gif-frames-header">
                        <span className="modal-field-label">Frames, in film strip order</span>
                        <button className="gif-clear" onClick={onClear} disabled={Boolean(job) || frames.length === 0}>Clear all</button>
                    </div>
                    <div className="gif-frames-strip">
                        {frames.map((name, i) => (
                            <div key={name} className="gif-frame" title={name}>
                                <img src={thumbUrl(directory, name, versions[name])} alt={`frame-${name}`} />
                                <span className="gif-frame-number">{i + 1}</span>
                                <button
                                    className="gif-frame-remove"
                                    onClick={() => onRemoveFrame(name)}
                                    disabled={Boolean(job)}
                                    aria-label={`Remove ${name} from the GIF`}
                                >×</button>
                            </div>
                        ))}
                    </div>
                </div>

                {job && (
                    <div className="modal-upload-progress">
                        <div className="modal-progress" role="progressbar" aria-valuenow={jobPercent} aria-valuemin={0} aria-valuemax={100}>
                            <div className="modal-progress-fill" style={{ width: `${jobPercent}%` }} />
                        </div>
                        <p className="modal-hint">
                            {job.stage === 'encoding' ? 'Choosing colours and writing the GIF…' : `Reading frames ${job.done} / ${job.total}…`}
                        </p>
                    </div>
                )}
                {error && <p className="gif-error" role="alert">{error}</p>}
                {result && (
                    <div className="gif-result">
                        <img src={resultUrl} alt={result.file} className="gif-result-image" />
                        <div className="gif-result-info">
                            <div className="gif-result-name">Saved {result.file}</div>
                            <div className="modal-hint">
                                {result.width} × {result.height} px · {formatSize(result.bytes)}
                            </div>
                            {result.path && <div className="modal-hint"><code>{result.path}</code></div>}
                            <div className="gif-result-links">
                                <a href={resultUrl} download={result.file}>Download</a>
                                <a href={resultUrl} target="_blank" rel="noreferrer">Open</a>
                            </div>
                        </div>
                    </div>
                )}

                <div className="modal-buttons">
                    {job ? (
                        <button className="modal-button modal-button-cancel" onClick={cancelJob}>Stop</button>
                    ) : (
                        <button className="modal-button modal-button-cancel" onClick={close}>Close</button>
                    )}
                    <button
                        className="modal-button modal-button-confirm modal-button-upload"
                        onClick={create}
                        disabled={Boolean(job) || tooFew}
                    >
                        {job ? 'Making GIF…' : 'Create GIF'}
                    </button>
                </div>
            </div>
        </div>
    );
}

export default GifModal;
