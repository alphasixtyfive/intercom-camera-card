import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import { normalizeConfig, getConfigForm } from '../src/config.js';

const window = new Window({ url: 'http://localhost/' });
for (const key of [
    'document',
    'HTMLElement',
    'customElements',
    'navigator',
    'localStorage',
    'WebSocket',
    'CustomEvent',
    'ResizeObserver',
    'IntersectionObserver',
]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.window = window;
const playerFixture =
    process.env.INTERCOM_VIDEO_RTC_PATH ??
    fileURLToPath(new URL('./fixtures/video-rtc.js', import.meta.url));

async function loadCard({ legacy = false } = {}) {
    const bundle = await build({
        entryPoints: ['src/card.js'],
        bundle: true,
        write: false,
        format: 'esm',
        plugins: [
            {
                name: 'test-player',
                setup(builder) {
                    builder.onResolve({ filter: /^\/webrtc\// }, ({ path }) => {
                        const playerPath = legacy
                            ? '/webrtc/video-rtc.js'
                            : '/webrtc/webrtc-camera.js';
                        return path === playerPath
                            ? { path: playerFixture }
                            : { path, namespace: 'other-player' };
                    });
                    builder.onLoad({ filter: /.*/, namespace: 'other-player' }, () => ({
                        contents: legacy
                            ? 'export const VideoRTC = undefined;'
                            : 'throw new Error("The old player endpoint is unavailable");',
                    }));
                },
            },
        ],
    });
    const source = Buffer.from(bundle.outputFiles[0].text).toString('base64');
    return import(`data:text/javascript;base64,${source}`);
}

const { IntercomCameraCard } = await loadCard();

test('the bundled player loads without the old endpoint and legacy releases still work', async () => {
    assert.equal(customElements.get('intercom-camera-card'), IntercomCameraCard);
    const legacyModule = await loadCard({ legacy: true });
    assert.equal(typeof legacyModule.IntercomCameraCard.prototype.connectedCallback, 'function');
});

const states = {
    'light.porch': { state: 'off' },
    'cover.gate': { state: 'closed' },
    'media_player.door': { state: 'idle' },
};
const hass = {
    states,
    hassUrl: (path) => `https://ha.example${path}`,
    callWS: () => new Promise(() => {}),
};
const config = {
    stream: 'door',
    alternate_stream: 'door_sub',
    player: 'media_player.door',
    buttons: ['light.porch', 'cover.gate', { tts: 'Please wait', title: 'Wait' }],
};
function card(settings = config) {
    const element = document.createElement('intercom-camera-card');
    element.setConfig(settings);
    element.hass = hass;
    document.body.append(element);
    return element;
}
afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
});

test('configuration errors are reported at the boundary without mutating YAML', () => {
    assert.throws(() => normalizeConfig({}), /Set a camera/);
    assert.throws(() => normalizeConfig({ stream: 4 }), /stream must/);
    assert.throws(() => normalizeConfig({ stream: 'door', buttons: [null] }), /buttons\[0\]/);
    assert.throws(
        () => normalizeConfig({ stream: 'door', buttons: [{ states: { on: null } }] }),
        /states/,
    );
    assert.throws(() => normalizeConfig({ entity: 'light.porch' }), /camera entity/);
    assert.throws(
        () => normalizeConfig({ stream: 'door', poster_entity: 'light.porch' }),
        /poster_entity must be a camera entity/,
    );
    assert.throws(
        () => normalizeConfig({ stream: 'door', buttons: [{ title: {} }] }),
        /buttons\[0\].title must be a string/,
    );
    const source = { url: 'rtsp://example', pan: false, buttons: [{ entity: 'light.porch' }] };
    const result = normalizeConfig(source);
    result.buttons[0].title = 'Changed';
    assert.equal(source.buttons[0].title, undefined);
    assert.equal(result.mobile_pan, false);
});

test('native editor protects advanced settings and supplies a valid stub', () => {
    assert.throws(() => getConfigForm().assertConfig({ talk: { title: 'Answer' } }), /YAML/);
    const Card = customElements.get('intercom-camera-card');
    const pickerHass = { states: { 'camera.door': {}, 'camera.gate': {} } };
    assert.equal(normalizeConfig(Card.getStubConfig(pickerHass)).entity, 'camera.door');
    assert.equal(
        Card.getStubConfig(pickerHass, ['light.porch', 'camera.gate'], ['camera.door']).entity,
        'camera.gate',
    );
    assert.equal(
        Card.getStubConfig(pickerHass, ['light.porch'], ['camera.door']).entity,
        'camera.door',
    );
    assert.doesNotThrow(() => normalizeConfig(Card.getStubConfig(pickerHass, [], [])));
    assert.equal(Card.getConfigForm().schema[0].selector.entity.domain, 'camera');
});

test('new pan preferences are centered; zero and alternate preferences survive', () => {
    const element = card();
    assert.equal(element.pan.videoPanX, 50);
    element.pan.videoPanX = 0;
    element.pan.saveVideoPanX();
    assert.equal(element.pan.loadVideoPanX(), 0);
    element.streamVariant = 'alternate';
    assert.equal(element.pan.loadVideoPanX(), 50);
});

test('pointer moves do not read layout', () => {
    const element = card();
    element.pan.panGesture = {
        pointerId: 1,
        startX: 0,
        startY: 0,
        startPanX: 50,
        overflow: 200,
        active: true,
    };
    element.pan.videoHorizontalOverflow = () => {
        throw new Error('Unexpected layout read');
    };
    element.pan.onPanPointerMove({
        pointerId: 1,
        clientX: 50,
        clientY: 0,
        preventDefault() {},
        stopPropagation() {},
    });
    assert.equal(element.pan.videoPanX, 25);
});

test('unrelated HA updates cause no button writes; relevant changes update once', () => {
    const element = card();
    let renders = 0;
    const apply = element.buttons.applyStateToButton.bind(element.buttons);
    element.buttons.applyStateToButton = (...args) => {
        renders++;
        apply(...args);
    };
    for (let index = 0; index < 1000; index++)
        element.hass = { ...hass, states: { ...states, 'sensor.clock': { state: String(index) } } };
    assert.equal(renders, 0);
    element.hass = { ...hass, states: { ...states, 'light.porch': { state: 'on' } } };
    assert.equal(renders, 1);
    assert.equal(element.$('[data-button-id="left-0"]').title, 'Porch on');
});

test('state overrides preserve cover actions and transit lockout', () => {
    const element = card({
        ...config,
        buttons: [{ entity: 'cover.gate', states: { closed: { title: 'Open driveway' } } }],
    });
    const button = element.buttons.leftButtons[0];
    assert.equal(button.states.closed.tap_action.perform_action, 'cover.open_cover');
    assert.equal(button.states.opening.disabled, true);
});

test('native action events preserve confirmation and targets', () => {
    const action = {
        action: 'perform-action',
        perform_action: 'lock.unlock',
        target: { entity_id: 'lock.door' },
        confirmation: { text: 'Unlock?' },
    };
    const element = card({ stream: 'door', buttons: [{ title: 'Unlock', tap_action: action }] });
    let detail;
    element.addEventListener('hass-action', (event) => {
        detail = event.detail;
    });
    element.$('[data-button-id]').click();
    assert.deepEqual(detail.config.tap_action, action);
    assert.equal(detail.action, 'tap');
    assert.equal(element.buttons.cooldowns.size, 1);
    element.remove();
    assert.equal(element.buttons.cooldowns.size, 0);
});

test('a cooldown refreshes only its shortcut and uses the latest entity state', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const element = card({ ...config, buttons: ['light.porch', 'cover.gate'] });
    const gate = element.$('[data-button-id="left-1"]');
    gate.click();
    assert.equal(gate.disabled, true);

    element.hass = {
        ...hass,
        states: { ...states, 'cover.gate': { state: 'opening' } },
    };
    const renders = t.mock.method(element.buttons, 'applyStateToButton');
    t.mock.timers.tick(700);
    assert.equal(renders.mock.callCount(), 1);
    assert.equal(renders.mock.calls[0].arguments[0], gate);
    assert.equal(gate.title, 'Gate opening');
    assert.equal(gate.disabled, true);
    element.hass = hass;
    assert.equal(gate.disabled, false);
});

test('keyboard activation enables audio and buttons keep clear action labels', () => {
    const element = card();
    let audioEnables = 0;
    element.enableAudio = () => audioEnables++;
    const talk = element.$('.talk');
    element.video.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    assert.equal(audioEnables, 1);
    talk.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.equal(audioEnables, 1);
    assert.equal(element.video.tabIndex, 0);
    assert.equal(talk.getAttribute('aria-label'), 'Talk');
    assert.equal(talk.hasAttribute('aria-pressed'), false);
    assert.equal(element.$('.stream-toggle').hasAttribute('aria-pressed'), false);
});

test('icon-only controls retain their action names as entity state changes', () => {
    const element = card();
    assert.equal(element.$('.identity'), null);
    assert.equal(element.$('.stream-label').textContent, 'Main');
    assert.equal(element.$('.talk').getAttribute('aria-label'), 'Talk');
    assert.equal(element.$('.talk').children.length, 1);
    const gate = element.$('[data-button-id="left-1"]');
    assert.equal(gate.children.length, 1);
    assert.equal(gate.getAttribute('aria-label'), 'Open Gate');
    element.hass = { ...hass, states: { ...states, 'cover.gate': { state: 'open' } } };
    assert.equal(gate.getAttribute('aria-label'), 'Close Gate');
    assert.equal(gate.title, 'Close Gate');
    element.setTalking(true);
    assert.equal(element.$('.talk').getAttribute('aria-label'), 'Hang up');
});

test('an icon-only custom action without a title has a useful accessible name', () => {
    const element = card({
        stream: 'door',
        buttons: [{ tap_action: { action: 'perform-action', perform_action: 'script.turn_on' } }],
    });
    assert.equal(element.$('[data-button-id]').getAttribute('aria-label'), 'Run action');
});

test('only the video surface activates camera audio', () => {
    const element = card();
    let audioEnables = 0;
    element.enableAudio = () => audioEnables++;
    element.$('.talk').dispatchEvent(new window.Event('pointerup', { bubbles: true }));
    assert.equal(audioEnables, 0);
    element.pan.panGesture = { active: true };
    element.video.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
    assert.equal(audioEnables, 0);
    element.pan.panGesture = null;
    element.video.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
    assert.equal(audioEnables, 1);
});

test('audio buttons require an explicit player', () => {
    const element = card({
        stream: 'door',
        buttons: [{ title: 'Warning', sound: 'warning.wav' }],
    });
    const warning = element.$('[data-button-id="left-0"]');
    assert.equal(warning.disabled, true);
    assert.equal(warning.title, 'Audio target unavailable');
});

test('talk disables audio and unavailable entities stay disabled', () => {
    const element = card();
    element.setTalking(true);
    assert.equal(element.$('[data-button-id="left-2"]').disabled, true);
    element.hass = { ...hass, states: { ...states, 'light.porch': { state: 'unavailable' } } };
    assert.equal(element.$('[data-button-id="left-0"]').disabled, true);
});

test('presentation edits keep the connection; source edits replace it', () => {
    const element = card();
    const generation = element.connectionGeneration;
    element.setConfig({ ...config, primary_label: 'HD' });
    assert.equal(element.connectionGeneration, generation);
    element.setConfig({ ...config, stream: 'other' });
    assert.ok(element.connectionGeneration > generation);
});

test('signed connection requests coalesce and stale replies cannot connect', async () => {
    let resolve,
        requests = 0;
    const element = document.createElement('intercom-camera-card');
    element.setConfig(config);
    element.hass = {
        ...hass,
        callWS: () => {
            requests++;
            return new Promise((done) => {
                resolve = done;
            });
        },
    };
    assert.equal(requests, 1, 'path signing starts before the card mounts');
    document.body.append(element);
    element.onconnect();
    element.onconnect();
    assert.equal(requests, 1);
    element.remove();
    resolve({ path: '/api/webrtc/ws?authSig=test' });
    await Promise.resolve();
    assert.equal(element.ws, null);
    assert.equal(element.signing, false);
});

test('signatures are shared for the same source and connection until they expire', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let requests = 0;
    function detachedCard(connection, stream = config.stream) {
        const element = document.createElement('intercom-camera-card');
        element.setConfig({ ...config, stream });
        element.hass = {
            ...hass,
            connection,
            callWS: async () => ({ path: `/api/webrtc/ws?authSig=${++requests}` }),
        };
        return element;
    }
    const connection = {};
    const element = detachedCard(connection);
    const other = detachedCard(connection);
    const first = await element.getSignedPath();
    assert.equal(await other.getSignedPath(), first);
    assert.equal(requests, 1);
    assert.notEqual(await detachedCard({}).getSignedPath(), first);
    assert.equal(requests, 2);
    assert.notEqual(await detachedCard(connection, 'other-camera').getSignedPath(), first);
    assert.equal(await element.getSignedPath(), first);
    assert.equal(requests, 3);
    now += 20_000;
    assert.notEqual(await element.getSignedPath(), first);
    assert.equal(requests, 4);
});

test('switching HA connections discards the previous session’s pending signature', async () => {
    let signPrevious;
    const element = document.createElement('intercom-camera-card');
    const sockets = [];
    element.openSocket = () => sockets.push(new URL(element.wsURL).searchParams.get('authSig'));
    element.setConfig(config);
    element.hass = {
        ...hass,
        connection: {},
        callWS: () => new Promise((resolve) => (signPrevious = resolve)),
    };
    document.body.append(element);
    element.hass = {
        ...hass,
        connection: {},
        callWS: async () => ({ path: '/api/webrtc/ws?authSig=current' }),
    };

    signPrevious({ path: '/api/webrtc/ws?authSig=previous' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sockets, ['current']);
});

test('the visible video gets the stream directly and keeps loading until playback', () => {
    const element = card();
    const stream = new window.MediaStream();
    let socketClosed = false;
    element.ws = { close: () => (socketClosed = true) };
    element.pc = { getSenders: () => [], getReceivers: () => [], close() {} };
    const timeout = element.connectionTimeout;
    assert.ok(timeout);
    assert.equal(element.$('.status').classList.contains('centered'), true);

    element.startPlayback(stream, false);
    assert.equal(element.video.srcObject, stream);
    assert.equal(socketClosed, false);
    assert.equal(element.connectionTimeout, timeout);
    assert.equal(element.$('.status').textContent, 'Connecting video');

    element.video.dispatchEvent(new window.Event('playing'));
    assert.equal(element.pcState, WebSocket.OPEN);
    assert.equal(socketClosed, true);
    assert.equal(element.connectionTimeout, 0);
    assert.equal(element.$('.status').textContent, '');
    assert.equal(element.$('.status').classList.contains('centered'), false);
});

test('a Home Assistant still image covers a cold connection without reconnecting', () => {
    const element = card({ ...config, poster_entity: 'camera.door' });
    const image = element.$('.fallback-image');
    const generation = element.connectionGeneration;
    const requestedPictures = [];
    const cameraPicture = '/api/camera_proxy/camera.door?token=test';
    assert.equal(element.video.classList.contains('loading'), true);
    assert.equal(element.video.hasAttribute('poster'), false);
    assert.equal(image.hidden, true);

    const posterHass = {
        ...hass,
        hassUrl: (picture) => {
            requestedPictures.push(picture);
            return 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
        },
        states: {
            ...states,
            'camera.door': {
                state: 'idle',
                attributes: { entity_picture: cameraPicture },
            },
        },
    };
    element.hass = posterHass;
    assert.deepEqual(requestedPictures, [cameraPicture]);
    assert.ok(image.getAttribute('src').startsWith('data:image/gif;base64,'));
    image.dispatchEvent(new window.Event('load'));
    assert.equal(image.hidden, false);
    assert.equal(element.connectionGeneration, generation);

    const updateCamera = (state, entity_picture) => {
        element.hass = {
            ...posterHass,
            states: { ...states, 'camera.door': { state, attributes: { entity_picture } } },
        };
    };
    updateCamera('streaming', cameraPicture);
    assert.deepEqual(requestedPictures, [cameraPicture]);
    const rotatedPicture = '/api/camera_proxy/camera.door?token=rotated';
    updateCamera('idle', rotatedPicture);
    assert.deepEqual(requestedPictures, [cameraPicture, rotatedPicture]);

    image.dispatchEvent(new window.Event('error'));
    assert.equal(image.hidden, true);

    element.hass = hass;
    assert.equal(image.getAttribute('src'), null);
});

test('the complete stream query is signed before the socket opens', async () => {
    const element = document.createElement('intercom-camera-card');
    const sources = [];
    const socketUrls = [];
    element.openSocket = () => socketUrls.push(element.wsURL);
    element.setConfig({
        entity: 'camera.door',
        alternate_stream: 'door sub',
        server: 'http://go2rtc:1984',
    });
    element.hass = {
        ...hass,
        callWS: async ({ path }) => {
            sources.push(path);
            return { path: `${path}&authSig=issued-for-this-path` };
        },
    };
    document.body.append(element);
    await new Promise(setImmediate);
    element.toggleStreamVariant();
    await new Promise(setImmediate);

    assert.deepEqual(sources, [
        '/api/webrtc/ws?entity=camera.door&server=http%3A%2F%2Fgo2rtc%3A1984',
        '/api/webrtc/ws?url=door+sub&server=http%3A%2F%2Fgo2rtc%3A1984',
    ]);
    assert.deepEqual(
        socketUrls,
        sources.map((path) => `wss://ha.example${path}&authSig=issued-for-this-path`),
    );
});

test('a signing error ends Talk before retrying', async (t) => {
    t.mock.method(console, 'warn', () => {});
    let reject;
    const element = document.createElement('intercom-camera-card');
    element.setConfig(config);
    element.hass = {
        ...hass,
        callWS: () => new Promise((_, fail) => (reject = fail)),
    };
    document.body.append(element);
    element.setTalking(true);
    reject(new Error('Signing unavailable'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(element.talking, false);
    assert.equal(element.$('.status').textContent, 'Connection error');
    assert.ok(element.reconnectTID);
});

test('visibility stops streaming and invalidates pending work', () => {
    const element = card();
    element.elementInView = false;
    element.syncVisibility();
    assert.equal(element.shouldStream(), false);
    assert.equal(element.signing, false);
});

test('late microphone permission stops its tracks after navigation', async () => {
    let resolve,
        stopped = 0;
    Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
            getUserMedia: () =>
                new Promise((done) => {
                    resolve = done;
                }),
        },
    });
    const element = card();
    element.setTalking(true);
    const pc = { getSenders: () => [], getReceivers: () => [], close() {} };
    element.pc = pc;
    const offer = element.createOffer(pc);
    element.remove();
    const track = {
        stop() {
            stopped++;
        },
    };
    resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
    assert.equal(await offer, null);
    assert.equal(stopped, 1);
    assert.deepEqual(element.localMicrophoneTracks, []);
});

test('disconnect releases shared sender, receiver and microphone tracks once', () => {
    const element = card();
    let stopped = 0,
        closed = 0;
    const track = () => ({
        stop() {
            stopped++;
        },
    });
    const microphone = track();
    const receiver = track();
    element.pc = {
        getSenders: () => [{ track: track() }, { track: microphone }],
        getReceivers: () => [{ track: receiver }],
        close() {
            closed++;
        },
    };
    element.localMicrophoneTracks = [microphone];
    const stream = new window.MediaStream();
    stream.getTracks = () => [receiver];
    element.video.srcObject = stream;
    element.remove();
    assert.equal(stopped, 3);
    assert.equal(closed, 1);
    assert.equal(element.pc, null);
});

test('labels are text rather than executable markup', () => {
    const element = card({
        stream: 'door',
        buttons: [{ title: '<img src=x onerror=alert(1)>', tap_action: { action: 'none' } }],
    });
    assert.equal(element.shadowRoot.querySelector('img[src="x"]'), null);
    assert.equal(element.$('[data-button-id]').title, '<img src=x onerror=alert(1)>');
});

test('offer failures close the peer and schedule a controlled retry', async (t) => {
    const warning = t.mock.method(console, 'warn', () => {});
    const Original = globalThis.RTCPeerConnection;
    class FailedPeer extends EventTarget {
        addTransceiver() {}
        createOffer() {
            return Promise.reject(new Error('Simulated negotiation failure'));
        }
        getSenders() {
            return [];
        }
        getReceivers() {
            return [];
        }
        close() {
            this.closed = true;
        }
    }
    globalThis.RTCPeerConnection = FailedPeer;
    try {
        const element = card();
        element.onmessage = {};
        element.onwebrtc();
        const peer = element.pc;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(peer.closed, true);
        assert.equal(element.pc, null);
        assert.ok(element.reconnectTID);
        assert.equal(warning.mock.callCount(), 1);
    } finally {
        globalThis.RTCPeerConnection = Original;
    }
});

test('a late SDP offer cannot touch a replaced connection', async () => {
    const element = card();
    let resolve,
        descriptions = 0;
    const peer = {
        addTransceiver() {},
        getSenders: () => [],
        getReceivers: () => [],
        close() {},
        createOffer: () =>
            new Promise((done) => {
                resolve = done;
            }),
        setLocalDescription() {
            descriptions++;
        },
    };
    element.pc = peer;
    const offer = element.createOffer(peer);
    element.disconnectImmediately();
    resolve({ sdp: 'stale' });
    assert.equal(await offer, null);
    assert.equal(descriptions, 0);
});

test('socket events from a retired connection cannot close the new one', () => {
    const Original = globalThis.WebSocket;
    class Socket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSED = 3;
        close() {}
    }
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
    try {
        const element = card();
        element.openSocket(element.connectionGeneration);
        const retired = element.ws;
        element.disconnectImmediately();
        element.openSocket(element.connectionGeneration);
        const current = element.ws;
        retired.dispatchEvent(new Event('close'));
        assert.equal(element.ws, current);
    } finally {
        Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Original });
    }
});

test('poster encoding is bounded and discarded after navigation', (t) => {
    const element = card();
    Object.defineProperty(element.video, 'videoWidth', { value: 3840 });
    Object.defineProperty(element.video, 'videoHeight', { value: 2160 });
    let encoded,
        allocations = 0;
    const canvas = {
        getContext: () => ({ drawImage() {} }),
        toBlob(callback) {
            encoded = callback;
        },
    };
    const create = document.createElement.bind(document);
    t.mock.method(document, 'createElement', (tag) => (tag === 'canvas' ? canvas : create(tag)));
    t.mock.method(URL, 'createObjectURL', () => {
        allocations++;
        return 'blob:poster';
    });
    element.poster.capture();
    assert.equal(canvas.width, 1280);
    assert.equal(canvas.height, 720);
    element.remove();
    encoded(new Blob(['poster']));
    assert.equal(allocations, 0);
});

test('a recent frame appears blurred while reopening the same camera', (t) => {
    const element = card({ stream: 'cached-door-test' });
    Object.defineProperty(element.video, 'videoWidth', { value: 1920 });
    Object.defineProperty(element.video, 'videoHeight', { value: 1080 });
    element.hasPlayedFrame = true;
    let encoded;
    const canvas = {
        getContext: () => ({ drawImage() {} }),
        toBlob(callback) {
            encoded = callback;
        },
    };
    const create = document.createElement.bind(document);
    t.mock.method(document, 'createElement', (tag) => (tag === 'canvas' ? canvas : create(tag)));
    t.mock.method(URL, 'createObjectURL', () => 'blob:cached-door-test');
    let revoked = 0;
    t.mock.method(URL, 'revokeObjectURL', () => revoked++);
    element.remove();
    assert.equal(canvas.width, 640);
    assert.equal(canvas.height, 360);
    encoded(new Blob(['frame']));

    const reopened = card({ stream: 'cached-door-test' });
    assert.equal(reopened.video.poster, 'blob:cached-door-test');
    assert.equal(reopened.video.classList.contains('loading'), true);
    reopened.disconnectImmediately();
    assert.equal(revoked, 1);
});

test('a brief peer disconnect keeps the current connection', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const Original = globalThis.RTCPeerConnection;
    class Peer extends EventTarget {
        connectionState = 'connected';
        addTransceiver() {}
        createOffer() {
            return new Promise(() => {});
        }
        getSenders() {
            return [];
        }
        getReceivers() {
            return [];
        }
        close() {}
    }
    globalThis.RTCPeerConnection = Peer;
    try {
        const element = card();
        element.onmessage = {};
        element.onwebrtc();
        const peer = element.pc;
        element.pcState = WebSocket.OPEN;
        peer.connectionState = 'disconnected';
        peer.dispatchEvent(new Event('connectionstatechange'));
        assert.ok(element.peerDisconnectTimeout);
        peer.connectionState = 'connected';
        peer.dispatchEvent(new Event('connectionstatechange'));
        t.mock.timers.tick(1600);
        assert.equal(element.pc, peer);
        assert.equal(element.peerDisconnectTimeout, 0);
    } finally {
        globalThis.RTCPeerConnection = Original;
    }
});

test('automatic retries start quickly and back off', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const element = card();
    element.disconnectImmediately();
    let attempts = 0;
    element.onconnect = () => attempts++;
    element.scheduleReconnect();
    t.mock.timers.tick(999);
    assert.equal(attempts, 0);
    t.mock.timers.tick(1);
    assert.equal(attempts, 1);
    element.scheduleReconnect();
    t.mock.timers.tick(1999);
    assert.equal(attempts, 1);
    t.mock.timers.tick(1);
    assert.equal(attempts, 2);
});

test('disabling talk through configuration releases the active microphone', () => {
    const element = card();
    let stopped = 0;
    element.setTalking(true);
    element.localMicrophoneTracks = [
        {
            stop() {
                stopped++;
            },
        },
    ];
    element.setConfig({ ...config, talk: false });
    assert.equal(stopped, 1);
    assert.equal(element.talking, false);
    assert.equal(element.$('.talk').hidden, true);
});

test('observer uses the visibility ratio, not just intersection', () => {
    const Original = globalThis.IntersectionObserver;
    let report;
    class Observer {
        constructor(callback) {
            report = callback;
        }
        observe() {}
        disconnect() {}
    }
    Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        value: Observer,
    });
    try {
        const element = card();
        report([{ isIntersecting: true, intersectionRatio: 0.74 }]);
        assert.equal(element.shouldStream(), false);
        report([{ isIntersecting: true, intersectionRatio: 0.75 }]);
        assert.equal(element.shouldStream(), true);
    } finally {
        Object.defineProperty(globalThis, 'IntersectionObserver', {
            configurable: true,
            value: Original,
        });
    }
});

test('hang-up remains available while microphone permission is pending', async () => {
    const element = card();
    element.setTalking(true);
    element.setTalkBusy(true);
    assert.equal(element.$('.talk').disabled, false);
    await element.toggleTalk();
    assert.equal(element.talking, false);
    assert.equal(element.media, 'video,audio');
    element.remove();
    assert.equal(element.connectionTimeout, 0);
});

test('state-specific audio follows its own speaker availability and talk lockout', () => {
    const element = card({
        stream: 'door',
        buttons: [
            {
                entity: 'light.porch',
                states: {
                    off: {
                        tap_action: {
                            perform_action: 'tts.speak',
                            target: { entity_id: 'tts.example' },
                            data: {
                                media_player_entity_id: 'media_player.other',
                                message: 'Please wait',
                            },
                        },
                    },
                },
            },
        ],
    });
    const button = element.$('[data-button-id]');
    assert.equal(button.disabled, true);
    element.hass = { ...hass, states: { ...states, 'media_player.other': { state: 'idle' } } };
    assert.equal(button.disabled, false);
    assert.equal(element.buttons.leftButtons[0].states.off.tap_action.action, 'perform-action');
    assert.deepEqual(element.buttons.audioPlayers(), ['media_player.other']);
    element.setTalking(true);
    assert.equal(button.disabled, true);
});

test('invalid state presentation fails early and base hidden/disabled flags apply', () => {
    assert.throws(
        () =>
            normalizeConfig({
                stream: 'door',
                buttons: [{ states: { on: { disabled: 'false' } } }],
            }),
        /states.on.disabled/,
    );
    assert.throws(
        () =>
            normalizeConfig({ stream: 'door', buttons: [{ states: { on: { tap_action: [] } } }] }),
        /states.on.tap_action/,
    );
    const element = card({
        stream: 'door',
        buttons: [{ entity: 'light.porch', hidden: true, disabled: true }],
    });
    assert.equal(element.$('[data-button-id]').hidden, true);
    assert.equal(element.$('[data-button-id]').disabled, true);
});

test('retired controls cannot dispatch actions after configuration changes', () => {
    const element = card();
    const oldButton = element.$('[data-button-id]');
    let actions = 0;
    element.addEventListener('hass-action', () => actions++);
    element.setConfig({ ...config, buttons: [] });
    oldButton.click();
    assert.equal(actions, 0);
    assert.equal(element.buttons.elements.size, 0);
});

test('unrelated updates do not search the DOM or clear a missing poster', (t) => {
    const element = card();
    const image = element.$('.fallback-image');
    const queryOne = t.mock.method(element.shadowRoot, 'querySelector');
    const queryAll = t.mock.method(element.shadowRoot, 'querySelectorAll');
    const removeAttribute = t.mock.method(image, 'removeAttribute');
    element.hass = { ...hass, states: { ...states, 'sensor.other': { state: '1' } } };
    assert.equal(queryOne.mock.callCount(), 0);
    assert.equal(queryAll.mock.callCount(), 0);
    assert.equal(removeAttribute.mock.callCount(), 0);
});

test('ICE waits for the remote description before applying candidates', async () => {
    const Original = globalThis.RTCPeerConnection;
    let finishDescription;
    const received = [];
    class Peer extends EventTarget {
        addTransceiver() {}
        createOffer() {
            return Promise.resolve({ sdp: 'offer' });
        }
        setLocalDescription() {
            return Promise.resolve();
        }
        setRemoteDescription() {
            return new Promise((resolve) => {
                finishDescription = resolve;
            });
        }
        addIceCandidate(candidate) {
            received.push(candidate.candidate);
            return Promise.resolve();
        }
        getSenders() {
            return [];
        }
        getReceivers() {
            return [];
        }
        close() {}
    }
    globalThis.RTCPeerConnection = Peer;
    try {
        const element = card();
        element.onmessage = {};
        element.onwebrtc();
        element.onmessage.webrtc({ type: 'webrtc/candidate', value: 'first' });
        element.onmessage.webrtc({ type: 'webrtc/answer', value: 'answer' });
        element.onmessage.webrtc({ type: 'webrtc/candidate', value: 'second' });
        assert.deepEqual(received, []);
        finishDescription();
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(received, ['first', 'second']);
        element.onmessage.webrtc({ type: 'webrtc/candidate', value: 'third' });
        assert.deepEqual(received, ['first', 'second', 'third']);
    } finally {
        globalThis.RTCPeerConnection = Original;
    }
});

test('signaling ignores a socket that is already closing', () => {
    const element = card();
    element.ws = {
        readyState: WebSocket.CLOSING,
        send() {
            throw new Error('Closed socket');
        },
        close() {},
    };
    assert.doesNotThrow(() => element.send({ type: 'webrtc/candidate', value: '' }));
});

test('blocked preference storage falls back without breaking configuration', (t) => {
    t.mock.method(localStorage, 'getItem', () => {
        throw new Error('Storage blocked');
    });
    t.mock.method(console, 'debug', () => {});
    const element = card();
    assert.equal(element.streamVariant, 'primary');
    assert.equal(element.pan.videoPanX, 50);
});

test('state dictionaries do not treat prototype names as overrides', () => {
    const element = card({ stream: 'door', buttons: [{ entity: 'sensor.mode' }] });
    element.hass = { ...hass, states: { 'sensor.mode': { state: 'constructor' } } };
    assert.deepEqual(
        element.buttons.stateConfigForButton(element.buttons.leftButtons[0], 'constructor'),
        {},
    );
});

test('connection timeout stops talk and releases tracks before retrying', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'warn', () => {});
    const element = card();
    let stopped = 0;
    element.setTalking(true);
    element.localMicrophoneTracks = [
        {
            stop() {
                stopped++;
            },
        },
    ];
    t.mock.timers.tick(30000);
    assert.equal(element.talking, false);
    assert.equal(stopped, 1);
    assert.equal(element.connectionTimeout, 0);
    assert.ok(element.reconnectTID);
    element.remove();
});

test('Talk starts while media_player.media_stop is still pending', () => {
    const element = card();
    element.stopAudioPlayers = () => new Promise(() => {});
    const generation = element.connectionGeneration;
    element.toggleTalk();
    assert.equal(element.talking, true);
    assert.ok(element.connectionGeneration > generation);
    assert.equal(element.media, 'video,audio,microphone');
});
