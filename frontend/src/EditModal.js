import React, { useState, useEffect, useCallback, useRef } from 'react';
import HelpTip from './HelpTip';
import './ConfirmModal.css';
import './EditModal.css';

const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:5001';

// The editor takes over the photo area, so the preview is drawn as large as
// that area allows and backed at the screen's own resolution, capped at this
// many pixels along its longer side: the tone pass runs over every backing
// pixel on each slider move, so the cap is what keeps a drag smooth.
const PREVIEW_MAX_SIDE = 2048;
// Until the workspace has been measured (and in tests, where nothing has a
// size) the preview is backed at this size and scaled down by CSS. The crop
// overlay measures the rendered rect either way, so it follows along.
const FALLBACK_PREVIEW = { width: 640, height: 460 };

// These mirror backend-go/edit.go so the preview shows what gets saved.
const DISPLAY_GAMMA = 2.2;
const MAX_BLACK_SHIFT = 0.25;
const MAX_HIGHLIGHT_KNEE = 0.5;
const MAX_SKY_PULL = 2.0;
const SKY_PIVOT = 0.1762;
const SKY_KNEE = 0.9;
const MAX_SHADOW_KNEE = 0.5;
const MAX_SHADOW_LIFT = 2.0;
const MAX_WHITE_BALANCE = 1.0;
const SKY_FEATHER = 0.25;
const DEFAULT_HORIZON = 100;

// A drag shorter than this is a click, not a crop, and clears the selection.
const MIN_CROP = 0.02;

// How long after a crop drag ends the preview waits before switching to the
// cropped view, so the box is seen where it landed before the view jumps.
export const CROP_VIEW_DELAY_MS = 250;

// The preview zooms like the review viewer does: the wheel (or a trackpad
// pinch) zooms about the pointer, from the fitted size up to MAX_EDIT_ZOOM.
export const MAX_EDIT_ZOOM = 8;

// slideCrop moves a crop the opposite way to a drag of `delta`, given as a
// fraction of the crop's own on-screen size: in the cropped view the photo is
// what follows the pointer, and the crop keeps its size and stays in frame.
export const slideCrop = (crop, delta) => ({
    x: clamp(crop.x - delta.x * crop.w, 0, 1 - crop.w),
    y: clamp(crop.y - delta.y * crop.h, 0, 1 - crop.h),
    w: crop.w,
    h: crop.h,
});

// zoomAbout returns the pan that keeps the point under the pointer still as
// the zoom goes from `from` to `to`. Points are measured from the preview's
// centre, which is where the unzoomed photo is centred: a screen point m shows
// photo point u where m = pan + zoom * u.
export const zoomAbout = (pan, from, to, point) => {
    const ratio = to / from;
    return { x: point.x - (point.x - pan.x) * ratio, y: point.y - (point.y - pan.y) * ratio };
};

// clampPan keeps a zoomed photo covering the preview: it can be pushed until
// its edge meets the preview's edge and no further, and an axis on which the
// zoomed photo still fits stays centred.
export const clampPan = (pan, zoom, display, area) => {
    if (zoom <= 1 || !display || !area) return { x: 0, y: 0 };
    const maxX = Math.max(0, (display.width * zoom - area.width) / 2);
    const maxY = Math.max(0, (display.height * zoom - area.height) / 2);
    return { x: clamp(pan.x, -maxX, maxX), y: clamp(pan.y, -maxY, maxY) };
};

// backingZoom is how much denser the canvas is backed while zoomed in, in
// powers of two so a scroll only redraws the photo when it crosses a step.
export const backingZoom = (zoom) => (zoom <= 1 ? 1 : Math.pow(2, Math.ceil(Math.log2(Math.min(zoom, 4)))));

export const EXPOSURE_RANGE = 2;

// Where the horizon starts out — at the bottom edge, so the pull covers the
// whole frame — and the highest the slider can pull it up the photo.
export const DEFAULT_HORIZON_PERCENT = DEFAULT_HORIZON;
export const HORIZON_MIN_PERCENT = 10;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);

const FULL_CROP = { x: 0, y: 0, w: 1, h: 1 };

const isFullCrop = (crop) => !crop || (crop.x <= 0 && crop.y <= 0 && crop.w >= 1 && crop.h >= 1);

// smoothstep ramps from 0 at lo to 1 at hi, flat at both ends, so a gradient or
// mask built out of it has no visible seam where it starts or stops.
export const smoothstep = (lo, hi, v) => {
    if (hi <= lo) return 0;
    const t = clamp01((v - lo) / (hi - lo));
    return t * t * (3 - 2 * t);
};

// applyHighlights bends the top of the display range, leaving everything below
// the knee alone. A negative h rolls the highlights off: the open-ended range
// above the knee is squeezed into the gap left under white, so a sky an exposure
// lift pushed past 1.0 lands just below it with its gradients intact. A positive
// h is its exact inverse.
export const applyHighlights = (v, h) => {
    if (h === 0 || v <= 0) return v;
    const knee = 1 - Math.abs(h) * MAX_HIGHLIGHT_KNEE;
    if (v <= knee) return v;
    const span = 1 - knee;
    const t = (v - knee) / span;
    if (h < 0) return knee + span * (1 - Math.exp(-t));
    if (t >= 1) return 1 + span; // past white either way; the caller clamps
    return knee - span * Math.log(1 - t);
};

// applySkyPull scales linear light above a pivot down by `stops`, leaving
// everything below the pivot where it was, with the slope change eased in over
// a soft knee. Scaling above a pivot rather than weighting a multiply by
// brightness is what keeps the curve monotone at every strength: a brighter
// pixel can never come out darker than a dimmer one.
export const applySkyPull = (l, stops) => {
    if (stops <= 0) return l;
    const gain = Math.pow(2, -stops);
    const width = SKY_KNEE * SKY_PIVOT;
    const x = (l - SKY_PIVOT) / width;
    if (x <= -1) return l;
    if (x >= 1) return SKY_PIVOT + (l - SKY_PIVOT) * gain;
    return SKY_PIVOT + width * (x + (gain - 1) * (x + 1) * (x + 1) / 4);
};

// applyShadows opens up the bottom of the display range, leaving everything
// above the knee exactly where it was. It pins both ends — black stays black and
// the knee stays put — so it brightens what is dark without the milky wash a
// raised black point gives, and the sky, far above the knee, cannot move.
export const applyShadows = (v, s) => {
    if (s <= 0 || v <= 0 || v >= MAX_SHADOW_KNEE) return v;
    const t = v / MAX_SHADOW_KNEE;
    return MAX_SHADOW_KNEE * (t + s * MAX_SHADOW_LIFT * t * (1 - t) * (1 - t));
};

// whiteBalanceGains turns the temperature and tint sliders into the linear-light
// gain each colour channel takes. Temperature trades red against blue, the way
// the light's colour actually shifts; tint moves green against the other two.
export const whiteBalanceGains = (temperature, tint) => {
    const t = clamp((temperature || 0) / 100, -1, 1) * MAX_WHITE_BALANCE;
    const m = clamp((tint || 0) / 100, -1, 1) * MAX_WHITE_BALANCE;
    return { r: Math.pow(2, t), g: Math.pow(2, -m), b: Math.pow(2, -t) };
};

// greyPointWhiteBalance solves for the temperature and tint that turn one
// sampled colour neutral: pick the sky, which should be grey, and the cast goes.
// With gains of 2^t on red, 2^-m on green and 2^-t on blue, making all three
// channels equal in linear light is two equations in two unknowns.
export const greyPointWhiteBalance = (r, g, b) => {
    const lin = (c) => Math.pow(Math.max(1, c) / 255, DISPLAY_GAMMA);
    const [lr, lg, lb] = [lin(r), lin(g), lin(b)];
    const t = 0.5 * Math.log2(lb / lr);
    const m = Math.log2(lr) + t - Math.log2(lg);
    // The `|| 0` keeps a neutral sample from reporting -0, which would show up
    // on the slider's readout as "-0" and ride along into the saved edit.
    const toSlider = (stops) => Math.round(clamp(stops / MAX_WHITE_BALANCE, -1, 1) * 100) || 0;
    return { temperature: toSlider(t), tint: toSlider(-m) };
};

// skyGradient is the share of the sky pull row y of an h-row frame takes: the
// whole frame down to the horizon, then easing away over the feather band below
// it so the ground keeps the exposure it was given. With the horizon at the
// bottom edge the feather falls off the frame and every row takes the pull in
// full, which is what a bird against nothing but sky wants. The backend grades
// the whole frame before cropping, so this measures against the full photo in
// both places.
export const skyGradient = (y, height, horizon) => {
    if (height <= 0) return 0;
    return skyGradientAt((y + 0.5) / height, horizon);
};

// skyGradientAt is skyGradient for a point given as a fraction of the full
// photo's height, which is what the cropped preview has to ask for: its rows
// are a slice of the photo, and the gradient belongs to the whole of it.
export const skyGradientAt = (fraction, horizon) => {
    const edge = clamp01(horizon / 100);
    return 1 - smoothstep(edge, edge + SKY_FEATHER, fraction);
};

// skyPullStops turns the slider into stops of exposure taken off the sky. It
// only ever darkens — brightening the sky is what the exposure slider is for.
export const skyPullStops = (sky) => (sky > 0 ? (Math.min(sky, 100) / 100) * MAX_SKY_PULL : 0);

// shadowLift turns the slider into the fraction the lift curve works in. Like
// the sky pull it only goes one way: deepening the shadows is the black point's
// job, and giving one job to two sliders only makes them harder to predict.
export const shadowLift = (shadows) => (shadows > 0 ? Math.min(shadows, 100) / 100 : 0);

// buildToneLUT maps each 8-bit channel value through the white balance gain, the
// exposure shift, this row's share of the sky pull, the highlight roll-off, the
// shadow lift and the black point — exactly as the backend does. White balance,
// exposure and the sky pull work in linear light so they behave like changing
// the light or the aperture; highlights, shadows and the black point work in
// display space where they read as rolled-off highlights, open shadows and
// deeper blacks. Nothing is clamped until the end, which is what lets the
// highlight shoulder pull a blown value back under white.
//
// The fields mirror the backend's toneParams one for one.
export const buildToneLUT = ({ channelGain = 1, exposure = 0, skyPull = 0, highlights = 0, shadows = 0, black = 0 }) => {
    const gain = Math.pow(2, exposure) * channelGain;
    const h = clamp(highlights / 100, -1, 1);
    const b = clamp(black / 100, -1, 1) * MAX_BLACK_SHIFT;
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) {
        let v = applySkyPull(Math.pow(i / 255, DISPLAY_GAMMA) * gain, skyPull);
        v = applyShadows(applyHighlights(Math.pow(v, 1 / DISPLAY_GAMMA), h), shadows);
        lut[i] = Math.round(clamp01((v - b) / (1 - b)) * 255);
    }
    return lut;
};

// buildRowLUTs renders the three channel curves one row of pixels goes through:
// the same curve throughout, differing only in the white balance gain.
export const buildRowLUTs = (settings, skyPull) => {
    const gains = whiteBalanceGains(settings.temperature, settings.tint);
    const base = {
        exposure: settings.exposure,
        skyPull,
        highlights: settings.highlights,
        shadows: shadowLift(settings.shadows),
        black: settings.black,
    };
    return {
        r: buildToneLUT({ ...base, channelGain: gains.r }),
        g: buildToneLUT({ ...base, channelGain: gains.g }),
        b: buildToneLUT({ ...base, channelGain: gains.b }),
    };
};

// rectBetween builds a normalized crop from two corners in any order.
const rectBetween = (a, b) => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(b.x - a.x),
    h: Math.abs(b.y - a.y),
});

// The ratios the crop can be locked to, written long side first. "Original"
// keeps the photo's own shape, which is also what the uncropped frame has.
export const ASPECT_PRESETS = [
    { value: 'original', label: 'Original' },
    { value: '1:1', label: 'Square 1:1', ratio: [1, 1] },
    { value: '5:4', label: '5:4', ratio: [5, 4] },
    { value: '4:3', label: '4:3', ratio: [4, 3] },
    { value: '3:2', label: '3:2', ratio: [3, 2] },
    { value: '16:9', label: '16:9', ratio: [16, 9] },
];

// normalizedAspect converts a preset into the width-to-height ratio the crop
// overlay works in. A crop of w x h fractions covers w*imageWidth by
// h*imageHeight pixels, so a wanted pixel ratio of pw:ph means
// w/h = (pw/ph) * (imageHeight/imageWidth). Returns null when there is no
// image to measure against yet, which leaves the crop unconstrained.
export const normalizedAspect = (preset, imageWidth, imageHeight) => {
    if (!imageWidth || !imageHeight) return null;
    const found = ASPECT_PRESETS.find(p => p.value === preset);
    if (!found) return null;
    if (!found.ratio) return 1; // the photo's own shape, whatever that is
    const [long, short] = found.ratio;
    // A portrait photo takes every preset the tall way round, so "3:2" on a
    // portrait shot crops to a 2:3 upright rather than turning it sideways.
    const pixelRatio = imageHeight > imageWidth ? short / long : long / short;
    return pixelRatio * (imageHeight / imageWidth);
};

// fitCropToAspect reshapes a crop to `aspect` without ever growing it, keeping
// the centre where the user left it and nudging the result back inside frame.
export const fitCropToAspect = (box, aspect) => {
    if (!(aspect > 0)) return box;
    const w = clamp01(Math.min(box.w, box.h * aspect));
    const h = clamp01(w / aspect);
    return {
        x: clamp(box.x + (box.w - w) / 2, 0, 1 - w),
        y: clamp(box.y + (box.h - h) / 2, 0, 1 - h),
        w,
        h,
    };
};

// rectFromAnchor builds the crop for a drag from a fixed corner out to the
// pointer. With an aspect locked the box follows whichever axis the pointer
// reached furthest, then shrinks to the room left before the frame edge so a
// drag into the corner stops at the ratio rather than breaking it.
export const rectFromAnchor = (anchor, point, aspect) => {
    if (!(aspect > 0)) return rectBetween(anchor, point);
    const right = point.x >= anchor.x;
    const down = point.y >= anchor.y;
    const reach = Math.max(Math.abs(point.x - anchor.x), Math.abs(point.y - anchor.y) * aspect);
    const room = Math.min(right ? 1 - anchor.x : anchor.x, (down ? 1 - anchor.y : anchor.y) * aspect);
    const w = Math.max(0, Math.min(reach, room));
    const h = w / aspect;
    return {
        x: right ? anchor.x : anchor.x - w,
        y: down ? anchor.y : anchor.y - h,
        w,
        h,
    };
};

// fitInside scales width x height to fit inside box, keeping its shape. It
// only ever shrinks unless `grow` is set, which the on-screen size wants so a
// small photo still fills the workspace.
export const fitInside = (width, height, box, grow = false) => {
    const scale = Math.min(grow ? Infinity : 1, box.width / width, box.height / height);
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
};

// previewSizes works out how big the preview is drawn on screen (`display`,
// null until the workspace has been measured) and how many pixels back it
// (`backing`): the display size at the screen's pixel density, never more than
// the photo has, and never past PREVIEW_MAX_SIDE.
export const previewSizes = (imageWidth, imageHeight, area, pixelRatio = 1) => {
    const iw = imageWidth || 1;
    const ih = imageHeight || 1;
    if (!area || area.width <= 0 || area.height <= 0) {
        return { display: null, backing: fitInside(iw, ih, FALLBACK_PREVIEW) };
    }
    const display = fitInside(iw, ih, area, true);
    const dense = fitInside(iw, ih, { width: display.width * pixelRatio, height: display.height * pixelRatio });
    return { display, backing: fitInside(dense.width, dense.height, { width: PREVIEW_MAX_SIDE, height: PREVIEW_MAX_SIDE }) };
};

// What each control is for, shown by the "?" beside it. Written for someone who
// knows what they want the photo to look like but not what the sliders are
// called elsewhere, so each one says when to reach for it, not just what it
// moves. Exported so the tests can hold every control to having an answer.
export const EDIT_HELP = {
    colour: (
        <>
            White balance: what this photo counts as white. The camera guesses it from the
            scene and often misses, leaving the whole frame faintly orange, blue or green.
            <strong> Pick grey</strong> corrects it in one click; Temperature and Tint are
            the same correction by hand.
        </>
    ),
    pickGrey: (
        <>
            The one-click fix for a colour cast. Press it, then click anything in the photo
            that ought to be neutral grey or white — a paving stone, a white shirt in the
            shade, an overcast sky, weathered wood. Temperature and Tint jump to whatever
            makes that spot neutral, and the cast lifts off the whole frame with it.
            Avoid anything blown out to white, nearly black, or lit by a coloured light;
            if the result overshoots, click a different spot or nudge the two sliders after.
        </>
    ),
    temperature: (
        <>
            The blue-to-orange half of white balance. Right (+) adds orange, for a grey shot
            that wants some sun in it; left (−) adds blue, for a photo that came out too
            orange under indoor light. Judge it on something you know the colour of — skin,
            snow, a white wall — or let <strong>Pick grey</strong> set it and nudge from there.
        </>
    ),
    tint: (
        <>
            The green-to-magenta half of white balance, and the one most photos never need.
            Right (+) adds magenta, left (−) adds green. Reach for it only when Temperature
            alone cannot clear a cast: fluorescent and cheap LED light leave a green tinge
            that shows up first on skin and on anything grey.
        </>
    ),
    tone: (
        <>
            How bright the photo is and how that brightness is shared out. Exposure moves the
            whole frame at once; the four below it move one end of the range and leave the
            other where it was.
        </>
    ),
    exposure: (
        <>
            Overall brightness, in stops: +1 is twice the light, −1 is half. Use it when the
            whole photo is too dark or too bright. It lifts everything together, so a bright
            sky is what gives out first — if it is only the subject that is too dark, use
            <strong> Shadows</strong> instead.
        </>
    ),
    black: (
        <>
            Where the darkest tones sit. Right (+) drives them down to a true black for more
            contrast and punch; left (−) lifts them for a softer, hazier, faded look. Small
            moves go a long way here — ±20 is plenty on most photos.
        </>
    ),
    highlights: (
        <>
            The bright end only. Left (−) rolls the top of the range back down under white,
            recovering a sky or a pale wing that has gone flat white; right (+) pushes the
            bright tones up. It is the one tool that still helps when the subject is nearly
            as pale as the sky behind it.
        </>
    ),
    shadows: (
        <>
            Opens up the dark parts and nothing else — the first thing to try for a bird, or
            a face, against a bright sky. It brightens what is below the midtones and cannot
            touch what is above them, so the sky comes through exactly as shot, where
            <strong> Exposure</strong> would lift it to white along with the subject.
        </>
    ),
    sky: (
        <>
            Takes up to two stops off the brightest part of the frame and leaves the darker
            half where it is — for a sky that is bright but still has something in it. If the
            sky has already gone pure white there is nothing left to pull down, and
            <strong> Highlights</strong> is the tool instead. The pull covers the whole photo
            until you bring the Horizon down.
        </>
    ),
    horizon: (
        <>
            Where the Sky pull stops. At <em>whole frame</em> it applies evenly everywhere;
            drag it down and a dashed line appears on the preview — everything below the line
            is left alone, and the pull fades out across it so there is no visible seam. Does
            nothing until Sky is above zero.
        </>
    ),
};

function EditModal({ isOpen, onClose, onApply, onRevert, photoName, directory, initialEdit, isEdited, isBusy }) {
    const [temperature, setTemperature] = useState(0);
    const [tint, setTint] = useState(0);
    const [exposure, setExposure] = useState(0);
    const [black, setBlack] = useState(0);
    const [highlights, setHighlights] = useState(0);
    const [shadows, setShadows] = useState(0);
    const [sky, setSky] = useState(0);
    const [horizon, setHorizon] = useState(DEFAULT_HORIZON_PERCENT);
    const [crop, setCrop] = useState(null);
    const [image, setImage] = useState(null);
    const [loadFailed, setLoadFailed] = useState(false);
    // The lock outlives a single photo on purpose: cropping a shoot to one
    // shape only needs checking once, the way the gallery album stays picked.
    const [aspectLock, setAspectLock] = useState(false);
    const [aspectPreset, setAspectPreset] = useState('original');
    // Whether a crop is previewed on its own, filling the workspace, or as a
    // box over the whole photo. Only the full view can draw or move a crop.
    const [showCropped, setShowCropped] = useState(true);
    // Zoom and pan of the preview; a fitted, centred photo is 1 and {0, 0}.
    const [zoom, setZoom] = useState(1);
    const [pan, setPan] = useState({ x: 0, y: 0 });
    // Held Space turns a drag in the full view into a pan rather than a crop.
    const spaceHeldRef = useRef(false);

    // Armed by the grey-point button; the next click on the photo samples
    // instead of starting a crop.
    const [picking, setPicking] = useState(false);

    // The room the preview has to fill, measured off the workspace. The node
    // is held in state (a callback ref) so the observer starts once it exists.
    const [area, setArea] = useState(null);
    const [previewNode, setPreviewNode] = useState(null);

    const canvasRef = useRef(null);
    const frameRef = useRef(null);
    const dragRef = useRef(null);
    // The pending switch to the cropped view after a crop drag ends.
    const cropViewTimerRef = useRef(null);
    const cancelCropViewTimer = useCallback(() => {
        clearTimeout(cropViewTimerRef.current);
        cropViewTimerRef.current = null;
    }, []);
    // The photo as drawn, before any of the sliders touched it, with the image
    // and size it was drawn at. The picker has to solve against the original
    // colours, not the ones it is looking at, and keeping it means a slider
    // move only reruns the tone pass rather than redrawing the photo first.
    const sourceFrameRef = useRef(null);

    // Edits always render from the pristine original, so the editor previews
    // that too — otherwise the sliders would stack on the last render.
    const sourceUrl = photoName && directory
        ? `${API_URL}/photos/${encodeURIComponent(directory)}/${isEdited ? 'unedited/' : ''}${encodeURIComponent(photoName)}`
        : null;

    // Opening the editor loads the saved adjustments back into the controls.
    useEffect(() => {
        if (!isOpen) return;
        setTemperature(initialEdit?.temperature || 0);
        setTint(initialEdit?.tint || 0);
        setExposure(initialEdit?.exposure || 0);
        setBlack(initialEdit?.black || 0);
        setHighlights(initialEdit?.highlights || 0);
        setShadows(initialEdit?.shadows || 0);
        setSky(initialEdit?.sky || 0);
        setHorizon(initialEdit?.horizon || DEFAULT_HORIZON_PERCENT);
        setCrop(initialEdit?.crop || null);
        cancelCropViewTimer();
        setShowCropped(true);
        setImage(null);
        setLoadFailed(false);
    }, [isOpen, photoName, initialEdit, cancelCropViewTimer]);

    // Closing the editor mid-delay must not leave a switch to fire later.
    useEffect(() => cancelCropViewTimer, [cancelCropViewTimer]);

    useEffect(() => {
        if (!isOpen || !sourceUrl) return undefined;
        let cancelled = false;
        const el = new Image();
        // The dev server runs on a different origin than the API; without this
        // the canvas is tainted and the preview can't be read back for tone.
        el.crossOrigin = 'anonymous';
        el.onload = () => { if (!cancelled) setImage(el); };
        el.onerror = () => { if (!cancelled) setLoadFailed(true); };
        el.src = sourceUrl;
        return () => { cancelled = true; };
    }, [isOpen, sourceUrl]);

    // Follow the workspace's size, so the preview grows and shrinks with the
    // window. Browsers without ResizeObserver (and jsdom) keep the fallback.
    useEffect(() => {
        if (!isOpen || !previewNode || typeof ResizeObserver === 'undefined') return undefined;
        const measure = () => {
            const style = window.getComputedStyle(previewNode);
            const padX = parseFloat(style.paddingLeft || 0) + parseFloat(style.paddingRight || 0);
            const padY = parseFloat(style.paddingTop || 0) + parseFloat(style.paddingBottom || 0);
            const width = Math.floor(previewNode.clientWidth - padX);
            const height = Math.floor(previewNode.clientHeight - padY);
            setArea(prev => (prev && prev.width === width && prev.height === height ? prev : { width, height }));
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(previewNode);
        return () => observer.disconnect();
    }, [isOpen, previewNode]);

    // What the preview shows: the crop on its own once there is one (unless the
    // full view was asked for), else the whole photo.
    const viewCropped = Boolean(image) && showCropped && !isFullCrop(crop);
    const region = viewCropped ? crop : FULL_CROP;
    const { x: regionX, y: regionY, w: regionW, h: regionH } = region;

    const sizes = previewSizes((image?.naturalWidth || 1) * regionW, (image?.naturalHeight || 1) * regionH, area,
        (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1) * backingZoom(zoom));
    // The window-level handlers read the view through this, so they need not
    // be re-attached on every scroll.
    const viewRef = useRef(null);
    viewRef.current = { zoom, pan, display: sizes.display, area };

    // A different photo, a switch between the full and cropped views, or a
    // crop of another size starts again from the fitted view. Sliding the crop
    // about in the cropped view keeps the zoom, so a detail can be framed.
    useEffect(() => {
        setZoom(1);
        setPan({ x: 0, y: 0 });
    }, [photoName, viewCropped, regionW, regionH]);

    // A resize can leave the photo pushed past the preview's edge.
    const displayWidth = sizes.display?.width;
    const displayHeight = sizes.display?.height;
    useEffect(() => {
        const display = displayWidth ? { width: displayWidth, height: displayHeight } : null;
        setPan(prev => {
            const next = clampPan(prev, zoom, display, area);
            return next.x === prev.x && next.y === prev.y ? prev : next;
        });
    }, [zoom, displayWidth, displayHeight, area]);

    const zoomAt = useCallback((target, clientX, clientY) => {
        const view = viewRef.current;
        const next = clamp(target, 1, MAX_EDIT_ZOOM);
        if (!view || next === view.zoom || !previewNode) return;
        const rect = previewNode.getBoundingClientRect();
        const point = { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) };
        setZoom(next);
        setPan(clampPan(zoomAbout(view.pan, view.zoom, next, point), next, view.display, view.area));
    }, [previewNode]);

    // React's onWheel is passive, so it cannot stop a trackpad pinch (ctrl +
    // wheel) zooming the whole page; a native listener can, as in PhotoViewer.
    useEffect(() => {
        if (!isOpen || !previewNode) return undefined;
        const handleWheel = (e) => {
            e.preventDefault();
            const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
            const sensitivity = e.ctrlKey || e.metaKey ? 0.01 : 0.002;
            zoomAt(viewRef.current.zoom * Math.exp(-delta * sensitivity), e.clientX, e.clientY);
        };
        // Safari reports trackpad pinches as gesture events instead.
        let gestureStart = 1;
        const handleGestureStart = (e) => { e.preventDefault(); gestureStart = viewRef.current.zoom; };
        const handleGestureChange = (e) => { e.preventDefault(); zoomAt(gestureStart * e.scale, e.clientX, e.clientY); };
        const handleGestureEnd = (e) => e.preventDefault();
        previewNode.addEventListener('wheel', handleWheel, { passive: false });
        previewNode.addEventListener('gesturestart', handleGestureStart);
        previewNode.addEventListener('gesturechange', handleGestureChange);
        previewNode.addEventListener('gestureend', handleGestureEnd);
        return () => {
            previewNode.removeEventListener('wheel', handleWheel);
            previewNode.removeEventListener('gesturestart', handleGestureStart);
            previewNode.removeEventListener('gesturechange', handleGestureChange);
            previewNode.removeEventListener('gestureend', handleGestureEnd);
        };
    }, [isOpen, previewNode, zoomAt]);

    // Space held down pans in the full view, where a plain drag crops. Only
    // while nothing else wants the key: a focused button or field keeps it.
    useEffect(() => {
        if (!isOpen) return undefined;
        const wantsSpace = (target) => target && target.closest && target.closest('button, input, select, textarea, a');
        const down = (e) => {
            if (e.code !== 'Space' || wantsSpace(e.target)) return;
            e.preventDefault();
            spaceHeldRef.current = true;
        };
        const up = (e) => { if (e.code === 'Space') spaceHeldRef.current = false; };
        const blur = () => { spaceHeldRef.current = false; };
        window.addEventListener('keydown', down);
        window.addEventListener('keyup', up);
        window.addEventListener('blur', blur);
        return () => {
            window.removeEventListener('keydown', down);
            window.removeEventListener('keyup', up);
            window.removeEventListener('blur', blur);
        };
    }, [isOpen]);
    const backingWidth = sizes.backing.width;
    const backingHeight = sizes.backing.height;

    // Redraw whenever the image, its size or any of the controls change.
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || !image) return;
        const width = backingWidth;
        const height = backingHeight;
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;

        let ctx = null;
        try {
            ctx = canvas.getContext('2d');
        } catch (e) {
            return; // jsdom and other canvas-less environments
        }
        if (!ctx) return;

        // Only the part of the photo on show is drawn, at the backing size, so
        // a small crop is previewed as sharply as the whole frame is.
        const nw = image.naturalWidth || 1;
        const nh = image.naturalHeight || 1;
        const drawRegion = (target) => target.drawImage(
            image, regionX * nw, regionY * nh, regionW * nw, regionH * nh, 0, 0, width, height);

        try {
            const cached = sourceFrameRef.current;
            let frame;
            const regionKey = `${regionX},${regionY},${regionW},${regionH}`;
            if (cached && cached.image === image && cached.regionKey === regionKey &&
                cached.frame.width === width && cached.frame.height === height) {
                frame = cached.frame;
            } else {
                drawRegion(ctx);
                frame = ctx.getImageData(0, 0, width, height);
                sourceFrameRef.current = { image, regionKey, frame };
            }
            if (exposure === 0 && black === 0 && highlights === 0 &&
                shadows === 0 && sky === 0 && temperature === 0 && tint === 0) {
                ctx.putImageData(frame, 0, 0);
                return;
            }

            const adjusted = ctx.createImageData(width, height);
            const src = frame.data;
            const px = adjusted.data;
            // The sky pull is the only adjustment that varies down the frame, so
            // without one a single trio of LUTs covers the lot; with one each row
            // gets its own, the way the backend walks the full-size photo. The
            // gradient is flat above the horizon and gone below the feather, so
            // only the rows inside the feather band need new ones.
            const settings = { temperature, tint, exposure, black, highlights, shadows };
            const pull = skyPullStops(sky);
            const base = buildRowLUTs(settings, 0);
            let graded = base;
            let gradedFor = -1;
            for (let y = 0; y < height; y++) {
                let luts = base;
                if (pull) {
                    // Rows are measured against the whole photo, as the
                    // backend grades it before cropping.
                    const weight = skyGradientAt(regionY + ((y + 0.5) / height) * regionH, horizon);
                    if (weight > 0) {
                        if (weight !== gradedFor) {
                            graded = buildRowLUTs(settings, pull * weight);
                            gradedFor = weight;
                        }
                        luts = graded;
                    }
                }
                const end = (y + 1) * width * 4;
                for (let i = y * width * 4; i < end; i += 4) {
                    px[i] = luts.r[src[i]];
                    px[i + 1] = luts.g[src[i + 1]];
                    px[i + 2] = luts.b[src[i + 2]];
                    px[i + 3] = src[i + 3];
                }
            }
            ctx.putImageData(adjusted, 0, 0);
        } catch (e) {
            // A tainted canvas can't be read back; the preview then shows the
            // photo unadjusted rather than nothing at all.
            sourceFrameRef.current = null;
            drawRegion(ctx);
        }
    }, [image, backingWidth, backingHeight, regionX, regionY, regionW, regionH,
        temperature, tint, exposure, black, highlights, shadows, sky, horizon]);

    // sampleGrey reads a small patch of the untouched photo around a point and
    // sets the white balance that turns it neutral. A patch rather than a single
    // pixel so sensor noise in a smooth sky cannot swing the answer.
    const sampleGrey = useCallback((point) => {
        const frame = sourceFrameRef.current?.frame;
        const canvas = canvasRef.current;
        if (!frame || !canvas) return false;
        const { width, height } = frame;
        const cx = Math.round(point.x * (width - 1));
        const cy = Math.round(point.y * (height - 1));

        const radius = 2;
        let r = 0, g = 0, b = 0, n = 0;
        for (let y = Math.max(0, cy - radius); y <= Math.min(height - 1, cy + radius); y++) {
            for (let x = Math.max(0, cx - radius); x <= Math.min(width - 1, cx + radius); x++) {
                const i = (y * width + x) * 4;
                r += frame.data[i];
                g += frame.data[i + 1];
                b += frame.data[i + 2];
                n++;
            }
        }
        if (!n) return false;
        const wb = greyPointWhiteBalance(r / n, g / n, b / n);
        setTemperature(wb.temperature);
        setTint(wb.tint);
        return true;
    }, []);

    // Null whenever the lock is off or the photo hasn't loaded, which is the
    // signal every crop helper below reads as "leave the shape alone".
    const aspect = aspectLock
        ? normalizedAspect(aspectPreset, image?.naturalWidth, image?.naturalHeight)
        : null;

    // Clearing a crop goes back to the full frame, or to the largest box the
    // locked ratio allows so the overlay never contradicts the lock.
    const clearedCrop = useCallback(() => (aspect ? fitCropToAspect(FULL_CROP, aspect) : null), [aspect]);

    const pointAt = useCallback((event) => {
        const frame = frameRef.current;
        if (!frame) return { x: 0, y: 0 };
        const rect = frame.getBoundingClientRect();
        if (!rect.width || !rect.height) return { x: 0, y: 0 };
        return {
            x: clamp01((event.clientX - rect.left) / rect.width),
            y: clamp01((event.clientY - rect.top) / rect.height),
        };
    }, []);

    // Dragging continues outside the frame, so the move/up listeners live on
    // the window rather than the crop box.
    useEffect(() => {
        if (!isOpen) return undefined;
        const handleMove = (event) => {
            const drag = dragRef.current;
            if (!drag) return;
            if (drag.mode === 'pan') {
                const view = viewRef.current;
                setPan(clampPan({
                    x: drag.origin.x + event.clientX - drag.start.x,
                    y: drag.origin.y + event.clientY - drag.start.y,
                }, view.zoom, view.display, view.area));
                return;
            }
            if (drag.mode === 'slide') {
                // The photo follows the pointer under the crop, so the crop
                // itself goes the other way: drag the bird left to put more
                // sky on its right.
                setCrop(slideCrop(drag.origin, {
                    x: (event.clientX - drag.start.x) / drag.frame.width,
                    y: (event.clientY - drag.start.y) / drag.frame.height,
                }));
                return;
            }
            const point = pointAt(event);
            if (drag.mode === 'move') {
                setCrop({
                    x: clamp(drag.origin.x + point.x - drag.start.x, 0, 1 - drag.size.w),
                    y: clamp(drag.origin.y + point.y - drag.start.y, 0, 1 - drag.size.h),
                    w: drag.size.w,
                    h: drag.size.h,
                });
            } else {
                setCrop(rectFromAnchor(drag.anchor, point, aspect));
            }
        };
        const handleUp = () => {
            const drag = dragRef.current;
            if (!drag) return;
            dragRef.current = null;
            if (drag.mode === 'pan' || drag.mode === 'slide') return;
            // A click rather than a drag means "no crop" — back to the full frame.
            setCrop(current => (current && (current.w < MIN_CROP || current.h < MIN_CROP) ? clearedCrop() : current));
            // Tweaking a crop that was already there keeps the full view, so
            // the next tweak can follow; only the Cropped button leaves it.
            if (drag.hadCrop) return;
            // A brand-new crop fills the workspace, so what is judged from
            // here on is the photo as it will be saved — but only after a
            // short pause, never while the box is still being dragged.
            cancelCropViewTimer();
            cropViewTimerRef.current = setTimeout(() => {
                cropViewTimerRef.current = null;
                setShowCropped(true);
            }, CROP_VIEW_DELAY_MS);
        };
        window.addEventListener('pointermove', handleMove);
        window.addEventListener('pointerup', handleUp);
        return () => {
            window.removeEventListener('pointermove', handleMove);
            window.removeEventListener('pointerup', handleUp);
        };
    }, [isOpen, pointAt, aspect, clearedCrop, cancelCropViewTimer]);

    useEffect(() => {
        if (!isOpen) return undefined;
        const handleKey = (event) => {
            if (event.key !== 'Escape' || isBusy) return;
            // Escape backs out of the picker first, the editor second.
            if (picking) {
                setPicking(false);
            } else {
                onClose();
            }
        };
        window.addEventListener('keydown', handleKey);
        return () => window.removeEventListener('keydown', handleKey);
    }, [isOpen, isBusy, onClose, picking]);

    const handlePointerDown = (event) => {
        if (isBusy || !image) return;
        event.preventDefault();
        const point = pointAt(event);

        // While the picker is armed a click sets the white balance instead of
        // starting a crop, then puts the pointer back to cropping.
        if (picking) {
            sampleGrey(point);
            setPicking(false);
            return;
        }
        // Zoomed in, the middle button or Space held pans in either view,
        // since a plain drag is busy with the crop in both.
        if (event.button === 1 || spaceHeldRef.current) {
            if (zoom > 1) {
                dragRef.current = { mode: 'pan', start: { x: event.clientX, y: event.clientY }, origin: pan };
            }
            return;
        }

        // In the cropped view a drag slides the photo about under the crop,
        // so it can be reframed without going back to the full view. The
        // frame's on-screen size (zoom included) turns pixels into fractions
        // of the crop, and it holds still for the length of the drag.
        if (viewCropped) {
            const rect = frameRef.current ? frameRef.current.getBoundingClientRect() : null;
            if (!rect || !rect.width || !rect.height) return;
            dragRef.current = {
                mode: 'slide',
                start: { x: event.clientX, y: event.clientY },
                origin: crop,
                frame: { width: rect.width, height: rect.height },
            };
            return;
        }

        // A drag is starting: hold the full view until it has finished, so a
        // fresh crop doesn't zoom in under the pointer as soon as it has size.
        cancelCropViewTimer();
        setShowCropped(false);

        const handle = event.target.dataset && event.target.dataset.handle;
        const current = crop || FULL_CROP;
        const hadCrop = !isFullCrop(crop);

        if (handle) {
            // Resizing pivots on the corner opposite the one being dragged.
            dragRef.current = {
                hadCrop,
                mode: 'resize',
                anchor: {
                    x: handle.includes('w') ? current.x + current.w : current.x,
                    y: handle.includes('n') ? current.y + current.h : current.y,
                },
            };
        } else if (event.target.dataset && event.target.dataset.cropBox && !isFullCrop(crop)) {
            dragRef.current = {
                hadCrop,
                mode: 'move',
                start: point,
                origin: { x: current.x, y: current.y },
                size: { w: current.w, h: current.h },
            };
        } else {
            dragRef.current = { hadCrop, mode: 'resize', anchor: point };
            setCrop({ x: point.x, y: point.y, w: 0, h: 0 });
        }
    };

    // Locking, or picking a different ratio, reshapes the crop right away so
    // the box on screen always shows the shape every later drag will keep.
    const applyAspect = (locked, preset) => {
        setAspectLock(locked);
        setAspectPreset(preset);
        if (!locked) return;
        const next = normalizedAspect(preset, image?.naturalWidth, image?.naturalHeight);
        if (next) setCrop(current => fitCropToAspect(current || FULL_CROP, next));
    };

    if (!isOpen || !photoName) return null;

    const box = crop || FULL_CROP;
    const cropped = !isFullCrop(crop);
    // The horizon is placed on the whole photo; in the cropped view it is
    // shown where it falls within the crop, if it falls within it at all.
    const horizonTop = (horizon / 100 - region.y) / region.h;
    const horizonInView = horizon < 100 && horizonTop > 0 && horizonTop < 1;
    const cropLabel = image
        ? `${Math.max(1, Math.round(box.w * image.naturalWidth))} × ${Math.max(1, Math.round(box.h * image.naturalHeight))} px`
        : '—';

    const apply = () => {
        if (isBusy) return;
        onApply({ crop: cropped ? box : null, temperature, tint, exposure, black, highlights, shadows, sky, horizon });
    };

    const slider = ({ id, label, help, min, max, step, value, set, parse = (v) => parseInt(v, 10), readout, disabled = false }) => (
        <div className="edit-slider-row">
            <span className="edit-slider-label">
                <label htmlFor={id}>{label}</label>
                <HelpTip label={label}>{help}</HelpTip>
            </span>
            <input
                id={id}
                type="range"
                min={min}
                max={max}
                step={step}
                value={value}
                disabled={isBusy || disabled}
                onChange={(e) => set(parse(e.target.value))}
            />
            <span className="edit-slider-value">{readout}</span>
        </div>
    );
    const signed = (v) => `${v > 0 ? '+' : ''}${v}`;

    // The editor takes the place of the photo and its controls rather than
    // floating over them, so the preview is as large as the photo was and the
    // effect of every slider can be judged at a useful size.
    return (
        <div className="edit-workspace">
            <div className="edit-workspace-header">
                <h2 className="edit-workspace-title">
                    Editing <span className="edit-workspace-name">{photoName}</span>
                </h2>
                <span className="edit-workspace-hint">
                    Hover a <strong>?</strong> to learn what a control does. Drag on the full photo to
                    crop, or drag the cropped photo to reframe it; scroll to zoom, and middle-drag or
                    hold Space to pan.
                </span>
                {zoom > 1 && (
                    <button
                        type="button"
                        className="edit-zoom-reset"
                        onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}
                        title="Back to the whole photo fitted to the preview"
                    >
                        {Math.round(zoom * 100)}% · Fit
                    </button>
                )}
            </div>

            <div className="edit-preview" ref={setPreviewNode}>
                {loadFailed ? (
                    <p className="edit-preview-message">Could not load this photo for editing.</p>
                ) : (
                    <div
                        className={`edit-canvas-frame ${picking ? 'picking' : ''} ${sizes.display ? 'sized' : ''} ${viewCropped ? 'cropped-view' : ''} ${zoom > 1 ? 'zoomed' : ''}`}
                        ref={frameRef}
                        onPointerDown={handlePointerDown}
                        // Middle-dragging pans; without this the browser starts autoscroll.
                        onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                        style={{
                            ...(sizes.display && image ? { width: sizes.display.width, height: sizes.display.height } : {}),
                            ...(zoom > 1 ? { transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` } : {}),
                            '--edit-zoom': zoom,
                        }}
                    >
                        <canvas ref={canvasRef} className="edit-canvas" />
                        {sky > 0 && horizonInView && (
                            <div
                                className="edit-horizon-guide"
                                style={{ top: `${horizonTop * 100}%` }}
                                aria-hidden="true"
                            >
                                <span className="edit-horizon-label">horizon</span>
                            </div>
                        )}
                        {image && !viewCropped && (
                            <div
                                className={`edit-crop-box ${cropped ? '' : 'full-frame'}`}
                                data-crop-box="true"
                                style={{
                                    left: `${box.x * 100}%`,
                                    top: `${box.y * 100}%`,
                                    width: `${box.w * 100}%`,
                                    height: `${box.h * 100}%`,
                                }}
                            >
                                <span className="edit-crop-handle nw" data-handle="nw" />
                                <span className="edit-crop-handle ne" data-handle="ne" />
                                <span className="edit-crop-handle sw" data-handle="sw" />
                                <span className="edit-crop-handle se" data-handle="se" />
                            </div>
                        )}
                        {!image && <p className="edit-preview-message">Loading preview…</p>}
                    </div>
                )}
            </div>

            <div className="edit-panel">
                <div className="edit-controls">
                    <section className="edit-column" aria-label="Colour and crop">
                        <div className="edit-group-row">
                            <div className="edit-group-heading">
                                <h3 className="edit-group-title">Colour</h3>
                                <HelpTip label="white balance">{EDIT_HELP.colour}</HelpTip>
                            </div>
                            <div className="edit-group-heading">
                                <button
                                    type="button"
                                    className={`modal-button modal-button-cancel edit-picker-button ${picking ? 'armed' : ''}`}
                                    onClick={() => setPicking(p => !p)}
                                    disabled={isBusy || !image}
                                    aria-pressed={picking}
                                >
                                    {picking ? 'Click a grey…' : 'Pick grey'}
                                </button>
                                <HelpTip label="the grey point picker" align="right">{EDIT_HELP.pickGrey}</HelpTip>
                            </div>
                        </div>
                        {slider({
                            id: 'edit-temperature', label: 'Temperature', help: EDIT_HELP.temperature,
                            min: -100, max: 100, step: 1, value: temperature, set: setTemperature,
                            readout: signed(temperature),
                        })}
                        {slider({
                            id: 'edit-tint', label: 'Tint', help: EDIT_HELP.tint,
                            min: -100, max: 100, step: 1, value: tint, set: setTint,
                            readout: signed(tint),
                        })}

                        <div className="edit-group-row">
                            <div className="edit-group-heading">
                                <h3 className="edit-group-title">Crop</h3>
                            </div>
                            <span className="edit-crop-summary">{cropped ? cropLabel : 'full frame'}</span>
                        </div>
                        <div className="edit-crop-row">
                            <div className="edit-aspect-controls">
                                <label className="edit-aspect-lock" htmlFor="edit-aspect-lock">
                                    <input
                                        id="edit-aspect-lock"
                                        type="checkbox"
                                        checked={aspectLock}
                                        disabled={isBusy || !image}
                                        onChange={(e) => applyAspect(e.target.checked, aspectPreset)}
                                    />
                                    Lock ratio
                                </label>
                                <select
                                    className="modal-input edit-aspect-select"
                                    aria-label="Crop aspect ratio"
                                    value={aspectPreset}
                                    disabled={isBusy || !image || !aspectLock}
                                    onChange={(e) => applyAspect(true, e.target.value)}
                                >
                                    {ASPECT_PRESETS.map(preset => (
                                        <option key={preset.value} value={preset.value}>{preset.label}</option>
                                    ))}
                                </select>
                                <div className="edit-view-toggle" role="group" aria-label="Preview">
                                    <button
                                        type="button"
                                        className={!viewCropped ? 'active' : ''}
                                        aria-pressed={!viewCropped}
                                        disabled={!cropped || !image}
                                        onClick={() => { cancelCropViewTimer(); setShowCropped(false); }}
                                        title="Show the whole photo, with the crop as a box you can move and resize"
                                    >
                                        Full
                                    </button>
                                    <button
                                        type="button"
                                        className={viewCropped ? 'active' : ''}
                                        aria-pressed={viewCropped}
                                        disabled={!cropped || !image}
                                        onClick={() => { cancelCropViewTimer(); setShowCropped(true); }}
                                        title="Show only the cropped photo, filling the preview"
                                    >
                                        Cropped
                                    </button>
                                </div>
                            </div>
                        </div>
                        <p className="modal-hint edit-hint">
                            Drag on the photo to draw a crop, drag inside it to move, or drag a corner
                            to resize; click once outside the box to clear it. A new crop then fills the
                            preview, where dragging slides the photo about under it; <strong>Full</strong>
                            goes back to the whole photo for tweaks, and stays there until you
                            press <strong>Cropped</strong>. A locked ratio holds every drag at one shape,
                            and presets follow the photo, so 3:2 stays upright on a portrait shot.
                        </p>
                    </section>

                    <section className="edit-column" aria-label="Tone">
                        <div className="edit-group-row">
                            <div className="edit-group-heading">
                                <h3 className="edit-group-title">Tone</h3>
                                <HelpTip label="the tone controls">{EDIT_HELP.tone}</HelpTip>
                            </div>
                        </div>
                        {slider({
                            id: 'edit-exposure', label: 'Exposure', help: EDIT_HELP.exposure,
                            min: -EXPOSURE_RANGE, max: EXPOSURE_RANGE, step: 0.05, value: exposure, set: setExposure,
                            parse: parseFloat, readout: `${exposure > 0 ? '+' : ''}${exposure.toFixed(2)} EV`,
                        })}
                        {slider({
                            id: 'edit-black', label: 'Black level', help: EDIT_HELP.black,
                            min: -100, max: 100, step: 1, value: black, set: setBlack,
                            readout: signed(black),
                        })}
                        {slider({
                            id: 'edit-highlights', label: 'Highlights', help: EDIT_HELP.highlights,
                            min: -100, max: 100, step: 1, value: highlights, set: setHighlights,
                            readout: signed(highlights),
                        })}
                        {slider({
                            id: 'edit-shadows', label: 'Shadows', help: EDIT_HELP.shadows,
                            min: 0, max: 100, step: 1, value: shadows, set: setShadows,
                            readout: shadows === 0 ? 'off' : `+${shadows}`,
                        })}
                        {slider({
                            id: 'edit-sky', label: 'Sky', help: EDIT_HELP.sky,
                            min: 0, max: 100, step: 1, value: sky, set: setSky,
                            readout: sky === 0 ? 'off' : `-${skyPullStops(sky).toFixed(2)} EV`,
                        })}
                        {slider({
                            id: 'edit-horizon', label: 'Horizon', help: EDIT_HELP.horizon,
                            min: HORIZON_MIN_PERCENT, max: 100, step: 1, value: horizon, set: setHorizon,
                            readout: horizon >= 100 ? 'whole frame' : `${horizon}%`, disabled: sky === 0,
                        })}
                    </section>
                </div>

                <div className="edit-actions">
                    {isEdited && (
                        <button
                            className="modal-button modal-button-confirm edit-revert-button"
                            onClick={() => { if (!isBusy) onRevert(); }}
                            disabled={isBusy}
                        >
                            Revert to Original
                        </button>
                    )}
                    <button
                        type="button"
                        className="modal-button modal-button-cancel edit-reset-button"
                        onClick={() => {
                            setCrop(clearedCrop());
                            setTemperature(0);
                            setTint(0);
                            setExposure(0);
                            setBlack(0);
                            setHighlights(0);
                            setShadows(0);
                            setSky(0);
                            setHorizon(DEFAULT_HORIZON_PERCENT);
                            setPicking(false);
                        }}
                        disabled={isBusy}
                    >
                        Reset adjustments
                    </button>
                    <span className="edit-actions-spacer" />
                    <button className="modal-button modal-button-cancel" onClick={onClose} disabled={isBusy}>
                        Cancel<kbd aria-hidden="true">Esc</kbd>
                    </button>
                    <button className="modal-button modal-button-upload" onClick={apply} disabled={isBusy}>
                        {isBusy ? 'Applying...' : 'Apply Edit'}
                    </button>
                </div>
            </div>
        </div>
    );
}

export default EditModal;
