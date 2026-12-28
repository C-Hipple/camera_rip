import React, { useState, useEffect, useCallback, useRef } from 'react';
import HelpTip from './HelpTip';
import {
    MAX_MASKS, MAX_MASK_SHAPES, DEFAULT_FEATHER,
    smoothstep, maskAdjusts, maskIsActive, throughMask, computeMaskWeights,
    newMask, withMaskId, maskForSave, normalizeRange, shapeBetween, moveShape,
} from './editMasks';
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

// mirrorBox is where a box on the photo, a crop or a mask's shape, lands once
// the photo is flipped left to right. Flipping twice puts it back.
export const mirrorBox = (box) => ({ ...box, x: 1 - box.x - box.w });

const isFullCrop = (crop) => !crop || (crop.x <= 0 && crop.y <= 0 && crop.w >= 1 && crop.h >= 1);

// smoothstep lives with the masks, which build on it too.
export { smoothstep };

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

// lutsForPull hands out the channel LUTs for one set of settings at a row's
// share of the sky pull. The pull is flat above the horizon and gone below the
// feather, so only the rows in between ever need a fresh trio.
const lutsForPull = (settings) => {
    const flat = buildRowLUTs(settings, 0);
    let graded = flat;
    let gradedFor = -1;
    return (pull) => {
        if (pull <= 0) return flat;
        if (pull !== gradedFor) {
            graded = buildRowLUTs(settings, pull);
            gradedFor = pull;
        }
        return graded;
    };
};

// renderTone is the backend's tone pass, applyTone in edit.go, over `src`: a
// width x height picture of `region` of the upright photo, written into `dst`.
// `layers` are the masks to blend in, in stacking order, each as the settings
// it renders with (the whole-photo settings plus its own offsets, from
// throughMask) and its weight at every pixel (from computeMaskWeights).
//
// Every pixel goes through the whole-photo LUTs, and each mask then blends its
// own render of the same source value over that by its weight — the backend's
// arithmetic step for step, so the two agree to the level.
export const renderTone = (src, dst, width, height, region, settings, layers = []) => {
    const pull = skyPullStops(settings.sky);
    const horizon = settings.horizon || DEFAULT_HORIZON;
    const base = lutsForPull(settings);
    const layerLuts = layers.map(layer => lutsForPull(layer.settings));
    const rowLuts = new Array(layers.length);
    for (let y = 0; y < height; y++) {
        // Rows are measured against the whole photo, as the backend grades it
        // before cropping.
        const rowPull = pull ? pull * skyGradientAt(region.y + ((y + 0.5) / height) * region.h, horizon) : 0;
        const luts = base(rowPull);
        for (let k = 0; k < layers.length; k++) rowLuts[k] = layerLuts[k](rowPull);
        const end = (y + 1) * width;
        for (let p = y * width; p < end; p++) {
            const i = p * 4;
            const r = src[i];
            const g = src[i + 1];
            const b = src[i + 2];
            let or = luts.r[r];
            let og = luts.g[g];
            let ob = luts.b[b];
            for (let k = 0; k < layers.length; k++) {
                const w = layers[k].weights[p];
                if (w === 0) continue;
                const l = rowLuts[k];
                or = Math.floor((or * (255 - w) + l.r[r] * w + 127) / 255);
                og = Math.floor((og * (255 - w) + l.g[g] * w + 127) / 255);
                ob = Math.floor((ob * (255 - w) + l.b[b] * w + 127) / 255);
            }
            dst[i] = or;
            dst[i + 1] = og;
            dst[i + 2] = ob;
            dst[i + 3] = src[i + 3];
        }
    }
};

// The overlay tints what the mask on show covers, stronger where it applies
// more, so its reach and its feather can be judged at a glance.
const OVERLAY_COLOUR = [251, 73, 52]; // Gruvbox Red
const OVERLAY_STRENGTH = 0.5;

export const paintOverlay = (dst, weights) => {
    for (let p = 0; p < weights.length; p++) {
        const w = weights[p];
        if (w === 0) continue;
        const a = (w / 255) * OVERLAY_STRENGTH;
        const i = p * 4;
        dst[i] += (OVERLAY_COLOUR[0] - dst[i]) * a;
        dst[i + 1] += (OVERLAY_COLOUR[1] - dst[i + 1]) * a;
        dst[i + 2] += (OVERLAY_COLOUR[2] - dst[i + 2]) * a;
    }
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
    flip: (
        <>
            Mirrors the photo left to right, so a bird facing left faces right. The crop and
            any masks flip with it and stay on what they were drawn around. Press it again to
            flip back. Watch for writing in the frame: it comes out backwards.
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
    layers: (
        <>
            <strong>Whole photo</strong> is what every slider moves until you add a mask. A mask
            is a part of the photo you draw — the bird, say — with its own set of the same
            sliders, added on top of the whole photo's. Pick a tab to choose which one the
            sliders below adjust.
        </>
    ),
    mask: (
        <>
            Drag on the photo to draw what this mask covers, and add more shapes to grow it.
            Its sliders add to the whole photo's: Exposure +0.5 here makes the bird half a stop
            brighter than everything else, and outside the mask nothing changes at all. Untick
            <strong> Enabled</strong> to see the photo without it.
        </>
    ),
    shapes: (
        <>
            <strong>Ellipse</strong> suits a bird, <strong>Rectangle</strong> a branch or a strip
            of sky. <strong>Add</strong> grows the mask and <strong>Subtract</strong> cuts a shape
            out of it; hold Alt to draw the other kind for one drag, and Shift for a circle or
            square. Click a shape to select it, drag it to move it, drag a corner to resize it;
            Delete removes it.
        </>
    ),
    invert: (
        <>
            Flips the mask to cover everything except your shapes — the way to leave the bird
            alone and change the background. Lift the whole photo for the bird, then take the
            same amount back off here, and the background comes back exactly as shot, even a
            sky the lift had blown out.
        </>
    ),
    overlay: (
        <>
            Tints what the mask covers in red, stronger where it applies more. It shows by
            itself while you draw or move a shape, while you drag Feather or the tone range,
            and until you have moved one of this mask's sliders; tick it to keep it up.
        </>
    ),
    feather: (
        <>
            How gently the selected shape fades in from its outline. At 0 the edge is hard; at
            100 it only reaches full strength at the very centre. Nothing outside the outline is
            ever touched — the dashed line inside is where full strength starts. 40–60 hides the
            edge around most birds.
        </>
    ),
    darkest: (
        <>
            Keeps the mask off anything darker than this, judged on the photo as shot. Raise it
            to leave dark branches or deep shade out of a mask on a pale bird.
        </>
    ),
    brightest: (
        <>
            Keeps the mask off anything brighter than this, judged on the photo as shot. The fix
            for a halo: round a dark bird against a bright sky, pull it down until the red
            overlay leaves the sky and stays on the bird.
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

// A drag on the photo shorter than this many screen pixels is a click: with a
// mask selected it picks the shape under the pointer instead of drawing one.
const SHAPE_DRAG_THRESHOLD = 4;
// A shape thinner than this fraction of the photo is a slip, and is dropped.
const MIN_MASK_SHAPE = 0.01;
// How far past the edge of the view, as a share of it, a mask shape can be
// drawn or dragged: enough to cover a bird the frame cuts through.
const MASK_POINTER_SLACK = 0.5;

const MASK_NAME_PATTERN = /^Mask (\d+)$/;

function EditModal({ isOpen, onClose, onApply, onRevert, photoName, directory, initialEdit, isEdited, isBusy }) {
    const [temperature, setTemperature] = useState(0);
    const [tint, setTint] = useState(0);
    const [exposure, setExposure] = useState(0);
    const [black, setBlack] = useState(0);
    const [highlights, setHighlights] = useState(0);
    const [shadows, setShadows] = useState(0);
    const [sky, setSky] = useState(0);
    const [horizon, setHorizon] = useState(DEFAULT_HORIZON_PERCENT);
    // Mirrored left to right. The crop and masks live on the photo as shown,
    // so they are mirrored along with it whenever this changes.
    const [flip, setFlip] = useState(false);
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

    // Masks: local adjustments, stacked over the whole-photo ones. The sliders
    // adjust whichever layer is selected; null is the whole photo.
    const [masks, setMasks] = useState([]);
    const [activeMaskId, setActiveMaskId] = useState(null);
    // The selected shape of the selected mask, by index, or null.
    const [activeShape, setActiveShape] = useState(null);
    // How the next shape is drawn: tool settings, so they carry over from
    // one mask to the next rather than belonging to any one of them.
    const [maskTool, setMaskTool] = useState('ellipse');
    const [maskSubtract, setMaskSubtract] = useState(false);
    const [drawFeather, setDrawFeather] = useState(DEFAULT_FEATHER);
    // The overlay is kept up while this is ticked; otherwise it comes and goes
    // with what is being done (see overlayMask below).
    const [showOverlay, setShowOverlay] = useState(false);
    const [maskDragging, setMaskDragging] = useState(false);
    // Which kind of slider is held down: 'mask' for the ones that shape the
    // mask, 'tone' for the ones that adjust what it covers.
    const [sliderHold, setSliderHold] = useState(null);
    // The window-level drag handlers read the masks through this.
    const masksRef = useRef(masks);
    masksRef.current = masks;
    // Each mask's weight at every preview pixel, by mask id, kept until the
    // frame or the mask's shapes change, so a slider move only reblends.
    const maskWeightsRef = useRef(new Map());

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
        setFlip(Boolean(initialEdit?.flip));
        setCrop(initialEdit?.crop || null);
        setMasks((initialEdit?.masks || []).map(withMaskId));
        setActiveMaskId(null);
        setActiveShape(null);
        maskWeightsRef.current = new Map();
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

    const activeMask = (activeMaskId !== null && masks.find(m => m.id === activeMaskId)) || null;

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
    viewRef.current = { zoom, pan, display: sizes.display, area, region };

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

    // A held slider is let go wherever the pointer ends up.
    useEffect(() => {
        if (!sliderHold) return undefined;
        const release = () => setSliderHold(null);
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
        return () => {
            window.removeEventListener('pointerup', release);
            window.removeEventListener('pointercancel', release);
        };
    }, [sliderHold]);

    const backingWidth = sizes.backing.width;
    const backingHeight = sizes.backing.height;

    // The mask whose reach is tinted on the preview, if any. It shows while the
    // mask is being shaped — a shape drawn or dragged, Feather or the tone
    // range held — and before any of its sliders have moved, when there is
    // nothing else to see of it; it goes while one of its sliders is held, so
    // the change itself can be judged. Ticking the box keeps it up otherwise.
    const overlayMask = activeMask && !activeMask.hidden &&
        (sliderHold === 'mask' || maskDragging ||
            (sliderHold !== 'tone' && (showOverlay || !maskAdjusts(activeMask))))
        ? activeMask
        : null;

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
        // The region is placed on the photo as shown, so a flipped photo is read
        // from the mirrored side of the file and drawn right to left.
        const sourceX = flip ? clamp01(1 - regionX - regionW) : regionX;
        const drawRegion = (target) => {
            target.save();
            if (flip) {
                target.translate(width, 0);
                target.scale(-1, 1);
            }
            target.drawImage(image, sourceX * nw, regionY * nh, regionW * nw, regionH * nh, 0, 0, width, height);
            target.restore();
        };

        try {
            const cached = sourceFrameRef.current;
            let frame;
            const regionKey = `${flip},${regionX},${regionY},${regionW},${regionH}`;
            if (cached && cached.image === image && cached.regionKey === regionKey &&
                cached.frame.width === width && cached.frame.height === height) {
                frame = cached.frame;
            } else {
                drawRegion(ctx);
                frame = ctx.getImageData(0, 0, width, height);
                sourceFrameRef.current = { image, regionKey, frame };
            }

            const view = { x: regionX, y: regionY, w: regionW, h: regionH };
            const weightsFor = (mask) => {
                const key = JSON.stringify([mask.shapes, Boolean(mask.invert), mask.range]);
                const hit = maskWeightsRef.current.get(mask.id);
                if (hit && hit.frame === frame && hit.key === key) return hit.weights;
                const weights = computeMaskWeights(mask, frame.data, width, height, view);
                maskWeightsRef.current.set(mask.id, { frame, key, weights });
                return weights;
            };
            const settings = { temperature, tint, exposure, black, highlights, shadows, sky, horizon };
            const layers = masks.filter(maskIsActive)
                .map(mask => ({ settings: throughMask(settings, mask), weights: weightsFor(mask) }));
            const overlay = overlayMask ? weightsFor(overlayMask) : null;

            if (exposure === 0 && black === 0 && highlights === 0 && shadows === 0 && sky === 0 &&
                temperature === 0 && tint === 0 && layers.length === 0 && !overlay) {
                ctx.putImageData(frame, 0, 0);
                return;
            }

            const adjusted = ctx.createImageData(width, height);
            renderTone(frame.data, adjusted.data, width, height, view, settings, layers);
            if (overlay) paintOverlay(adjusted.data, overlay);
            ctx.putImageData(adjusted, 0, 0);
        } catch (e) {
            // A tainted canvas can't be read back; the preview then shows the
            // photo unadjusted rather than nothing at all.
            sourceFrameRef.current = null;
            drawRegion(ctx);
        }
    }, [image, flip, backingWidth, backingHeight, regionX, regionY, regionW, regionH,
        temperature, tint, exposure, black, highlights, shadows, sky, horizon, masks, overlayMask]);

    // sampleGrey reads a small patch of the untouched photo around a point and
    // returns the white balance that turns it neutral. A patch rather than a
    // single pixel so sensor noise in a smooth sky cannot swing the answer.
    const sampleGrey = useCallback((point) => {
        const frame = sourceFrameRef.current?.frame;
        const canvas = canvasRef.current;
        if (!frame || !canvas) return null;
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
        if (!n) return null;
        return greyPointWhiteBalance(r / n, g / n, b / n);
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

    // photoPointAt is where the pointer is on the whole photo, in fractions of
    // it, whichever view is on show — mask shapes live in those coordinates
    // like the crop does. It reaches `slack` of the view past its edges.
    const photoPointAt = useCallback((event, slack = 0) => {
        const frame = frameRef.current;
        const view = viewRef.current;
        if (!frame || !view) return { x: 0, y: 0 };
        const rect = frame.getBoundingClientRect();
        if (!rect.width || !rect.height) return { x: 0, y: 0 };
        const fx = clamp((event.clientX - rect.left) / rect.width, -slack, 1 + slack);
        const fy = clamp((event.clientY - rect.top) / rect.height, -slack, 1 + slack);
        return { x: view.region.x + fx * view.region.w, y: view.region.y + fy * view.region.h };
    }, []);

    const updateMask = useCallback((id, change) => {
        setMasks(current => current.map(m => (m.id === id ? change(m) : m)));
    }, []);

    // setShape puts `shape` at `index` of a mask's shapes; an index one past
    // the end adds it.
    const setShape = useCallback((maskId, index, shape) => {
        updateMask(maskId, m => {
            const shapes = [...m.shapes];
            shapes[index] = shape;
            return { ...m, shapes };
        });
    }, [updateMask]);

    const removeShape = useCallback((maskId, index) => {
        updateMask(maskId, m => ({ ...m, shapes: m.shapes.filter((_, i) => i !== index) }));
        setActiveShape(null);
    }, [updateMask]);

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
            if (drag.mode === 'shape-draw') {
                if (drag.index === null) {
                    // Until the pointer has really moved this is a click.
                    const moved = Math.hypot(event.clientX - drag.startClient.x, event.clientY - drag.startClient.y);
                    if (moved < SHAPE_DRAG_THRESHOLD) return;
                    const mask = masksRef.current.find(m => m.id === drag.maskId);
                    if (!mask || mask.shapes.length >= MAX_MASK_SHAPES) return;
                    drag.index = mask.shapes.length;
                    setActiveShape(drag.index);
                }
                const point = photoPointAt(event, MASK_POINTER_SLACK);
                const box = event.shiftKey && drag.square > 0
                    ? rectFromAnchor(drag.anchor, point, drag.square)
                    : shapeBetween(drag.anchor, point);
                setShape(drag.maskId, drag.index,
                    { kind: drag.kind, ...box, feather: drag.feather, subtract: drag.subtract });
                return;
            }
            if (drag.mode === 'shape-move') {
                const point = photoPointAt(event, MASK_POINTER_SLACK);
                setShape(drag.maskId, drag.index,
                    moveShape(drag.origin, { x: point.x - drag.start.x, y: point.y - drag.start.y }));
                return;
            }
            if (drag.mode === 'shape-resize') {
                const point = photoPointAt(event, MASK_POINTER_SLACK);
                setShape(drag.maskId, drag.index, { ...drag.origin, ...shapeBetween(drag.anchor, point, MIN_MASK_SHAPE) });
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
            if (drag.mode.startsWith('shape-')) {
                setMaskDragging(false);
                if (drag.mode !== 'shape-draw') return;
                if (drag.index === null) {
                    // A click selects the shape it landed on, or nothing.
                    setActiveShape(drag.clicked);
                    return;
                }
                const drawn = masksRef.current.find(m => m.id === drag.maskId)?.shapes[drag.index];
                if (drawn && (drawn.w < MIN_MASK_SHAPE || drawn.h < MIN_MASK_SHAPE)) {
                    removeShape(drag.maskId, drag.index);
                }
                return;
            }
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
    }, [isOpen, pointAt, photoPointAt, aspect, clearedCrop, cancelCropViewTimer, setShape, removeShape]);

    useEffect(() => {
        if (!isOpen) return undefined;
        const handleKey = (event) => {
            if (isBusy) return;
            if (event.key === 'Escape') {
                // Escape backs out of the picker first, then lets go of a
                // selected shape, and only then closes the editor.
                if (picking) {
                    setPicking(false);
                } else if (activeMaskId !== null && activeShape !== null) {
                    setActiveShape(null);
                } else {
                    onClose();
                }
                return;
            }
            if ((event.key === 'Delete' || event.key === 'Backspace') &&
                activeMaskId !== null && activeShape !== null) {
                const target = event.target;
                if (target && target.closest && target.closest('input, textarea, select')) return;
                event.preventDefault();
                removeShape(activeMaskId, activeShape);
            }
        };
        window.addEventListener('keydown', handleKey);
        return () => window.removeEventListener('keydown', handleKey);
    }, [isOpen, isBusy, onClose, picking, activeMaskId, activeShape, removeShape]);

    const handlePointerDown = (event) => {
        if (isBusy || !image) return;
        event.preventDefault();
        // The default is prevented, so focus would stay in the mask's name
        // field and swallow the Delete meant for a shape.
        if (document.activeElement && document.activeElement.tagName === 'INPUT') document.activeElement.blur();
        const point = pointAt(event);

        // While the picker is armed a click sets the white balance instead of
        // starting a crop, then puts the pointer back to cropping. On a mask
        // it sets the mask's own offsets, so the spot comes out neutral where
        // the mask covers it fully.
        if (picking) {
            const wb = sampleGrey(point);
            if (wb && activeMask) {
                updateMask(activeMask.id, m => ({
                    ...m,
                    temperature: clamp(wb.temperature - temperature, -100, 100),
                    tint: clamp(wb.tint - tint, -100, 100),
                }));
            } else if (wb) {
                setTemperature(wb.temperature);
                setTint(wb.tint);
            }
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

        // With a mask selected a drag works its shapes, in either view: a
        // corner resizes the selected shape, a drag inside it moves it, and a
        // drag anywhere else draws a new one. Alt draws the other kind (an
        // add in subtract mode, a cut in add mode); Shift, a circle.
        if (activeMask) {
            const ds = event.target.dataset || {};
            const index = ds.shapeIndex !== undefined ? parseInt(ds.shapeIndex, 10) : null;
            const shapes = activeMask.shapes;
            const at = photoPointAt(event, MASK_POINTER_SLACK);
            if (ds.shapeHandle && index !== null && shapes[index]) {
                const s = shapes[index];
                dragRef.current = {
                    mode: 'shape-resize', maskId: activeMask.id, index, origin: s,
                    anchor: {
                        x: ds.shapeHandle.includes('w') ? s.x + s.w : s.x,
                        y: ds.shapeHandle.includes('n') ? s.y + s.h : s.y,
                    },
                };
            } else if (index !== null && index === activeShape && shapes[index] && !event.altKey && !event.shiftKey) {
                dragRef.current = { mode: 'shape-move', maskId: activeMask.id, index, origin: shapes[index], start: at };
            } else {
                dragRef.current = {
                    mode: 'shape-draw',
                    maskId: activeMask.id,
                    index: null,
                    clicked: index,
                    anchor: at,
                    startClient: { x: event.clientX, y: event.clientY },
                    kind: maskTool,
                    subtract: maskSubtract !== Boolean(event.altKey),
                    feather: drawFeather,
                    // The w/h ratio, in photo fractions, of a box square in pixels.
                    square: image.naturalWidth ? image.naturalHeight / image.naturalWidth : 0,
                };
            }
            setMaskDragging(true);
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

    // Flipping carries the crop, the masks and the zoomed-in spot across, so
    // everything stays on the part of the photo it was on.
    const toggleFlip = () => {
        setFlip(current => !current);
        setCrop(current => {
            if (!current) return current;
            const mirrored = mirrorBox(current);
            // Rounding must not leave the crop a hair outside the frame.
            return { ...mirrored, x: clamp(mirrored.x, 0, 1 - mirrored.w) };
        });
        setMasks(current => current.map(m => ({ ...m, shapes: m.shapes.map(mirrorBox) })));
        setPan(current => ({ x: -current.x, y: current.y }));
    };

    // Picking a mask picks its newest shape too, so Feather reads the value
    // of a shape that exists rather than the one the next shape would get.
    const selectLayer = (id) => {
        const mask = id === null ? null : masks.find(m => m.id === id);
        setActiveMaskId(id);
        setActiveShape(mask && mask.shapes.length ? mask.shapes.length - 1 : null);
    };

    // A new mask is named after the highest-numbered one so far, so deleting
    // Mask 1 doesn't make the next one a second Mask 2.
    const addMask = () => {
        if (masks.length >= MAX_MASKS) return;
        const highest = masks.reduce((n, m) => {
            const match = MASK_NAME_PATTERN.exec(m.name || '');
            return match ? Math.max(n, parseInt(match[1], 10)) : n;
        }, 0);
        const mask = newMask(Math.max(highest, masks.length) + 1);
        setMasks(current => [...current, mask]);
        selectLayer(mask.id);
    };

    const deleteMask = (id) => {
        setMasks(current => current.filter(m => m.id !== id));
        maskWeightsRef.current.delete(id);
        selectLayer(null);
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
        onApply({
            flip, crop: cropped ? box : null, temperature, tint, exposure, black, highlights, shadows, sky, horizon,
            masks: masks.map(maskForSave),
        });
    };

    // The sliders read and write whichever layer is selected: the whole
    // photo's own state, or the selected mask's offsets.
    const globals = { temperature, tint, exposure, black, highlights, shadows };
    const globalSetters = {
        temperature: setTemperature, tint: setTint, exposure: setExposure,
        black: setBlack, highlights: setHighlights, shadows: setShadows,
    };
    const adjustment = (key) => (activeMask
        ? { value: activeMask[key] || 0, set: (v) => updateMask(activeMask.id, m => ({ ...m, [key]: v })) }
        : { value: globals[key], set: globalSetters[key] });

    const selectedShape = activeMask && activeShape !== null ? activeMask.shapes[activeShape] : null;
    const featherValue = selectedShape ? (selectedShape.feather || 0) : drawFeather;
    const setFeather = (v) => {
        setDrawFeather(v);
        if (selectedShape) setShape(activeMask.id, activeShape, { ...selectedShape, feather: v });
    };
    const rangeMin = activeMask?.range ? activeMask.range.min : 0;
    const rangeMax = activeMask?.range ? activeMask.range.max : 100;
    // Pushing one end of the range past the other drags the other along.
    const setRange = (min, max) => updateMask(activeMask.id, m => ({ ...m, range: normalizeRange(min, max) }));

    const slider = ({ id, label, help, min, max, step, value, set, parse = (v) => parseInt(v, 10), readout, disabled = false, hold = 'tone' }) => (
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
                onPointerDown={() => setSliderHold(hold)}
                onChange={(e) => set(parse(e.target.value))}
            />
            <span className="edit-slider-value">{readout}</span>
        </div>
    );
    const signed = (v) => `${v > 0 ? '+' : ''}${v}`;

    const viewToggle = (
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
    );

    const temperatureSlider = adjustment('temperature');
    const tintSlider = adjustment('tint');
    const exposureSlider = adjustment('exposure');
    const blackSlider = adjustment('black');
    const highlightsSlider = adjustment('highlights');
    const shadowsSlider = adjustment('shadows');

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
                    {activeMask ? (
                        <>
                            Drag on the photo to draw a shape; drag the selected shape to move it, or a
                            corner to resize. <strong>Alt</strong> draws the other kind, <strong>Shift</strong> a
                            circle, <strong>Delete</strong> removes the selected shape. Scroll to zoom; middle-drag
                            or hold Space to pan.
                        </>
                    ) : (
                        <>
                            Hover a <strong>?</strong> to learn what a control does. Drag on the full photo to
                            crop, or drag the cropped photo to reframe it; scroll to zoom, and middle-drag or
                            hold Space to pan.
                        </>
                    )}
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
                        className={`edit-canvas-frame ${picking ? 'picking' : ''} ${sizes.display ? 'sized' : ''} ${viewCropped ? 'cropped-view' : ''} ${zoom > 1 ? 'zoomed' : ''} ${activeMask ? 'masking' : ''}`}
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
                        {image && !viewCropped && (activeMask ? (
                            // While a mask is being drawn the crop is only a
                            // reminder of the framing; drags go to the mask.
                            cropped && (
                                <div
                                    className="edit-crop-box passive"
                                    style={{
                                        left: `${box.x * 100}%`,
                                        top: `${box.y * 100}%`,
                                        width: `${box.w * 100}%`,
                                        height: `${box.h * 100}%`,
                                    }}
                                />
                            )
                        ) : (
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
                        ))}
                        {image && activeMask && activeMask.shapes.map((s, i) => {
                            // The outline is the shape's outer edge; the dashed
                            // core inside it is where it reaches full strength.
                            const core = clamp01((s.feather || 0) / 100);
                            const selected = i === activeShape;
                            return (
                                <div
                                    key={i}
                                    className={`edit-mask-shape ${s.kind === 'rect' ? 'rect' : 'ellipse'} ${s.subtract ? 'subtract' : ''} ${selected ? 'selected' : ''}`}
                                    data-shape-index={i}
                                    style={{
                                        left: `${((s.x - region.x) / region.w) * 100}%`,
                                        top: `${((s.y - region.y) / region.h) * 100}%`,
                                        width: `${(s.w / region.w) * 100}%`,
                                        height: `${(s.h / region.h) * 100}%`,
                                    }}
                                >
                                    {core > 0 && core < 1 && (
                                        <span
                                            className="edit-mask-core"
                                            style={{
                                                left: `${core * 50}%`,
                                                top: `${core * 50}%`,
                                                width: `${(1 - core) * 100}%`,
                                                height: `${(1 - core) * 100}%`,
                                            }}
                                        />
                                    )}
                                    {selected && ['nw', 'ne', 'sw', 'se'].map(corner => (
                                        <span key={corner} className={`edit-mask-handle ${corner}`}
                                            data-shape-handle={corner} data-shape-index={i} />
                                    ))}
                                </div>
                            );
                        })}
                        {!image && <p className="edit-preview-message">Loading preview…</p>}
                    </div>
                )}
            </div>

            <div className="edit-panel">
                <div className="edit-layers" role="group" aria-label="Layers">
                    <div className="edit-group-heading">
                        <h3 className="edit-group-title">Adjust</h3>
                        <HelpTip label="layers">{EDIT_HELP.layers}</HelpTip>
                    </div>
                    <button
                        type="button"
                        className={`edit-layer-tab ${activeMask ? '' : 'active'}`}
                        aria-pressed={!activeMask}
                        onClick={() => selectLayer(null)}
                        disabled={isBusy}
                    >
                        Whole photo
                    </button>
                    {masks.map(m => (
                        <button
                            key={m.id}
                            type="button"
                            className={`edit-layer-tab mask ${activeMaskId === m.id ? 'active' : ''} ${m.hidden ? 'off' : ''} ${maskAdjusts(m) ? 'adjusted' : ''}`}
                            aria-pressed={activeMaskId === m.id}
                            onClick={() => selectLayer(m.id)}
                            disabled={isBusy}
                            title={m.hidden ? 'This mask is switched off' : undefined}
                        >
                            <span className="edit-layer-swatch" aria-hidden="true" />
                            {m.name || 'Mask'}
                        </button>
                    ))}
                    <button
                        type="button"
                        className="edit-layer-add"
                        onClick={addMask}
                        disabled={isBusy || !image || masks.length >= MAX_MASKS}
                        title={masks.length >= MAX_MASKS ? `At most ${MAX_MASKS} masks` : 'Add a mask: a part of the photo with its own adjustments'}
                    >
                        + Add mask
                    </button>
                </div>

                <div className="edit-controls">
                    <section className="edit-column" aria-label={activeMask ? 'Colour and mask' : 'Colour and crop'}>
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
                            min: -100, max: 100, step: 1, ...temperatureSlider,
                            readout: signed(temperatureSlider.value),
                        })}
                        {slider({
                            id: 'edit-tint', label: 'Tint', help: EDIT_HELP.tint,
                            min: -100, max: 100, step: 1, ...tintSlider,
                            readout: signed(tintSlider.value),
                        })}

                        {activeMask ? (
                            <>
                                <div className="edit-group-row">
                                    <div className="edit-group-heading edit-mask-heading">
                                        <input
                                            type="text"
                                            className="edit-mask-name"
                                            aria-label="Mask name"
                                            value={activeMask.name}
                                            maxLength={60}
                                            disabled={isBusy}
                                            onChange={(e) => updateMask(activeMask.id, m => ({ ...m, name: e.target.value }))}
                                        />
                                        <HelpTip label="the mask">{EDIT_HELP.mask}</HelpTip>
                                    </div>
                                    <div className="edit-group-heading">
                                        <label className="edit-aspect-lock" htmlFor="edit-mask-enabled">
                                            <input
                                                id="edit-mask-enabled"
                                                type="checkbox"
                                                checked={!activeMask.hidden}
                                                disabled={isBusy}
                                                onChange={(e) => updateMask(activeMask.id, m => ({ ...m, hidden: !e.target.checked }))}
                                            />
                                            Enabled
                                        </label>
                                        <button
                                            type="button"
                                            className="modal-button modal-button-cancel edit-small-button"
                                            onClick={() => deleteMask(activeMask.id)}
                                            disabled={isBusy}
                                        >
                                            Delete mask
                                        </button>
                                    </div>
                                </div>
                                <div className="edit-mask-row">
                                    <div className="edit-view-toggle" role="group" aria-label="Shape">
                                        <button type="button" className={maskTool === 'ellipse' ? 'active' : ''}
                                            aria-pressed={maskTool === 'ellipse'} onClick={() => setMaskTool('ellipse')}>
                                            Ellipse
                                        </button>
                                        <button type="button" className={maskTool === 'rect' ? 'active' : ''}
                                            aria-pressed={maskTool === 'rect'} onClick={() => setMaskTool('rect')}>
                                            Rectangle
                                        </button>
                                    </div>
                                    <div className="edit-view-toggle" role="group" aria-label="Draw mode">
                                        <button type="button" className={!maskSubtract ? 'active' : ''}
                                            aria-pressed={!maskSubtract} onClick={() => setMaskSubtract(false)}>
                                            Add
                                        </button>
                                        <button type="button" className={maskSubtract ? 'active' : ''}
                                            aria-pressed={maskSubtract} onClick={() => setMaskSubtract(true)}>
                                            Subtract
                                        </button>
                                    </div>
                                    <HelpTip label="drawing shapes">{EDIT_HELP.shapes}</HelpTip>
                                    {selectedShape && (
                                        <button
                                            type="button"
                                            className="modal-button modal-button-cancel edit-small-button"
                                            onClick={() => removeShape(activeMask.id, activeShape)}
                                            disabled={isBusy}
                                        >
                                            Remove shape
                                        </button>
                                    )}
                                </div>
                                <div className="edit-mask-row">
                                    <span className="edit-group-heading">
                                        <label className="edit-aspect-lock" htmlFor="edit-mask-invert">
                                            <input
                                                id="edit-mask-invert"
                                                type="checkbox"
                                                checked={Boolean(activeMask.invert)}
                                                disabled={isBusy}
                                                onChange={(e) => updateMask(activeMask.id, m => ({ ...m, invert: e.target.checked }))}
                                            />
                                            Invert
                                        </label>
                                        <HelpTip label="Invert">{EDIT_HELP.invert}</HelpTip>
                                    </span>
                                    <span className="edit-group-heading">
                                        <label className="edit-aspect-lock" htmlFor="edit-mask-overlay">
                                            <input
                                                id="edit-mask-overlay"
                                                type="checkbox"
                                                checked={showOverlay}
                                                onChange={(e) => setShowOverlay(e.target.checked)}
                                            />
                                            Show overlay
                                        </label>
                                        <HelpTip label="the overlay">{EDIT_HELP.overlay}</HelpTip>
                                    </span>
                                    {cropped && viewToggle}
                                </div>
                                {slider({
                                    id: 'edit-mask-feather', label: 'Feather', help: EDIT_HELP.feather,
                                    min: 0, max: 100, step: 1, value: featherValue, set: setFeather, hold: 'mask',
                                    readout: featherValue === 0 ? 'hard' : `${featherValue}%`,
                                })}
                                {slider({
                                    id: 'edit-mask-darkest', label: 'Darkest', help: EDIT_HELP.darkest,
                                    min: 0, max: 100, step: 1, value: rangeMin, hold: 'mask',
                                    set: (v) => setRange(v, Math.max(v, rangeMax)),
                                    readout: rangeMin === 0 ? 'black' : `${rangeMin}%`,
                                })}
                                {slider({
                                    id: 'edit-mask-brightest', label: 'Brightest', help: EDIT_HELP.brightest,
                                    min: 0, max: 100, step: 1, value: rangeMax, hold: 'mask',
                                    set: (v) => setRange(Math.min(v, rangeMin), v),
                                    readout: rangeMax === 100 ? 'white' : `${rangeMax}%`,
                                })}
                            </>
                        ) : (
                            <>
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
                                        {viewToggle}
                                    </div>
                                    <div className="edit-group-heading">
                                        <button
                                            type="button"
                                            className={`modal-button modal-button-cancel edit-picker-button ${flip ? 'armed' : ''}`}
                                            onClick={toggleFlip}
                                            disabled={isBusy || !image}
                                            aria-pressed={flip}
                                        >
                                            Flip horizontally
                                        </button>
                                        <HelpTip label="flipping" align="right">{EDIT_HELP.flip}</HelpTip>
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
                            </>
                        )}
                    </section>

                    <section className="edit-column" aria-label="Tone">
                        <div className="edit-group-row">
                            <div className="edit-group-heading">
                                <h3 className="edit-group-title">Tone</h3>
                                <HelpTip label="the tone controls">{EDIT_HELP.tone}</HelpTip>
                            </div>
                            {activeMask && (
                                <span className="edit-layer-note">added to the whole photo inside {activeMask.name || 'this mask'}</span>
                            )}
                        </div>
                        {slider({
                            id: 'edit-exposure', label: 'Exposure', help: EDIT_HELP.exposure,
                            min: -EXPOSURE_RANGE, max: EXPOSURE_RANGE, step: 0.05, ...exposureSlider,
                            parse: parseFloat, readout: `${exposureSlider.value > 0 ? '+' : ''}${exposureSlider.value.toFixed(2)} EV`,
                        })}
                        {slider({
                            id: 'edit-black', label: 'Black level', help: EDIT_HELP.black,
                            min: -100, max: 100, step: 1, ...blackSlider,
                            readout: signed(blackSlider.value),
                        })}
                        {slider({
                            id: 'edit-highlights', label: 'Highlights', help: EDIT_HELP.highlights,
                            min: -100, max: 100, step: 1, ...highlightsSlider,
                            readout: signed(highlightsSlider.value),
                        })}
                        {slider({
                            // A mask can take the whole photo's shadow lift
                            // back off as well as add to it.
                            id: 'edit-shadows', label: 'Shadows', help: EDIT_HELP.shadows,
                            min: activeMask ? -100 : 0, max: 100, step: 1, ...shadowsSlider,
                            readout: shadowsSlider.value === 0 ? 'off' : signed(shadowsSlider.value),
                        })}
                        {activeMask ? (
                            <p className="modal-hint edit-hint">
                                Sky and Horizon belong to the whole photo; inside a mask they apply as they
                                do everywhere else.
                            </p>
                        ) : (
                            <>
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
                            </>
                        )}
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
                            setFlip(false);
                            setCrop(clearedCrop());
                            setTemperature(0);
                            setTint(0);
                            setExposure(0);
                            setBlack(0);
                            setHighlights(0);
                            setShadows(0);
                            setSky(0);
                            setHorizon(DEFAULT_HORIZON_PERCENT);
                            setMasks([]);
                            selectLayer(null);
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
