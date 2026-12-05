// Masks: local adjustments, mirroring backend-go/masks.go so the preview
// selects the same pixels, by the same amount, as the render that is saved.
//
// A mask is a selection drawn on the photo — feathered ellipses and rectangles,
// added together or cut out of one another, optionally inverted and narrowed to
// a band of tones — with its own set of the editor's adjustments, which are
// offsets on the whole-photo ones. Shapes are measured in fractions of the
// upright photo, like a crop, and the drawn box is the shape's outer edge.
//
// Every step that decides a pixel's value is integer arithmetic or the same
// IEEE double operations in the same order as the Go, which is what lets the
// two suites assert one table of reference values between them.

export const MAX_MASKS = 8;
export const MAX_MASK_SHAPES = 16;
// How far past either end of a tone range a mask takes to fade out.
export const MASK_RANGE_SOFTNESS = 0.1;
// What a new shape is feathered by until the slider says otherwise.
export const DEFAULT_FEATHER = 50;
// The sliders a mask carries, under the same names as the whole-photo ones.
export const MASK_ADJUSTMENTS = ['temperature', 'tint', 'exposure', 'black', 'highlights', 'shadows'];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);

// smoothstep ramps from 0 at lo to 1 at hi, flat at both ends, so a gradient or
// mask built out of it has no visible seam where it starts or stops.
export const smoothstep = (lo, hi, v) => {
    if (hi <= lo) return 0;
    const t = clamp01((v - lo) / (hi - lo));
    return t * t * (3 - 2 * t);
};

// shapeWeight is how strongly a shape covers the point (u, v): 1 in its core,
// easing to 0 at the drawn edge over the feather, which is a share of the
// shape's half-size along each axis.
export const shapeWeight = (s, u, v) => {
    const rx = s.w / 2;
    const ry = s.h / 2;
    const dx = (u - (s.x + rx)) / rx;
    const dy = (v - (s.y + ry)) / ry;
    const f = clamp01((s.feather || 0) / 100);
    const edge = (d) => {
        if (f <= 0) return d <= 1 ? 1 : 0;
        return 1 - smoothstep(1 - f, 1, d);
    };
    if (s.kind === 'rect') return edge(Math.abs(dx)) * edge(Math.abs(dy));
    return edge(Math.sqrt(dx * dx + dy * dy));
};

// maskCoverage combines a mask's shapes at (u, v): adding shapes take the
// stronger of themselves and what came before, subtracting ones scale it down,
// and inverting comes last.
export const maskCoverage = (mask, u, v) => {
    let w = 0;
    for (const s of mask.shapes || []) {
        const sw = shapeWeight(s, u, v);
        if (s.subtract) {
            w *= 1 - sw;
        } else if (sw > w) {
            w = sw;
        }
    }
    return mask.invert ? 1 - w : w;
};

export const quantizeWeight = (w) => Math.round(clamp01(w) * 255);

// maskLuma is a pixel's brightness for the tone range: Rec. 709 in integers.
export const maskLuma = (r, g, b) => (54 * r + 183 * g + 19 * b + 128) >> 8;

export const mulWeights = (a, b) => Math.floor((a * b + 127) / 255);

// blendWeighted moves from a towards b by w/255, rounding to nearest.
export const blendWeighted = (a, b, w) => Math.floor((a * (255 - w) + b * w + 127) / 255);

// toneRangeWeights is a tone range as a weight per brightness level: full
// strength between min and max, easing out past either end.
export const toneRangeWeights = (range) => {
    const lut = new Uint8Array(256).fill(255);
    if (!range) return lut;
    const lo = range.min / 100;
    const hi = range.max / 100;
    for (let i = 0; i < 256; i++) {
        const l = i / 255;
        lut[i] = quantizeWeight(smoothstep(lo - MASK_RANGE_SOFTNESS, lo, l) * (1 - smoothstep(hi, hi + MASK_RANGE_SOFTNESS, l)));
    }
    return lut;
};

// normalizeRange keeps min at or below max and drops a range that takes every
// tone, which is the same as having none.
export const normalizeRange = (min, max) => {
    const lo = clamp(min, 0, 100);
    const hi = clamp(max, 0, 100);
    if (lo <= 0 && hi >= 100) return null;
    return { min: Math.min(lo, hi), max: Math.max(lo, hi) };
};

export const maskAdjusts = (mask) => MASK_ADJUSTMENTS.some(key => (mask[key] || 0) !== 0);

// maskIsActive: shown, covering something, and adjusting something.
export const maskIsActive = (mask) =>
    !mask.hidden && ((mask.shapes || []).length > 0 || Boolean(mask.invert)) && maskAdjusts(mask);

// throughMask is the whole-photo settings with a mask's offsets added, each
// held to its slider's range; the sky pull and horizon stay the whole photo's.
export const throughMask = (settings, mask) => ({
    ...settings,
    temperature: clamp((settings.temperature || 0) + (mask.temperature || 0), -100, 100),
    tint: clamp((settings.tint || 0) + (mask.tint || 0), -100, 100),
    exposure: (settings.exposure || 0) + (mask.exposure || 0),
    black: clamp((settings.black || 0) + (mask.black || 0), -100, 100),
    highlights: clamp((settings.highlights || 0) + (mask.highlights || 0), -100, 100),
    shadows: clamp((settings.shadows || 0) + (mask.shadows || 0), 0, 100),
});

// computeMaskWeights is a mask's weight at every pixel of `src`, a width x
// height picture of `region` of the upright photo, judging the tone range on
// src's own pixels. Outside the box its adding shapes span the shapes cover
// nothing, so those pixels skip the shape maths.
export const computeMaskWeights = (mask, src, width, height, region) => {
    const out = new Uint8Array(width * height);
    const tones = toneRangeWeights(mask.range);
    const outside = mask.invert ? 255 : 0;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const s of mask.shapes || []) {
        if (s.subtract) continue;
        minU = Math.min(minU, s.x);
        maxU = Math.max(maxU, s.x + s.w);
        minV = Math.min(minV, s.y);
        maxV = Math.max(maxV, s.y + s.h);
    }
    for (let y = 0; y < height; y++) {
        const v = region.y + ((y + 0.5) / height) * region.h;
        const rowInside = v >= minV && v <= maxV;
        for (let x = 0; x < width; x++) {
            const u = region.x + ((x + 0.5) / width) * region.w;
            const cov = rowInside && u >= minU && u <= maxU ? quantizeWeight(maskCoverage(mask, u, v)) : outside;
            if (cov === 0) continue;
            const i = (y * width + x) * 4;
            out[y * width + x] = mulWeights(cov, tones[maskLuma(src[i], src[i + 1], src[i + 2])]);
        }
    }
    return out;
};

let nextMaskId = 1;

// withMaskId gives a mask a key for the editor to track it by. The id never
// reaches the backend.
export const withMaskId = (mask) => ({
    ...mask,
    id: nextMaskId++,
    shapes: (mask.shapes || []).map(s => ({ ...s })),
    range: mask.range || null,
});

export const newMask = (number) => withMaskId({
    name: `Mask ${number}`,
    shapes: [],
    invert: false,
    hidden: false,
    range: null,
    temperature: 0, tint: 0, exposure: 0, black: 0, highlights: 0, shadows: 0,
});

// maskForSave is a mask as /api/edit-photo takes it.
export const maskForSave = (mask) => {
    const saved = {
        name: mask.name || '',
        shapes: (mask.shapes || []).map(({ kind, x, y, w, h, feather, subtract }) => ({
            kind, x, y, w, h, feather: feather || 0, subtract: Boolean(subtract),
        })),
        invert: Boolean(mask.invert),
        hidden: Boolean(mask.hidden),
    };
    if (mask.range) saved.range = { min: mask.range.min, max: mask.range.max };
    MASK_ADJUSTMENTS.forEach(key => { saved[key] = mask[key] || 0; });
    return saved;
};

// shapeBetween is the box a drag from anchor to point draws, never thinner
// than `min` on either side so a resize cannot collapse a shape to nothing.
export const shapeBetween = (anchor, point, min = 0) => {
    const w = Math.max(min, Math.abs(point.x - anchor.x));
    const h = Math.max(min, Math.abs(point.y - anchor.y));
    return {
        x: point.x < anchor.x ? anchor.x - w : anchor.x,
        y: point.y < anchor.y ? anchor.y - h : anchor.y,
        w,
        h,
    };
};

// moveShape slides a shape by delta, keeping its centre on the photo so it can
// hang off an edge but never be lost past it.
export const moveShape = (shape, delta) => ({
    ...shape,
    x: clamp(shape.x + delta.x, -shape.w / 2, 1 - shape.w / 2),
    y: clamp(shape.y + delta.y, -shape.h / 2, 1 - shape.h / 2),
});
