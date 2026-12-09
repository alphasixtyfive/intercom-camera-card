import {
    asArray,
    buildButton,
    buttonPlayers,
    entityDomain,
    entityTitle,
    isAudioAction,
    isUnavailableState,
    playerFromAction,
    unavailableButton,
} from './button-config.js';

export class IntercomButtons {
    constructor(card) {
        this.card = card;
        this.leftButtons = [];
        this.rightButtons = [];
        this.cooldowns = new Map();
        this.elements = new Map();
    }

    get config() {
        return this.card.config;
    }
    get hass() {
        return this.card.hass;
    }
    get talking() {
        return this.card.talking;
    }

    configure() {
        this.dispose();
        this.leftButtons = [];
        this.rightButtons = [];
        for (const config of this.config.buttons) {
            const position = config.position || 'left';
            const group = position === 'right' ? this.rightButtons : this.leftButtons;
            const button = buildButton(config, `${position}-${group.length}`, this.config);
            button.dependencies = [...new Set([button.entity, ...buttonPlayers(button)])].filter(
                Boolean,
            );
            group.push(button);
        }
    }

    dispose() {
        for (const timer of this.cooldowns.values()) clearTimeout(timer);
        this.cooldowns.clear();
    }

    renderActionButtons() {
        this.elements.clear();
        this.renderButtonGroup('.left-buttons', this.leftButtons);
        this.renderButtonGroup('.right-buttons', this.rightButtons);
    }

    renderButtonGroup(selector, buttons) {
        const group = this.card.$(selector);
        group.replaceChildren(
            ...buttons.map((buttonConfig) => this.createActionButton(buttonConfig)),
        );
    }

    createActionButton(config) {
        const button = document.createElement('button');
        this.elements.set(config.id, { button, config });
        button.type = 'button';
        button.dataset.buttonId = config.id;

        const icon = document.createElement('ha-icon');
        icon.setAttribute('aria-hidden', 'true');
        icon.setAttribute('icon', config.icon);
        button.appendChild(icon);
        this.applyStateToButton(button, config);
        button.addEventListener('click', (event) => {
            event.preventDefault();
            if (!button.disabled) this.dispatchButtonAction(button, config);
        });
        return button;
    }

    updateStatefulButtons(previousHass) {
        const previous = previousHass?.states;
        const current = this.hass?.states;
        for (const { button, config } of this.elements.values()) {
            if (
                previousHass &&
                config.dependencies.every((id) => previous?.[id] === current?.[id])
            ) {
                continue;
            }
            this.applyStateToButton(button, config);
        }
    }

    applyStateToButton(button, config) {
        const { overrides, hidden, disabled, audioLocked } = this.resolveButton(config);
        const icon = button.firstElementChild;
        const iconName = overrides.icon ?? config.icon;
        if (iconName && icon.getAttribute('icon') !== iconName) icon.setAttribute('icon', iconName);
        const title = audioLocked
            ? 'Hang up before playing audio'
            : (overrides.title ?? config.title);
        button.title = title || config.id;
        button.setAttribute('aria-label', button.title);
        this.setOptionalVar(button, '--button-color', overrides.color ?? config.color);
        this.setOptionalVar(
            button,
            '--button-background',
            overrides.background ?? config.background,
        );
        this.setOptionalVar(
            button,
            '--button-hover-background',
            overrides.hover_background ?? config.hover_background,
        );
        this.setOptionalVar(button, '--button-border', overrides.border ?? config.border);
        button.hidden = hidden;
        button.disabled = disabled;
    }

    stateConfigForButton(config, state) {
        if (!state) return {};
        if (isUnavailableState(state)) {
            return (
                config.states?.[state] ||
                config.states?.unavailable ||
                unavailableButton(config, { state })
            );
        }
        return config.states[state] || config.states.default || {};
    }

    resolveButton(config) {
        const state = config.entity
            ? this.hass?.states?.[config.entity]?.state || 'unavailable'
            : undefined;
        const stateConfig = this.stateConfigForButton(config, state);
        const action = stateConfig.tap_action || config.tap_action;
        const audio = config.audio || isAudioAction(action);
        const overrides = audio
            ? { ...stateConfig, ...this.audioPlayerAvailabilityConfig(config, action) }
            : stateConfig;
        const audioLocked = this.talking && audio;
        return {
            overrides,
            action,
            audioLocked,
            hidden: overrides.hidden ?? config.hidden,
            disabled:
                (overrides.disabled ?? config.disabled) ||
                this.cooldowns.has(config.id) ||
                audioLocked ||
                !action ||
                action.action === 'none',
        };
    }

    audioPlayerAvailabilityConfig(config, action) {
        const target = playerFromAction(action) || config.player;
        const players = asArray(target).filter((player) => entityDomain(player) === 'media_player');
        if (!players.length) {
            return unavailableButton(config, {
                title: 'Audio target unavailable',
                icon: 'mdi:speaker-off',
            });
        }

        const unavailablePlayer = players.find((player) => !this.entityAvailable(player));
        if (!unavailablePlayer) return {};

        const title = `${config.title || entityTitle(unavailablePlayer) || 'Audio'} unavailable`;
        return unavailableButton(config, { title, icon: 'mdi:speaker-off' });
    }

    entityAvailable(entityId) {
        const state = this.hass?.states?.[entityId]?.state;
        return Boolean(state) && !isUnavailableState(state);
    }

    setOptionalVar(element, name, value) {
        if (value !== undefined && value !== null) {
            element.style.setProperty(name, value);
        } else {
            element.style.removeProperty(name);
        }
    }

    audioPlayers() {
        const players = [
            this.config?.player,
            ...[...this.leftButtons, ...this.rightButtons].flatMap((button) =>
                buttonPlayers(button),
            ),
        ].flatMap((value) => asArray(value));

        return [
            ...new Set(
                players.filter(
                    (player) =>
                        entityDomain(player) === 'media_player' && this.entityAvailable(player),
                ),
            ),
        ];
    }

    dispatchButtonAction(button, config) {
        if (!button.isConnected || this.elements.get(config.id)?.button !== button) return;
        const { overrides, action, hidden, disabled } = this.resolveButton(config);
        if (hidden || disabled) return;

        button.disabled = true;
        const timer = setTimeout(() => {
            this.cooldowns.delete(config.id);
            this.applyStateToButton(button, config);
        }, config.cooldown);
        this.cooldowns.set(config.id, timer);

        if (action.action === 'fire-dom-event') {
            this.fireDomEvent(action, config);
        } else {
            this.card.dispatchEvent(
                new CustomEvent('hass-action', {
                    bubbles: true,
                    composed: true,
                    detail: {
                        action: 'tap',
                        config: { entity: config.entity, tap_action: action },
                    },
                }),
            );
        }

        const status = overrides.success_status ?? config.success_status;
        if (status) this.card.showStatus(status, 1200);
    }

    fireDomEvent(actionConfig, buttonConfig) {
        const type = actionConfig.event_type || 'intercom-camera-card-action';
        const { event_data: eventData, ...actionDetail } = actionConfig;
        this.card.dispatchEvent(
            new CustomEvent(type, {
                bubbles: true,
                composed: true,
                detail: {
                    ...actionDetail,
                    ...(eventData || {}),
                    config: this.config,
                    button: buttonConfig,
                },
            }),
        );
    }
}
