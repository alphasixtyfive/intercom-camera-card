import {
    BUTTON_COOLDOWN_MS,
    DEFAULT_TTS_ENTITY,
    UNAVAILABLE_ENTITY_STATES,
    SOUND_BASE_PATH,
    BUTTON_STYLE_PRESETS,
} from './defaults.js';

export function buildButton(button, id, cardConfig) {
    const defaults = buttonDefaults(button, cardConfig);
    const merged = {
        ...defaults,
        ...button,
        states: Object.assign(Object.create(null), defaults.states),
    };
    for (const [state, override] of Object.entries(button.states ?? {})) {
        merged.states[state] = { ...merged.states[state], ...override };
        if (override.tap_action) {
            merged.states[state].tap_action = normalizeLovelaceAction(override.tap_action);
        }
    }
    let fallbackTitle = 'Run action';
    if (button.sound) fallbackTitle = 'Play sound';
    else if (button.tts || button.message) fallbackTitle = 'Play message';
    const title = merged.title || entityTitle(merged.entity) || fallbackTitle;
    const tapAction = normalizeLovelaceAction(button.tap_action || defaults.tap_action || button);

    return {
        id,
        entity: button.entity || defaults.entity,
        title,
        icon: merged.icon || 'mdi:circle',
        color: merged.color || '#f3f7ff',
        background: merged.background,
        hover_background: merged.hover_background,
        border: merged.border,
        audio: Boolean(merged.audio ?? isAudioAction(tapAction)),
        disabled: merged.disabled ?? false,
        hidden: merged.hidden ?? false,
        player: merged.player || playerFromAction(tapAction),
        states: merged.states,
        success_status: merged.success_status,
        cooldown: merged.cooldown ?? BUTTON_COOLDOWN_MS,
        tap_action: tapAction,
    };
}

function buttonDefaults(button, cardConfig) {
    if (button.sound || button.tts || button.message)
        return audioButtonDefaults(button, cardConfig);

    const domain = entityDomain(button.entity);
    if (domain === 'light') return lightButtonDefaults(button);
    if (domain === 'cover') return coverButtonDefaults(button);

    return appearanceDefaults(button.appearance);
}

function audioButtonDefaults(button, cardConfig) {
    const isSound = Boolean(button.sound);
    const defaults = {
        ...appearanceDefaults(button.appearance || 'alert'),
        audio: true,
        icon: isSound ? 'mdi:bullhorn' : 'mdi:message-alert',
    };
    const player = button.player || cardConfig.player;
    if (!player) return defaults;

    if (isSound) {
        return {
            ...defaults,
            player,
            tap_action: performActionConfig('media_player.play_media', player, {
                media_content_type: 'music',
                media_content_id: resolveMediaPath(button.sound),
            }),
        };
    }

    const message = button.tts || button.message;
    const ttsEntity = button.tts_entity || cardConfig.tts_entity || DEFAULT_TTS_ENTITY;
    if (!message || !ttsEntity) return defaults;

    return {
        ...defaults,
        player,
        success_status: button.success_status || 'Playing message',
        tap_action: performActionConfig('tts.speak', ttsEntity, {
            media_player_entity_id: player,
            message,
            cache: button.cache ?? true,
        }),
    };
}

function lightButtonDefaults(button) {
    const title = button.title || entityTitle(button.entity) || 'Light';

    return {
        ...appearanceDefaults('light'),
        icon: button.icon || 'mdi:lightbulb-off-outline',
        tap_action: performActionConfig('light.toggle', button.entity),
        states: {
            on: {
                ...appearanceDefaults('light_on'),
                title: `${title} on`,
                icon: 'mdi:lightbulb-on',
            },
            off: {
                ...appearanceDefaults('light'),
                title: `${title} off`,
                icon: button.icon || 'mdi:lightbulb-off-outline',
            },
            unavailable: unavailableButton({ title }, { icon: 'mdi:lightbulb-alert' }),
            unknown: unavailableButton(
                { title },
                { state: 'unknown', icon: 'mdi:lightbulb-alert' },
            ),
        },
    };
}

function coverButtonDefaults(button) {
    const title = button.title || entityTitle(button.entity) || 'Cover';
    const closedIcon = button.icon || defaultCoverIcon(button, false);
    const openIcon = defaultCoverIcon(button, true);
    const appearance = button.appearance || 'primary';

    return {
        ...appearanceDefaults(appearance),
        icon: closedIcon,
        states: {
            closed: {
                ...appearanceDefaults(appearance),
                title: `Open ${title}`,
                icon: closedIcon,
                success_status: `Opening ${title}`,
                tap_action: performActionConfig('cover.open_cover', button.entity),
            },
            open: {
                ...appearanceDefaults(appearance),
                title: `Close ${title}`,
                icon: openIcon,
                success_status: `Closing ${title}`,
                tap_action: performActionConfig('cover.close_cover', button.entity),
            },
            opening: {
                ...appearanceDefaults('warning'),
                title: `${title} opening`,
                icon: openIcon,
                disabled: true,
            },
            closing: {
                ...appearanceDefaults('warning'),
                title: `${title} closing`,
                icon: closedIcon,
                disabled: true,
            },
            unavailable: unavailableButton({ title }),
            unknown: unavailableButton({ title }, { state: 'unknown' }),
        },
    };
}

function appearanceDefaults(appearance) {
    return { ...(BUTTON_STYLE_PRESETS[appearance] || {}) };
}

function performActionConfig(actionName, entityId, data) {
    if (!entityId) return undefined;

    return {
        action: 'perform-action',
        perform_action: actionName,
        target: { entity_id: entityId },
        ...(data && { data }),
    };
}

function resolveMediaPath(path) {
    if (!path) return path;
    if (path.startsWith('/') || path.includes('://')) return path;
    return SOUND_BASE_PATH + path;
}

function defaultCoverIcon(button, open) {
    const label = `${button.title || ''} ${button.entity || ''}`.toLowerCase();
    if (label.includes('gate')) return open ? 'mdi:gate-open' : 'mdi:gate';
    return open ? 'mdi:garage-open' : 'mdi:garage';
}

export function entityDomain(entityId) {
    return typeof entityId === 'string' ? entityId.split('.', 1)[0] : undefined;
}

export function entityTitle(entityId) {
    const objectId = entityId?.split('.')[1];
    if (!objectId) return '';
    return objectId.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function normalizeLovelaceAction(action) {
    if (!action) return undefined;

    if (action.tap_action) return normalizeLovelaceAction(action.tap_action);
    if (action.action) return { ...action };
    if (action.perform_action) return { action: 'perform-action', ...action };
    if (action.entity) {
        return {
            action: 'more-info',
            entity: action.entity,
        };
    }

    return { action: 'none' };
}

export function isAudioAction(action) {
    const actionName = action?.perform_action || action?.service;
    return actionName === 'media_player.play_media' || actionName === 'tts.speak';
}

export function playerFromAction(action) {
    if (!isAudioAction(action)) return undefined;

    const actionName = action?.perform_action || action?.service;
    const data = action.data || action.service_data;
    const entityId =
        actionName === 'tts.speak'
            ? data?.media_player_entity_id
            : action?.target?.entity_id || data?.entity_id || action?.entity;
    const players = asArray(entityId).filter((entity) => entityDomain(entity) === 'media_player');
    if (!players.length) return undefined;
    return players.length === 1 ? players[0] : players;
}

export function asArray(value) {
    if (Array.isArray(value)) return value;
    return value ? [value] : [];
}

export function isUnavailableState(state) {
    return UNAVAILABLE_ENTITY_STATES.has(state);
}

export function unavailableButton(
    config,
    { state = 'unavailable', title, icon = 'mdi:alert-circle-outline' } = {},
) {
    const label = config.title || entityTitle(config.entity) || 'Button';
    return {
        ...appearanceDefaults('disabled'),
        title: title || `${label} ${state}`,
        icon,
        disabled: true,
    };
}

export function buttonPlayers(button) {
    const actions = [
        button.tap_action,
        ...Object.values(button.states).map((state) => state.tap_action),
    ];
    return [
        ...new Set([
            ...asArray(button.player),
            ...actions.flatMap((action) => asArray(playerFromAction(action))),
        ]),
    ];
}
