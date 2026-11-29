import { captureVideoFrame, formatClipTime, POSTER_MAX } from './videoFrame';

describe('captureVideoFrame', () => {
  const getContext = HTMLCanvasElement.prototype.getContext;
  const toDataURL = HTMLCanvasElement.prototype.toDataURL;
  let drawn;
  beforeEach(() => {
    drawn = null;
    HTMLCanvasElement.prototype.getContext = function () {
      const canvas = this;
      return { drawImage: (video, x, y, w, h) => { drawn = { w, h, canvasW: canvas.width, canvasH: canvas.height }; } };
    };
    HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,AAAA';
  });
  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = getContext;
    HTMLCanvasElement.prototype.toDataURL = toDataURL;
  });

  test('draws the paused frame as a JPEG, no bigger than the gallery needs', () => {
    const video = { readyState: 4, videoWidth: 3840, videoHeight: 2160, currentTime: 12.5 };
    const frame = captureVideoFrame(video);
    expect(frame).toEqual({ dataUrl: 'data:image/jpeg;base64,AAAA', time: 12.5, width: POSTER_MAX, height: 1800 });
    expect(drawn).toEqual({ w: POSTER_MAX, h: 1800, canvasW: POSTER_MAX, canvasH: 1800 });
  });

  test('keeps a small frame at its own size', () => {
    const frame = captureVideoFrame({ readyState: 2, videoWidth: 1280, videoHeight: 720, currentTime: 0 });
    expect(frame.width).toBe(1280);
    expect(frame.height).toBe(720);
  });

  test('gives up when there is no frame to draw yet', () => {
    expect(captureVideoFrame(null)).toBeNull();
    expect(captureVideoFrame({ readyState: 1, videoWidth: 1280, videoHeight: 720 })).toBeNull();
    expect(captureVideoFrame({ readyState: 4, videoWidth: 0, videoHeight: 0 })).toBeNull();
  });

  test('gives up when the browser will not hand the pixels over', () => {
    HTMLCanvasElement.prototype.toDataURL = () => { throw new Error('The canvas has been tainted'); };
    expect(captureVideoFrame({ readyState: 4, videoWidth: 1280, videoHeight: 720 })).toBeNull();
    // A browser that cannot encode JPEG hands back PNG, which is not what
    // the gallery is sent.
    HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AAAA';
    expect(captureVideoFrame({ readyState: 4, videoWidth: 1280, videoHeight: 720 })).toBeNull();
  });
});

test('formatClipTime reads like a player', () => {
  expect(formatClipTime(0)).toBe('0:00');
  expect(formatClipTime(3.9)).toBe('0:03');
  expect(formatClipTime(125)).toBe('2:05');
  expect(formatClipTime(3725)).toBe('1:02:05');
});
