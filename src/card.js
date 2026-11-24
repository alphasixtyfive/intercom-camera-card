import { TALK_BUTTON } from './defaults.js';
import { IntercomStream } from './stream.js';
import { IntercomButtons } from './buttons.js';
import { VideoPan } from './pan.js';
import { CARD_TEMPLATE } from './template.js';
import { normalizeConfig, connectionKey, getConfigForm, talkSettings } from './config.js';

export class IntercomCameraCard extends IntercomStream {
    constructor() {
        super();

        this._hass = null;
        this.config = null;
        this.pan = new VideoPan(this);
        this.buttons = new IntercomButtons(this);
        this.talkButton = { ...TALK_BUTTON };
        this.statusHoldUntil = 0;
        this.statusTimeout = 0;
    }

    setConfig(config) {
        const nextConfig = normalizeConfig(config);
        const nextTalkButton = talkSettings(nextConfig);
        const sourceChanged = connectionKey(this.config) !== connectionKey(nextConfig);
        const stopTalking = this.talking && !nextTalkButton.enabled;
        if (sourceChanged || stopTalking) this.disconnectImmediately();
        this.config = nextConfig;
        if (sourceChanged) this.streamVariant = this.loadStreamVariant();
        this.pan.configure();
        this.talkButton = nextTalkButton;
        this.media = this.mediaForTalkState();

        this.buttons.configure();

        if (this.video) {
            this.applyConfigToDom();
        }
        if (sourceChanged || stopTalking) this.onconnect();
    }

    set hass(hass) {
        const previous = this._hass;
        const connectionChanged = previous && previous.connection !== hass?.connection;
        this._hass = hass;
        if (connectionChanged) this.disconnectImmediately();
        this.updateFallbackImage(connectionChanged ? undefined : previous);
        if (this.isConnected) this.buttons.updateStatefulButtons(previous);
        if (hass && (!previous || connectionChanged)) {
            if (this.config && !this.isConnected) this.getSignedPath().catch(() => {});
            this.onconnect();
        }
    }

    get hass() {
        return this._hass;
    }

    getCardSize() {
        return 8;
    }

    static getConfigForm() {
        return getConfigForm();
    }

    static getStubConfig(hass, entities = Object.keys(hass?.states ?? {}), entitiesFallback = []) {
        const isCamera = (id) => id.startsWith('camera.');
        const entity = entities.find(isCamera) ?? entitiesFallback.find(isCamera);
        return entity
            ? { entity, talk: true, mobile_pan: true }
            : { stream: 'front_door', talk: true, mobile_pan: true };
    }

    set layout(layout) {
        this.toggleAttribute('panel', layout === 'panel');
    }

    getGridOptions() {
        return {
            columns: 12,
            min_columns: 6,
            rows: 8,
            min_rows: 6,
        };
    }

    connectedCallback() {
        const initialized = Boolean(this.video);
        super.connectedCallback();
        this.installVisibilityHandlers();
        this.pan.installPanResizeObserver();
        if (initialized) this.buttons.updateStatefulButtons();
    }

    disconnectedCallback() {
        this.removeVisibilityHandlers();
        this.pan.removePanControls();
        this.disconnectImmediately();
        this.buttons.dispose();
    }

    oninit() {
        this.video = document.createElement('video');
        this.video.controls = false;
        this.video.tabIndex = 0;
        this.video.setAttribute('aria-label', 'Camera video. Press Enter to enable sound');
        this.video.playsInline = true;
        this.video.preload = 'auto';
        this.video.volume = 1;

        const shadow = this.attachShadow({ mode: 'open' });
        shadow.innerHTML = CARD_TEMPLATE;

        this.$ = (selectors) => this.shadowRoot.querySelector(selectors);
        const image = this.$('.fallback-image');
        this.fallbackImage = image;
        image.addEventListener('load', () => {
            image.hidden = false;
        });
        image.addEventListener('error', () => {
            image.hidden = true;
        });
        this.$('.video-wrap').appendChild(this.video);

        this.applyConfigToDom();
        this.bindControls();
        this.pan.bindPanControls();
        this.bindVideoLifecycle();
    }

    bindControls() {
        this.$('.video-wrap').addEventListener(
            'pointerup',
            () => {
                if (!this.pan.panGesture?.active) this.enableAudio();
            },
            { passive: true },
        );
        this.$('.stage').addEventListener('keydown', (event) => {
            if (event.target !== this.video || !['Enter', ' '].includes(event.key)) return;
            event.preventDefault();
            this.enableAudio();
        });
        this.$('.talk').addEventListener('click', () => this.toggleTalk());
        this.$('.stream-toggle').addEventListener('click', () => this.toggleStreamVariant());
    }

    enableAudio() {
        if (!this.video) return;
        this.video.muted = false;
        this.video.volume = 1;
        this.video.setAttribute('aria-label', 'Camera video');
        this.play();
    }

    bindVideoLifecycle() {
        this.video.addEventListener('error', () => {
            if (this.ws || this.pc) {
                this.connectionFailed(this.video.error, this.connectionGeneration);
            }
        });

        this.video.addEventListener('playing', () => {
            this.onVideoPlaying();
            this.pan.updatePanAvailability();
        });
        this.video.addEventListener('loadedmetadata', () => this.pan.updatePanAvailability());
        this.video.addEventListener('loadeddata', () => this.pan.updatePanAvailability());
    }

    applyConfigToDom() {
        if (!this.shadowRoot || !this.config) return;

        this.updateFallbackImage();
        this.buttons.renderActionButtons();
        this.updateStreamToggle();
        this.applyTalkButtonStyle();
        this.updateTalkButton();
        this.pan.applyVideoPan();
        if (!this.hasVideoSource()) this.showStatus('Camera source unavailable');
    }

    updateFallbackImage(previousHass) {
        const image = this.fallbackImage;
        if (!image) return;

        const entity = this.config?.poster_entity || this.config?.entity;
        const picture = this.hass?.states?.[entity]?.attributes?.entity_picture;
        if (
            previousHass &&
            previousHass.hassUrl === this.hass?.hassUrl &&
            previousHass.states?.[entity]?.attributes?.entity_picture === picture
        ) {
            return;
        }

        const url = picture ? this.hass.hassUrl(picture) || null : null;
        if (image.getAttribute('src') === url) return;
        image.hidden = true;
        if (url === null) image.removeAttribute('src');
        else image.src = url;
    }

    updateStreamToggle() {
        if (!this.shadowRoot) return;

        const button = this.$('.stream-toggle');
        button.hidden = !this.hasAlternateStream();
        if (button.hidden) return;

        const nextVariant = this.useAlternateStream() ? 'primary' : 'alternate';
        const currentLabel = this.streamLabel();
        const nextLabel = this.streamLabel(nextVariant);
        const title = this.talking ? 'Hang up before switching stream' : `Switch to ${nextLabel}`;

        this.$('.stream-label').textContent = currentLabel;
        button.title = title;
        button.disabled = this.talking;
        button.setAttribute('aria-label', title);
    }

    toggleStreamVariant() {
        if (!this.hasAlternateStream() || this.talking) return;

        this.streamVariant = this.useAlternateStream() ? 'primary' : 'alternate';
        this.saveStreamVariant();
        this.pan.videoPanX = this.pan.loadVideoPanX();
        this.pan.applyVideoPan();
        this.updateStreamToggle();

        if (this.isConnected) {
            this.reconnectKeepingFrame(`Switching to ${this.streamLabel()}`, false);
        }
    }

    updateTalkButton() {
        if (!this.shadowRoot) return;

        const button = this.$('.talk');
        button.hidden = !this.talkButton.enabled;
        if (!this.talkButton.enabled) return;

        const title = this.talking ? this.talkButton.active_title : this.talkButton.title;
        const iconName = this.talking ? this.talkButton.active_icon : this.talkButton.icon;
        const sourceUnavailable = !this.hasVideoSource();
        const buttonTitle = sourceUnavailable ? 'Camera source unavailable' : title;

        button.classList.toggle('active', this.talking);
        button.disabled = sourceUnavailable || (button.classList.contains('busy') && !this.talking);
        button.title = buttonTitle;
        button.setAttribute('aria-label', buttonTitle);
        button.firstElementChild.setAttribute('icon', iconName);
    }

    applyTalkButtonStyle() {
        const button = this.$('.talk');
        button.style.setProperty('--button-color', this.talkButton.color);
        button.style.setProperty('--talk-active-color', this.talkButton.active_color);
        button.style.setProperty('--talk-busy-color', this.talkButton.busy_color);

        this.buttons.setOptionalVar(button, '--button-background', this.talkButton.background);
        this.buttons.setOptionalVar(
            button,
            '--button-hover-background',
            this.talkButton.hover_background,
        );
        this.buttons.setOptionalVar(button, '--button-border', this.talkButton.border);
        this.buttons.setOptionalVar(
            button,
            '--talk-active-background',
            this.talkButton.active_background,
        );
        this.buttons.setOptionalVar(button, '--talk-active-border', this.talkButton.active_border);
        this.buttons.setOptionalVar(
            button,
            '--talk-busy-background',
            this.talkButton.busy_background,
        );
        this.buttons.setOptionalVar(button, '--talk-busy-border', this.talkButton.busy_border);
    }

    setTalkBusy(busy, status) {
        if (!this.shadowRoot) return;

        const button = this.$('.talk');
        const sourceUnavailable = !this.hasVideoSource();
        button.disabled = (Boolean(busy) && !this.talking) || sourceUnavailable;
        button.classList.toggle('busy', Boolean(busy));
        button.setAttribute('aria-busy', busy ? 'true' : 'false');
        if (sourceUnavailable && !busy) {
            button.title = 'Camera source unavailable';
            button.setAttribute('aria-label', button.title);
        }
        if (status) {
            this.showStatus(status, 0, busy ? 'center' : 'corner');
        } else if (!busy && !this.talking && Date.now() >= this.statusHoldUntil) {
            this.showStatus('', 0);
        }
    }

    showStatus(text, timeout = 0, position = 'corner') {
        if (!this.shadowRoot) return;

        const status = this.$('.status');
        status.textContent = text || '';
        status.classList.toggle('visible', Boolean(text));
        status.classList.toggle('centered', Boolean(text) && position === 'center');

        if (this.statusTimeout) {
            clearTimeout(this.statusTimeout);
            this.statusTimeout = 0;
        }
        if (text && timeout) {
            this.statusHoldUntil = Date.now() + timeout;
            this.statusTimeout = setTimeout(() => this.showStatus('', 0), timeout);
        } else if (!timeout) {
            this.statusHoldUntil = 0;
        }
    }
}

if (!customElements.get('intercom-camera-card')) {
    customElements.define('intercom-camera-card', IntercomCameraCard);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((card) => card.type === 'intercom-camera-card')) {
    window.customCards.push({
        type: 'intercom-camera-card',
        name: 'Intercom Camera Card',
        preview: false,
        description: 'A configurable intercom camera card with talk-back controls.',
        documentationURL: 'https://github.com/alphasixtyfive/intercom-camera-card',
    });
}
