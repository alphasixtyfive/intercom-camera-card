const CACHE_LIFETIME_MS = 2 * 60 * 1000;
const MAX_CACHED_FRAMES = 4;
const cachedFrames = new Map();

export class VideoPoster {
    constructor(card) {
        this.card = card;
        this.captureId = 0;
        this.capturePending = false;
        this.objectUrl = null;
    }

    showCached(key) {
        if (this.objectUrl || this.capturePending) return;

        const frame = cachedFrames.get(key);
        if (!frame) return;
        if (Date.now() - frame.capturedAt > CACHE_LIFETIME_MS) {
            cachedFrames.delete(key);
            return;
        }
        this.set(frame.blob);
    }

    remember(key) {
        const { video } = this.card;
        if (!hasVideoFrame(video)) return;

        const capturedAt = Date.now();
        encodeFrame(video, 640, 360, 0.6, (blob) => {
            if (!blob || (cachedFrames.get(key)?.capturedAt ?? 0) > capturedAt) return;
            cachedFrames.delete(key);
            cachedFrames.set(key, { blob, capturedAt });
            if (cachedFrames.size > MAX_CACHED_FRAMES) {
                cachedFrames.delete(cachedFrames.keys().next().value);
            }
        });
    }

    capture() {
        const { video } = this.card;
        if (!hasVideoFrame(video)) return;

        const captureId = ++this.captureId;
        this.capturePending = true;
        encodeFrame(video, 1280, 720, 0.82, (blob) => {
            if (captureId !== this.captureId) return;
            this.capturePending = false;
            if (blob && this.card.isConnected) this.set(blob);
        });
    }

    set(blob) {
        if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = URL.createObjectURL(blob);
        this.card.video.poster = this.objectUrl;
    }

    clear() {
        this.captureId++;
        this.capturePending = false;
        if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = null;
        this.card.video?.removeAttribute('poster');
    }
}

function hasVideoFrame(video) {
    return video?.videoWidth && video.videoHeight;
}

function encodeFrame(video, maxWidth, maxHeight, quality, onBlob) {
    try {
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, maxWidth / video.videoWidth, maxHeight / video.videoHeight);
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(onBlob, 'image/jpeg', quality);
    } catch (err) {
        console.debug(err);
        onBlob(null);
    }
}
